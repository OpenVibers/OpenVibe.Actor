'use strict';
/**
 * Plan 247: the chat's Now strip (/chat/:id, where an owner lands) says what each running task has cost of its budget,
 * beside its state and Stop, and a run card's step brought into view lands below the strip, not under it.
 *
 * Server checks always run: the cost is in the strip and in its refresh (GET /chat/now), a row never metered reads $0,
 * and a person sees no one else's. The browser checks (390 and 1280, dark and light, a real headless Chrome) are
 * skipped without Chrome or with OV_SKIP_BROWSER=1; at 390 they also play a refresh that comes back late.
 */
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');
const { browserPart } = require('./helpers/chrome');
const store = require('../server/tasks/store');

const strip = (text) => (/<section class="ct-now"[\s\S]*?<\/section>/.exec(text) || [''])[0];
const costs = (text) => [...strip(text).matchAll(/<span class="ct-now-cost">([^<]*)<span class="ct-now-of">([^<]*)<\/span><\/span>/g)].map((m) => m[1] + m[2]);

(async () => {
    const t = await boot();
    t.config.baseUrl = t.base;
    const u = t.network.addUser('nowcost');
    const other = t.network.addUser('nowcost-other');
    const s = t.ctx.s;
    const at = s.iso();
    const task = async (who, text, patch) => {
        const id = s.newId('tsk');
        await store.insertTask(s, { id, requester: `user:${who.subject}`, task: text, mode: 'balanced', budget_task: 0.5, budget_day: 1, created_at: at });
        await store.updateTask(s, id, { state: 'running', ...patch });
        await store.appendEvent(s, id, { at, kind: 'state', state: 'running' });
        return id;
    };
    const running = await task(u, 'Find me the cheapest flight to Lisbon in May with a bag.', { cost_usd: 0.0042 });
    for (let i = 0; i < 6; i++) {
        await store.appendEvent(s, running, { at, kind: 'output', step: 'tool_call', agent: 'openvibe-runtime', tool: 'search_web', input: `flights Lisbon May ${i}` });
        await store.appendEvent(s, running, { at, kind: 'output', step: 'tool_result', agent: 'openvibe-runtime', tool: 'search_web', text: `Result ${i}: a fare from $${100 + i} with one bag.` });
    }

    try {
        await check('the strip says what the run has cost of its budget, beside its state and Stop', async () => {
            const page = await t.get(`/chat/${running}`, { as: u });
            assert.equal(page.status, 200);
            assert.deepEqual(costs(page.text), ['$0.0042 of $0.50']);
            assert.match(strip(page.text), /<span class="ct-now-cost">[\s\S]*<span class="ct-now-state">Working…<\/span>[\s\S]*>Stop<\/button>/);
            const now = await t.get('/chat/now', { as: u });
            assert.equal(now.status, 200);
            assert.deepEqual(costs(now.text), ['$0.0042 of $0.50'], 'the refresh says the same');
        });
        await check('a run not metered yet reads $0, and nobody sees another person\'s cost', async () => {
            const fresh = await task(other, 'Summarise the news.', {});
            assert.equal((await store.getTask(s, fresh)).cost_usd, null);
            assert.deepEqual(costs((await t.get('/chat/now', { as: other })).text), ['$0 of $0.50']);
            assert.deepEqual(costs((await t.get('/chat/now', { as: u })).text), ['$0.0042 of $0.50'], 'only the person\'s own runs');
            await store.updateTask(s, fresh, { state: 'cancelled' });
            assert.deepEqual(costs((await t.get('/chat/now', { as: other })).text), [], 'a stopped run leaves the strip');
        });

        let chromium = null, chrome = null;
        try { chromium = require('playwright-core').chromium; chrome = require('openvibe-shared/browser-harness').findChrome(); } catch { /* counted below */ }
        if (!browserPart('chat-now-cost', Boolean(chromium && chrome) && process.env.OV_SKIP_BROWSER !== '1', chromium ? undefined : 'playwright-core unavailable')) return done();
        const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
        try {
            for (const [width, scheme] of [[390, 'dark'], [390, 'light'], [1280, 'dark'], [1280, 'light']]) {
                await check(`${width} ${scheme}: the cost fits the strip's one line${width < 700 ? ', and the run card\'s steps land below the strip' : ''}`, async () => {
                    const phone = width < 700;
                    const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, colorScheme: scheme, isMobile: phone, hasTouch: phone });
                    try {
                        const [name, ...rest] = t.signIn(u).split('=');
                        await context.addCookies([{ name, value: rest.join('='), url: t.base }]);
                        const page = await context.newPage(), errors = [];
                        page.setDefaultTimeout(10000);
                        page.on('pageerror', (e) => errors.push(e.message));
                        page.on('console', (m) => { if (m.type() === 'error' && /Content Security Policy|Refused to|Uncaught/i.test(m.text())) errors.push(m.text()); });
                        // A late refresh (plan 247, "late or twice"): the first GET /chat/now is held until the second has
                        // been painted, then answers with an older cost. It must not replace the newer one.
                        let calls = 0, release = null;
                        const held = new Promise((r) => { release = r; });
                        // Paused, not flowing: the strip's 5 s refresh comes only when the test moves the clock, so a
                        // slow first load (assets built, other browsers beside it in CI) cannot repaint it mid-measure.
                        const t0 = Date.now();
                        await page.clock.install({ time: t0 });
                        await page.clock.pauseAt(t0 + 1);
                        await page.route('**/chat/now', async (route) => {
                            const n = ++calls;
                            const res = await route.fetch();
                            const body = await res.text();
                            if (n === 1) { await held; return route.fulfill({ response: res, body: body.replace('$0.0042', '$0.0011') }); }
                            return route.fulfill({ response: res, body: body.replace('$0.0042', '$0.0099') });
                        });
                        // The first load builds the page's assets, which can take longer than a step.
                        assert.equal((await page.goto(`${t.base}/chat/${running}`, { waitUntil: 'load', timeout: 60000 })).status(), 200);
                        // The page's timers run on a clock the test moves, so the test waits on its own (real) time.
                        const until = async (fn, what) => {
                            for (let i = 0; i < 200; i++) { if (await fn()) return; await new Promise((r) => setTimeout(r, 50)); }
                            throw new Error(`timed out: ${what} (${calls} refreshes asked)`);
                        };
                        await until(() => page.evaluate(() => Boolean(window.OpenVibeThemeLoader)), 'the theme loader');
                        await page.evaluate((sc) => window.OpenVibeThemeLoader.apply(sc === 'light' ? 'daylight' : 'vibe'), scheme);
                        const item = page.locator('.ct-now-item');
                        assert.equal(await item.count(), 1);
                        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, 'no sideways scroll');
                        const box = await item.boundingBox();
                        assert.ok(box.x >= 0 && box.x + box.width <= width + 1, 'the strip fits the screen');
                        assert.ok(box.height <= 56, `one line (${box.height} px)`);
                        const cost = page.locator('.ct-now-cost');
                        assert.equal(await cost.isVisible(), true);
                        assert.equal((await cost.innerText()).trim(), phone ? '$0.0042' : '$0.0042 of $0.50', phone ? 'a phone keeps the spent part' : 'the cost of the budget');
                        const c = await cost.boundingBox(), st = await page.locator('.ct-now-state').boundingBox(), task = await page.locator('.ct-now-task').boundingBox();
                        assert.ok(c.x >= task.x + task.width - 1 && c.x + c.width <= st.x + 1, 'the cost sits between the title and the state, overlapping neither');
                        assert.ok(task.width >= 60, `the title keeps room (${task.width} px)`);
                        const stop = await page.locator('.ct-now-stop button').boundingBox();
                        assert.ok(stop.height >= 44 && stop.width >= 44, `Stop is a 44 px target (${stop.width}x${stop.height})`);
                        const colour = await page.evaluate(() => { const st = getComputedStyle(document.querySelector('.ct-now-cost')); return [st.color, getComputedStyle(document.querySelector('.ct-now-item')).backgroundColor]; });
                        assert.notEqual(colour[0], colour[1], 'the cost can be read on the strip');

                        if (phone) {
                            // Each step of the run card brought into view (as a jump, a focus or the thread following the
                            // work would) lands below the strip, and the strip is still on screen.
                            await page.evaluate(() => { document.querySelector('.ovt-thread, .ovt-main').style.paddingBottom = '1600px'; });
                            const n = await page.locator('.ct-run-steps > li').count();
                            assert.ok(n >= 3, `the card shows its steps (${n})`);
                            for (const k of [...Array(n).keys()].reverse().concat([...Array(n).keys()])) {
                                const r = await page.evaluate((i) => {
                                    const li = document.querySelectorAll('.ct-run-steps > li')[i];
                                    li.scrollIntoView({ block: 'start', behavior: 'instant' });
                                    const now = document.querySelector('[data-ct-now]').getBoundingClientRect();
                                    return { step: li.getBoundingClientRect().top, now: now.bottom, nowTop: now.top, y: window.scrollY };
                                }, k);
                                assert.ok(r.nowTop >= 0 && r.now > r.nowTop, `step ${k + 1}: the strip is on screen (${JSON.stringify(r)})`);
                                assert.ok(r.step >= r.now, `step ${k + 1} lands below the strip (${JSON.stringify(r)})`);
                            }
                            await page.evaluate(() => window.scrollTo(0, 0));

                            // Two refreshes: the first is held, the second paints the newer cost, then the first answers.
                            await page.clock.runFor(5100);
                            await until(() => calls >= 1, 'the first refresh');
                            await page.clock.runFor(5100);
                            await until(async () => (await cost.innerText()).trim() === '$0.0099', 'the newer cost');
                            release();
                            await page.waitForTimeout(400);
                            assert.ok(calls >= 2, `two refreshes were asked (${calls})`);
                            assert.equal((await cost.innerText()).trim(), '$0.0099', 'the older answer that came late is dropped');
                        } else {
                            release();
                        }
                        assert.deepEqual(errors, []);
                        await page.unrouteAll({ behavior: 'ignoreErrors' });
                    } finally {
                        await context.close();
                    }
                });
            }
        } finally {
            await browser.close();
        }
    } catch (e) {
        process.stderr.write(((e && e.stack) || String(e)) + '\n');
        process.exit(1);
    }
    done();
})();
