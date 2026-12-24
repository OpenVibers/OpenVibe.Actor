'use strict';
/** A0–A3: Actor's real home, sign-in door and personal page across accounts, widths and themes. */
const assert = require('node:assert/strict');
const { findChrome, launch, openPage, eventually } = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { boot } = require('./helpers/boot');

const chrome = findChrome();
if (!chrome || process.env.OV_SKIP_BROWSER === '1') {
    if (process.env.OV_REQUIRE_ACTOR_VERIFY_BROWSER === '1') {
        throw Error('Chromium is required for Actor page verification; set CHROME_BIN and do not set OV_SKIP_BROWSER');
    }
    process.stdout.write('actor-verify-pages-chrome: skipped (Chromium unavailable or disabled; set CHROME_BIN)\n');
    process.exit(0);
}

const people = [
    { key: 'lea', name: 'Lea’s Actor', goal: 'Find remote design roles that fit my portfolio',
        journal: 'Comparing three remote design roles with your experience.' },
    { key: 'sam', name: 'Sam’s Actor', goal: 'Read the weekly garden club notices',
        journal: 'The garden club moved its seed exchange to Saturday.' },
];
const sections = ['ay-now', 'ay-today', 'ay-goals', 'ay-money', 'ay-computer'];

async function seed(t, person) {
    const user = t.network.addUser(person.key);
    const actor = await t.ctx.day.ensure('user:' + user.subject);
    await t.ctx.day.update(actor.owner, { name: person.name });
    await t.ctx.day.saveGoal(actor.owner, { text: person.goal, lane: 'custom' });
    const [goal] = await t.ctx.day.goals(actor.owner);
    assert.equal(goal.text, person.goal);
    const { s } = t.ctx;
    await s.db.query('INSERT INTO actor_day_journal(id,actor_id,goal_id,owner,text,cost_usd,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [s.newId('ajr'), actor.id, goal.id, actor.owner, person.journal, 0, s.iso()]);
    return user;
}

function noPrivateWords(text, hiddenPeople, where) {
    for (const p of hiddenPeople) {
        for (const word of [p.goal, p.journal]) assert.ok(!text.includes(word), where + ': another account’s private fixture appeared');
    }
}

// Check the actual browser document, not a local HTML imitation. Wait for content and the
// pinned Shared theme loader, not for unrelated subresources to finish.
async function rendered(page, base, path, ready, theme, width, where, canonical = path) {
    const url = base + path;
    page.state.doc = null;
    page.state.errors.length = 0;
    assert.ok(!(await page.send('Page.navigate', { url })).errorText, where + ': navigation');
    const probe = `(() => {
        const root = document.documentElement;
        return [location.href, document.readyState, [...document.querySelectorAll(${JSON.stringify(ready)})].some((node) => node.getClientRects().length),
            window.OpenVibeThemeLoader?.getCurrent(), root.dataset.theme, root.dataset.themeMode,
            getComputedStyle(root).getPropertyValue('--bg-primary').trim()];
    })()`;
    await eventually(async () => {
        assert.equal(page.state.doc?.status, 200, where + ': document status');
        const [at, state, visible, stored, painted, mode, bg] = await page.evaluate(probe);
        assert.equal(page.state.doc?.url, url, where + ': served document URL');
        assert.ok(at === url || at === base + canonical, where + ': browser URL ' + at);
        assert.notEqual(state, 'loading', where + ': document ready');
        assert.equal(visible, true, where + ': visible content');
        assert.deepEqual([stored, painted, mode, bg], [theme.id, theme.id, theme.mode, theme.variables['--bg-primary']], where + ': stored and painted theme');
    }, { timeout: 12000 });
    const [outer, client, scroll] = await page.evaluate('[innerWidth, document.documentElement.clientWidth, document.documentElement.scrollWidth]');
    assert.equal(outer, width, where + ': viewport width');
    assert.equal(scroll, client, where + ': no horizontal overflow (desktop scrollbars may narrow the document)');
}

function assertNoPageErrors(page, where) {
    assert.deepEqual(page.state.errors.filter((error) => error.source === 'exception'), [], where + ': uncaught page errors');
}

(async () => {
    const started = Date.now();
    const t = await boot({ now: () => started });
    let browser;
    try {
        t.config.baseUrl = t.base;
        const actors = [];
        for (const person of people) actors.push({ ...person, user: await seed(t, person) });
        browser = await launch({ bin: chrome, args: [
            '--disable-dev-shm-usage', '--disable-gpu', '--disable-vulkan', '--use-gl=disabled',
            '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        ] });
        for (const width of [390, 1280]) for (const id of ['paper', 'vibe']) {
            const theme = BUILTIN_THEMES.find((v) => v.id === id);
            assert.ok(theme, 'the pinned Shared theme must exist: ' + id);
            const context = await browser.newContext();
            try {
                const page = await openPage(browser, context, { width, height: 900, block: ['https://*'] });
                await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme.mode }] });
                const settings = { ov_theme: JSON.stringify({ id, variables: theme.variables, at: Date.now() }),
                    ov_display: JSON.stringify({ seasonal: 'off', scheme: 'manual' }) };
                await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `if (location.origin === ${JSON.stringify(t.base)}) {
                    for (const [key, value] of Object.entries(${JSON.stringify(settings)})) localStorage.setItem(key, value);
                }` });
                await page.send('Network.setCookie', { name: 'ov_theme_id', value: id, url: t.base });
                // Reuse the tab to check an ordinary account switch as well as initial sign-in. The
                // contexts for different widths/themes cannot borrow each other's cookies or look.
                for (const viewer of [null, ...actors]) {
                    const where = width + 'px ' + id + ' ' + (viewer?.key || 'guest');
                    if (viewer) {
                        const [name, ...value] = t.signIn(viewer.user).split('=');
                        assert.equal((await page.send('Network.setCookie', { name, value: value.join('='), url: t.base })).success, true,
                            where + ': local fixture account cookie');
                    }
                    // Signed-in / is the real messenger, whose browser canonicalizes to /chat.
                    // Guests must instead see the public pitch and its sign-in action.
                    await rendered(page, t.base, '/', viewer ? '.chat[data-chat], .ac-messenger' : '.ovk-stats',
                        theme, width, where + ' home', viewer ? '/chat' : '/');
                    const home = await page.evaluate(`({ hero: document.querySelector('h1')?.innerText, text: document.body.innerText,
                        signIn: [...document.querySelectorAll('a')].some(a => a.textContent.trim() === 'Sign in to start your Actor') })`);
                    if (!viewer) {
                        assert.match(home.hero, /Your agents\./, where + ': public hero');
                        assert.equal(home.signIn, true, where + ': guest sign-in call to action');
                    }
                    noPrivateWords(home.text, actors, where + ' home DOM');
                    const homeRes = await t.get('/', { as: viewer?.user });
                    assert.equal(homeRes.status, 200, where + ': home HTTP status');
                    if (viewer) assert.match(homeRes.headers.get('cache-control') || '', /\bprivate\b.*\bno-store\b/, where + ': private messenger');
                    noPrivateWords(homeRes.text, actors, where + ' home response');
                    assertNoPageErrors(page, where + ' home');

                    // The guest redirect is tested at the HTTP layer; the next hop is the separate OAuth page.
                    const own = await t.get('/you', { as: viewer?.user });
                    if (!viewer) {
                        assert.equal(own.status, 302, where + ': signed-out /you redirect');
                        assert.equal(own.headers.get('location'), '/auth/login?next=%2Fyou', where + ': sign-in return URL');
                        noPrivateWords(own.text, actors, where + ' /you redirect response');
                    } else {
                        assert.equal(own.status, 200, where + ': /you HTTP status');
                        assert.match(own.headers.get('cache-control') || '', /\bprivate\b.*\bno-store\b/, where + ': private response');
                        await rendered(page, t.base, '/you', '#ay-now', theme, width, where + ' /you');
                        const mine = await page.evaluate(`({ sections: ${JSON.stringify(sections)}.map(id => document.querySelectorAll('#'+id).length),
                            name: document.querySelector('#ay-header .ay-name-button').innerText,
                            goal: document.querySelector('#ay-goals')?.innerText, journal: document.querySelector('#ay-today')?.innerText,
                            text: document.body.innerText })`);
                        assert.deepEqual(mine.sections, sections.map(() => 1), where + ': Now, Today, Goals, Money and Computer');
                        assert.equal(mine.name, viewer.name, where + ': own actor');
                        assert.ok(mine.goal?.includes(viewer.goal), where + ': own visible goal');
                        assert.ok(mine.journal?.includes(viewer.journal), where + ': own visible journal line');
                        const others = actors.filter((p) => p !== viewer);
                        noPrivateWords(own.text, others, where + ' /you response');
                        noPrivateWords(mine.text, others, where + ' /you DOM');
                        assertNoPageErrors(page, where + ' /you');
                    }
                    process.stdout.write('Verified / and /you: ' + where + '\n');
                }
                await page.close();
            } finally { await context.dispose(); }
        }
        process.stdout.write('actor-verify-pages-chrome: 24 mounted route checks passed\n');
    } finally {
        try { if (browser) await browser.close(); } finally { await t.close(); }
    }
})().catch((e) => { process.stderr.write((e.stack || String(e)) + '\n'); process.exitCode = 1; });
