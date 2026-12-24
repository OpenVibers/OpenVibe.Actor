'use strict';
/**
 * Plan 55, the queue on /you in a real headless Chrome: what the page shows after Remove and after a run reads a message.
 *
 * 1. Two quick Removes: the page's refresh after the first is still on its way (its fragment was drawn by the server
 *    before the second removal) when the second is pressed. The late fragment must not draw the second message back.
 * 2. Every message was unread when the page loaded, so "You told it" was hidden. Once a run reads one, the next refresh
 *    shows it there; it must not vanish from the queue into a hidden section.
 *
 * Skipped (exit 0) without Chrome, or with OV_SKIP_BROWSER=1.
 */
const assert = require('node:assert/strict');
const { boot, done } = require('./helpers/boot');

let chromium = null, chrome = null;
try { chromium = require('playwright-core').chromium; chrome = require('openvibe-shared/browser-harness').findChrome(); } catch { /* skipped below */ }
if (!chromium || !chrome || process.env.OV_SKIP_BROWSER === '1') {
    process.stdout.write('actor-you-queue-chrome: skipped (no Chrome; set CHROME_BIN)\n');
    process.exit(0);
}

(async () => {
    const t = await boot();
    t.config.baseUrl = t.base;
    const user = t.network.addUser('queue');
    const owner = 'user:' + user.subject;
    let browser;
    try {
        await t.ctx.day.ensure(owner);
        const told = [];
        for (const text of ['Alpha: check the inbox', 'Bravo: skip the newsletters', 'Charlie: reply to Sam']) told.push(await t.ctx.day.tell(owner, text));
        browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
        const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        const [name, ...rest] = t.signIn(user).split('=');
        await context.addCookies([{ name, value: rest.join('='), url: t.base }]);
        const page = await context.newPage(), errors = [];
        page.setDefaultTimeout(10000);
        // A fresh server minifies each shared file on its first request, so the first /you loads in 5 to 13 s.
        page.setDefaultNavigationTimeout(30000);
        page.on('pageerror', e => errors.push(e.message));
        assert.equal((await page.goto(t.base + '/you', { waitUntil: 'load' })).status(), 200);
        const queued = () => page.evaluate(() => [...document.querySelectorAll('#ay-queue li')].map(li => li.dataset.message));
        assert.deepEqual(await queued(), told.map(m => m.id));
        assert.equal(await page.locator('#ay-tell').isHidden(), true, 'nothing read yet: "You told it" is hidden');

        // 1. The refresh after the first Remove: the server draws it at once (the second message still waiting), and it
        //    reaches the page only after the second Remove has answered.
        let release, drawn;
        const gate = new Promise(r => { release = r; }), fetched = new Promise(r => { drawn = r; });
        let held = false;
        await page.route('**/you?fragment=1', async route => {
            if (held) return route.continue();
            held = true;
            const response = await route.fetch();
            drawn();
            await gate;
            await route.fulfill({ response });
        });
        await page.locator('[data-unqueue="' + told[0].id + '"]').click();
        await fetched;
        await page.evaluate(() => { document.getElementById('ay-now').dataset.before = '1'; });
        const second = page.waitForResponse(r => r.url().endsWith('/api/v1/me/actor/messages/' + told[1].id) && r.request().method() === 'DELETE');
        await page.locator('[data-unqueue="' + told[1].id + '"]').click();
        assert.equal((await second).status(), 200, 'the second Remove is done on the server');
        release();
        // The Now card is drawn again (the late fragment, or a fresh one in its place).
        await page.waitForFunction(() => !document.getElementById('ay-now').dataset.before);
        assert.deepEqual(await queued(), [told[2].id], 'a refresh drawn before the second removal does not bring it back');
        await page.unroute('**/you?fragment=1');

        // 2. A run reads the last waiting message; the person tells it something new (the composer refreshes the page).
        const task = 'tsk_' + Date.now().toString(36);
        await t.ctx.s.db.query(`INSERT INTO tasks (id, requester, task, mode, budget_task, budget_day, state, created_at)
            VALUES ($1, $2, 'Work on the goal', 'balanced', 0.001, 1, 'running', $3)`, [task, owner, new Date().toISOString()]);
        await t.ctx.s.db.query('UPDATE actor_day_messages SET task_id=$2 WHERE id=$1', [told[2].id, task]);
        await page.evaluate(() => { document.getElementById('ay-now').dataset.before = '1'; });
        await page.locator('.ay-dock textarea').first().fill('Delta: and the calendar');
        await page.locator('.ay-dock [data-ovt-send], .ay-dock button[type=submit]').first().click();
        await page.waitForFunction(() => !document.getElementById('ay-now').dataset.before && document.querySelectorAll('#ay-queue li').length === 1);
        assert.equal(await page.locator('#ay-queue li p').first().textContent(), 'Delta: and the calendar', 'the new message waits');
        assert.equal(await page.locator('#ay-tell').isVisible(), true, 'the message the run read shows under "You told it"');
        assert.match(await page.locator('#ay-replies').textContent(), /Charlie: reply to Sam/);
        assert.doesNotMatch(await page.locator('#ay-replies').textContent(), /Delta|Alpha|Bravo/, 'waiting or removed messages are not in the thread');
        assert.deepEqual(errors, []);
    } finally {
        if (browser) await browser.close().catch(() => {});
        await t.close();
    }
})().then(() => done()).catch(e => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
