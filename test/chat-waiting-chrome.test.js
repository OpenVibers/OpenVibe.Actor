'use strict';
/** Mounted Actor + pinned Shared: every signed-in chat entry keeps the composer and pending asks usable. */
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { findChrome } = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { boot, done } = require('./helpers/boot');
const store = require('../server/tasks/store');
const personal = require('../server/agents/personal');
const approvals = require('../server/agents/approvals');
const spend = require('../server/agents/spend');

const chrome = findChrome();
if (!chrome || process.env.OV_SKIP_BROWSER === '1') {
    // Both Actor product CI jobs set this flag; an unavailable browser is a failure there.
    if (process.env.OV_REQUIRE_ACTOR_SCROLL_BROWSER === '1') throw Error('Chrome is required for the Actor panel regression; set CHROME_BIN');
    console.log('chat-waiting-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}
const COMPOSE = '#cc-composer textarea:visible, #cc-composer [contenteditable="true"]:visible, .ac-messenger textarea:visible, .ac-messenger [contenteditable="true"]:visible';
const PAGED = [2, 6, 12, 25];
const PANEL = '[data-ct-panels]';

function prefs(base, theme) {
    const at = Date.now();
    return { cookies: [], origins: [{ origin: base, localStorage: [
        { name: 'ov_theme', value: JSON.stringify({ id: theme.id, variables: theme.variables, at }) },
        { name: 'ov_display', value: JSON.stringify({ seasonal: 'off', scheme: 'manual', motion: 'off', at }) },
    ] }] };
}
async function hit(locator, label, { scroll = true, height = 1 } = {}) {
    // CI 50982576993 (retained chat, 390, Paper) left Pay at top 67.6px, under the sticky navbar and thread header, after
    // scrollIntoViewIfNeeded: that call only moves an element that is wholly outside the viewport, and a sticky bar is not
    // outside it. Centre it in every scroller instead (the person's own scroll puts it there), then let the frame settle.
    if (scroll) {
        await locator.evaluate((e) => e.scrollIntoView({ block: 'center', inline: 'nearest' }));
        await locator.page().evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    }
    const result = await locator.evaluate((e) => {
        const r = e.getBoundingClientRect(), bar = document.querySelector('#ov-appbar, .ov-appbar, .openvibe-appbar');
        const usable = bar ? bar.getBoundingClientRect().top : innerHeight;
        const then = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { top: r.top, bottom: r.bottom, h: r.height, w: r.width, limit: usable > 0 ? usable : innerHeight, hit: e === then || e.contains(then) };
    });
    assert.ok(result.top >= -1 && result.bottom <= result.limit + 1 && result.h >= height && result.w >= Math.min(height, 44) && result.hit,
        label + ' has an unobstructed target: ' + JSON.stringify(result));
}

(async () => {
    const t = await boot();
    let browser;
    try {
        const fay = t.network.addUser('fay');
        const owner = 'user:' + fay.subject;
        const s = t.ctx.s;
        const agent = (await personal.create(s, t.config, owner, { name: 'Fay helper', instructions: 'Help Fay.', mode: 'balanced', budget_per_run_usd: 0.01, daily_runs_max: 1, schedule: 'off', status: 'active' })).row;
        await spend.setAllowance(s, owner, agent.id, 1000);
        const ask = (kind, summary, payload, agentId = agent.id) => approvals.request(s, { owner, agentId, kind, summary, payload });
        await ask('device.location', 'Location ask', { why: 'where are you' });
        await ask('device.camera', 'Camera ask', { why: 'see the desk' });
        const tipPayload = { spend: 'tip', amount: 250, to: 'sam', to_label: 'Sam Streamer with a long channel name to wrap', reason: 'great stream' };
        const tip = await ask('money', 'Tip the streamer ask', tipPayload);
        const ordinary = await ask('codes.task', 'Ordinary coding ask', { task: 'Read the examples' });
        const make = async (state, index) => {
            const id = s.newId('tsk');
            await store.insertTask(s, { id, requester: owner, task: 'Fixture ' + index, mode: 'balanced', budget_task: 0.05, budget_day: 0.5, created_at: s.iso() });
            await store.updateTask(s, id, { state, ...(state === 'succeeded' ? { finished_at: s.iso(), result: { answer: 'Previously completed.' } } : {}) });
            return id;
        };
        const retained = await make('succeeded', 'retained');
        let cells = 0;
        const fixtures = [];
        for (let i = 1; i <= 25; i++) fixtures.push(await make('succeeded', i));
        const setCount = (n) => s.db.query("UPDATE tasks SET state = CASE WHEN id = ANY($1) THEN 'running' ELSE 'succeeded' END WHERE requester = $2 AND id <> $3", [fixtures.slice(0, n), owner, retained]);
        for (const width of [390, 1280]) for (const id of ['paper', 'vibe']) for (const path of ['/', '/chat', '/chat/' + retained]) {
            // Each navigation starts clean; do not accumulate Shared browser state across entry points.
            browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox', '--disable-gpu', '--renderer-process-limit=2'] });
            const theme = BUILTIN_THEMES.find((th) => th.id === id);
            const context = await browser.newContext({ viewport: { width, height: 844 }, colorScheme: theme.mode, isMobile: width < 700, hasTouch: width < 700, storageState: prefs(t.base, theme), serviceWorkers: 'block' });
            const [name, value] = t.signIn(fay).split('=');
            await context.addCookies([{ name, value, url: t.base }]);
            // No real browser request may reach a remote service. Only Shared's read-only
            // session-list endpoints need inert fixture data; actual forms and DB are Actor's.
            await context.route('**/*', async (route) => {
                const u = new URL(route.request().url());
                if (u.origin === t.base) return route.continue();
                if (u.protocol === 'https:' && u.hostname === 'openvibe.network' && ['GET', 'OPTIONS'].includes(route.request().method())) {
                    const headers = { 'access-control-allow-origin': t.base, 'access-control-allow-credentials': 'true',
                        'access-control-allow-headers': 'authorization,content-type', 'access-control-allow-methods': 'GET,OPTIONS' };
                    return route.fulfill({ json: { agents: [], runs: [], sessions: [], items: [], balances: {}, balance: 0, vibes: 0 }, headers });
                }
                return route.abort();
            });
            const page = await context.newPage();
            await page.clock.install();
            page.setDefaultTimeout(40000);   // a busy test machine takes more than 12 s for the first signed-in page (12-25: red on three of four runs)
            const errors = [];
            page.on('pageerror', (e) => errors.push(e.message));
            await setCount(2);
            const routeLabel = width + ' / ' + id + ' / ' + path;
            const mounted = !path.endsWith(retained);
            if (process.env.VERBOSE) process.stderr.write(routeLabel + '\n');
            await page.goto(t.base + path, { waitUntil: 'commit', timeout: 40000 });
            if (mounted) await page.locator('.ac-messenger.ac-session').waitFor();
            await page.waitForFunction(({ id, bg }) => document.documentElement.dataset.theme === id
                && getComputedStyle(document.documentElement).getPropertyValue('--bg-primary').trim() === bg,
            { id, bg: theme.variables['--bg-primary'] });
            const compose = page.locator(COMPOSE).first();
            await compose.waitFor();
            async function poll(part, action, arg) {
                const response = page.waitForResponse((res) => res.url() === t.base + '/chat/' + part && (res.ok() || res.status() === 401));
                await page.clock.fastForward(mounted ? 10100 : 5100);
                await (await response).finished();
                await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
                await page.waitForFunction(action, arg);
            }
            for (const count of PAGED) {
                const label = count + ' running / ' + routeLabel;
                if (count !== 2) {
                    await setCount(count);
                    await poll('now', (n) => document.querySelectorAll('.ct-now-item').length === Math.min(n, 20), count);
                }
                if (mounted) await hit(compose, label + ': first-paint composer', { scroll: false });
                await compose.focus();
                assert.equal(await compose.evaluate((el) => document.activeElement === el), true, label + ': composer takes focus');
                assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, label + ': no sideways overflow');
                const bound = await page.locator(PANEL).evaluate((el) => [el.clientHeight, innerHeight, el.scrollHeight]);
                assert.ok(bound[0] > 0 && bound[0] <= Math.min(280, bound[1] * 0.28) + 1 && bound[2] > bound[0], label + ': work and approvals have a bounded scroller');
                assert.equal(await page.locator('.ct-now-item').count(), Math.min(count, 20), label);
                if (count === 25) assert.equal(await page.locator('.ct-now-more').textContent(), '+5 more running');
                const row = page.locator('.ct-waiting-item').filter({ hasText: 'Ordinary coding ask' });
                const approve = row.getByRole('button', { name: 'Approve', exact: true });
                await row.locator('a').focus();
                await page.keyboard.press('Tab');
                assert.equal(await approve.evaluate((b) => document.activeElement === b), true, label + ': Tab reaches Approve');
                await hit(approve, label + ': focused Approve', { scroll: false, height: 44 });
                const location = page.locator('.ct-waiting-item').filter({ hasText: 'Location ask' });
                await location.locator('a').focus();
                await page.keyboard.press('Tab');
                const decline = location.getByRole('button', { name: 'Decline' });
                assert.equal(await decline.evaluate((b) => document.activeElement === b), true, label + ': Tab reaches the last approval control');
                await hit(decline, label + ': last approval after keyboard scrolling', { scroll: false, height: 44 });
                assert.equal(await page.locator(PANEL).evaluate((el) => el.scrollTop > 0), true, label + ': keyboard scrolled the panel');
                const pay = page.locator('.ct-waiting-item').filter({ hasText: 'Tip the streamer ask' });
                assert.match(await pay.textContent(), /250 Vibes to Sam Streamer.*1000 of 1000 Vibes left this week/s, label);
                await hit(pay.getByRole('button', { name: 'Pay', exact: true }), label + ': Pay', { height: 44 });
                await hit(compose, label + ': composer remains reachable');
                if (count === 25) {
                    // Real polling endpoint, real timer. Compare the control DOM node, not just its class.
                    await approve.focus();
                    await approve.evaluate((el) => { window.originalApproval = el; });
                    await poll('waiting', () => window.originalApproval === document.activeElement);
                    const late = await ask('codes.task', 'A new inert ask', { task: 'Read a different example' });
                    await poll('waiting', () => document.querySelector('[data-ct-queue]').textContent.includes('A new inert ask'));
                    assert.equal(await approve.evaluate((b) => document.activeElement === b), true, label + ': changed count keeps focus on the same request');
                    await hit(approve, label + ': retained approval after changed poll', { scroll: false, height: 44 });
                    await approvals.decide(t.ctx, owner, late.id, 'decline');
                    // Inert allowance failure, then recover, then withdraw only what the person has focused.
                    const payButton = pay.getByRole('button', { name: 'Pay', exact: true });
                    await payButton.focus();
                    const check = spend.check;
                    spend.check = async () => { throw Error('fixture unavailable'); };
                    try {
                        await poll('waiting', () => document.querySelector('[data-ct-queue]').textContent.includes('Allowance unavailable'));
                        assert.equal(await payButton.count(), 0, label + ': allowance unavailable never offers Pay');
                        assert.equal(await pay.locator('a').evaluate((a) => document.activeElement === a), true, label + ': focus falls back to the same request summary');
                        assert.equal(await pay.getByRole('button', { name: 'Decline' }).count(), 1);
                    } finally { spend.check = check; }
                    await poll('waiting', () => !!Array.from(document.querySelectorAll('[data-ct-queue] button')).find((b) => b.textContent === 'Pay'));
                    assert.equal(await payButton.count(), 1, label + ': verified allowance restores Pay');
                    // The session ends (or another account takes the browser): the next refresh must not leave this person's
                    // asks, with live Approve and Pay buttons, on screen.
                    await context.clearCookies();
                    await poll('waiting', () => document.querySelector('[data-ct-queue]').hidden === true);
                    assert.equal(await page.locator('[data-ct-queue] button').count(), 0, label + ': a 401 refresh removes every approval control');
                    assert.equal(await page.locator('[data-ct-queue]').textContent(), '', label + ': and the asks themselves');
                    // The same tick polls /chat/now as well (both strips are visible), so its 401 has landed or is about to.
                    await page.waitForFunction(() => document.querySelector('[data-ct-now]').hidden === true);
                    assert.equal(await page.locator('.ct-now-item').count(), 0, label + ': and the running rows');
                }
                assert.deepEqual(errors, [], label + ': no page errors');
                cells++;
            }
            await browser.close();
            browser = null;
        }
        // The owner's fragment handles every unavailable/invalid amount case and reveals nothing while signed out.
        const original = spend.check;
        const refusal = await t.get('/chat/waiting');
        assert.equal(refusal.status, 401);
        assert.equal(refusal.text, '');
        const only = async (approval, marker) => {
            const f = await t.get('/chat/waiting', { as: fay });
            assert.equal(f.status, 200);
            const row = f.text.match(new RegExp('<li[^>]*data-ct-panel-row="' + approval.id + '"[^>]*>.*?</li>', 's'))?.[0];
            assert.ok(row, approval.id + ': approval row is present');
            assert.match(row, marker);
            assert.doesNotMatch(row, /value="approve">Pay/);
            assert.match(row, /value="decline">Decline/);
        };
        await spend.setAllowance(s, owner, agent.id, 100);
        await only(tip, /Not enough allowance/);
        const missing = await ask('money', 'Tip without an agent', tipPayload, null);
        await only(missing, /Allowance unavailable/);
        const invalid = await ask('money', 'Tip without an amount', { ...tipPayload, amount: 0 });
        await only(invalid, /Tip details are unavailable/);
        assert.equal(spend.check, original);
        assert.equal(cells, 48);
        console.log('chat-waiting-chrome: ' + cells + ' mounted cells; composer, keyboard scroll, unchanged/changed poll focus and allowance gates');
    } finally {
        if (browser) await browser.close();
        await t.close();
    }
    done();
})().catch((e) => { require('fs').writeSync(2, 'chat-waiting-chrome FAILED: ' + (e.stack || e) + '\n'); process.exit(1); });
