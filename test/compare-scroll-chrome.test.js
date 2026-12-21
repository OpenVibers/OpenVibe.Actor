'use strict';
/**
 * Compare pages under ov-scroll (12-20 review of #873), in real headless Chrome:
 *  - two-runs compare (/tasks/:a/compare/:b): the answer panels are capped by task.css (compare.css
 *    never loads there) — a long answer scrolls inside its panel under the overlay rail, a short one fits;
 *  - ways compare (/compare/:id): the poll swaps only changed cards. ov-scroll's rail inside a live
 *    card must not make every poll look like a change — an unchanged poll keeps the card node, its
 *    scroll and the focus; a changed card is replaced and re-railed, its neighbour untouched.
 *
 * Skipped (exit 0) without Chrome, or with OV_SKIP_BROWSER=1.
 */
const assert = require('assert');
const fs = require('fs');
const { boot, check, done } = require('./helpers/boot');

let playwright = null;
try { playwright = require('playwright'); } catch {
    try { playwright = require(process.env.PLAYWRIGHT_MODULE || '/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright'); } catch { playwright = null; }
}
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
if (process.env.OV_SKIP_BROWSER === '1' || !playwright || !fs.existsSync(CHROME)) {
    console.log('compare-scroll-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}

const SAME = { 'sec-fetch-site': 'same-origin' };
const SHORT = 'Short answer.';
const LONG = Array.from({ length: 120 }, (_, i) => `Long answer paragraph ${i}: enough words here to wrap across several lines on screen so the panel must scroll internally.`).join('\n\n');

(async () => {
    const answers = [SHORT, LONG];
    const loop = {
        close: async () => {},
        run: async () => ({ text: answers.length ? answers.shift() : 'Done.', sources: [], evidence: [], model: 'fake' }),
    };
    const t = await boot({ loop });
    const kim = t.network.addUser('compare-scroll-kim');
    const cookieOf = (user) => {
        const [name, value] = t.signIn(user).split('=');
        return { name, value, url: t.base };
    };
    const makeTask = async (text) => {
        const res = await t.get('/api/v1/tasks', { as: kim, json: { task: text }, headers: SAME });
        assert.strictEqual(res.status, 201, res.text);
        const body = res.json();
        return await t.waitFor((body.task && body.task.id) || body.id);
    };

    let browser;
    const errors = [];
    const watch = (page) => {
        page.on('console', (m) => { if (m.type() === 'error' && !/favicon/.test(m.text())) errors.push(m.text()); });
        page.on('pageerror', (e) => errors.push(String(e)));
    };

    try {
        let cmpId;
        await check('seed: a graded ways comparison', async () => {
            const r = await t.get('/api/v1/comparisons', { as: kim, headers: SAME, json: { task: 'Which framework fits?', engines: [{ kind: 'model' }, { kind: 'decisions' }] } });
            assert.strictEqual(r.status, 201, r.text);
            const cmp = r.json();
            cmpId = cmp.id;
            for (const x of cmp.sides) await t.waitFor(x.task_id);
            const got = (await t.get(`/api/v1/comparisons/${cmpId}`, { as: kim })).json();
            assert.strictEqual(got.done, true, JSON.stringify(got.judged));
        });

        let shortId;
        let longId;
        await check('seed: a short run and a long run', async () => {
            shortId = (await makeTask('give a short answer')).id;
            longId = (await makeTask('give a long answer')).id;
        });

        await check('two-runs compare: long answer capped with its rail, short answer fits', async () => {
            browser = await playwright.chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
            const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
            await ctx.addCookies([cookieOf(kim)]);
            const page = await ctx.newPage();
            watch(page);
            const res = await page.goto(`${t.base}/tasks/${shortId}/compare/${longId}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
            assert.strictEqual(res.status(), 200);
            const railed = await page.waitForSelector('.cmp-panel-answer .cmp-answer .ovs-rail', { timeout: 30000, state: 'attached' }).catch(() => null);
            if (!railed) {
                const dump = await page.evaluate(() => ({
                    rails: document.querySelectorAll('.ovs-rail').length,
                    marked: [...document.querySelectorAll('[data-ov-scroll]')].map((el) => String(el.className).split(' ')[0] + '|' + el.getAttribute('data-ov-scroll') + '|kids:' + [...el.children].map((c) => String(c.className).split(' ')[0]).join(',')),
                    answers: [...document.querySelectorAll('.cmp-answer')].map((el) => ({ ch: el.clientHeight, sh: el.scrollHeight, ov: getComputedStyle(el).overflowY, mh: getComputedStyle(el).maxHeight })),
                    scripts: [...document.querySelectorAll('script')].map((s) => s.src.split('/').pop()),
                }));
                assert.fail('two-runs rail never attached: ' + JSON.stringify(dump) + ' page-errors: ' + errors.join(' | '));
            }
            const panels = await page.evaluate(() => [...document.querySelectorAll('.cmp-panel-answer .cmp-answer')].map((el) => ({
                clientHeight: el.clientHeight, scrollHeight: el.scrollHeight, rail: !!el.querySelector(':scope > .ovs-rail'),
                marked: el.getAttribute('data-ov-scroll') === 'overlay',
            })));
            assert.strictEqual(panels.length, 2, JSON.stringify(panels));
            const long = panels[1];
            const short = panels[0];
            assert.ok(long.marked && short.marked, 'both panels are overlay scrollers');
            assert.ok(long.scrollHeight > long.clientHeight, `long answer overflows its panel: ${JSON.stringify(long)}`);
            assert.ok(long.clientHeight <= 450, `long answer panel is capped at 28rem, not page-tall: ${JSON.stringify(long)}`);
            assert.strictEqual(long.rail, true, 'the overlay rail floats over the long panel');
            assert.ok(short.scrollHeight <= short.clientHeight + 1, `short answer fits without scrolling: ${JSON.stringify(short)}`);
            await ctx.close();
        });

        await check('ways compare poll: unchanged polls preserve card, scroll and focus; a changed card swaps alone', async () => {
            const htmlRes = await t.get(`/compare/${cmpId}`, { as: kim });
            assert.strictEqual(htmlRes.status, 200);
            const working = htmlRes.text.replace('data-cmp-state="done"', 'data-cmp-state="working"');
            assert.notStrictEqual(working, htmlRes.text, 'the served page says done; the test holds it in working state so compare.js polls');
            const changedAt = working.indexOf('cmp-answer', working.indexOf('cmp-answer') + 1);
            const changedOpen = working.indexOf('>', changedAt);
            const variant = working.slice(0, changedOpen + 1) + 'CHANGEDMARKER ' + working.slice(changedOpen + 1);
            let serveVariant = false;
            let served = 0;
            const until = async (fn, ms, what) => {
                const deadline = Date.now() + ms;
                while (Date.now() < deadline) { if (fn()) return; await page.waitForTimeout(250); }
                assert.fail(`timed out waiting for ${what}`);
            };
            const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
            await ctx.addCookies([cookieOf(kim)]);
            const page = await ctx.newPage();
            watch(page);
            await page.route(`**/compare/${cmpId}`, (route) => {
                served++;
                return route.fulfill({
                    status: 200, contentType: 'text/html; charset=utf-8', body: serveVariant ? variant : working,
                });
            });
            await page.goto(`${t.base}/compare/${cmpId}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
            await page.waitForSelector('.cmp-sides > * .ovs-rail', { timeout: 30000, state: 'attached' });
            const servedAfterLoad = served;
            await page.evaluate(() => {
                window.__card0 = document.querySelector('.cmp-sides > *');
                window.__card1 = document.querySelectorAll('.cmp-sides > *')[1];
                const focusable = window.__card0.querySelector('a[href], button, input, select, [tabindex]');
                (focusable || window.__card0).focus();
            });
            await until(() => served >= servedAfterLoad + 2, 30000, 'two compare.js polls (first at 2.5s, then every 3s)');
            const preserved = await page.evaluate(() => ({
                card0Same: document.querySelector('.cmp-sides > *') === window.__card0,
                card1Same: document.querySelectorAll('.cmp-sides > *')[1] === window.__card1,
                focusKept: window.__card0.contains(document.activeElement),
            }));
            assert.deepEqual(preserved, { card0Same: true, card1Same: true, focusKept: true }, 'unchanged polls must not rebuild cards (the rail inside must not read as a change)');
            serveVariant = true;
            await page.waitForFunction(() => {
                const cards = document.querySelectorAll('.cmp-sides > *');
                return cards[1] && cards[1].textContent.includes('CHANGEDMARKER') && cards[1].querySelector('.cmp-answer .ovs-rail');
            }, null, { timeout: 30000 });
            const after = await page.evaluate(() => ({
                card0Same: document.querySelector('.cmp-sides > *') === window.__card0,
                card1Same: document.querySelectorAll('.cmp-sides > *')[1] === window.__card1,
                focusKept: window.__card0.contains(document.activeElement),
            }));
            assert.deepEqual(after, { card0Same: true, card1Same: false, focusKept: true }, 'only the changed card swaps (and re-rails); its neighbour and the focus survive');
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
