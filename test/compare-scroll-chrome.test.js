'use strict';
/**
 * Compare pages under ov-scroll (reviews of #873), in real headless Chrome, at 390 and 1280 in Paper and Vibe:
 *  - two-runs compare (/tasks/:a/compare/:b): the answer panels are capped by task.css (compare.css never loads
 *    there). A long answer scrolls inside its panel under the overlay rail (scrolled to 221 px, the thumb follows),
 *    and a short one fits.
 *  - ways compare (/compare/:id): the poll swaps only changed cards. Shared decorates a live card (ov-scroll's rail,
 *    and the navbar's tabindex + data-ov-scroll-focus on a box that scrolls), which must not read as a change.
 *    Unchanged polls keep both cards; a sibling update swaps only that card and attaches its rail at once.
 *    An update to the active card preserves its answer's scroll (221) and either the scroller or its focused citation.
 *
 * Hosted CI runs it (OV_REQUIRE_ACTOR_SCROLL_BROWSER=1 makes a missing Chrome fail). Elsewhere it is skipped (exit 0)
 * without Chrome, or with OV_SKIP_BROWSER=1.
 */
const assert = require('assert');
const { findChrome } = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { boot, check, done } = require('./helpers/boot');

const CHROME = findChrome();
if (!CHROME || process.env.OV_SKIP_BROWSER === '1') {
    if (process.env.OV_REQUIRE_ACTOR_SCROLL_BROWSER === '1') throw Error('Chrome is required for the compare scroll regression; set CHROME_BIN');
    console.log('compare-scroll-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}
const { chromium } = require('playwright-core');

const SAME = { 'sec-fetch-site': 'same-origin' };
const SHORT = 'Short answer.';
const LONG = Array.from({ length: 120 }, (_, i) => `Long answer paragraph ${i}: enough words here to wrap across several lines on screen so the panel must scroll internally.`).join('\n\n');
const SCROLL = 221;
const CASES = [];
for (const theme of ['paper', 'vibe']) for (const width of [390, 1280]) CASES.push({ theme, width });

// The theme is the person's saved choice before the first document; the page's own Shared loader paints it.
function themeState(base, theme) {
    const at = Date.now();
    return { cookies: [], origins: [{ origin: new URL(base).origin, localStorage: [
        { name: 'ov_theme', value: JSON.stringify({ id: theme.id, variables: theme.variables, at }) },
        { name: 'ov_display', value: JSON.stringify({ seasonal: 'off', scheme: 'manual', motion: 'off', at }) },
    ] }] };
}

// The real comparison page, held in the "working" state so compare.js polls, with a long answer in the first card
// (no link inside, so the navbar makes the box itself focusable) and the short one in the second.
function workingPage(served) {
    const working = served.replace('data-cmp-state="done"', 'data-cmp-state="working"');
    assert.notStrictEqual(working, served, 'the served page says done; the test holds it in working state so compare.js polls');
    const open = '<div class="cmp-answer" data-ov-scroll="overlay">';
    const at = working.indexOf(open);
    assert.ok(at > 0, 'the ways compare page has answer panels');
    const end = working.indexOf('</div>\n<footer>', at);
    const long = LONG.split('\n\n').map((p) => `<p>${p}</p>`).join('');
    const page = working.slice(0, at + open.length) + long + working.slice(end);
    // The other side changes: new words in its answer, and (where the server draws one) a new revision.
    const second = page.indexOf(open, page.indexOf(open) + open.length);
    assert.ok(second > 0, 'two answer panels');
    let variant = page.slice(0, second + open.length) + '<p>CHANGEDMARKER</p>' + page.slice(second + open.length);
    const card2 = variant.lastIndexOf('<article', second);
    const head = variant.slice(card2, variant.indexOf('>', card2) + 1);
    variant = variant.replace(head, head.replace(/data-cmp-rev="[0-9a-f]+"/, 'data-cmp-rev="ffffffffffffffff"'));
    const reviseFirst = (body, rev, stateTo) => {
        const start = body.lastIndexOf('<article', body.indexOf(open));
        const end = body.indexOf('</article>', start);
        assert.ok(start > 0 && end > start, 'first card bounds');
        const before = body.slice(start, end);
        const changed = before.replace(/data-cmp-rev="[0-9a-f]+"/, 'data-cmp-rev="' + rev + '"')
            .replace(/<span class="cmp-state">[^<]*<\/span>/, '<span class="cmp-state">' + stateTo + '</span>');
        assert.notStrictEqual(changed, before);
        assert.ok(changed.includes('<span class="cmp-state">' + stateTo + '</span>'), 'fixture changes the first status');
        return body.slice(0, start) + changed + body.slice(end);
    };
    const scroller = reviseFirst(variant, 'aaaaaaaaaaaaaaaa', 'Checking');
    const guide = '<a href="/help">Read the guide</a>';
    const linked = reviseFirst(scroller.replace('Long answer paragraph 5:', guide + ' Long answer paragraph 5:'),
        'bbbbbbbbbbbbbbbb', 'Working');
    const statusOnly = reviseFirst(linked, 'cccccccccccccccc', 'Done');
    return { page, variant, scroller, linked, statusOnly };
}

(async () => {
    const answers = [SHORT, LONG];
    const loop = {
        close: async () => {},
        run: async () => ({ text: answers.length ? answers.shift() : 'Done.', sources: [], evidence: [], model: 'fake' }),
    };
    const t = await boot({ loop });
    const kim = t.network.addUser('compare-scroll-kim');
    const [cookieName, ...rest] = t.signIn(kim).split('=');
    const makeTask = async (text) => {
        const res = await t.get('/api/v1/tasks', { as: kim, json: { task: text }, headers: SAME });
        assert.strictEqual(res.status, 201, res.text);
        const body = res.json();
        return await t.waitFor((body.task && body.task.id) || body.id);
    };

    let browser;
    try {
        let cmpId;
        await check('seed: a graded ways comparison', async () => {
            const r = await t.get('/api/v1/comparisons', { as: kim, headers: SAME, json: { task: 'Which framework fits?', engines: [{ kind: 'model' }, { kind: 'decisions' }] } });
            assert.strictEqual(r.status, 201, r.text);
            const cmp = r.json();
            cmpId = cmp.id;
            for (const x of cmp.sides) await t.waitFor(x.task_id);
            const got = (await t.get(`/api/v1/comparisons/${cmpId}`, { as: kim })).json();
            assert.strictEqual(got.done, true, JSON.stringify(got.judged));
        });

        let shortId;
        let longId;
        await check('seed: a short run and a long run', async () => {
            shortId = (await makeTask('give a short answer')).id;
            longId = (await makeTask('give a long answer')).id;
        });

        let pages;
        await check('seed: the ways page, held working, with a long first answer', async () => {
            const res = await t.get(`/compare/${cmpId}`, { as: kim });
            assert.strictEqual(res.status, 200);
            pages = workingPage(res.text);
        });

        browser = await chromium.launch({ executablePath: CHROME, headless: true, args: [
            '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-background-networking', '--no-proxy-server',
            '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        ] });

        // One context per case, all at once (each waits on compare.js's 3 s polls; one after another would not fit the
        // runner's minute).
        const runCase = async ({ theme, width }) => {
            const name = `${theme} ${width}`;
            const preset = BUILTIN_THEMES.find((v) => v.id === theme);
            assert.ok(preset, 'the pinned Shared theme exists: ' + theme);
            const ctx = await browser.newContext({ viewport: { width, height: width < 700 ? 844 : 900 }, hasTouch: width < 700,
                colorScheme: preset.mode, storageState: themeState(t.base, preset) });
            await ctx.addCookies([{ name: cookieName, value: rest.join('='), url: t.base }, { name: 'ov_theme_id', value: preset.id, url: t.base }]);
            const errors = [];
            const ways = `${t.base}/compare/${cmpId}`;
            let responsePage = pages.page;
            let served = 0;
            await ctx.route('**/*', (route) => {
                const url = route.request().url();
                if (url === ways) {
                    const poll = ++served;
                    const body = responsePage.replace('data-cmp-state="working">', 'data-cmp-state="working">'
                        + '<span hidden data-fixture-poll="' + poll + '"></span>');
                    return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body });
                }
                return url.startsWith(t.base + '/') ? route.continue() : route.abort();
            });
            const page = await ctx.newPage();
            page.setDefaultTimeout(15000);
            page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
            page.on('console', (m) => { if (m.type() === 'error' && !/favicon|Failed to load resource/.test(m.text())) errors.push(`${name}: ${m.text()}`); });
            const painted = () => page.waitForFunction((id) => document.documentElement.getAttribute('data-theme') === id, preset.id).catch(async () => {
                assert.fail(`${name}: the ${preset.id} theme never painted (data-theme=${await page.evaluate(() => document.documentElement.getAttribute('data-theme'))})`);
            });
            try {
                // ── two-runs compare: short fits, long is capped, has its rail and scrolls ──
                const res = await page.goto(`${t.base}/tasks/${shortId}/compare/${longId}`, { waitUntil: 'domcontentloaded' });
                assert.strictEqual(res.status(), 200, name);
                await painted();
                await page.waitForFunction(() => document.querySelectorAll('.cmp-panel-answer .cmp-answer > .ovs-rail').length === 2);
                const panels = await page.evaluate(() => [...document.querySelectorAll('.cmp-panel-answer .cmp-answer')].map((el) => ({
                    clientHeight: el.clientHeight, scrollHeight: el.scrollHeight, fits: el.classList.contains('ovs-fits'),
                    marked: el.getAttribute('data-ov-scroll') === 'overlay',
                })));
                const [short, long] = panels;
                assert.ok(long.marked && short.marked, `${name}: both panels are overlay scrollers`);
                assert.ok(long.scrollHeight > long.clientHeight + SCROLL, `${name}: the long answer overflows its panel: ${JSON.stringify(long)}`);
                assert.ok(long.clientHeight <= 450, `${name}: the long panel is capped at 28rem, not page-tall: ${JSON.stringify(long)}`);
                assert.ok(!long.fits, `${name}: ov-scroll knows the long one scrolls: ${JSON.stringify(panels)}`);
                assert.ok(short.scrollHeight <= short.clientHeight + 1, `${name}: the short answer fits without scrolling: ${JSON.stringify(short)}`);
                await page.evaluate((y) => { document.querySelectorAll('.cmp-panel-answer .cmp-answer')[1].scrollTop = y; }, SCROLL);
                await page.waitForFunction(() => {
                    const el = document.querySelectorAll('.cmp-panel-answer .cmp-answer')[1];
                    const m = /translateY\((\d+(?:\.\d+)?)px\)/.exec(el.querySelector('.ovs-thumb').style.transform);
                    return m && Number(m[1]) > 0;
                });
                assert.strictEqual(await page.evaluate(() => document.querySelectorAll('.cmp-panel-answer .cmp-answer')[1].scrollTop), SCROLL, `${name}: the long two-runs answer scrolls inside its panel`);

                // ── ways compare: unchanged polls keep the decorated long card, its scroll and the focus ──
                await page.goto(ways, { waitUntil: 'domcontentloaded' });
                await painted();
                // Shared's navbar makes the overflowing answer focusable (tabindex + data-ov-scroll-focus) once the page
                // settles: the decoration that made every poll look like a change.
                await page.waitForFunction(() => {
                    const a = document.querySelector('.cmp-sides > * .cmp-answer');
                    return a && a.querySelector(':scope > .ovs-rail') && a.hasAttribute('data-ov-scroll-focus') && a.getAttribute('tabindex') === '0';
                });
                const ready = await page.evaluate((y) => {
                    const cards = document.querySelectorAll('.cmp-sides > *');
                    window.__card0 = cards[0];
                    window.__card1 = cards[1];
                    const long = cards[0].querySelector('.cmp-answer');
                    const short = cards[1].querySelector('.cmp-answer');
                    long.scrollTop = y;
                    long.focus();
                    return { top: long.scrollTop, focused: document.activeElement === long, overflow: long.scrollHeight > long.clientHeight + y,
                        longFits: long.classList.contains('ovs-fits'), shortFits: short.scrollHeight <= short.clientHeight + 1, shortRail: !!short.querySelector(':scope > .ovs-rail') };
                }, SCROLL);
                assert.deepStrictEqual(ready, { top: SCROLL, focused: true, overflow: true, longFits: false, shortFits: true, shortRail: true },
                    `${name}: the long answer overflows, scrolled and focused; the short one fits under its rail`);
                // Wait for the poll's DOM update, not merely for the response to be served.
                await page.waitForFunction((n) => Number(document.querySelector('[data-cmp-state] [data-fixture-poll]')?.dataset.fixturePoll) >= n, served + 2);
                const kept = await page.evaluate(() => {
                    const cards = document.querySelectorAll('.cmp-sides > *');
                    const long = cards[0].querySelector('.cmp-answer');
                    return { card0Same: cards[0] === window.__card0, card1Same: cards[1] === window.__card1, top: long.scrollTop,
                        focused: document.activeElement === long };
                });
                assert.deepStrictEqual(kept, { card0Same: true, card1Same: true, top: SCROLL, focused: true },
                    `${name}: unchanged polls keep both cards, the long answer's scroll and the focus`);

                // ── ways compare: the other side changes; only it is swapped, with its rail on as it lands ──
                await page.evaluate(() => {
                    window.__landed = null;
                    new MutationObserver((records) => {
                        for (const r of records) for (const n of r.addedNodes) {
                            if (n.nodeType === 1 && n.textContent.includes('CHANGEDMARKER') && !window.__landed) {
                                window.__landed = { rail: !!n.querySelector('.cmp-answer > .ovs-rail') };
                            }
                        }
                    }).observe(document.querySelector('.cmp-sides'), { childList: true });
                });
                responsePage = pages.variant;
                await page.waitForFunction(() => !!window.__landed);
                const after = await page.evaluate(() => {
                    const cards = document.querySelectorAll('.cmp-sides > *');
                    const long = cards[0].querySelector('.cmp-answer');
                    return { card0Same: cards[0] === window.__card0, card1Same: cards[1] === window.__card1,
                        changed: cards[1].textContent.includes('CHANGEDMARKER'), railOnLanding: window.__landed.rail,
                        top: long.scrollTop, focused: document.activeElement === long };
                });
                assert.deepStrictEqual(after, { card0Same: true, card1Same: false, changed: true, railOnLanding: true, top: SCROLL, focused: true },
                    `${name}: only the changed card is swapped, its rail attached as it lands; the long card keeps its scroll and focus`);
                // Now change the focused side itself. First restore focus to the answer scroller, then test a
                // link inside that answer on a status-only update (the server's new card still contains the same link).
                await page.evaluate(() => { window.__sibling = document.querySelectorAll('.cmp-sides > *')[1]; });
                responsePage = pages.scroller;
                await page.waitForFunction(() => document.querySelector('.cmp-sides > *').dataset.cmpRev === 'aaaaaaaaaaaaaaaa');
                const focusState = () => page.evaluate(() => {
                    const [first, sibling] = document.querySelectorAll('.cmp-sides > *');
                    const answer = first.querySelector('.cmp-answer');
                    const link = answer.querySelector('a[href="/help"]');
                    return { siblingSame: sibling === window.__sibling, top: answer.scrollTop,
                        scrollerFocused: document.activeElement === answer, linkFocused: !!link && document.activeElement === link,
                        rails: answer.querySelectorAll(':scope > .ovs-rail').length };
                });
                assert.deepStrictEqual(await focusState(),
                    { siblingSame: true, top: SCROLL, scrollerFocused: true, linkFocused: false, rails: 1 },
                    `${name}: a changed, focused answer restores its own scroll and focus without replacing the sibling`);

                responsePage = pages.linked;
                await page.waitForFunction(() => document.querySelector('.cmp-sides > *').dataset.cmpRev === 'bbbbbbbbbbbbbbbb');
                // The focused scroller's answer gained a link: the keyboard stays on that answer, not on the body.
                assert.deepStrictEqual(await focusState(),
                    { siblingSame: true, top: SCROLL, scrollerFocused: true, linkFocused: false, rails: 1 },
                    `${name}: an answer that gains a link keeps its scroll and the scroller's focus`);
                await page.evaluate((y) => {
                    const answer = document.querySelector('.cmp-sides > * .cmp-answer');
                    answer.scrollTop = y;
                    answer.querySelector('a[href="/help"]').focus({ preventScroll: true });
                }, SCROLL);
                assert.equal((await focusState()).linkFocused, true, `${name}: the citation was focused before the poll`);
                responsePage = pages.statusOnly;
                await page.waitForFunction(() => document.querySelector('.cmp-sides > *').dataset.cmpRev === 'cccccccccccccccc');
                assert.deepStrictEqual(await focusState(),
                    { siblingSame: true, top: SCROLL, scrollerFocused: false, linkFocused: true, rails: 1 },
                    `${name}: a status-only update keeps the equivalent citation focused and preserves scroll`);
                assert.deepStrictEqual(errors, [], 'no page errors');
                console.log(`compare-scroll-chrome ${name}: two-runs capped; ways polls retain scroll ${SCROLL}, sibling, rail and scroller or citation focus`);
            } finally {
                await ctx.close();
            }
        };
        await check('two-runs short/overflow and ways unchanged/changed polls at 390 and 1280 in Paper and Vibe', async () => {
            const results = await Promise.allSettled(CASES.map(runCase));
            const failed = results.filter((r) => r.status === 'rejected').map((r) => r.reason && r.reason.stack ? r.reason.stack : String(r.reason));
            assert.deepStrictEqual(failed, [], failed.join('\n\n'));
        });

        done();
    } catch (e) {
        console.error(e);
        process.exitCode = 1;
    } finally {
        if (browser) await browser.close();
    }
})();
