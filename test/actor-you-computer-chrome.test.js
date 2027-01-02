'use strict';
/**
 * Plan 55, the machine picker: /you's Computer card against openvibe-shared's machines picker, reached the way a person
 * gets there. The menu's link (/me) opens /you; More in the status bar, then Computer, brings the card into view; the
 * Computer tab does the same. In a real headless Chrome at 390 and 1280, dark and light:
 *   - with no Link computer, "No computer" and "An OpenVibe computer" still save (the shared picker rests every submit
 *     in its form while there is no computer, and that held Save for the two choices that need none);
 *   - "Your computer" with none to pick rests Save and makes the picker's Add the action;
 *   - with a computer, picking it and saving stores that machine;
 *   - a double press sends one save; a refused save shows its error in the card and Save works again;
 *   - 44 px targets on touch, no sideways scroll, no page or CSP error.
 * Every request off this server is stopped; Link's list of computers is stood in by the browser.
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
if (!browserPart('actor-you-computer-chrome', Boolean(chromium && chrome) && process.env.OV_SKIP_BROWSER !== '1', chromium ? undefined : 'playwright-core unavailable')) process.exit(0);

const STUDIO = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2A';
const problem = (status, detail) => ({ status, contentType: 'application/problem+json', body: JSON.stringify({ type: 'about:blank', title: 'Not done', status, detail }) });

(async () => {
    const t = await boot();
    t.config.baseUrl = t.base;
    const user = t.network.addUser('noor');
    let browser;
    try {
        const a = await t.ctx.day.ensure('user:' + user.subject);
        const saved = async () => (await t.ctx.s.db.maybe('SELECT computer FROM actors WHERE id=$1', [a.id])).computer;
        browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
        for (const [width, scheme] of [[390, 'dark'], [390, 'light'], [1280, 'dark'], [1280, 'light']]) {
            await t.ctx.s.db.query('UPDATE actors SET computer=$2 WHERE id=$1', [a.id, JSON.stringify({ kind: 'none' })]);
            const height = 860, touch = width < 700, where = width + ' ' + scheme + ': ';
            const context = await browser.newContext({ viewport: { width, height }, colorScheme: scheme, isMobile: touch, hasTouch: touch });
            const [name, ...rest] = t.signIn(user).split('=');
            await context.addCookies([{ name, value: rest.join('='), url: t.base }]);
            // Nothing leaves this server, except Link's list of computers, which is stood in here.
            let machines = [];
            await context.route(u => !String(u).startsWith(t.base), r => (/\/api\/v1\/machines$/.test(r.request().url())
                ? r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ machines }) }) : r.fulfill({ status: 404, contentType: 'application/json', body: '{}' })));
            const page = await context.newPage(), errors = [];
            page.setDefaultTimeout(10000);
            page.setDefaultNavigationTimeout(30000);
            page.on('pageerror', e => errors.push(e.message));
            page.on('console', m => { if (m.type() === 'error' && /Content Security Policy|Refused to|Uncaught/i.test(m.text())) errors.push(m.text()); });
            const noSideways = async (what) => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, where + 'no sideways scroll ' + what);
            const save = page.locator('#ay-computer button', { hasText: /^Save$/ });
            const place = (kind) => page.locator('#ay-computer .ay-place:has(input[value="' + kind + '"])');
            const picker = page.locator('#ay-computer [data-ov-machines]');
            const pickerSettled = () => page.waitForFunction(() => !['loading', undefined].includes(document.querySelector('#ay-computer [data-ov-machines]')?.dataset.state));
            const cardInView = () => page.waitForFunction(() => { const r = document.getElementById('ay-computer').getBoundingClientRect(); return r.top < innerHeight - 80 && r.bottom > 80; });

            // 1. The menu's link, /me, lands on /you; More, then Computer, brings the card into view.
            const landed = await page.goto(t.base + '/me', { waitUntil: 'domcontentloaded' });
            assert.equal(landed.status(), 200);
            assert.equal(new URL(page.url()).pathname, '/you', where + '/me opens /you');
            await page.waitForFunction(() => Boolean(window.OpenVibeThemeLoader));
            await page.evaluate(s => window.OpenVibeThemeLoader.apply(s === 'light' ? 'daylight' : 'vibe'), scheme);
            await page.locator('.ay-more > summary').click();
            await page.locator('.ay-more-item[data-jump="ay-computer"]').click();
            await cardInView();
            await pickerSettled();
            assert.equal(await picker.getAttribute('data-state'), 'none', where + 'the picker has no computer to offer');
            assert.equal(await place('none').locator('input').isChecked(), true, where + 'No computer is the saved choice');
            assert.equal(await picker.isVisible(), false, where + 'the picker shows only for Your computer');
            if (touch) for (const k of ['none', 'openvibe', 'link']) assert.ok((await place(k).boundingBox()).height >= 44, where + k + ' is a 44 px target');

            // 2. No Link computer: An OpenVibe computer still saves.
            await place('openvibe').click();
            assert.equal(await save.isEnabled(), true, where + 'Save works for An OpenVibe computer with no Link computer');
            if (touch) assert.ok((await save.boundingBox()).height >= 44, where + 'Save is a 44 px target');
            await save.click();
            await page.waitForFunction(() => /Computer saved/.test(document.getElementById('ay-notice').textContent));
            assert.deepEqual(await saved(), { kind: 'openvibe' }, where + 'An OpenVibe computer was saved');

            // 3. Your computer with none to pick: Save rests and Add a computer is the action; back to No computer, it wakes.
            await place('link').click();
            assert.equal(await picker.isVisible(), true, where + 'the picker shows for Your computer');
            assert.match(await picker.textContent(), /None of your computers can run this yet/);
            assert.equal(await save.isDisabled(), true, where + 'Save rests with no computer to pick');
            assert.match(await picker.locator('.ovmc-add a').getAttribute('class'), /ovk-btn--primary/, where + 'Add a computer is the action');
            await noSideways('with the picker open');
            if (shots) await page.screenshot({ path: path.join(shots, 'you-computer-none-' + width + '-' + scheme + '.png') });
            await place('none').click();
            assert.equal(await save.isEnabled(), true, where + 'Save wakes for No computer');

            // 4. With a computer: the Computer tab brings the card back, the computer is picked and saved, once for a double press.
            machines = [{ id: STUDIO, name: 'Studio PC', system: 'Linux', online: true, roles: ['desks.host'] }];
            // Returning from Add opens the picker, but does not replace the saved placement.
            await page.goto(t.base + '/you?machine=' + STUDIO, { waitUntil: 'domcontentloaded' });
            await page.evaluate(s => window.OpenVibeThemeLoader.apply(s === 'light' ? 'daylight' : 'vibe'), scheme);
            await page.locator('.ay-tabs a[href="#ay-computer"]').click();
            await pickerSettled();
            assert.ok(await place('link').locator('input').isChecked(), where + 'Your computer is preselected');
            assert.ok(await picker.isVisible(), where + 'picker is visible after Add');
            assert.ok(await picker.locator('input[type=radio][value="' + STUDIO + '"]').isChecked(), where + 'returned machine is checked');
            assert.deepEqual(await saved(), { kind: 'openvibe' }, where + 'no change without Save');
            await noSideways('on Add return');
            await page.goto(t.base + '/you', { waitUntil: 'domcontentloaded' });
            await page.evaluate(s => window.OpenVibeThemeLoader.apply(s === 'light' ? 'daylight' : 'vibe'), scheme);
            await page.locator('.ay-tabs a[href="#ay-computer"]').click();
            await cardInView();
            await pickerSettled();
            assert.equal(await place('openvibe').locator('input').isChecked(), true, where + 'the saved choice is lit');
            await place('link').click();
            await picker.locator('.ovmc-row:has(input[value="' + STUDIO + '"])').click();
            if (touch) assert.ok((await picker.locator('.ovmc-row').first().boundingBox()).height >= 44, where + 'a computer is a 44 px target');
            let patches = 0;
            await page.route('**/api/v1/me/actor', async r => {
                if (r.request().method() !== 'PATCH') return r.fallback();
                patches += 1; await new Promise(res => setTimeout(res, 300)); return r.fallback();
            });
            await save.dblclick();
            await page.waitForFunction(() => /Computer saved/.test(document.getElementById('ay-notice').textContent));
            assert.equal(patches, 1, where + 'a double press sends one save');
            assert.deepEqual(await saved(), { kind: 'link', machine_id: STUDIO }, where + 'Studio PC was saved');
            assert.equal(await save.isEnabled(), true, where + 'Save works again after saving');
            await noSideways('with a computer picked');
            if (shots) await page.screenshot({ path: path.join(shots, 'you-computer-link-' + width + '-' + scheme + '.png') });
            await page.unroute('**/api/v1/me/actor');

            // 5. A refused save says so in the card, keeps what is stored, and Save works again.
            await page.route('**/api/v1/me/actor', r => r.request().method() === 'PATCH' ? r.fulfill(problem(503, 'Your computer could not be saved just now. Try again.')) : r.fallback());
            await place('none').click();
            await save.click();
            const msg = page.locator('#ay-computer .ay-msg[role=alert]');
            await msg.waitFor();
            assert.match(await msg.textContent(), /could not be saved/);
            assert.doesNotMatch(await page.locator('#ay-notice').textContent(), /Computer saved/, where + 'a refused save is not called saved');
            assert.deepEqual(await saved(), { kind: 'link', machine_id: STUDIO }, where + 'the stored computer is kept');
            assert.equal(await save.isEnabled(), true, where + 'Save works again after a refusal');
            await page.unroute('**/api/v1/me/actor');

            assert.deepEqual(errors, [], where + 'no page or CSP error');
            await context.close();
        }
        process.stdout.write('actor-you-computer-chrome: /me → More → Computer and the Computer tab; each choice saves, Save rests only for Your computer with none, at 390/1280, dark and light\n');
    } finally {
        if (browser) await browser.close();
        await t.close();
    }
})().then(() => done()).catch(e => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
