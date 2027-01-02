'use strict';
// Actor home (/you), plan 55: the Now card shows the plan of the task your Actor works on now, read from that task's
// newest plan event; only your own task's plan; at phone and computer widths, dark and light, without sideways scroll.
const assert = require('assert');
const { boot, done } = require('./helpers/boot');
const { browserPart } = require('./helpers/chrome');
const { render } = require('../server/day/page');

const PLAN = 'Assumptions: Remote roles only; Portfolio is current\n\u2713 1. Read the three job boards\nNow 2. Compare roles with your <portfolio>\n\u00b7 3. Write a short list';

(async () => {
    const t = await boot();
    let browser;
    try {
        const lea = t.network.addUser('lea'), sam = t.network.addUser('sam');
        const db = t.ctx.s.db, iso = t.ctx.s.iso();
        const a = await t.ctx.day.ensure('user:' + lea.subject);
        await t.ctx.day.saveGoal(a.owner, { text: 'Find remote design roles', lane: 'find_work' });
        async function addTask(requester, events) {
            const id = t.ctx.s.newId('task');
            await db.query(`INSERT INTO tasks (id, requester, task, mode, budget_task, budget_day, state, created_at)
                VALUES ($1, $2, 'Work on this standing goal', 'balanced', 0.05, 1, 'running', $3)`, [id, requester, iso]);
            let seq = 0;
            for (const e of events) { seq++; await db.query('INSERT INTO task_events (task_id, seq, body) VALUES ($1, $2, $3::jsonb)', [id, seq, JSON.stringify({ task_id: id, seq, kind: 'output', at: iso, ...e })]); }
            return id;
        }
        const working = id => db.query("UPDATE actors SET enabled=true,status='working',active_task=$2 WHERE id=$1", [a.id, id]);

        // The render: steps in order with their words, the count, the assumptions, the link to the task; text escaped.
        const mine = await addTask(a.owner, [
            { step: 'plan', text: '\u00b7 1. An older plan' },
            { step: 'search', text: 'Looked up job boards' },
            { step: 'plan', text: PLAN },
            { step: 'read', text: 'Read a page' },
        ]);
        await working(mine);
        const data = await t.ctx.day.pageData(a.owner);
        assert.deepEqual(data.plan.steps.map(s => s.state), ['done', 'active', 'todo'], 'the newest plan event, not the first');
        const html = render(data);
        assert.match(html, /<h3 id="ay-plan-h">The plan<\/h3><span class="ay-plan-count">1 of 3 done<\/span>/);
        assert.match(html, /<li class="ay-plan-step is-done">[\s\S]*?Read the three job boards<\/span><span class="ay-plan-word">Done<\/span>/);
        assert.match(html, /<li class="ay-plan-step is-active" aria-current="step">[\s\S]*?Compare roles with your &lt;portfolio&gt;<\/span><span class="ay-plan-word">Now<\/span>/);
        assert.match(html, /Write a short list<\/span><span class="ay-plan-word">Next<\/span>/);
        assert.match(html, /Assuming remote roles only\. Portfolio is current\./);
        assert.match(html, new RegExp('<a class="ay-plan-link" href="/tasks/' + mine + '">Open the task'));
        assert.ok(html.indexOf('ay-plan') > html.indexOf('id="ay-now"') && html.indexOf('ay-plan') < html.indexOf('class="ay-steps"'), 'inside Now, above its last steps');

        // A long plan shows eight steps around the one in hand, numbered as in the plan, and links to all of them.
        const long = Array.from({ length: 14 }, (_, i) => ({ goal: 'Step ' + (i + 1), state: i < 9 ? 'done' : i === 9 ? 'active' : 'todo' }));
        const longHtml = render({ ...data, plan: { task_id: mine, steps: long, assumptions: [] } });
        assert.equal((longHtml.match(/class="ay-plan-step /g) || []).length, 8);
        assert.match(longHtml, /<ol class="ay-plan-steps" start="7">/);
        // The numbers are shown, not only in the list's start: the window reads 7 to 14, never 1 to 8 (#890 review).
        assert.deepEqual([...longHtml.matchAll(/<span class="ay-plan-num">(\d+)\.<\/span>/g)].map(m => Number(m[1])), [7, 8, 9, 10, 11, 12, 13, 14]);
        assert.match(longHtml, /<li class="ay-plan-step is-active" aria-current="step"><span class="ay-plan-num">10\.<\/span>[\s\S]*?Step 10</);
        assert.deepEqual([...html.matchAll(/<span class="ay-plan-num">(\d+)\.<\/span>/g)].map(m => m[1]), ['1', '2', '3']);
        assert.match(longHtml, /9 of 14 done/);
        assert.match(longHtml, />All 14 steps /);
        assert.doesNotMatch(longHtml, /ay-plan-assume/);

        // The page itself, and the fragment its refresh swaps in.
        for (const path of ['/you', '/you?fragment=1']) {
            const page = await t.get(path, { as: lea });
            assert.equal(page.status, 200, page.text);
            assert.match(page.text, /1 of 3 done/, path);
        }

        // No plan, or a plan event with no steps: no card.
        const quiet = await addTask(a.owner, [{ step: 'plan', text: 'Asking a model, one call, no tools.' }]);
        await working(quiet);
        assert.equal((await t.ctx.day.pageData(a.owner)).plan, null);
        assert.doesNotMatch((await t.get('/you', { as: lea })).text, /ay-plan/);

        // Another person's task is never read, even if it were the active one.
        const theirs = await addTask('user:' + sam.subject, [{ step: 'plan', text: '\u2713 1. Sam\u2019s private step' }]);
        await working(theirs);
        assert.equal((await t.ctx.day.pageData(a.owner)).plan, null);
        assert.doesNotMatch((await t.get('/you', { as: lea })).text, /Sam\u2019s private step/);
        // Resting: no task in hand, no card, even with a plan handed in.
        await db.query("UPDATE actors SET status='resting',active_task=NULL WHERE id=$1", [a.id]);
        assert.doesNotMatch(render({ ...(await t.ctx.day.pageData(a.owner)), plan: data.plan }), /ay-plan/);

        // At 390 and 1280 px, dark and light: no sideways scroll, a 44 px link, the step in hand marked.
        let chromium, chrome;
        try { chromium = require('playwright-core').chromium; chrome = require('openvibe-shared/browser-harness').findChrome(); } catch { /* counted below */ }
        if (!browserPart('actor-plan-card', Boolean(chromium && chrome) && process.env.OV_SKIP_BROWSER !== '1', chromium ? undefined : 'playwright-core unavailable')) return;
        await working(mine);
        browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
        for (const [width, scheme] of [[390, 'dark'], [390, 'light'], [1280, 'dark'], [1280, 'light']]) {
            const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: scheme, isMobile: width < 700, hasTouch: width < 700 });
            const [name, ...rest] = t.signIn(lea).split('=');
            await context.addCookies([{ name, value: rest.join('='), url: t.base }]);
            const page = await context.newPage(), errors = [];
            page.setDefaultTimeout(15000);
            page.on('pageerror', e => errors.push(e.message));
            await page.goto(t.base + '/you', { waitUntil: 'domcontentloaded' });
            await page.waitForSelector('#ay-now .ay-plan');
            await page.waitForFunction(() => Boolean(window.OpenVibeThemeLoader));
            await page.evaluate(s => window.OpenVibeThemeLoader.apply(s === 'light' ? 'daylight' : 'vibe'), scheme);
            const box = await page.locator('.ay-plan-link').boundingBox();
            assert.ok(box.height >= 44, width + ' ' + scheme + ': the link is a 44 px target');
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, width + ' ' + scheme + ': no sideways scroll');
            const plan = await page.locator('.ay-plan').boundingBox(), card = await page.locator('#ay-now').boundingBox();
            assert.ok(plan.x >= card.x && plan.x + plan.width <= card.x + card.width + 0.5, 'the plan stays inside Now');
            assert.equal(await page.locator('.ay-plan-step[aria-current="step"] .ay-plan-word').textContent(), 'Now');
            assert.deepEqual(errors, []);
            if (process.env.ACTOR_SCREENSHOT_DIR) await page.locator('#ay-now').screenshot({ path: require('path').join(process.env.ACTOR_SCREENSHOT_DIR, 'plan-' + width + '-' + scheme + '.png') });
            await context.close();
        }

        // A 14-step plan in the browser: its numbers 7 to 14 are on screen; and the page's 15 s refresh, which swaps Now
        // whole, leaves the keyboard on the task link it was on (#890 review). The clock is driven, not waited for.
        const longText = Array.from({ length: 14 }, (_, i) => (i < 9 ? '\u2713' : i === 9 ? 'Now' : '\u00b7') + ' ' + (i + 1) + '. Step ' + (i + 1)).join('\n');
        const longTask = await addTask(a.owner, [{ step: 'plan', text: longText }]);
        await working(longTask);
        const context = await browser.newContext({ viewport: { width: 390, height: 900 }, isMobile: true, hasTouch: true });
        const [name, ...rest] = t.signIn(lea).split('=');
        await context.addCookies([{ name, value: rest.join('='), url: t.base }]);
        const page = await context.newPage(), errors = [];
        page.setDefaultTimeout(15000);
        page.on('pageerror', e => errors.push(e.message));
        await page.clock.install();
        await page.goto(t.base + '/you', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#ay-now .ay-plan-num');
        const nums = await page.$$eval('.ay-plan-num', els => els.map(el => { const r = el.getBoundingClientRect(), cs = getComputedStyle(el); return { text: el.textContent, seen: r.width > 0 && r.height > 0 && cs.visibility === 'visible' && Number(cs.opacity) > 0 }; }));
        assert.deepEqual(nums.map(n => n.text), ['7.', '8.', '9.', '10.', '11.', '12.', '13.', '14.'], 'the plan\u2019s own numbers');
        assert.ok(nums.every(n => n.seen), 'each number is on screen');
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390, 'no sideways scroll with numbers');
        await page.locator('.ay-plan-link').focus();
        await page.evaluate(() => { window.__oldLink = document.querySelector('.ay-plan-link'); });
        assert.ok(await page.evaluate(() => document.activeElement === window.__oldLink));
        const fragment = page.waitForResponse(r => r.url().includes('/you?fragment=1'));
        await page.clock.fastForward(15000);
        await fragment;
        await page.waitForFunction(() => document.querySelector('.ay-plan-link') !== window.__oldLink);
        assert.ok(await page.evaluate(() => document.activeElement === document.querySelector('.ay-plan-link')), 'the refreshed link keeps the focus');
        assert.equal(await page.evaluate(() => document.activeElement.getAttribute('href')), '/tasks/' + longTask);

        // refresh-action-identity (#890 review): the refresh gives focus back only to the same control of the same task,
        // Ask and action. A Switch for task A, or a field or button of Ask 1, never hands the keyboard to task B's Switch or
        // Ask 2's controls when the refresh swaps them in: the new section holds it, and pressing it does nothing.
        const refreshed = async id => {
            await page.evaluate(i => { window.__oldSection = document.getElementById(i); }, id);
            const swap = page.waitForResponse(r => r.url().includes('/you?fragment=1'));
            await page.clock.fastForward(15000);
            await swap;
            await page.waitForFunction(i => document.getElementById(i) !== window.__oldSection, id);
        };
        const focusNow = () => page.evaluate(() => { const f = document.activeElement; return { id: f.id, tag: f.tagName, text: f.textContent.trim().slice(0, 40), task: f.closest('[data-task]')?.dataset.task || null, ask: f.closest('.ay-ask')?.querySelector('h3')?.textContent || null }; });
        const held = id => ({ id, tag: 'SECTION', text: '', task: null, ask: null });
        // Now: the Switch of the model row, the same task -> the new Switch; another task in hand -> Now holds the keyboard.
        assert.equal(await page.getAttribute('#ay-run-model', 'data-task'), longTask, 'the model row is drawn for the task in hand');
        await page.locator('#ay-run-model').getByRole('button', { name: 'Switch', exact: true }).focus();
        await refreshed('ay-now');
        assert.deepEqual(await focusNow(), { id: '', tag: 'BUTTON', text: 'Switch', task: longTask, ask: null }, 'the same task: the same Switch');
        const taskB = await addTask(a.owner, [{ step: 'plan', text: '\u00b7 1. Another task' }]);
        await working(taskB);
        await refreshed('ay-now');
        const nowHeld = await focusNow();
        assert.equal(await page.getAttribute('#ay-run-model', 'data-task'), taskB);
        assert.deepEqual({ ...nowHeld, text: '' }, held('ay-now'), 'task B in hand: never task B\u2019s Switch');
        await page.locator('#ay-run-model-pick').focus();
        await working(longTask);
        await refreshed('ay-now');
        assert.deepEqual({ ...(await focusNow()), text: '' }, held('ay-now'), 'task A back: never its model menu from B\u2019s');
        // Asks: the same Ask -> its own field; Ask 2 in place of Ask 1 -> Asks holds the keyboard (field, Answer, Sign in).
        let shownAsks = [], shownSession = null, shownStop = null;
        const actualPage = t.ctx.day.pageData;
        t.ctx.day.pageData = async owner => { const d = await actualPage(owner); d.actor.asks = shownAsks; if (shownStop) d.actor.now = { ...d.actor.now, limit_stop: shownStop }; if (shownSession) d.session_id = shownSession; return d; };
        try {
            const ask = (id, kind) => ({ id, kind, text: 'Ask ' + id, options: kind === 'sign_in' ? ['Sign in', 'Done'] : ['Paris', 'Berlin'] });
            shownAsks = [ask('one', 'answer_question')];
            await refreshed('ay-asks');
            await page.locator('.ay-ask form input[name="text"]').focus();
            await refreshed('ay-asks');
            { const f = await focusNow(); assert.deepEqual(f, { id: '', tag: 'INPUT', text: '', task: null, ask: 'Ask one' }, 'the same Ask: its own field ' + JSON.stringify(f)); }
            shownAsks = [ask('two', 'answer_question')];
            await refreshed('ay-asks');
            assert.deepEqual({ ...(await focusNow()), text: '' }, held('ay-asks'), 'Ask 2 in place of Ask 1: never Ask 2\u2019s field');
            await page.locator('.ay-ask form').getByRole('button', { name: 'Answer', exact: true }).focus();
            shownAsks = [ask('three', 'answer_question')];
            await refreshed('ay-asks');
            assert.deepEqual({ ...(await focusNow()), text: '' }, held('ay-asks'), 'never Ask 3\u2019s Answer');
            shownAsks = [ask('s1', 'sign_in')];
            await refreshed('ay-asks');
            await page.locator('.ay-ask [data-sign-in]').focus();
            shownAsks = [ask('s2', 'sign_in')];
            await refreshed('ay-asks');
            assert.deepEqual({ ...(await focusNow()), text: '' }, held('ay-asks'), 'never another Ask\u2019s Sign in');
            await page.keyboard.press('Enter');
            assert.equal(await page.locator('.ay-ask').count(), 1, 'the held section does nothing when pressed');
            assert.equal(await page.evaluate(() => document.activeElement.id), 'ay-asks');
            // An approval's Decline and its Not now both decline it (#863): each is its own control across the refresh.
            shownAsks = [{ id: 'ap1', kind: 'approve_action', text: 'Ask ap1', options: ['Approve', 'Decline'] }];
            await refreshed('ay-asks');
            for (const word of ['Decline', 'Not now']) {
                await page.locator('.ay-ask').getByRole('button', { name: word, exact: true }).focus();
                await refreshed('ay-asks');
                assert.deepEqual(await focusNow(), { id: '', tag: 'BUTTON', text: word, task: null, ask: 'Ask ap1' }, 'the same approval: its own ' + word);
            }

            // The limit Ask (plan 250, #931) follows the same rule: its Raise keeps the keyboard while the offer is the same,
            // and a new offer (another amount) never takes it; beside a stored Ask, Not now stays on the limit Ask.
            const stopAt = to => ({ limit: 'usd', used: 1, cap: 1, to, day: '2026-12-24' });
            shownAsks = []; shownStop = stopAt(2);
            await refreshed('ay-asks');
            await page.locator('[data-limit-ask] [data-limit-to]').focus();
            await refreshed('ay-asks');
            assert.deepEqual(await page.evaluate(() => ({ to: document.activeElement.dataset.limitTo || null, text: document.activeElement.textContent })), { to: '2', text: 'Raise to $2.00 for today' }, 'the same offer: its own Raise');
            shownStop = stopAt(3);
            await refreshed('ay-asks');
            assert.equal(await page.evaluate(() => document.activeElement.id), 'ay-asks', 'another amount: never the new Raise');
            shownAsks = [ask('beside', 'confirm')];
            await refreshed('ay-asks');
            await page.locator('[data-limit-not-now]').focus();
            await refreshed('ay-asks');
            assert.ok(await page.evaluate(() => document.activeElement.hasAttribute('data-limit-not-now') && Boolean(document.activeElement.closest('[data-limit-ask]'))), 'Not now of the limit Ask keeps the keyboard');
            assert.equal(await page.locator('#ay-asks .ovk-badge').textContent(), '2', 'the limit Ask counts with the stored one');
            shownStop = null;

            // refresh-focus-lands (#890 review, W6): the keyboard never falls back to the page itself. The last Ask
            // declined: its section is drawn hidden, so Now holds the keyboard.
            shownAsks = [ask('last', 'confirm')];
            await refreshed('ay-asks');
            await page.locator('[data-decline="last"]').focus();
            shownAsks = [];
            await refreshed('ay-asks');
            assert.equal(await page.evaluate(() => document.activeElement.id), 'ay-now', 'the last Ask gone: Now holds the keyboard');
            // The More menu: the same item in a menu the refresh draws closed keeps the keyboard, and the menu stays open.
            await page.locator('.ay-more > summary').click();
            await page.locator('.ay-more-item[data-jump="ay-computer"]').focus();
            await refreshed('ay-header');
            assert.deepEqual(await page.evaluate(() => ({ jump: document.activeElement.dataset.jump || null, open: document.querySelector('.ay-more').open })), { jump: 'ay-computer', open: true }, 'More stays open with the keyboard on its item');
            await page.keyboard.press('Escape');
            await page.evaluate(() => { document.querySelector('.ay-more').open = false; });
            // A twin drawn hidden (Hand back, once the screen is handed back) cannot take it: Now holds it.
            shownSession = 'sess-890';
            await refreshed('ay-now');
            await page.evaluate(() => { document.querySelector('[data-back]').hidden = false; });
            await page.locator('[data-back]').focus();
            await refreshed('ay-now');
            assert.equal(await page.evaluate(() => document.activeElement.id), 'ay-now', 'a hidden twin: Now holds the keyboard');
        } finally { t.ctx.day.pageData = actualPage; }
        assert.deepEqual(errors, []);
        await context.close();
    } finally { if (browser) await browser.close(); await t.close(); }
})().then(() => done()).catch(e => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
