'use strict';
/** Mounted Actor Canvas, replay, and delayed desk overlay. CI requires Chrome in both stores. */
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { findChrome } = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { boot } = require('./helpers/boot');
const { createRegistry } = require('../server/runtime/tools');
const tasks = require('../server/tasks/store');

const chrome = findChrome();
if (!chrome || process.env.OV_SKIP_BROWSER === '1') {
    if (process.env.OV_REQUIRE_ACTOR_SCROLL_BROWSER === '1') throw Error('Chrome is required for the Actor scroll regression; set CHROME_BIN');
    process.stdout.write('chat-canvas-scroll-chrome: skipped (no Chrome; set CHROME_BIN)\n');
    process.exit(0);
}

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const fit = { label: 'Fitting Canvas', items: 0 };
const tall = { label: 'Tall Canvas', items: 76 };
const shorter = { label: 'Shorter, still overflowing Canvas', items: 30 };
const DESKTOP = 'aside.cc-canvas-wide';
const PHONE = '.cc-canvas-phone .cc-canvas-body';
const REPLAY = '.ct-replay-steps';
const DESK = '.ct-viewer-side';
const fixtureBlocks = ({ label, items }) => [
    { type: 'heading', text: label },
    { type: 'text', text: 'A local fixture for the ordinary Canvas renderer.' },
    ...Array.from({ length: Math.ceil(items / 38) }, (_, i) => ({
        type: 'checklist', id: 'list-' + i,
        items: Array.from({ length: Math.min(38, items - i * 38) }, (_, n) => ({ id: 'entry-' + n, text: 'A fitting line of item ' + n, done: n % 3 === 0 })),
    })),
];

async function state(page, selector) {
    return page.locator(selector).evaluate((el) => {
        const rail = el.querySelector(':scope > .ovs-rail');
        const thumb = rail?.querySelector('.ovs-thumb');
        const withRail = el.scrollHeight;
        // Compare using the actual renderer; a decorative rail must not add to the content's scroll extent.
        const display = rail?.style.display;
        if (rail) rail.style.display = 'none';
        const withoutRail = el.scrollHeight;
        if (rail) rail.style.display = display;
        const rect = el.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return { top: el.scrollTop, height: el.clientHeight, withRail, withoutRail,
            overflow: getComputedStyle(el).overflowY, hit: hit ? String(hit.className) : null,
            rect: [rect.x, rect.y, rect.width, rect.height],
            rail: Boolean(rail?.getClientRects().length), count: el.querySelectorAll('.ovs-rail').length,
            thumbHeight: thumb ? parseFloat(thumb.style.height) : 0,
            native: getComputedStyle(el).scrollbarWidth,
            matches: el.getAttribute('data-ov-scroll') === 'overlay' };
    });
}
async function waitRail(page, selector, overflows) {
    try {
        await page.waitForFunction(({ selector, overflows }) => {
            const box = document.querySelector(selector);
            const rail = box?.querySelector(':scope > .ovs-rail');
            if (!box?.clientHeight || !rail) return false;
            const sh = box.scrollHeight, h = box.clientHeight;
            const thumb = rail.querySelector('.ovs-thumb');
            const expected = Math.max(28, Math.round((h - 4) * (h / sh)));
            return (sh > h + 2) === overflows && Boolean(rail.getClientRects().length) === overflows
                && Number.parseFloat(thumb.style.height) === expected;
        }, { selector, overflows }, { timeout: 5500 });
    } catch (error) {
        throw Error('Rail on ' + selector + ' did not settle (expected overflow=' + overflows + '): ' + JSON.stringify(await state(page, selector)), { cause: error });
    }
    const got = await state(page, selector);
    assert.ok(got.matches);
    assert.equal(got.count, 1, 'one rail on the actual scroll host');
    assert.equal(got.native, 'none');
    assert.equal(got.withRail, got.withoutRail, 'the decorative overlay must not grow the scroll extent');
    return got;
}
async function wheel(page, selector) {
    const p = page.locator(selector);
    await p.scrollIntoViewIfNeeded();
    const box = await p.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 150);
}
async function swipe(page, selector) {
    const p = page.locator(selector);
    await p.scrollIntoViewIfNeeded();
    const box = await p.boundingBox();
    const cdp = await page.context().newCDPSession(page);
    const x = Math.round(box.x + box.width / 2);
    const y = Math.round(box.y + box.height * 0.78);
    try {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        for (let n = 1; n <= 4; n++) {
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - Math.round(box.height * n / 9) }] });
        }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } finally { await cdp.detach(); }
}
async function scroll(page, selector, phone) {
    const before = await state(page, selector);
    if (phone) await swipe(page, selector); else await wheel(page, selector);
    try {
        await page.waitForFunction((sel) => document.querySelector(sel)?.scrollTop > 0, selector, { timeout: 3500 });
    } catch (error) {
        throw Error('Native scroll did not move ' + selector + ': ' + JSON.stringify({ before, after: await state(page, selector) }), { cause: error });
    }
    const p = page.locator(selector);
    await p.focus();
    assert.equal(await p.evaluate((el) => document.activeElement === el), true, 'real scroll host is keyboard reachable');
    assert.ok(await p.evaluate((el) => el.scrollTop > 0), 'focus did not reset the native scroll position');
    await page.keyboard.press('Home');
    await page.waitForFunction((sel) => document.querySelector(sel)?.scrollTop === 0, selector, { timeout: 3500 });
}

(async () => {
    const computers = { async screen() { return { format: 'png', width: 1, height: 1, content_b64: PNG }; } };
    const t = await boot({ bot: { computers } });
    let browser;
    try {
        const alice = t.network.addUser('scroll-fixture');
        const bob = t.network.addUser('desk-fixture');
        const s = t.ctx.s;
        const owner = 'user:' + alice.subject;
        const registry = createRegistry({ strict: true, log: { warn() {} } });
        const agentId = s.newId('agt');
        const make = async (state, subject = owner) => {
            const id = s.newId('tsk');
            await tasks.insertTask(s, { id, requester: subject, task: 'A local scroll fixture', mode: 'balanced', budget_task: 0.05, budget_day: 0.5, created_at: s.iso() });
            await tasks.updateTask(s, id, { state, ...(state !== 'running' ? { finished_at: s.iso(), result: { answer: 'Finished.' } } : {}) });
            return id;
        };
        const event = async (id, fields) => {
            const stored = await tasks.appendEvent(s, id, { kind: 'output', at: s.iso(), ...fields });
            t.ctx.stream.publish(id, stored);
        };
        const root = await make('running');
        const desk = await make('running', 'user:' + bob.subject);
        const replay = await make('succeeded');
        const change = async (fixture) => {
            const out = await registry.run('canvas_set', { title: fixture.label, blocks: fixtureBlocks(fixture) },
                { store: s, requester: owner, taskId: root, agentId, canvasWrites: 0 });
            assert.equal(out.isError, false, out.text);
            await event(root, { step: 'tool_result', tool: 'canvas_set', text: 'Updated the local fixture' });
        };
        await event(desk, { step: 'tool_result', tool: 'computer_desk', text: JSON.stringify({
            watch: 'https://openvibe.link/machines/dev_01JZ0000000000000000000000/screen?desk=desk-fixture', running: true, kind: 'browser',
        }) });
        for (let n = 0; n < 5; n++) await event(desk, { step: 'text', text: 'Fixture step ' + n + ' ' + 'reads an ordinary synthetic page before doing the next step. '.repeat(4) });
        for (let n = 0; n < 16; n++) await event(replay, { step: 'tool_call', tool: 'computer_input', call_id: 'fixture-' + n, args: { action: 'click', x: n, y: n + 1 }, input: 'click' });

        const [name, value] = t.signIn(alice).split('=');
        const [deskName, deskValue] = t.signIn(bob).split('=');
        for (const theme of ['paper', 'vibe']) for (const width of [390, 1280]) {
            const phone = width === 390;
            const height = phone ? 844 : 800;
            browser = await chromium.launch({ executablePath: chrome, headless: true, args: [
                '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-vulkan', '--use-gl=disabled',
                '--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
            ] });
            const context = await browser.newContext({ viewport: { width, height }, hasTouch: phone, colorScheme: theme === 'paper' ? 'light' : 'dark' });
            try {
                await context.route('**/*', (route) => route.request().url().startsWith(t.base + '/') ? route.continue() : route.abort());
                await context.addCookies([{ name, value, url: t.base }]);
                await context.addInitScript((theme) => {
                    if (location.protocol !== 'http:') return;
                    localStorage.setItem('ov_theme', JSON.stringify({ id: theme.id, variables: theme.variables, at: Date.now() }));
                    localStorage.setItem('ov_display', JSON.stringify({ seasonal: 'off', scheme: 'manual', motion: 'off', at: Date.now() }));
                }, BUILTIN_THEMES.find((v) => v.id === theme));
                const page = await context.newPage();
                page.setDefaultTimeout(8500);
                page.setDefaultNavigationTimeout(20000);
                const errors = [];
                page.on('pageerror', (err) => errors.push(err.message));
                page.on('console', (message) => {
                    if (message.type() === 'error' && /ResizeObserver loop/.test(message.text())) errors.push(message.text());
                });
                await change(fit);
                process.stdout.write('Mounted ' + width + ' ' + theme + ' ...\n');
                const [initial] = await Promise.all([
                    page.goto(t.base + '/chat/' + root, { waitUntil: 'domcontentloaded' }),
                    page.waitForResponse((res) => res.url().includes('/api/v1/tasks/' + root + '/events?') && res.ok()),
                ]);
                assert.equal(initial.status(), 200);
                await page.waitForFunction((id) => document.documentElement.dataset.theme === id, theme, { timeout: 3500 });
                const selector = phone ? PHONE : DESKTOP;
                if (phone) {
                    assert.equal(await page.locator('.cc-canvas-phone').evaluate((el) => el.open), false);
                    await page.locator('.cc-canvas-phone > summary').tap();
                }
                assert.equal(await page.locator('.cc-canvas-wide .cc-canvas-body[data-ov-scroll]').count(), 0);
                await waitRail(page, selector, false);
                await change(tall);
                await page.locator(selector + ' .ovc-title').getByText(tall.label, { exact: true }).waitFor({ timeout: 6500 });
                const long = await waitRail(page, selector, true);
                await scroll(page, selector, phone);
                await change(shorter);
                await page.locator(selector + ' .ovc-title').getByText(shorter.label, { exact: true }).waitFor({ timeout: 6500 });
                const short = await waitRail(page, selector, true);
                assert.ok(short.thumbHeight > long.thumbHeight, 'shorter live content updates thumb geometry while still overflowing');
                if (phone) {
                    await page.locator('.cc-canvas-phone > summary').press('Enter');
                    assert.equal(await page.locator(PHONE).isVisible(), false, 'folded: no reachable rail in the hidden body');
                    await change(fit);
                    await page.locator('.cc-canvas-phone > summary').tap();
                } else await change(fit);
                await page.locator(selector + ' .ovc-title').getByText(fit.label, { exact: true }).waitFor({ timeout: 6500 });
                const final = await waitRail(page, selector, false);
                assert.equal(final.top, 0, 'shrinking content clamps the scroll position');
                await page.setViewportSize({ width: phone ? 1280 : 390, height });
                if (!phone) await page.locator('.cc-canvas-phone > summary').click();
                await waitRail(page, phone ? DESKTOP : PHONE, false);
                await page.setViewportSize({ width, height });
                await waitRail(page, selector, false);
                process.stdout.write('Canvas ' + width + ' ' + theme + ': fit, live growth and both shrinks, keyboard, ' + (phone ? 'touch, fold' : 'wheel') + ', resize\n');

                assert.equal((await page.goto(t.base + '/chat/' + replay, { waitUntil: 'domcontentloaded' })).status(), 200);
                const replaySummary = page.locator('.ct-replay > summary');
                if (phone) await replaySummary.tap(); else await replaySummary.click();
                await waitRail(page, REPLAY, true);
                await scroll(page, REPLAY, phone);
                await page.locator('[data-ct-replay-step]').last().press('Enter');
                assert.match(await page.locator('[data-ct-replay-caption]').textContent(), /Clicked at 15, 16/);
                process.stdout.write('Replay ' + width + ' ' + theme + ': overlay, trusted scroll and last step\n');

                await context.addCookies([{ name: deskName, value: deskValue, url: t.base }]);
                // Make the first stylesheet response late on the Desk-only navigation. A cold
                // rail must not measure an unstyled track and keep that size after CSS arrives.
                await context.route(/\/shared\/ov-scroll\.css(?:\?|$)/, async (route) => {
                    if (!route.request().url().startsWith(t.base + '/')) return route.abort();
                    await new Promise((resolve) => setTimeout(resolve, 150));
                    await route.continue();
                });
                assert.equal((await page.goto(t.base + '/chat/' + desk, { waitUntil: 'domcontentloaded' })).status(), 200);
                assert.equal(await page.locator('.ct-viewer').count(), 0, 'the desk side comes from the real delayed viewer mount');
                assert.equal(await page.locator('head link#ov-scroll-css').evaluate((link) => !!link.sheet), true, 'the rail stylesheet is already applied before opening the Desk');
                const open = page.locator('[data-ct-desk-open]').first();
                const close = page.locator('[data-ct-viewer-close]');
                const hiddenSide = async () => {
                    assert.equal(await page.locator(DESK).isVisible(), false, 'the desktop-only side is hidden on a phone');
                    await page.waitForFunction((sel) => !document.querySelector(sel).contains(document.activeElement), DESK);
                    assert.equal(await page.locator(DESK).evaluate((el) => { el.focus(); return document.activeElement === el; }), false, 'the hidden side is not focusable');
                };
                const reveal = async () => {
                    if (phone) await open.tap(); else await open.click();
                    await page.locator('.ct-viewer').waitFor({ state: 'visible' });
                };
                await reveal();
                if (phone) {
                    await hiddenSide();
                    await close.tap();
                    await page.locator('.ct-viewer').waitFor({ state: 'hidden' });
                    await reveal();
                    await hiddenSide();
                    await close.tap();
                } else {
                    await waitRail(page, DESK, false);
                    await page.setViewportSize({ width, height: 400 });
                    await waitRail(page, DESK, true);
                    await scroll(page, DESK, false);
                    await page.keyboard.press('Escape');
                    await page.locator('.ct-viewer').waitFor({ state: 'hidden' });
                    await page.setViewportSize({ width, height });
                    await reveal();
                    assert.equal((await waitRail(page, DESK, false)).top, 0, 'a reopened fitting Desk starts at the top');
                    await page.locator(DESK).focus();
                    await page.setViewportSize({ width: 390, height });
                    await hiddenSide();
                    await page.setViewportSize({ width, height });
                    await waitRail(page, DESK, false);
                    await close.click();
                }
                await page.locator('.ct-viewer').waitFor({ state: 'hidden' });
                assert.equal(await page.locator('head link[href*="/ov-scroll.css"]').count(), 1, 'Shared reuses the head stylesheet');
                assert.equal(await page.locator('.ovs-rail .ovs-rail').count(), 0, 'no nested rails');
                assert.deepEqual(errors, []);
                process.stdout.write('Delayed desk ' + width + ' ' + theme + ': cold style, fit, reopen, responsive focus, valid native scroll, close\n');
            } finally { await context.close(); await browser.close(); browser = null; }
        }
        process.stdout.write('chat-canvas-scroll-chrome: Canvas, replay, delayed desk at 390/1280 in Paper and Vibe passed\n');
    } finally {
        if (browser) await browser.close();
        await t.close();
    }
})().catch((err) => { process.stderr.write((err.stack || String(err)) + '\n'); process.exitCode = 1; });
