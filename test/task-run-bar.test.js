'use strict';
/**
 * Plan 247: a running task's page has a run header on a phone (its state, what it has cost, Stop) that sticks under the
 * site bar while the person scrolls, and never covers the plan's steps: a step brought into view lands below it.
 *
 * Server checks always run: the header is on a running task's page with Stop for its person, and not on a finished
 * one. The browser checks (390 and 1280, dark and light, a real headless Chrome) are skipped without Chrome or with
 * OV_SKIP_BROWSER=1.
 */
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');
const { browserPart } = require('./helpers/chrome');
const store = require('../server/tasks/store');

const STEPS = ['Find the three cheapest flights', 'Check each airline\'s bag rules', 'Add the bag fees', 'Compare the totals',
    'Look for a cheaper day', 'Check the times fit', 'Pick the best one', 'Write the answer', 'Name the sources'];
const PLAN = STEPS.map((g, i) => `${i < 2 ? '\u2713' : i === 2 ? '\u2192' : '\u00b7'} ${i + 1}. ${g}`).join('\n');

const shots = process.env.ACTOR_SCREENSHOT_DIR;
if (shots) require('node:fs').mkdirSync(shots, { recursive: true });
const bar = (text) => (/<div class="run-bar"[\s\S]*?<\/div>/.exec(text) || [''])[0];

(async () => {
    const t = await boot();
    t.config.baseUrl = t.base;
    const u = t.network.addUser('runbar');
    const s = t.ctx.s;
    const at = s.iso();
    const requester = `user:${u.subject}`;
    const running = s.newId('tsk');
    await store.insertTask(s, { id: running, requester, task: 'Find me the cheapest flight to Lisbon in May with a bag.', mode: 'balanced', budget_task: 0.5, budget_day: 1, created_at: at });
    await store.updateTask(s, running, { state: 'running', cost_usd: 0.0123 });
    await store.appendEvent(s, running, { at, kind: 'state', state: 'running' });
    await store.appendEvent(s, running, { at, kind: 'output', step: 'plan', agent: 'openvibe-runtime', text: PLAN });
    for (let i = 0; i < 14; i++) {
        await store.appendEvent(s, running, { at, kind: 'output', step: 'tool_call', agent: 'openvibe-runtime', tool: 'search_web', input: `flights Lisbon May ${i}` });
        await store.appendEvent(s, running, { at, kind: 'output', step: 'tool_result', agent: 'openvibe-runtime', tool: 'search_web', text: `Result ${i}: a fare from $${100 + i} with one bag.` });
    }
    const finished = s.newId('tsk');
    await store.insertTask(s, { id: finished, requester, task: 'What is 2 + 2?', mode: 'balanced', budget_task: 0.5, budget_day: 1, created_at: at });
    await store.updateTask(s, finished, { state: 'cancelled', cost_usd: 0.001 });

    let failed = false;
    try {
        await check('a running task has the run header: its state, its cost of the budget and Stop', async () => {
            const page = await t.get(`/tasks/${running}?view=details`, { as: u });
            assert.equal(page.status, 200);
            const b = bar(page.text);
            assert.ok(b, 'the page has the run header');
            assert.match(b, /id="run-bar-state"[^>]*>Working</);
            assert.match(b, /id="run-bar-cost"[^>]*>\$0\.01 of \$0\.50</);
            assert.match(b, new RegExp(`<form method="post" action="/tasks/${running}/cancel"[^>]*><button[^>]*>Stop</button>`));
            assert.match(page.text, /<article class="task state-running has-run-bar"/);
        });
        await check('a finished task has no run header', async () => {
            const page = await t.get(`/tasks/${finished}?view=details`, { as: u });
            assert.equal(page.status, 200);
            assert.equal(bar(page.text), '');
            assert.doesNotMatch(page.text, /has-run-bar/);
        });

        let chromium = null, chrome = null;
        try { chromium = require('playwright-core').chromium; chrome = require('openvibe-shared/browser-harness').findChrome(); } catch { /* counted below */ }
        if (!browserPart('task-run-bar', Boolean(chromium && chrome) && process.env.OV_SKIP_BROWSER !== '1', chromium ? undefined : 'playwright-core unavailable')) return;
        const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
        try {
            for (const [width, scheme] of [[390, 'dark'], [390, 'light'], [1280, 'dark'], [1280, 'light']]) {
                await check(`${width} ${scheme}: the run header ${width < 700 ? 'sticks and never covers a plan step' : 'stays out of the way'}`, async () => {
                    const height = 844;
                    const context = await browser.newContext({ viewport: { width, height }, colorScheme: scheme, isMobile: width < 700, hasTouch: width < 700 });
                    try {
                        const [name, ...rest] = t.signIn(u).split('=');
                        await context.addCookies([{ name, value: rest.join('='), url: t.base }]);
                        const page = await context.newPage(), errors = [];
                        page.setDefaultTimeout(10000);
                        // The layout is measured on a page that holds still. A live event makes the session view under
                        // How it went follow its newest step (a smooth scroll of the whole page), and a stream that
                        // fails reloads the page: either one landing between a jump and its measure moved the step off
                        // (main at 67c438e3 on CI). The stream is answered open and quiet; the live path has its own
                        // check below.
                        await page.route(/\/api\/v1\/tasks\/[^/?]+\/events\?/, (route) => route.fulfill({
                            status: 200, headers: { 'content-type': 'text/event-stream' }, body: 'retry: 600000\n\n',
                        }));
                        page.on('pageerror', (e) => errors.push(e.message));
                        page.on('console', (m) => { if (m.type() === 'error' && /Content Security Policy|Refused to|Uncaught/i.test(m.text())) errors.push(m.text()); });
                        // The first load builds the page's assets (minified on first request), which can take longer than a step.
                        assert.equal((await page.goto(`${t.base}/tasks/${running}?view=details`, { waitUntil: 'load', timeout: 60000 })).status(), 200);
                        await page.waitForFunction(() => Boolean(window.OpenVibeThemeLoader));
                        await page.evaluate((sc) => window.OpenVibeThemeLoader.apply(sc === 'light' ? 'daylight' : 'vibe'), scheme);
                        const runBar = page.locator('#run-bar');
                        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, 'no sideways scroll');
                        if (width >= 700) {
                            assert.equal(await runBar.isVisible(), false, 'a wide screen uses the task head instead');
                            assert.deepEqual(errors, []);
                            return;
                        }
                        assert.equal(await runBar.isVisible(), true);
                        const stop = await page.locator('#run-bar .run-bar-stop button').boundingBox();
                        assert.ok(stop.height >= 44 && stop.width >= 44, `Stop is a 44 px target (${stop.width}x${stop.height})`);
                        const box = await runBar.boundingBox();
                        assert.ok(box.x >= 0 && box.x + box.width <= width + 1, 'the header fits the screen');
                        // Each plan step brought into view (as a jump or a focus would) lands below the header, and the
                        // header is still on screen, at the top. Down the page the site bar tucks away; back up it
                        // returns and the header moves under it: both ways are measured once they settle.
                        const n = await page.locator('#plan-steps > li').count();
                        assert.equal(n, STEPS.length);
                        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
                        await page.waitForTimeout(450);
                        const order = [...Array(n).keys()].reverse().concat([...Array(n).keys()]);
                        let navShown = 0;
                        for (const i of order) {
                            await page.evaluate((k) => document.querySelectorAll('#plan-steps > li')[k].scrollIntoView({ block: 'start', behavior: 'instant' }), i);
                            await page.waitForTimeout(450);
                            const r = await page.evaluate((k) => {
                                const li = document.querySelectorAll('#plan-steps > li')[k];
                                const b = document.getElementById('run-bar').getBoundingClientRect(), s = li.getBoundingClientRect();
                                const x = s.left + Math.min(40, s.width / 2), y = s.top + s.height / 2;
                                return { barTop: b.top, barBottom: b.bottom, stepTop: s.top, scrolled: window.scrollY, onTop: li.contains(document.elementFromPoint(x, y)), navHidden: document.documentElement.classList.contains('ov-nav-hidden') };
                            }, i);
                            if (!r.navHidden) navShown++;
                            assert.ok(r.scrolled > 0, `step ${i + 1}: the page scrolled`);
                            assert.ok(r.barTop >= 0 && r.barTop < 120, `step ${i + 1}: the header stays at the top (${r.barTop})`);
                            assert.ok(r.stepTop >= r.barBottom, `step ${i + 1} lands below the header (${r.stepTop} < ${r.barBottom}, site bar ${r.navHidden ? 'away' : 'shown'})`);
                            assert.ok(r.onTop, `step ${i + 1}: nothing covers it`);
                        }
                        assert.ok(navShown > 0, 'measured at least once with the site bar shown');
                        if (shots) await page.screenshot({ path: require('node:path').join(shots, `task-run-bar-${width}-${scheme}.png`) });
                        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, 'no sideways scroll after scrolling');
                        // Theme tokens: the header's surface follows the theme.
                        const bg = await runBar.evaluate((el) => getComputedStyle(el).backgroundColor);
                        const card = await page.evaluate(() => { const d = document.createElement('div'); d.style.background = 'var(--bg-card)'; document.body.appendChild(d); const c = getComputedStyle(d).backgroundColor; d.remove(); return c; });
                        assert.equal(bg, card, 'the header is the theme\'s card colour');
                        assert.deepEqual(errors, [], 'no page or CSP error');
                    } finally {
                        await context.close();
                    }
                });
            }

            const phone = async (fn) => {
                const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
                try {
                    const [name, ...rest] = t.signIn(u).split('=');
                    await context.addCookies([{ name, value: rest.join('='), url: t.base }]);
                    const page = await context.newPage();
                    page.setDefaultTimeout(10000);
                    await fn(page);
                } finally {
                    await context.close();
                }
            };
            await check('Motion Off: the header moves with the site bar at once, it does not slide', () => phone(async (page) => {
                assert.equal((await page.goto(`${t.base}/tasks/${running}?view=details`, { waitUntil: 'load', timeout: 60000 })).status(), 200);
                // In one go (no frame between, so the site bar's own scroll handler cannot run): stuck under the site bar,
                // then the bar tucks away. Without a transition the header is at the top on the very next layout.
                const r = await page.evaluate(() => {
                    const de = document.documentElement;
                    de.setAttribute('data-ov-motion', 'off');
                    window.scrollTo(0, 1200);
                    de.classList.remove('ov-nav-hidden');
                    const bar = document.getElementById('run-bar');
                    const shown = bar.getBoundingClientRect().top;
                    de.classList.add('ov-nav-hidden');
                    return { shown, hidden: bar.getBoundingClientRect().top, navH: parseFloat(getComputedStyle(de).getPropertyValue('--ovnav-real-h')) || 52 };
                });
                assert.equal(Math.round(r.shown), Math.round(r.navH), 'stuck under the site bar first');
                assert.equal(r.hidden, 0, `with Motion Off the header is at the top at once (${r.hidden})`);
            }));
            await check('a cost answer that comes back late never replaces a newer one', () => phone(async (page) => {
                // Two state changes ask for the cost; the first answer is held until the second has been shown.
                await page.addInitScript(() => {
                    const json = Response.prototype.json;
                    window.__costAnswers = 0;
                    Response.prototype.json = function () {
                        const out = json.call(this);
                        if (/\/api\/v1\/tasks\/[^/?]+$/.test(this.url)) out.then(() => setTimeout(() => { window.__costAnswers++; }, 0));
                        return out;
                    };
                });
                let release, sent = false, asked = 0;
                const held = new Promise((r) => { release = r; });
                await page.route(/\/api\/v1\/tasks\/[^/?]+$/, async (route) => {
                    const k = ++asked;
                    if (k === 1) { await held; return route.fulfill({ json: { id: running, state: 'running', cost: { usd: 0.02 } } }); }
                    await route.fulfill({ json: { id: running, state: 'verifying', cost: { usd: 0.05 } } });
                    return undefined;
                });
                await page.route(/\/events\?after=/, (route) => (sent ? route.fulfill({ status: 204, body: '' }) : (sent = true, route.fulfill({
                    status: 200, headers: { 'content-type': 'text/event-stream' },
                    body: 'retry: 600000\n\nevent: state\ndata: {"state":"running"}\n\nevent: state\ndata: {"state":"verifying"}\n\n',
                }))));
                assert.equal((await page.goto(`${t.base}/tasks/${running}?view=details`, { waitUntil: 'load', timeout: 60000 })).status(), 200);
                await page.waitForFunction(() => window.__costAnswers >= 1);
                assert.match(await page.textContent('#run-bar-cost'), /^\$0\.05 of \$0\.50/);
                release();
                await page.waitForFunction(() => window.__costAnswers >= 2);
                assert.equal(asked, 2);
                assert.match(await page.textContent('#run-bar-cost'), /^\$0\.05 of \$0\.50/, 'the late, older answer is dropped');
                assert.match(await page.textContent('#task-cost'), /^\$0\.05 of \$0\.50/);
                assert.match(await page.textContent('#run-bar-state'), /Checking the answer/);
            }));
        } finally {
            await browser.close();
        }
    } catch (e) {
        failed = true;
        process.stderr.write(`${e.stack || e}\n`);
    } finally {
        await t.close();
    }
    if (failed) process.exit(1);
})().then(() => done());
