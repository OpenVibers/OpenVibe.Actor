'use strict';
/**
 * The Canvas panels' overlay scrollbars attach to the element that actually scrolls (12-20 review of
 * #872): on a wide screen thread.css makes the aside itself the sticky overflow-y:auto scroller, so
 * the mark — and ov-scroll's rail — belong on the aside, not its inner body; on a phone the body's own
 * max-height/overflow makes the body the scroller. Fitting and overflowing documents, a desktop
 * resize across the 1180px layout switch, and the folded/open phone fold, with no nested rails.
 *
 * Skipped (exit 0) without Chrome, or with OV_SKIP_BROWSER=1. The page is served by this repo's own
 * app on a temporary database, so the CSS/JS the browser sees are Actor's pinned Shared files.
 */
const assert = require('assert');
const fs = require('fs');
const { boot, check, done } = require('./helpers/boot');
const { createRegistry } = require('../server/runtime/tools');

let playwright = null;
try { playwright = require('playwright'); } catch {
    try { playwright = require(process.env.PLAYWRIGHT_MODULE || '/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright'); } catch { playwright = null; }
}
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
if (process.env.OV_SKIP_BROWSER === '1' || !playwright || !fs.existsSync(CHROME)) {
    console.log('chat-canvas-scroll-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}

const SAME = { 'sec-fetch-site': 'same-origin' };
const FITTING = [{ type: 'heading', text: 'Lisbon, 12–14 March' },
    { type: 'text', text: 'Three days, two people, one quiet hotel.' },
    { type: 'metric', label: 'Budget', value: '€480', note: 'Hotel and trains' }];
const TALL = [{ type: 'heading', text: 'A very long canvas' },
    { type: 'checklist', id: 'many-a', items: Array.from({ length: 40 }, (_, i) => ({ id: `a-${i}`, text: `Item A${i} on the long list`, done: i % 3 === 0 })) },
    { type: 'checklist', id: 'many-b', items: Array.from({ length: 40 }, (_, i) => ({ id: `b-${i}`, text: `Item B${i} on the long list`, done: i % 3 === 0 })) },
    ...Array.from({ length: 8 }, (_, i) => ({ type: 'text', text: `Trailing note ${i}: the panel must keep scrolling past this point.` }))];

(async () => {
    const loop = { close: async () => {}, run: async () => ({ text: 'Done.', sources: [], evidence: [], model: 'fake' }) };
    const t = await boot({ loop });
    const alice = t.network.addUser('canvas-scroll-alice');
    const owner = `user:${alice.subject}`;
    const s = t.ctx.s;
    const agentId = s.newId('agt');
    const registry = createRegistry({ strict: true, log: { warn() {}, log() {} } });
    const setCanvas = (taskId, blocks) => registry.run('canvas_set', { title: 'Scroll canvas', blocks },
        { store: s, requester: owner, taskId, agentId, canvasWrites: 0 });
    const cookieOf = (user) => {
        const [name, value] = t.signIn(user).split('=');
        return { name, value, url: t.base };
    };

    let rootId;
    let browser;
    const errors = [];
    const watch = (page) => {
        page.on('console', (m) => { if (m.type() === 'error' && !/favicon/.test(m.text())) errors.push(m.text()); });
        page.on('pageerror', (e) => errors.push(String(e)));
    };
    const CANVAS_STATE = () => {
        const aside = document.querySelector('aside.cc-canvas-wide');
        const body = aside && aside.querySelector('.cc-canvas-body');
        const phone = document.querySelector('details.cc-canvas-phone');
        const phoneBody = phone && phone.querySelector('.cc-canvas-body');
        const visible = (el) => !!el && el.getClientRects().length > 0;
        return {
            asideMarked: !!aside && aside.getAttribute('data-ov-scroll') === 'overlay',
            bodyMarked: !!body && body.getAttribute('data-ov-scroll') === 'overlay',
            asideVisible: visible(aside),
            asideOverflows: !!aside && aside.scrollHeight > aside.clientHeight + 1,
            asideClientH: aside ? aside.clientHeight : null,
            asideScrollH: aside ? aside.scrollHeight : null,
            asideKids: aside ? [...aside.children].map((c) => String(c.className).split(' ')[0] + ':' + c.getClientRects().length + 'x' + Math.round(c.getBoundingClientRect().height)) : null,
            asideRail: !!aside && !!aside.querySelector(':scope > .ovs-rail'),
            bodyRail: !!body && !!body.querySelector('.ovs-rail'),
            asideRailCount: aside ? aside.querySelectorAll('.ovs-rail').length : -1,
            asideScrollbar: aside ? getComputedStyle(aside).scrollbarWidth : null,
            phoneOpen: phone ? phone.open : null,
            phoneBodyMarked: !!phoneBody && phoneBody.getAttribute('data-ov-scroll') === 'overlay',
            phoneVisible: visible(phone),
            phoneBodyVisible: visible(phoneBody),
            phoneRailVisible: !!phoneBody && [...phoneBody.querySelectorAll('.ovs-rail')].some(visible),
            nestedRails: [...document.querySelectorAll('.ovs-rail')].some((r) => r.parentElement && r.parentElement.closest('.ovs-rail')),
        };
    };

    try {
        await check('a turn with a fitting canvas', async () => {
            const made = await t.get('/api/v1/tasks', { as: alice, json: { task: 'Plan a quiet trip' }, headers: SAME });
            assert.strictEqual(made.status, 201, made.text);
            const body = made.json();
            rootId = (body.task && body.task.id) || body.id;
            await t.waitFor(rootId);
            const first = await setCanvas(rootId, FITTING);
            assert.strictEqual(first.isError, false, first.text);
        });

        await check('desktop 1280px: fitting content, the mark is on the scrolling aside', async () => {
            browser = await playwright.chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
            const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
            await ctx.addCookies([cookieOf(alice)]);
            const page = await ctx.newPage();
            watch(page);
            const res = await page.goto(`${t.base}/chat/${rootId}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
            assert.strictEqual(res.status(), 200);
            await page.waitForSelector('aside.cc-canvas-wide[data-ov-scroll="overlay"]', { timeout: 60000, state: 'attached' });
            const state = await page.evaluate(CANVAS_STATE);
            assert.strictEqual(state.asideMarked, true, JSON.stringify(state));
            assert.strictEqual(state.bodyMarked, false, 'the inner body does not scroll on desktop — it must not carry the mark');
            assert.strictEqual(state.asideOverflows, false, 'fitting content does not overflow the panel: ' + JSON.stringify(state));
            await ctx.close();
        });

        await check('desktop 1280px: overflowing content, rail on the aside and no native bar', async () => {
            const grown = await setCanvas(rootId, TALL);
            assert.strictEqual(grown.isError, false, grown.text);
            const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
            await ctx.addCookies([cookieOf(alice)]);
            const page = await ctx.newPage();
            watch(page);
            await page.goto(`${t.base}/chat/${rootId}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
            await page.waitForSelector('aside.cc-canvas-wide[data-ov-scroll="overlay"]', { timeout: 60000, state: 'attached' });
            await page.waitForFunction(() => {
                const a = document.querySelector('aside.cc-canvas-wide');
                return a && a.scrollHeight > a.clientHeight + 1 && a.querySelector(':scope > .ovs-rail');
            }, null, { timeout: 30000 });
            const state = await page.evaluate(CANVAS_STATE);
            assert.strictEqual(state.asideOverflows, true, JSON.stringify(state));
            assert.strictEqual(state.asideRail, true, 'ov-scroll attaches its rail to the aside');
            assert.strictEqual(state.bodyRail, false, 'no rail on the non-scrolling inner body');
            assert.strictEqual(state.asideScrollbar, 'none', 'the aside shows no native scrollbar');
            assert.strictEqual(state.nestedRails, false);

            await check('desktop resize across the layout switch keeps one rail on the aside', async () => {
                await page.setViewportSize({ width: 900, height: 800 });
                await page.waitForFunction(() => {
                    const a = document.querySelector('aside.cc-canvas-wide');
                    const p = document.querySelector('details.cc-canvas-phone');
                    return a && getComputedStyle(a).display === 'none' && p && p.getClientRects().length > 0;
                }, null, { timeout: 30000 });
                await page.setViewportSize({ width: 1280, height: 800 });
                await page.waitForFunction(() => {
                    const a = document.querySelector('aside.cc-canvas-wide');
                    return a && a.getClientRects().length > 0 && a.querySelectorAll('.ovs-rail').length === 1;
                }, null, { timeout: 30000 });
                const resized = await page.evaluate(CANVAS_STATE);
                assert.strictEqual(resized.asideRailCount, 1, 'exactly one rail after the round trip: ' + JSON.stringify(resized));
            });
            await ctx.close();
        });

        await check('phone 390px: folded fold has no visible rail; opening it rails the body scroller only', async () => {
            const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
            await ctx.addCookies([cookieOf(alice)]);
            const page = await ctx.newPage();
            watch(page);
            await page.goto(`${t.base}/chat/${rootId}`, { waitUntil: 'load', timeout: 30000 });
            const phoneShown = await page.waitForSelector('details.cc-canvas-phone', { timeout: 30000, state: 'attached' }).catch(() => null);
            if (!phoneShown) {
                const dump = await page.evaluate(() => {
                    const el = document.querySelector('details.cc-canvas-phone');
                    const chain = [];
                    let n = el;
                    while (n && chain.length < 8) { const c = getComputedStyle(n); chain.push(String(n.className || n.tagName).split(' ')[0] + ':d=' + c.display + ':v=' + c.visibility + ':rects=' + n.getClientRects().length); n = n.parentElement; }
                    return { found: !!el, chain, width: innerWidth };
                });
                assert.fail('phone canvas details never attached: ' + JSON.stringify(dump) + ' page-errors: ' + errors.join(' | '));
            }
            const folded = await page.evaluate(CANVAS_STATE);
            assert.strictEqual(folded.phoneOpen, false, JSON.stringify(folded));
            assert.strictEqual(folded.phoneBodyMarked, true, 'the phone scroller is the body (its CSS caps and scrolls it)');
            assert.strictEqual(folded.asideVisible, false, 'the wide panel is hidden on a phone');
            assert.strictEqual(folded.phoneRailVisible, false, 'folded: no rail showing');
            await page.click('.cc-canvas-phone > summary');
            await page.waitForFunction(() => {
                const p = document.querySelector('details.cc-canvas-phone');
                const b = p && p.querySelector('.cc-canvas-body');
                return p && p.open && b && b.getClientRects().length > 0 && b.querySelector('.ovs-rail');
            }, null, { timeout: 30000 });
            const open = await page.evaluate(CANVAS_STATE);
            assert.strictEqual(open.phoneBodyVisible, true, JSON.stringify(open));
            assert.strictEqual(open.phoneRailVisible, true, 'open: the overlay rail floats over the body scroller');
            assert.strictEqual(open.nestedRails, false, 'no nested rails');
            await ctx.close();
        });

        assert.deepEqual(errors, [], 'no console errors: ' + errors.join(' | '));
        done();
    } catch (e) {
        console.error(e);
        process.exitCode = 1;
    } finally {
        if (browser) await browser.close();
    }
})();
