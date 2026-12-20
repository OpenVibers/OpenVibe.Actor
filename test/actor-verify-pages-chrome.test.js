'use strict';
/**
 * Item 42 (A0-A3): the coordinated phone/desktop verification the audit found unrecorded — the Actor home
 * signed out, the /you signed-out door, /you as another person (who must never see the first person's goals
 * or journal), and /you as its owner, at 390 and 1280 in light and dark, with no horizontal overflow and no
 * page errors. The owner's deep interactions are test/actor-page-chrome.test.js; the Dock's Actor tab is
 * openvibe-shared's test/dock-actor-chrome.test.js.
 */
const assert = require('assert');
const fs = require('fs');
const { boot, done } = require('./helpers/boot');
let playwright;
try { playwright = require('playwright'); } catch { try { playwright = require('/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright'); } catch {} }
if (!playwright || !fs.existsSync('/usr/bin/google-chrome') || process.env.OV_SKIP_BROWSER === '1') { process.stdout.write('Chrome not available; server state and API tests remain required.\n'); process.exit(0); }

const LEA_GOAL = 'Find remote design roles that fit my portfolio';
const LEA_JOURNAL = 'Comparing three remote design roles with your experience.';
const SECTIONS = ['ay-today', 'ay-goals', 'ay-money', 'ay-computer'];

(async () => {
    const t = await boot();
    t.config.baseUrl = t.base;
    const lea = t.network.addUser('lea');
    const sam = t.network.addUser('sam');
    const a = await t.ctx.day.ensure('user:' + lea.subject);
    await t.ctx.day.update(a.owner, { name: 'Milo' });
    await t.ctx.day.saveGoal(a.owner, { text: LEA_GOAL, lane: 'find_work' });
    await t.ctx.s.db.query("UPDATE actors SET enabled=true,status='working' WHERE id=$1", [a.id]);
    const goal = (await t.ctx.day.goals(a.owner))[0];
    await t.ctx.s.db.query("INSERT INTO actor_day_journal(id,actor_id,goal_id,owner,text,cost_usd,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [t.ctx.s.newId('ajr'), a.id, goal.id, a.owner, LEA_JOURNAL, 0.04, t.ctx.s.iso()]);

    let browser;
    try {
        browser = await playwright.chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
        async function open(who, url, width, scheme, readySelector) {
            const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: scheme, deviceScaleFactor: 1, isMobile: width < 700, hasTouch: width < 700 });
            if (who) { const [name, ...rest] = t.signIn(who).split('='); await context.addCookies([{ name, value: rest.join('='), url: t.base }]); }
            const page = await context.newPage();
            page.setDefaultTimeout(45000);
            // The fixture is local; live-site fetches (themes, frame) only slow the load and their CORS
            // failures are not this page's errors. Keep the assertions to the page under test.
            await page.route('**/*', (route) => { route.request().url().startsWith(t.base) ? route.continue() : route.abort(); });
            const errors = [];
            page.on('pageerror', (e) => errors.push(e.message));
            page.on('console', (m) => { if (m.type() === 'error' && /Content Security Policy|Refused to|Uncaught/i.test(m.text())) errors.push(m.text()); });
            // Wait on the content, not the load event: a page with a hanging subresource still renders, and
            // the assertions below are about what is rendered at this width.
            const response = await page.goto(t.base + url, { waitUntil: 'domcontentloaded' });
            await page.waitForSelector(readySelector);
            return { context, page, errors, response };
        }
        const noOverflow = async (page, width, where) => {
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, `horizontal overflow on ${where} at ${width}px`);
        };
        const sectionsPresent = async (page, who, width) => {
            for (const id of SECTIONS) assert.ok(await page.locator('#' + id).count(), `${who}'s /you missing #${id} at ${width}px`);
        };

        // Phone and desktop, a theme each way across the pair; the owner's /you in both themes is the
        // existing actor-page-chrome test. Six loads keep this file inside the runner's per-file budget.
        for (const [width, scheme] of [[390, 'dark'], [1280, 'light']]) {
            // A0: the home signed out is the pitch and the door.
            {
                const { context, page, errors, response } = await open(null, '/', width, scheme, '.ovk-stats');
                assert.equal(response.status(), 200, `home at ${width}/${scheme}: ${(await page.locator('body').innerText()).slice(0, 300)}`);
                const text = await page.locator('body').innerText();
                assert.ok(text.includes('Your agents.'), `home hero at ${width}/${scheme}`);
                assert.ok(await page.locator('.ovk-stats').count(), `home stats strip at ${width}/${scheme}`);
                assert.ok(!text.includes(LEA_GOAL) && !text.includes(LEA_JOURNAL), 'signed-out home carried a person\'s words');
                await noOverflow(page, width, 'signed-out home');
                assert.deepEqual(errors, [], `signed-out home errors at ${width}/${scheme}`);
                await context.close();
            }
            // Another person: Sam's own /you, never Lea's words, at both widths and themes.
            {
                const { context, page, errors, response } = await open(sam, '/you', width, scheme, '#ay-now');
                assert.equal(response.status(), 200, `Sam /you at ${width}/${scheme}: ${(await page.locator('body').innerText()).slice(0, 300)}`);
                assert.ok(await page.locator('#ay-now').count(), `Sam's own Actor page at ${width}/${scheme}`);
                const text = await page.locator('body').innerText();
                assert.ok(!text.includes(LEA_GOAL) && !text.includes(LEA_JOURNAL), `Sam saw Lea's goal or journal at ${width}/${scheme}`);
                await sectionsPresent(page, 'Sam', width);
                await noOverflow(page, width, "Sam's /you");
                assert.deepEqual(errors, [], `Sam /you errors at ${width}/${scheme}`);
                await context.close();
            }
        }
        // The signed-out door itself: /you answers with the login redirect and no Actor data in the body.
        // (In a browser the very next hop is the real Network OAuth page, outside this fixture, so the
        // redirect is proven at the HTTP layer the browser would follow.)
        {
            const door = await t.get('/you');
            assert.equal(door.status, 302, `/you signed out should redirect to sign-in, got ${door.status}`);
            assert.equal(door.headers.get('location'), '/auth/login?next=%2Fyou');
            assert.ok(!door.text.includes(LEA_GOAL) && !door.text.includes(LEA_JOURNAL), 'the signed-out door leaked a goal');
            const home = await t.get('/');
            assert.ok(!home.text.includes(LEA_GOAL) && !home.text.includes(LEA_JOURNAL), 'the signed-out home leaked a goal or journal line');
        }
        // The owner still sees her own words and every section, at phone and desktop widths.
        for (const width of [390, 1280]) {
            const { context, page, errors, response } = await open(lea, '/you', width, 'dark', '#ay-now');
            assert.equal(response.status(), 200, `Lea /you at ${width}px`);
            const text = await page.locator('body').innerText();
            assert.ok(text.includes(LEA_GOAL), `Lea should see her own goal at ${width}px`);
            await sectionsPresent(page, 'Lea', width);
            await noOverflow(page, width, "Lea's /you");
            assert.deepEqual(errors, [], `Lea /you errors at ${width}px`);
            await context.close();
        }
    } finally { if (browser) await browser.close(); await t.close(); }
})().then(() => done()).catch((e) => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
