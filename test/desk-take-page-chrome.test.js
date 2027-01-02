'use strict';
/**
 * Take this page (plan 129) in the real desk viewer: the chat page's desks.js and chat.css in headless Chrome, at 390
 * and 1280 px, light and dark. The button shows only with the switch on; a double press sends one request; the page
 * then opens from an "Open <host>" link in a new tab, with 44 px targets, no sideways scroll and the theme's accent.
 */
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { findChrome } = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { boot } = require('./helpers/boot');
const { browserPart } = require('./helpers/chrome');
const tasks = require('../server/tasks/store');

const chrome = findChrome();
if (!browserPart('desk-take-page-chrome', Boolean(chrome) && process.env.OV_SKIP_BROWSER !== '1')) process.exit(0);

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const MACHINE = 'dev_01JZ0000000000000000000000';
const PAGE = 'https://example.com/trains?from=lisbon&to=porto';

function themeState(base, theme) {
    const at = Date.now();
    return { cookies: [], origins: [{ origin: new URL(base).origin, localStorage: [
        { name: 'ov_theme', value: JSON.stringify({ id: theme.id, variables: theme.variables, at }) },
        { name: 'ov_display', value: JSON.stringify({ seasonal: 'off', scheme: 'manual', motion: 'off', at }) },
    ] }] };
}

async function run(env, fn) {
    const computers = {
        async screen() { return { format: 'png', width: 1, height: 1, content_b64: PNG }; },
        async deskStream() { return { error: 'not used' }; },
        async browser() { return { url: PAGE, title: 'Trains to Porto' }; },
    };
    const t = await boot({ bot: { computers }, env });
    const steers = [];
    const told = { wait: null };
    t.ctx.engine.steer = async (id, text) => { if (told.wait) await told.wait; steers.push([id, text]); return { ok: true }; };
    const kim = t.network.addUser('kim');
    const s = t.ctx.s;
    const make = async () => {
        const id = s.newId('tsk');
        await tasks.insertTask(s, { id, requester: 'user:' + kim.subject, task: 'Find the cheapest train to Porto', mode: 'balanced', budget_task: 0.05, budget_day: 0.5, created_at: s.iso() });
        await tasks.updateTask(s, id, { state: 'running' });
        const add = (e) => tasks.appendEvent(s, id, { kind: 'output', at: s.iso(), ...e });
        await add({ step: 'tool_result', tool: 'computer_desk', text: JSON.stringify({ watch: `https://openvibe.link/machines/${MACHINE}/screen?desk=desk-trains`, running: true, kind: 'browser' }) });
        await add({ step: 'tool_call', tool: 'computer_browser', call_id: 'c1', args: { action: 'open', url: PAGE }, input: 'open' });
        await add({ step: 'tool_result', tool: 'computer_browser', call_id: 'c1', text: JSON.stringify({ url: PAGE, title: 'Trains to Porto' }) });
        return id;
    };
    const [name, value] = t.signIn(kim).split('=');
    let browser;
    try {
        browser = await chromium.launch({ executablePath: chrome, headless: true, args: [
            '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-vulkan', '--use-gl=disabled',
            '--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        ] });
        const open = async (width, themeId) => {
            const preset = BUILTIN_THEMES.find((v) => v.id === themeId);
            assert.ok(preset, 'the pinned Shared theme must exist: ' + themeId);
            const phone = width === 390;
            const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 800 }, hasTouch: phone, colorScheme: preset.mode, storageState: themeState(t.base, preset) });
            await context.route('**/*', (route) => route.request().url().startsWith(t.base + '/') ? route.continue() : route.abort());
            await context.addCookies([{ name, value, url: t.base }, { name: 'ov_theme_id', value: preset.id, url: t.base }]);
            const page = await context.newPage();
            page.setDefaultTimeout(8500);
            page.setDefaultNavigationTimeout(20000);
            const errors = [];
            page.on('pageerror', (err) => errors.push(err.message));
            const posts = [];
            page.on('request', (req) => { if (req.method() === 'POST' && /\/take-page$/.test(req.url())) posts.push(req.url()); });
            const id = await make();
            const desks = page.waitForResponse((res) => res.url().includes('/api/v1/tasks/' + id + '/desks') && res.ok(), { timeout: 20000 });
            assert.equal((await page.goto(t.base + '/chat/' + id, { waitUntil: 'domcontentloaded' })).status(), 200);
            await desks;
            await page.waitForFunction((mode) => document.documentElement.getAttribute('data-theme-mode') === mode, preset.mode, { timeout: 8500 });
            return { page, context, errors, posts, id, phone, preset };
        };
        await fn({ t, steers, told, open });
    } finally {
        if (browser) await browser.close().catch(() => {});
        await t.close();
    }
}

(async () => {
    await run({}, async ({ open }) => {
        const { page, context, errors } = await open(1280, 'vibe');
        await page.locator('[data-ct-desk-open]').click();
        await page.locator('.ct-viewer [data-ct-viewer-take]').waitFor({ state: 'visible' });
        assert.equal(await page.locator('[data-ct-viewer-take-page]').isVisible(), false, 'switch off: no Take this page');
        assert.deepEqual(errors, []);
        await context.close();
        process.stdout.write('off: no button\n');
    });

    await run({ ACTOR_DESK_HAND_TAB: '1' }, async ({ steers, open }) => {
        for (const themeId of ['paper', 'vibe']) for (const width of [390, 1280]) {
            const label = width + ' ' + themeId;
            const { page, context, errors, posts, phone } = await open(width, themeId);
            await page.waitForSelector('[data-ct-desk][data-take-page="1"]', { state: 'attached' });
            await page.locator('[data-ct-desk-open]').click();
            const btn = page.locator('[data-ct-viewer-take-page]');
            await btn.waitFor({ state: 'visible' });
            assert.equal((await btn.textContent()).trim(), 'Take this page');
            const before = steers.length;
            if (phone) { await btn.tap(); await btn.tap().catch(() => {}); } else await btn.dblclick();
            const took = page.locator('[data-ct-viewer-took]');
            await took.waitFor({ state: 'visible' });
            assert.equal(posts.length, 1, label + ': a double press sends one request');
            assert.equal(steers.length, before + 1, label + ': the run is told once');
            assert.equal(await took.textContent(), 'Open example.com');
            assert.equal(await took.getAttribute('href'), PAGE);
            assert.equal(await took.getAttribute('target'), '_blank');
            assert.match(await took.getAttribute('rel'), /noopener/);
            assert.equal(await btn.isVisible(), false, label + ': the button goes once the page is yours');
            assert.match(await page.locator('[data-ct-viewer-hint]').textContent(), /This page is yours now/);
            assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.hasAttribute('data-ct-viewer-took')), true, label + ': focus is on the link');
            const box = await took.boundingBox();
            assert.ok(box.height >= 44, label + ': the link is a 44 px target (' + box.height + ')');
            assert.ok(box.x >= 0 && box.x + box.width <= width + 0.5, label + ': the link fits the width');
            const wide = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
            assert.ok(wide <= 0, label + ': no sideways scroll (' + wide + ')');
            const colours = await took.evaluate((el) => {
                const probe = document.createElement('span');
                probe.style.color = 'var(--accent)';
                el.parentElement.appendChild(probe);
                const accent = getComputedStyle(probe).color;
                probe.remove();
                return { border: getComputedStyle(el).borderTopColor, accent };
            });
            assert.equal(colours.border, colours.accent, label + ': the link\'s border is the theme accent');
            // The viewer opened again on the same task starts fresh: the button is back and the link is gone.
            await page.locator('[data-ct-viewer-close]').click();
            await page.locator('[data-ct-desk-open]').click();
            await btn.waitFor({ state: 'visible' });
            assert.equal(await took.isVisible(), false);
            assert.deepEqual(errors, [], label + ': no page errors');
            await context.close();
            process.stdout.write(label + ': take, one request, link, 44 px, no sideways scroll, accent\n');
        }
    });

    await run({ ACTOR_DESK_HAND_TAB: '1' }, async ({ steers, told, open }) => {
        const { page, context, errors } = await open(1280, 'vibe');
        const btn = page.locator('[data-ct-viewer-take-page]');
        const took = page.locator('[data-ct-viewer-took]');
        // An answer that comes after its view was closed and another opened lands nowhere: the new view still offers
        // the button, and pressing it there gets the same page without telling Actor twice.
        let release;
        told.wait = new Promise((resolve) => { release = resolve; });
        await page.locator('[data-ct-desk-open]').click();
        await btn.waitFor({ state: 'visible' });
        const answered = page.waitForResponse((res) => /\/take-page$/.test(res.url()));
        await btn.click();
        await page.locator('[data-ct-viewer-close]').click();
        await page.locator('[data-ct-desk-open]').click();
        await btn.waitFor({ state: 'visible' });
        release();
        told.wait = null;
        assert.equal((await answered).status(), 200);
        await page.waitForTimeout(200);
        assert.equal(await took.isVisible(), false, 'late: the answer of the closed view does not land on the new one');
        assert.equal(await btn.isEnabled(), true, 'late: the new view can press');
        assert.equal(steers.length, 1);
        await btn.click();
        await took.waitFor({ state: 'visible' });
        assert.equal(steers.length, 1, 'late: pressed again, Actor is not told twice');
        // Reopen after the desk's card left the page (another chat opened in place): the view is rebuilt from Actor's
        // own answer, and Take this page is still offered there.
        await page.locator('[data-ct-viewer-close]').click();
        await page.evaluate(() => { document.querySelectorAll('.ovt-turn, [data-ct-desk]').forEach((n) => n.remove()); document.dispatchEvent(new Event('ov:boost:load')); });
        await page.locator('[data-ct-reopen]').click();
        await page.waitForFunction(() => !document.querySelector('.ct-viewer').hidden);
        await btn.waitFor({ state: 'visible' });
        assert.equal(await took.isVisible(), false);
        assert.deepEqual(errors, []);
        await context.close();
        process.stdout.write('late answer and Reopen from Actor\'s answer: still offered, told once\n');
    });
    process.stdout.write('desk-take-page-chrome: all passed\n');
})().catch((e) => { process.stderr.write(String((e && e.stack) || e) + "\n"); process.exit(1); });
