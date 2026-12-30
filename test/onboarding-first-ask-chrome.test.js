'use strict';
// A4-A5 (item 43): the whole fresh browser onboarding to the first Ask, end to end in a real browser — a new person
// opens /you, picks an Exchange catalogue model in the Brain sheet, creates their first goal from a starter, resumes
// the Actor, sets that goal's own model, answers the first Ask the page shows them, and the run finishes with the
// answer durably in the resumed model and the journal. test/actor-day.test.js proves the same steps over the API;
// test/actor-page-chrome.test.js drives the page with a stubbed ask. This file drives the real run through the page,
// at 390px and 1280px in Shared's Paper and Vibe themes (each asserted as painted, not just requested), with a fresh
// person per combination.
//
// Runs wherever there is a Chrome (openvibe-shared/browser-harness through test/helpers/chrome.js): skipped without
// one or with OV_SKIP_BROWSER=1, and an error without one under OV_REQUIRE_BROWSER=1 (the onboarding-browser CI job).
const assert = require('assert');
const crypto = require('crypto');
const { boot, done } = require('./helpers/boot');
const { assertAnswerReached } = require('./helpers/ask-answer');
const chrome = require('./helpers/chrome');
chrome.needChrome('onboarding-first-ask-chrome');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const SAME = { 'sec-fetch-site': 'same-origin' };
const REFUSED = /Content Security Policy|Refused to|Uncaught/i;
async function until(fn, what) {
    return chrome.eventually(async () => { const v = await fn(); if (!v) throw new Error('timed out waiting for ' + what); return v; }, { timeout: 15000 });
}
// The theme as Shared painted it: the stored choice is the current theme, on the root, in its mode and colours.
// Requesting a theme is not enough (an earlier version asked for Daylight in the light cells and never checked).
function themeStorage(theme) {
    const at = Date.now();
    return { ov_theme: JSON.stringify({ id: theme.id, variables: theme.variables, at }), ov_display: JSON.stringify({ seasonal: 'off', scheme: 'manual', at }) };
}
async function painted(page, theme, label) {
    const want = { id: theme.id, mode: theme.mode, bg: theme.variables['--bg-primary'] };
    const read = () => page.evaluate(`(() => { const root = document.documentElement; return {
        id: typeof window.OpenVibeThemeLoader?.getCurrent === 'function' ? window.OpenVibeThemeLoader.getCurrent() : null,
        root: root.getAttribute('data-theme'), mode: root.getAttribute('data-theme-mode'),
        bg: getComputedStyle(root).getPropertyValue('--bg-primary').trim() }; })()`);
    const ok = (p) => p.id === want.id && p.root === want.id && p.mode === want.mode && p.bg === want.bg;
    const got = await chrome.eventually(async () => { const p = await read(); if (!ok(p)) throw new Error('not painted yet'); return p; }, { timeout: 15000 }).catch(read);
    assert.ok(ok(got), `${label}: Shared painted ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
}
// A click lands only once the page's scripts have attached their handlers; until then it is a no-op in the sheet.
// Retry on the observable outcome, bounded, instead of waiting for a load event the shared scripts delay.
async function clickUntil(click, done, what) {
    await chrome.eventually(async () => {
        if (await done()) return;
        await click();
        await chrome.eventually(async () => { if (!(await done())) throw new Error('timed out clicking until ' + what); }, { timeout: 1500 });
    }, { timeout: 20000 });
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
        const page = await chrome.tab(browser, { base: t.base, width, height: 900, scheme: theme.mode, storage: themeStorage(theme),
            cookies: [chrome.cookie(t.signIn(bea)), { name: 'ov_theme_id', value: theme.id }] });
        try {
            await page.open('/you', { maxMs: 60000 });
            await page.waitFor('#ay-now', { timeout: 60000 });
            await page.until('Boolean(window.OpenVibeThemeLoader)', { timeout: 60000 });
            await painted(page, theme, cell);
            assert.ok(await page.count('#ay-now'), 'the Actor page loads for a fresh person');
            assert.ok(await page.scrollWidth() <= width, `no horizontal overflow at ${cell}`);
            assert.equal((await api(bea)).json().brain, 'auto', 'a fresh Actor starts on Auto');

            // Brain: pick the catalogue model from the sheet the Model button opens.
            const brainOpen = () => page.evaluate("document.getElementById('ay-brain')?.open === true");
            await clickUntil(async () => { await page.click('.ay-more > summary'); await page.click('[data-ovk-sheet="#ay-brain"]'); }, brainOpen, 'the Brain sheet opens');
            const brainButton = `#ay-brain [data-brain="${MODEL}"]`;
            assert.ok(await page.count(brainButton), 'the catalogue model is offered in the Brain sheet');
            assert.ok((await page.innerText(brainButton)).includes('$0.42/hour of work'), 'its price is named where it is picked');
            await clickUntil(() => page.click(brainButton), async () => (await api(bea)).json().brain === MODEL, 'the catalogue model is picked');
            await page.until("!document.getElementById('ay-brain').open", { what: 'the Brain sheet to close' });

            // First goal from a starter, in the browser.
            await clickUntil(() => page.click('.ay-starter[data-lane="brief_me"]'),
                () => page.evaluate("document.getElementById('ay-goal-editor')?.open === true"), 'the goal editor opens');
            await page.fill('#ay-goal-form [name=text]', 'Brief me on ferry prices');
            await page.fill('#ay-goal-form [name=start]', '0');
            await page.fill('#ay-goal-form [name=end]', '24');
            await page.click('#ay-goal-form button[type=submit], #ay-goal-form button:not([type])');
            await page.until("!document.getElementById('ay-goal-editor').open", { what: 'the goal editor to close' });
            await page.until("document.getElementById('ay-goals').textContent.includes('Brief me on ferry prices')", { what: 'the new goal on the page' });
            const goal = (await api(bea, '/goals')).json().find((g) => g.text === 'Brief me on ferry prices');
            assert.ok(goal, 'the goal the browser created is the goal the API holds');

            // That goal's own model, from the same sheet.
            await clickUntil(async () => { await page.click('.ay-more > summary'); await page.click('[data-ovk-sheet="#ay-brain"]'); }, brainOpen, 'the Brain sheet reopens');
            await page.select('#ay-brain-goal', goal.id);
            await clickUntil(() => page.click('#ay-brain [data-brain="auto"]'),
                async () => { const g = (await api(bea, '/goals')).json().find((x) => x.id === goal.id); return !!g && g.brain_override === 'auto'; }, 'the goal model is picked');
            await page.until("!document.getElementById('ay-brain').open", { what: 'the Brain sheet to close' });

            // Another person cannot touch either choice.
            assert.equal((await api(other, '/goals/' + goal.id, { brain_override: 'openvibe' }, 'PATCH')).status, 404);
            assert.notEqual((await api(other)).json().brain, MODEL, 'the catalogue pick is that person\'s alone');

            // Resume in the browser, then the first real run asks its first question.
            await clickUntil(() => page.click('[data-action="resume"]'),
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
            await page.open('/you', { maxMs: 60000 });
            await page.waitFor(`[data-answer="${ask.id}"][data-text="Berlin"]`, { timeout: 60000 });
            await painted(page, theme, cell + ' (the Ask)');
            await clickUntil(() => page.click(`[data-answer="${ask.id}"][data-text="Berlin"]`),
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
            assert.deepEqual(page.errors(REFUSED), []);
        } finally { await page.close(); }
    }
    try {
        browser = await chrome.launch();
        for (const [width, themeId] of [[390, 'vibe'], [390, 'paper'], [1280, 'vibe'], [1280, 'paper']]) await onboard(width, themeId);
    } finally { if (browser) await browser.close(); await t.close(); }
})().then(() => done()).catch((e) => { process.stderr.write((e.stack || String(e)) + '\n'); process.exit(1); });
