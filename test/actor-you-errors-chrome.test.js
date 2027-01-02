'use strict';
/**
 * Plan 55: on /you an error stands by what failed, not in the one notice at the top of the page (far from the docked
 * composer and the sheets). In a real headless Chrome at 390 and 1280, dark and light: a failed message shows in the
 * composer's own note line, a failed Pause under the status bar, a failed goal inside its sheet; the top notice stays
 * empty, nothing scrolls sideways, and the next action clears the error. The failures are the API's own problem+json
 * answers, stood in by the browser, so no state on the server changes.
 *
 * Skipped (exit 0) without Chrome, or with OV_SKIP_BROWSER=1; an error under OV_REQUIRE_BROWSER=1.
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const { boot, done } = require('./helpers/boot');
const { browserPart } = require('./helpers/chrome');
const shots = process.env.ACTOR_SCREENSHOT_DIR;
if (shots) require('node:fs').mkdirSync(shots, { recursive: true });

let chromium = null, chrome = null;
try { chromium = require('playwright-core').chromium; chrome = require('openvibe-shared/browser-harness').findChrome(); } catch { /* counted below */ }
if (!browserPart('actor-you-errors-chrome', Boolean(chromium && chrome) && process.env.OV_SKIP_BROWSER !== '1', chromium ? undefined : 'playwright-core unavailable')) process.exit(0);

const problem = (status, detail) => ({ status, contentType: 'application/problem+json', body: JSON.stringify({ type: 'about:blank', title: 'Not done', status, detail }) });
const inView = (box, vw, vh) => box && box.x >= 0 && box.y >= 0 && box.x + box.width <= vw + 1 && box.y + box.height <= vh + 1;

(async () => {
    const t = await boot();
    t.config.baseUrl = t.base;
    const user = t.network.addUser('ines');
    let browser;
    try {
        const a = await t.ctx.day.ensure('user:' + user.subject);
        await t.ctx.day.saveGoal(a.owner, { text: 'Brief me on new design tools', lane: 'brief_me' });
        await t.ctx.s.db.query("UPDATE actors SET enabled=true,status='working' WHERE id=$1", [a.id]);
        browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
        for (const [width, scheme] of [[390, 'dark'], [390, 'light'], [1280, 'dark'], [1280, 'light']]) {
            const height = 860;
            const context = await browser.newContext({ viewport: { width, height }, colorScheme: scheme, isMobile: width < 700, hasTouch: width < 700 });
            const [name, ...rest] = t.signIn(user).split('=');
            await context.addCookies([{ name, value: rest.join('='), url: t.base }]);
            // How many of the page's own refreshes (/you?fragment=1) are on their way, until the page has read each one: at
            // 0 no refresh is left to redraw the page, so a step can start on a page that stays as it is.
            await context.addInitScript(() => {
                const send = window.fetch;
                window.ayRefreshing = 0;
                window.fetch = function (url) {
                    const sent = send.apply(this, arguments);
                    if (String(url) !== '/you?fragment=1') return sent;
                    window.ayRefreshing += 1;
                    const settle = () => { window.ayRefreshing -= 1; };
                    return sent.then(r => {
                        if (!r.ok) { settle(); return r; }
                        const text = r.text.bind(r);
                        r.text = () => text().finally(settle);
                        return r;
                    }, err => { settle(); throw err; });
                };
            });
            const page = await context.newPage(), errors = [];
            page.setDefaultTimeout(10000);
            // A fresh server minifies each shared file on its first request (openvibe-shared/serve, once per release),
            // so the first /you here loads in 5 to 13 s and failed main at 10 s; every load after it takes about 1 s.
            page.setDefaultNavigationTimeout(30000);
            page.on('pageerror', e => errors.push(e.message));
            page.on('console', m => { if (m.type() === 'error' && /Content Security Policy|Refused to|Uncaught/i.test(m.text())) errors.push(m.text()); });
            assert.equal((await page.goto(t.base + '/you', { waitUntil: 'load' })).status(), 200);
            await page.waitForFunction(() => Boolean(window.OpenVibeThemeLoader));
            await page.evaluate(s => window.OpenVibeThemeLoader.apply(s === 'light' ? 'daylight' : 'vibe'), scheme);
            const where = width + ' ' + scheme + ': ';
            const notice = () => page.locator('#ay-notice').textContent();
            const noSideways = async (what) => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, where + 'no sideways scroll ' + what);

            // 1. The docked composer: the error is in its own note line, on screen, and the words stay in the box.
            const said = 'Only roles in Lisbon, please.';
            await page.route('**/api/v1/me/actor/tell', r => r.fulfill(problem(429, 'You have told it a lot today. Try again in a minute.')));
            const box = page.locator('.ay-dock textarea').first();
            await box.fill(said);
            await page.locator('.ay-dock [data-ovt-send], .ay-dock button[type=submit]').first().click();
            const note = page.locator('.ay-dock [data-ovt-note]');
            await page.waitForFunction(() => /told it a lot today/.test(document.querySelector('.ay-dock [data-ovt-note]')?.textContent || ''));
            assert.equal(await note.getAttribute('data-tone'), 'error', where + 'the composer note has the error tone');
            assert.ok(inView(await note.boundingBox(), width, height), where + 'the composer error is on screen');
            assert.equal(await box.inputValue(), said, where + 'what was written is kept');
            assert.equal(await notice(), '', where + 'the top notice stays empty');
            if (shots) await page.screenshot({ path: path.join(shots, 'you-error-composer-' + width + '-' + scheme + '.png') });
            await page.unroute('**/api/v1/me/actor/tell');

            // 2. Pause in the status bar: the error hangs under the bar, on screen, even scrolled down.
            await page.evaluate(() => window.scrollTo(0, 0));
            await page.route('**/api/v1/me/actor/pause', r => r.fulfill(problem(503, 'Your Actor could not pause just now. Try again.')));
            await page.locator('.ay-bar [data-action="pause"]').click();
            const barMsg = page.locator('.ay-bar .ay-msg[role=alert][data-tone=error]');
            await barMsg.waitFor();
            assert.match(await barMsg.textContent(), /could not pause/);
            assert.ok(inView(await barMsg.boundingBox(), width, height), where + 'the bar error is on screen');
            const barBox = await page.locator('.ay-bar').boundingBox(), msgBox = await barMsg.boundingBox();
            assert.ok(msgBox.y >= barBox.y + barBox.height - 1 && msgBox.y - (barBox.y + barBox.height) < 24, where + 'the error sits right under the bar');
            assert.equal(await notice(), '', where + 'the top notice stays empty');
            await noSideways('with the bar error');
            if (shots) await page.screenshot({ path: path.join(shots, 'you-error-bar-' + width + '-' + scheme + '.png') });
            await page.unroute('**/api/v1/me/actor/pause');

            // 3. A goal that cannot be saved: the error is inside its sheet, which stays open.
            await page.route('**/api/v1/me/actor/goals', r => r.request().method() === 'POST' ? r.fulfill(problem(400, 'A goal needs at least one day.')) : r.continue());
            await page.locator('[data-ovk-sheet="#ay-lanes"]').first().click();
            await page.waitForSelector('#ay-lanes[open]');
            await page.locator('#ay-lanes [data-lane="watch_deals"]').click();
            await page.waitForSelector('#ay-goal-editor[open]');
            await page.locator('#ay-goal-form [name=text]').fill('Watch the price of a desk lamp');
            await page.locator('#ay-goal-form .ovk-btn--primary').click();
            const sheetMsg = page.locator('#ay-goal-form .ay-msg[role=alert]');
            await sheetMsg.waitFor();
            assert.match(await sheetMsg.textContent(), /at least one day/);
            assert.equal(await page.locator('#ay-goal-editor').evaluate(d => d.open), true, where + 'the sheet stays open');
            const seen = await sheetMsg.evaluate(m => {
                const r = m.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
                return m.contains(document.elementFromPoint(x, y)) && y < innerHeight;
            });
            assert.ok(seen, where + 'the sheet error is scrolled into sight, not under the sheet\'s fold');
            assert.equal(await page.locator('.ay-msg').count(), 1, where + 'one error at a time: the bar error went');
            assert.equal(await notice(), '', where + 'the top notice stays empty');
            await noSideways('with the sheet error');
            if (shots) await page.screenshot({ path: path.join(shots, 'you-error-sheet-' + width + '-' + scheme + '.png') });

            // 4. The next action clears it: saved, the sheet closes and no error is left anywhere.
            await page.unroute('**/api/v1/me/actor/goals');
            await page.locator('#ay-goal-form .ovk-btn--primary').click();
            await page.waitForFunction(() => !document.getElementById('ay-goal-editor').open);
            await page.waitForFunction(() => window.ayRefreshing === 0);
            assert.equal(await page.locator('.ay-msg').count(), 0, where + 'the error is gone once the goal saves');
            const added = (await t.ctx.day.goals(a.owner)).find(g => g.text === 'Watch the price of a desk lamp');
            assert.ok(added, where + 'the goal was saved');
            await t.ctx.day.removeGoal(a.owner, added.id);

            // 5. An answer that was taken, with a note on the Actor's screen (AW-02), while the page is still refreshing
            // by itself (its 15 s poll, or after a change), and that refresh then fails: the note and the failed refresh are
            // both said, by the Ask that was answered, not in the top notice. The refresh is held open first, so nothing
            // redraws the Ask before it is answered (a refresh still on its way from the goal above did, and the click
            // found no Ask).
            const fragment = u => u.pathname === '/you' && u.searchParams.get('fragment') === '1';
            let reached;
            const refreshing = new Promise(resolve => { reached = resolve; });
            await page.route(fragment, r => (reached ? (reached(r), reached = null) : r.abort()));
            // A refresh of the page's own, as its poll does: here the one a saved Share sheet asks for as it closes.
            await page.evaluate(() => {
                document.dispatchEvent(new Event('ov-share:change'));
                const sheet = document.createElement('dialog');
                sheet.className = 'ov-share';
                document.body.append(sheet);
                sheet.dispatchEvent(new Event('close'));
                sheet.remove();
            });
            const held = await refreshing;
            const shut = 'The Actor’s screen had already closed, so the sign-in was not kept.';
            await page.route('**/api/v1/me/actor/asks/ask_test/answer', r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ answered: { screen: 'closed', note: shut } }) }));
            await page.evaluate(() => {
                // Marks the answer as read by the page: the page's next step, in the same turn, asks for a refresh.
                const send = window.fetch;
                window.fetch = function (url) {
                    const sent = send.apply(this, arguments);
                    if (!/\/asks\/ask_test\/answer$/.test(String(url))) return sent;
                    return sent.then(r => { const read = r.json.bind(r); r.json = () => read().then(v => { window.ayAnswerRead = true; return v; }); return r; });
                };
                const card = document.createElement('section');
                card.id = 'ay-asks';
                card.innerHTML = '<article class="ay-ask"><h3>Sign in to the shop</h3><div class="ay-actions"><button class="ovk-btn" data-answer="ask_test" data-text="Done">Done</button></div></article>';
                document.getElementById('ay-asks').replaceWith(card);
                card.querySelector('[data-answer="ask_test"]').click();
            });
            await page.waitForFunction(() => window.ayAnswerRead === true);
            assert.equal(await notice(), '', where + 'an answer made while the page refreshes waits for that refresh before saying all is well');
            await held.abort();
            const askMsg = page.locator('#ay-asks .ay-ask .ay-msg[role=alert][data-tone=error]');
            await askMsg.waitFor();
            const askText = await askMsg.textContent();
            assert.ok(askText.includes(shut), where + 'the screen note is kept when the page cannot refresh');
            assert.match(askText, /Your answer was sent, but this page could not be updated/, where + 'the failed refresh is said');
            assert.equal(await page.locator('.ay-msg').count(), 1, where + 'one error at a time, by the Ask');
            assert.equal(await notice(), '', where + 'the top notice stays empty');
            await noSideways('with the ask error');
            await page.unroute(fragment);
            await page.unroute('**/api/v1/me/actor/asks/ask_test/answer');
            assert.deepEqual(errors, [], where + 'no page or CSP error');
            await context.close();
        }
        process.stdout.write('actor-you-errors-chrome: composer, status bar, goal sheet and answered Ask errors stand by what failed at 390/1280, dark and light\n');
    } finally {
        if (browser) await browser.close();
        await t.close();
    }
})().then(() => done()).catch(e => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
