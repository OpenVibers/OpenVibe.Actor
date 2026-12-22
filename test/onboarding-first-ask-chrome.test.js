'use strict';
// A4-A5 (item 43): the whole fresh browser onboarding to the first Ask, end to end in a real browser — a new person
// opens /you, picks an Exchange catalogue model in the Brain sheet, creates their first goal from a starter, resumes
// the Actor, sets that goal's own model, answers the first Ask the page shows them, and the run finishes with the
// answer durably in the resumed model and the journal. test/actor-day.test.js proves the same steps over the API;
// test/actor-page-chrome.test.js drives the page with a stubbed ask. This file drives the real run through the page,
// at 390px and 1280px in Shared's Paper and Vibe themes (each asserted as painted, not just requested), with a fresh
// person per combination.
//
// Provisioning: Actor's package has no Playwright dependency, so this file is REQUIRED only in the provisioned
// `onboarding-browser` CI job (Playwright + Chromium installed there, ACTOR_BROWSER_REQUIRED=1): a missing browser
// there exits 1. Everywhere else a missing browser prints the runner's skip line, `<label>: skipped (<why>)`
// (openvibe-shared/test-runner), so the file is listed as SKIPPED (○), never counted as passed.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const { boot, done } = require('./helpers/boot');
const { assertAnswerReached } = require('./helpers/ask-answer');
let playwright;
try { playwright = require('playwright'); } catch { try { playwright = require('/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright'); } catch {} }
const bundledChrome = playwright ? playwright.chromium.executablePath() : null;
const chromePath = [process.env.CHROME_BIN, '/usr/bin/google-chrome', bundledChrome].find((p) => p && fs.existsSync(p)) || null;
if (!playwright || !chromePath || process.env.OV_SKIP_BROWSER === '1') {
    const why = process.env.OV_SKIP_BROWSER === '1' ? 'OV_SKIP_BROWSER=1' : !playwright ? 'playwright is not installed' : 'no Chrome binary (CHROME_BIN unset, no /usr/bin/google-chrome, no Playwright browser)';
    if (process.env.ACTOR_BROWSER_REQUIRED === '1') { process.stderr.write(`onboarding-first-ask-chrome: REQUIRED browser run unavailable (${why})\n`); process.exit(1); }
    process.stdout.write(`onboarding-first-ask-chrome: skipped (${why}; the onboarding-browser CI job provisions Playwright + Chrome and requires this run)\n`);
    process.exit(0);
}
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const SAME = { 'sec-fetch-site': 'same-origin' };
async function until(fn, what) {
    const deadline = Date.now() + 15000;
    for (;;) { const v = await fn(); if (v) return v; if (Date.now() > deadline) throw new Error('timed out waiting for ' + what); await new Promise((r) => setTimeout(r, 50)); }
}
// The theme as Shared painted it: the stored choice is the current theme, on the root, in its mode and colours.
// Requesting a theme is not enough (an earlier version asked for Daylight in the light cells and never checked).
function themeState(base, theme) {
    const at = Date.now();
    return { cookies: [], origins: [{ origin: new URL(base).origin, localStorage: [
        { name: 'ov_theme', value: JSON.stringify({ id: theme.id, variables: theme.variables, at }) },
        { name: 'ov_display', value: JSON.stringify({ seasonal: 'off', scheme: 'manual', at }) },
    ] }] };
}
async function painted(page, theme, label) {
    const want = { id: theme.id, mode: theme.mode, bg: theme.variables['--bg-primary'] };
    const read = () => page.evaluate(() => { const root = document.documentElement; return {
        id: typeof window.OpenVibeThemeLoader?.getCurrent === 'function' ? window.OpenVibeThemeLoader.getCurrent() : null,
        root: root.getAttribute('data-theme'), mode: root.getAttribute('data-theme-mode'),
        bg: getComputedStyle(root).getPropertyValue('--bg-primary').trim() }; });
    const ok = (p) => p.id === want.id && p.root === want.id && p.mode === want.mode && p.bg === want.bg;
    await page.waitForFunction(({ id, mode, bg }) => { const root = document.documentElement;
        return window.OpenVibeThemeLoader?.getCurrent?.() === id && root.getAttribute('data-theme') === id
            && root.getAttribute('data-theme-mode') === mode && getComputedStyle(root).getPropertyValue('--bg-primary').trim() === bg; },
    want, { timeout: 15000 }).catch(() => {});
    const got = await read();
    assert.ok(ok(got), `${label}: Shared painted ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
}
// A click lands only once the page's scripts have attached their handlers; until then it is a no-op in the sheet.
// Retry on the observable outcome, bounded, instead of waiting for a load event the shared scripts delay.
async function clickUntil(click, done, what) {
    for (let i = 0; i < 6; i++) {
        if (await done()) return;
        await click().catch(() => {});
        await new Promise((r) => setTimeout(r, 700));
    }
    if (!(await done())) throw new Error('timed out clicking until ' + what);
}
(async () => {
    const notices = [];
    const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex') },
        notifier: { needsYou: async (q) => { notices.push(q); }, taskEnded: async () => {} } });
    const api = (user, path = '', json, method) => t.get('/api/v1/me/actor' + path, { as: user, json, method, headers: SAME });
    const MODEL = 'exchange/test-model@rev1';
    t.ctx.models.aiCatalog = async () => [{ id: MODEL, name: 'Test Model', availability: 'available', tool_calls: true, hourly_usd: 0.42 }];
    const other = t.network.addUser('other');
    let browser;
    async function onboard(width, themeId) {
        const theme = BUILTIN_THEMES.find((x) => x.id === themeId);
        assert.ok(theme, 'the pinned Shared theme exists: ' + themeId);
        const cell = `${width}px ${themeId}`;
        const bea = t.network.addUser(`onb${width}${themeId}`);
        const owner = 'user:' + bea.subject;
        const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: theme.mode, deviceScaleFactor: 1, isMobile: width < 700, hasTouch: width < 700,
            storageState: themeState(t.base, theme) });
        try {
            const [name, ...rest] = t.signIn(bea).split('=');
            await context.addCookies([{ name, value: rest.join('='), url: t.base }, { name: 'ov_theme_id', value: theme.id, url: t.base }]);
            const page = await context.newPage(), errors = [];
            page.setDefaultTimeout(60000);
            page.on('pageerror', (e) => errors.push(e.message));
            page.on('console', (m) => { if (m.type() === 'error' && /Content Security Policy|Refused to|Uncaught/i.test(m.text())) errors.push(m.text()); });
            await page.goto(t.base + '/you', { waitUntil: 'commit', timeout: 60000 });
            await page.waitForSelector('#ay-now', { timeout: 60000, state: 'attached' });
            await page.waitForFunction(() => Boolean(window.OpenVibeThemeLoader), null, { timeout: 60000 });
            await painted(page, theme, cell);
            assert.ok(await page.locator('#ay-now').count(), 'the Actor page loads for a fresh person');
            assert.ok(await page.evaluate(() => document.documentElement.scrollWidth) <= width, `no horizontal overflow at ${cell}`);
            assert.equal((await api(bea)).json().brain, 'auto', 'a fresh Actor starts on Auto');

            // Brain: pick the catalogue model from the sheet the Model button opens.
            const brainOpen = () => page.evaluate(() => document.getElementById('ay-brain')?.open === true);
            await clickUntil(async () => { await page.locator('.ay-more > summary').click(); await page.locator('[data-ovk-sheet="#ay-brain"]').click(); }, brainOpen, 'the Brain sheet opens');
            const brainButton = page.locator(`#ay-brain [data-brain="${MODEL}"]`);
            assert.ok(await brainButton.count(), 'the catalogue model is offered in the Brain sheet');
            assert.ok((await brainButton.innerText()).includes('$0.42/hour of work'), 'its price is named where it is picked');
            await clickUntil(() => brainButton.click(), async () => (await api(bea)).json().brain === MODEL, 'the catalogue model is picked');
            await page.waitForFunction(() => !document.getElementById('ay-brain').open);

            // First goal from a starter, in the browser.
            await clickUntil(() => page.locator('.ay-starter[data-lane="brief_me"]').click(),
                () => page.evaluate(() => document.getElementById('ay-goal-editor')?.open === true), 'the goal editor opens');
            await page.locator('#ay-goal-form [name=text]').fill('Brief me on ferry prices');
            await page.locator('#ay-goal-form [name=start]').fill('0');
            await page.locator('#ay-goal-form [name=end]').fill('24');
            await page.locator('#ay-goal-form button[type=submit], #ay-goal-form button:not([type])').first().click();
            await page.waitForFunction(() => !document.getElementById('ay-goal-editor').open);
            await page.waitForFunction(() => document.getElementById('ay-goals').textContent.includes('Brief me on ferry prices'));
            const goal = (await api(bea, '/goals')).json().find((g) => g.text === 'Brief me on ferry prices');
            assert.ok(goal, 'the goal the browser created is the goal the API holds');

            // That goal's own model, from the same sheet.
            await clickUntil(async () => { await page.locator('.ay-more > summary').click(); await page.locator('[data-ovk-sheet="#ay-brain"]').click(); }, brainOpen, 'the Brain sheet reopens');
            await page.locator('#ay-brain-goal').selectOption(goal.id);
            await clickUntil(() => page.locator('#ay-brain [data-brain="auto"]').click(),
                async () => { const g = (await api(bea, '/goals')).json().find((x) => x.id === goal.id); return !!g && g.brain_override === 'auto'; }, 'the goal model is picked');
            await page.waitForFunction(() => !document.getElementById('ay-brain').open);

            // Another person cannot touch either choice.
            assert.equal((await api(other, '/goals/' + goal.id, { brain_override: 'openvibe' }, 'PATCH')).status, 404);
            assert.notEqual((await api(other)).json().brain, MODEL, 'the catalogue pick is that person\'s alone');

            // Resume in the browser, then the first real run asks its first question.
            await clickUntil(() => page.locator('[data-action="resume"]').click(),
                async () => (await api(bea)).json().enabled === true, 'the Actor resumes');
            t.providers.reset(); t.providers.state.smart = 'tool';
            t.providers.state.script = [{ content: 'I need your preferred city.', tool_calls: [{ id: 'ask_1', type: 'function', function: {
                name: 'ask_person', arguments: JSON.stringify({ kind: 'answer_question', text: 'Which city should I research?', options: ['Paris', 'Berlin'] }),
            } }] }];
            const ids = await t.ctx.day.tick();
            assert.equal(ids.length, 1, 'the resumed Actor starts the browser-created goal');
            const ask = await until(async () => (await t.ctx.day.asks(owner))[0], 'the first Ask');
            // As in test/actor-day.test.js: answer once the run has parked on its Ask (its checkpoint saved), so the
            // answer resumes that run instead of waiting for the next day tick.
            const parked = await t.ctx.s.db.maybe('SELECT wait_id FROM actor_day_asks WHERE id=$1', [ask.id]);
            await until(async () => { const w = await t.ctx.waits.get(parked.wait_id); return w && w.remaining_ms != null; }, 'the run parks on its Ask');
            await page.reload({ waitUntil: 'commit', timeout: 60000 });
            await page.waitForSelector(`[data-answer="${ask.id}"][data-text="Berlin"]`, { timeout: 60000, state: 'attached' });
            await painted(page, theme, cell + ' (the Ask)');
            await clickUntil(() => page.locator(`[data-answer="${ask.id}"][data-text="Berlin"]`).click(),
                async () => (await t.ctx.day.asks(owner)).length === 0, 'the Ask is answered');
            const end = await t.waitFor(ids[0]);
            assert.equal(end.state, 'succeeded', end.error_detail);
            // The answer the person clicked, recorded against this Ask, is what the resumed model received. The old
            // check (any request mentioning Berlin) also passed on the question's own choices; this one fails on a
            // wrong or missing answer in the very requests recorded here (test/helpers/ask-answer.js).
            const recorded = await t.ctx.s.db.maybe('SELECT answered FROM actor_day_asks WHERE id=$1', [ask.id]);
            assert.equal(recorded.answered.text, 'Berlin', 'the Ask durably records the browser answer');
            assertAnswerReached(t.providers.requests, ask.id, 'Berlin', 'Paris');
            const journal = (await api(bea, '/journal')).json();
            assert.ok(journal.items.some((x) => x.task_id === ids[0] && x.goal_id === goal.id), 'the journal keeps the first run under its goal');
            assert.equal((await t.ctx.day.asks(owner)).length, 0, 'the answered Ask is gone');
            assert.deepEqual(errors, []);
        } finally { await context.close(); }
    }
    try {
        browser = await playwright.chromium.launch({ executablePath: chromePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
        for (const [width, themeId] of [[390, 'vibe'], [390, 'paper'], [1280, 'vibe'], [1280, 'paper']]) await onboard(width, themeId);
    } finally { if (browser) await browser.close(); await t.close(); }
})().then(() => done()).catch((e) => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
