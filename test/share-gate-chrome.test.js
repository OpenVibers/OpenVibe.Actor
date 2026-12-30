'use strict';
/**
 * The "not on the list" gate in a real headless Chrome (openvibe-shared 4.123.0's [data-ov-share-gate]): the run's
 * page carries markup only, ov-share.js draws the gate when it loads, signed out it offers Sign in, and a signed-in
 * person who is not on the list is offered Ask for access — with no console error and no CSP refusal.
 *
 * Skipped (exit 0) without Chrome, or with OV_SKIP_BROWSER=1; OV_REQUIRE_BROWSER=1 makes a missing Chrome an error.
 * The page is served by this repo's own app on a temporary database, so the CSP headers the browser sees are Actor's.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const chrome = require('./helpers/chrome');

chrome.needChrome('share-gate-chrome');

const REFUSED = /Content Security Policy|Refused to (?:load|execute|apply)|Uncaught SyntaxError/i;
const SAME = { 'sec-fetch-site': 'same-origin' };

(async () => {
    const t = await boot();
    const kim = t.network.addUser('kim');
    const cy = t.network.addUser('cy');
    t.config.loop.selfReflections = 0;
    const cookieOf = (user) => chrome.cookie(t.signIn(user));

    let browser;
    const errors = [];
    const watch = (page) => errors.push(page);
    const settled = async (page) => {
        await page.waitFor('#share-gate .ov-share-gate', { timeout: 8000 });
        return (await page.text('#share-gate')).replace(/\s+/g, ' ').trim();
    };

    try {
        let taskId;
        await check('a run shared with Specific people, with nobody on the list yet', async () => {
            t.providers.state.script = [{ content: 'Hetzner CX22 at €4.51 a month.' }];
            const made = await t.get('/chat', { as: kim, form: { task: 'What is the cheapest Hetzner VPS?' }, headers: SAME });
            assert.strictEqual(made.status, 303, made.text);
            taskId = /^\/chat\/(tsk_[0-9A-Z]{26})/.exec(made.headers.get('location'))[1];
            await t.waitFor(taskId, ['succeeded']);
            await t.ctx.sharing.shares.setAudience(
                { subject: { type: 'user', id: kim.subject } },
                { service: 'actor', kind: 'run', id: taskId }, 'people',
            );
        });

        await check('headless Chrome: the gate draws itself, signed out, with Sign in', async () => {
            browser = await chrome.launch();
            const page = await chrome.tab(browser, { base: t.base });
            watch(page);
            assert.strictEqual(await page.open(`/chat/${taskId}`, { maxMs: 15000 }), 404, 'the gate answers 404, never the run');
            const text = await settled(page);
            assert.ok(/Sign in/.test(text), `signed out the gate offers Sign in, got: ${text}`);
            const href = await page.attr('#share-gate .ov-share-gate a', 'href');
            assert.match(href, /^\/auth\/login\?next=/);
            await page.close();
        });

        await check('headless Chrome: signed in as somebody not on the list, Ask for access', async () => {
            const page = await chrome.tab(browser, { base: t.base, cookies: [cookieOf(cy)] });
            watch(page);
            await page.open(`/chat/${taskId}`, { maxMs: 15000 });
            const text = await settled(page);
            assert.ok(/Ask for access/.test(text), `a stranger is offered Ask for access, got: ${text}`);
            assert.ok(/@cy/.test(text), 'the gate names the account it is signed in as');
            await page.close();
        });

        await check('headless Chrome: no console error and no CSP refusal on the gate page', async () => {
            const refused = errors.flatMap((page) => page.state.errors.map((e) => e.text)).filter((e) => REFUSED.test(e));
            assert.deepStrictEqual(refused, [], `the gate page was refused: ${refused.join(' | ')}`);
        });
    } finally {
        if (browser) await browser.close().catch(() => {});
        await t.close();
        done();
    }
})();
