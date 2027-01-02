'use strict';
// A routine's versions and its repair on the agent's Teach tab (plan item 310): each version newest first, Approve on
// one that waits, and after a not_found or ambiguous stop the repair on offer: what an earlier version that worked
// matched, or a selector the person writes. A repair is a new version that waits for Approve; Approve or a repair sent
// twice is still one; a failed read is said, never shown as "no routines". Then the same two buttons in a real browser
// at 390 and 1280 px, light and dark: 44 px tall, not covered, no sideways scroll, and they do what they say.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const personal = require('../server/agents/personal');
const routines = require('../server/teach/routines');

const SAME = { 'sec-fetch-site': 'same-origin' };
const routineOf = (name, version, save) => ({
    name, version, origin: 'https://notes.example', inputs: ['note'],
    steps: [
        { id: 'box', do: 'fill', input: 'note', match: [['textarea[name=note]']] },
        { id: 'save', do: 'click', match: save, expect: { text: 'Saved' } },
    ],
});

(async () => {
    const t = await boot({});
    const s = t.ctx.s;
    const kim = t.network.addUser('kim-rtpage');
    const lee = t.network.addUser('lee-rtpage');
    const owner = `user:${kim.subject}`;
    const make = async (name) => (await personal.create(s, t.config, owner, { name, instructions: 'Keep my notes.', mode: 'balanced', budget_per_run_usd: 0.05, daily_runs_max: 20, schedule: 'off', status: 'active' })).row;
    const agent = await make('Notes');
    const api = (a, path, json) => t.get(`/api/v1/me/agents/${a.id}/routines${path}`, { as: kim, method: 'POST', json, headers: SAME });
    const at = (a, name, v) => `/me/agents/${a.id}/routines/${encodeURIComponent(name)}/${v}`;
    const form = (path, body = {}, { as = kim, headers = SAME } = {}) => t.get(path, { as, method: 'POST', headers, redirect: 'manual', form: body });
    const tab = async (a) => (await t.get(`/me/agents/${a.id}?tab=teach`, { as: kim })).text;
    const versions = (a, name) => s.db.many('SELECT version, state, approved_at, routine, repair_of, repair_step FROM actor_routine_versions WHERE agent_id = $1 AND name = $2 ORDER BY version', [a.id, name]);
    // v1 worked; v2 (another save button) is approved and stopped at save, found nothing: the repair is on offer for v2.
    const stage = async (a, name, stopped = [['button.save-new']]) => {
        for (const [v, save] of [[1, [['button.save']]], [2, stopped]]) {
            assert.strictEqual((await api(a, '', { routine: routineOf(name, v, save) })).status, 201);
            assert.strictEqual((await api(a, `/${encodeURIComponent(name)}/${v}/approve`, {})).status, 200);
        }
        assert.strictEqual((await api(a, `/${encodeURIComponent(name)}/1/receipt`, { state: 'done' })).status, 200);
        const held = await api(a, `/${encodeURIComponent(name)}/2/receipt`, { state: 'held', hold: 'not_found', at: 'save', counts: [0], tries: 2 });
        assert.strictEqual(held.json().repair.earlier.version, 1, held.text);
    };
    try {
        await check('no routine: the Teach tab has no routines section', async () => {
            assert.ok(!/id="routines"/.test(await tab(agent)));
        });

        await check('a version that waits shows Approve; Approve pressed twice is one approval; only the person, on this site', async () => {
            assert.strictEqual((await api(agent, '', { routine: routineOf('Post a note', 1, [['button.save']]) })).status, 201);
            const page = await tab(agent);
            assert.match(page, /<h2 id="rt-h">Its routines<\/h2>/);
            assert.match(page, /<span class="tc-ver">v1<\/span> Waiting for you/);
            assert.match(page, /action="\/me\/agents\/[^"]+\/routines\/Post%20a%20note\/1\/approve"[^>]*><button type="submit" class="pa-btn pa-primary rt-btn">Approve v1<\/button>/);
            assert.strictEqual((await form(`${at(agent, 'Post a note', 1)}/approve`, {}, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
            assert.strictEqual((await form(`${at(agent, 'Post a note', 1)}/approve`, {}, { as: lee })).status, 404);
            assert.strictEqual((await versions(agent, 'Post a note'))[0].state, 'proposed', 'refused presses changed nothing');
            const first = await form(`${at(agent, 'Post a note', 1)}/approve`);
            assert.strictEqual(first.status, 303, first.text);
            assert.match(first.headers.get('location'), /\?tab=teach#routines$/);
            const [{ approved_at: when }] = await versions(agent, 'Post a note');
            const again = await form(`${at(agent, 'Post a note', 1)}/approve`);
            assert.strictEqual(again.status, 303, 'the second press lands back on the tab, not on an error');
            assert.deepStrictEqual((await versions(agent, 'Post a note')).map((v) => [v.state, v.approved_at]), [['approved', when]]);
            assert.match(await tab(agent), /<span class="tc-ver">v1<\/span> Approved · in use/);
            assert.strictEqual((await form(`${at(agent, 'Post a note', 9)}/approve`)).status, 404, 'a version that is not there');
        });

        await check('after a stop the repair is on offer: what worked in v1, made once as v3, waiting for Approve', async () => {
            await stage(agent, 'Send a mail');
            let page = await tab(agent);
            assert.match(page, /Step <b>save<\/b> stopped in v2: it found nothing that matched\./);
            assert.match(page, /It looked for <code class="rt-sel">button\.save-new<\/code>\. A repair makes v3/);
            assert.match(page, /<input type="hidden" name="from" value="1">\s*<button type="submit" class="pa-btn rt-btn">Use what worked in v1<\/button> <span class="pa-note-meta"><code class="rt-sel">button\.save<\/code>/);
            assert.strictEqual((await form(`${at(agent, 'Send a mail', 2)}/repair`, { step: 'save', from: '1' }, { as: lee })).status, 404);
            for (let i = 0; i < 2; i++) assert.strictEqual((await form(`${at(agent, 'Send a mail', 2)}/repair`, { step: 'save', from: '1' })).status, 303);
            const kept = await versions(agent, 'Send a mail');
            assert.deepStrictEqual(kept.map((v) => [v.version, v.state]), [[1, 'approved'], [2, 'approved'], [3, 'proposed']], 'two presses, one repair');
            assert.deepStrictEqual(kept[2].routine.steps, [routineOf('x', 1, [['button.save']]).steps[0], { ...routineOf('x', 1, [['button.save']]).steps[1] }]);
            assert.deepStrictEqual([kept[2].repair_of, kept[2].repair_step], [2, 'save']);
            page = await tab(agent);
            assert.match(page, /v3 repairs this step and waits for you below\./);
            assert.match(page, /Repair of v2, step <b>save<\/b>: <code class="rt-sel">button\.save-new<\/code> → <code class="rt-sel">button\.save<\/code>/);
            assert.match(page, /Send a mail<\/h3><p class="pa-note-meta">On https:\/\/notes\.example · v2 in use/, 'the repair does not run before Approve');
        });

        await check('a match the page may not pick, or none, or a stop a later run cleared, is refused; a written selector is the next version', async () => {
            assert.strictEqual((await form(`${at(agent, 'Send a mail', 2)}/repair`, { step: 'save', from: '2' })).status, 409, 'v2 never worked');
            assert.strictEqual((await form(`${at(agent, 'Send a mail', 2)}/repair`, { step: 'save', from: '3' })).status, 409, 'v3 is newer and waits');
            assert.strictEqual((await form(`${at(agent, 'Send a mail', 2)}/repair`, { step: 'box', from: '1' })).status, 409, 'box never stopped');
            assert.strictEqual((await form(`${at(agent, 'Send a mail', 2)}/repair`, { step: 'save', selector: '   ' })).status, 422);
            assert.strictEqual((await versions(agent, 'Send a mail')).length, 3);
            assert.strictEqual((await form(`${at(agent, 'Send a mail', 2)}/repair`, { step: 'save', selector: ' form#mail button[type=submit] ' })).status, 303);
            const v4 = (await versions(agent, 'Send a mail'))[3];
            assert.deepStrictEqual([v4.version, v4.state, v4.routine.steps[1].match], [4, 'proposed', [['form#mail button[type=submit]']]]);
            // A run that worked arrives after the page showed the offer: the form sent from that page repairs nothing.
            await stage(agent, 'Late');
            assert.strictEqual((await api(agent, '/Late/2/receipt', { state: 'done' })).status, 200);
            assert.strictEqual((await form(`${at(agent, 'Late', 2)}/repair`, { step: 'save', from: '1' })).status, 409);
            assert.strictEqual((await versions(agent, 'Late')).length, 2);
            // An older version that was approved but never worked is not one the page may take a match from.
            for (const [v, save] of [[1, [['a.old']]], [2, [['a.new']]]]) {
                await api(agent, '', { routine: routineOf('Never worked', v, save) });
                await api(agent, `/Never%20worked/${v}/approve`, {});
            }
            assert.strictEqual((await api(agent, '/Never%20worked/2/receipt', { state: 'held', hold: 'not_found', at: 'save' })).json().repair.earlier, null);
            assert.strictEqual((await form(`${at(agent, 'Never worked', 2)}/repair`, { step: 'save', from: '1' })).status, 409);
            assert.strictEqual((await versions(agent, 'Never worked')).length, 2);
        });

        await check('approving the repair makes it the version in use, and the offer goes', async () => {
            assert.strictEqual((await form(`${at(agent, 'Send a mail', 3)}/approve`)).status, 303);
            const page = await tab(agent);
            assert.match(page, /Send a mail<\/h3><p class="pa-note-meta">On https:\/\/notes\.example · v3 in use/);
            const mail = page.slice(page.indexOf('Send a mail</h3>'), page.indexOf('</li></ul>\n</li>', page.indexOf('Send a mail</h3>')));
            assert.ok(mail.length > 100 && !/class="rt-repair"/.test(mail), 'no repair on offer for Send a mail');
            assert.match(page, /<span class="tc-ver">v4<\/span> Waiting for you/, 'the other repair still waits, it is not dropped');
        });

        await check('a repair form sent after a later version became the one in use is refused: it would bring back the old steps', async () => {
            // The tab offered the repair of v2. Meanwhile the Link recorded v3 (one more step) and the person approved it
            // in another tab: the form from the first tab must not make v4 out of v2's steps.
            await stage(agent, 'Moved');
            const offered = await tab(agent);
            assert.match(offered, /Step <b>save<\/b> stopped in v2/);
            const more = routineOf('Moved', 3, [['button.three']]);
            more.steps.push({ id: 'close', do: 'click', match: [['a.close']], expect: { text: 'Closed' } });
            assert.strictEqual((await api(agent, '', { routine: more })).status, 201);
            assert.strictEqual((await form(`${at(agent, 'Moved', 3)}/approve`)).status, 303);
            for (const body of [{ step: 'save', from: '1' }, { step: 'save', selector: 'button.mine' }]) {
                const r = await form(`${at(agent, 'Moved', 2)}/repair`, body);
                assert.strictEqual(r.status, 409, `${JSON.stringify(body)}: ${r.status}`);
                assert.match(r.text, /<p role="alert">Version 3 is the one in use now: look again before repairing\.<\/p>/);
            }
            assert.deepStrictEqual((await versions(agent, 'Moved')).map((v) => [v.version, v.state]), [[1, 'approved'], [2, 'approved'], [3, 'approved']], 'nothing kept');
            const now = await tab(agent);
            const moved = now.slice(now.indexOf('Moved</h3>'), now.indexOf('</li></ul>\n</li>', now.indexOf('Moved</h3>')));
            assert.ok(/v3 in use/.test(moved) && !/class="rt-repair"/.test(moved), 'and the tab offers no repair of v2 any more');
        });

        await check('each version says its own site: one waiting on another site than the version in use says so beside its Approve', async () => {
            const a = await make('Sites');
            const on = (version, origin) => ({ ...routineOf('Two sites', version, [['button.save']]), origin });
            assert.strictEqual((await api(a, '', { routine: on(1, 'https://notes.example') })).status, 201);
            assert.strictEqual((await form(`${at(a, 'Two sites', 1)}/approve`)).status, 303);
            assert.strictEqual((await api(a, '', { routine: on(2, 'https://other.example') })).status, 201);
            const page = await tab(a);
            assert.match(page, /Two sites<\/h3><p class="pa-note-meta">On https:\/\/notes\.example · v1 in use/, 'the routine says where the version in use runs');
            const v2 = page.slice(page.indexOf('<span class="tc-ver">v2</span>'), page.indexOf('</li>', page.indexOf('Approve v2')));
            assert.match(v2, /On <b class="rt-origin">https:\/\/other\.example<\/b>/);
            assert.match(v2, /Another site than v1 in use, which runs on https:\/\/notes\.example\./);
            assert.match(page, /Approve v2<\/button> <span class="pa-note-meta">to run on https:\/\/other\.example<\/span><\/form>/, 'its Approve says the site it approves');
            const v1 = page.slice(page.indexOf('<span class="tc-ver">v1</span>'));
            assert.match(v1, /^[^]*?On <b class="rt-origin">https:\/\/notes\.example<\/b>/);
        });

        await check('with more than ten routines the older ones are on the next page, with what waits on them, and Approve comes back there', async () => {
            const a = await make('Many');
            const names = Array.from({ length: 11 }, (_, i) => `Many ${String(i + 1).padStart(2, '0')}`);
            for (const name of names) assert.strictEqual((await api(a, '', { routine: routineOf(name, 1, [['button.save']]) })).status, 201);
            const shownOn = (html) => names.filter((n) => html.includes(`<h3 class="pa-sub">${n}</h3>`));
            const one = await tab(a);
            const two = (await t.get(`/me/agents/${a.id}?tab=teach&routines=2`, { as: kim })).text;
            assert.strictEqual(shownOn(one).length, 10, 'ten on the first page');
            assert.match(one, new RegExp(`href="/me/agents/${a.id}\\?tab=teach&amp;routines=2#routines">Older routines</a>`));
            const later = shownOn(two);
            assert.strictEqual(later.length, 1, 'the eleventh on the next');
            assert.deepStrictEqual([...shownOn(one), ...later].sort(), names, 'every routine is on one page or the other');
            assert.match(two, new RegExp(`href="/me/agents/${a.id}\\?tab=teach#routines">Newer routines</a>`));
            assert.ok(!/Older routines/.test(two), 'no page after the last');
            assert.match(two, /<input type="hidden" name="page" value="2"><button type="submit" class="pa-btn pa-primary rt-btn">Approve v1<\/button>/, 'its Approve is there');
            const back = await form(`${at(a, later[0], 1)}/approve`, { page: '2' });
            assert.strictEqual(back.status, 303, back.text);
            assert.match(back.headers.get('location'), /\?tab=teach&routines=2#routines$/, 'back to the page it was pressed on');
            assert.strictEqual((await versions(a, later[0]))[0].state, 'approved');
            const past = (await t.get(`/me/agents/${a.id}?tab=teach&routines=9`, { as: kim })).text;
            assert.match(past, /No routines on this page\./, 'a page past the last says so, the section stays');
        });

        await check('a repair pressed on the next page goes back to the page its new Approve is on: a new version moves the routine up', async () => {
            const a = await make('Paged');
            const stopped = 'Paged stopped';
            await stage(a, stopped);
            for (let i = 1; i <= 10; i += 1) assert.strictEqual((await api(a, '', { routine: routineOf(`Paged ${String(i).padStart(2, '0')}`, 1, [['button.save']]) })).status, 201);
            const two = (await t.get(`/me/agents/${a.id}?tab=teach&routines=2`, { as: kim })).text;
            assert.ok(two.includes(`<h3 class="pa-sub">${stopped}</h3>`), 'the stopped routine is the oldest kept: on the next page');
            const fixed = await form(`${at(a, stopped, 2)}/repair`, { page: '2', step: 'save', selector: 'button.fixed' });
            assert.strictEqual(fixed.status, 303, fixed.text);
            assert.match(fixed.headers.get('location'), new RegExp(`/me/agents/${a.id}\\?tab=teach#routines$`), 'back to the first page, where it is now');
            const one = await tab(a);
            const mine = one.slice(one.indexOf(`<h3 class="pa-sub">${stopped}</h3>`));
            assert.ok(one.includes(`<h3 class="pa-sub">${stopped}</h3>`), 'the repaired routine is on the first page');
            assert.match(mine, /<button type="submit" class="pa-btn pa-primary rt-btn">Approve v3<\/button>/, 'with the Approve of its repair');
            assert.strictEqual((await versions(a, stopped))[2].state, 'proposed');
        });

        await check('a routine whose versions went between the two reads (its agent deleted meanwhile) is left out, not a 500', async () => {
            assert.strictEqual((await api(agent, '', { routine: routineOf('Gone soon', 1, [['button.save']]) })).status, 201);
            const names = routines.names;
            routines.names = async (...args) => {
                const got = await names(...args);
                await s.db.query('DELETE FROM actor_routine_versions WHERE agent_id = $1 AND name = $2', [agent.id, 'Gone soon']);
                return got;
            };
            try {
                const r = await t.get(`/me/agents/${agent.id}?tab=teach`, { as: kim });
                assert.strictEqual(r.status, 200, r.text.slice(0, 300));
                assert.ok(r.text.includes('Moved</h3>') && !r.text.includes('Gone soon'), 'the others are listed, the gone one is not');
            } finally { routines.names = names; }
        });

        await check('routines that could not be read are said, not shown as none; the rest of the tab still works', async () => {
            const names = routines.names;
            routines.names = async () => { throw new Error('database gone'); };
            try {
                const page = await tab(agent);
                assert.match(page, /<p role="alert">Its routines could not be loaded just now\./);
                assert.match(page, /Start the lesson/);
            } finally { routines.names = names; }
        });

        await browser(t, { kim, make, stage, versions });
    } finally {
        await done(t);
    }
})().catch((e) => { console.error(e); process.exit(1); });

// The two buttons in Chromium: each width and theme gets its own routine, and its Repair and Approve are pressed.
async function browser(t, { kim: viewer, make, stage, versions }) {
    const { findChrome, launch, openPage, eventually } = require('openvibe-shared/browser-harness');
    const { browserPart } = require('./helpers/chrome');
    const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
    const chrome = findChrome();
    // Exit here, not by throwing: the caller's finally runs done(), which would answer by the checks' count alone.
    try { if (!browserPart('teach-routines-page', Boolean(chrome) && process.env.OV_SKIP_BROWSER !== '1')) return; }
    catch (e) { process.stderr.write(((e && e.stack) || String(e)) + '\n'); process.exit(1); }
    await check('at 390 and 1280 px, light and dark: Repair and Approve are 44 px, not covered, no sideways scroll, and work', async () => {
        t.config.baseUrl = t.base;
        const a = await make('Desk');
        const b = await launch({ bin: chrome, args: ['--disable-dev-shm-usage', '--disable-gpu', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        try {
            for (const width of [390, 1280]) for (const id of ['paper', 'vibe']) {
                const theme = BUILTIN_THEMES.find((x) => x.id === id);
                const name = `Routine ${width} ${id}`;
                // The stopped version's selector is long: it has to wrap at 390 px, never push the page sideways.
                await stage(a, name, [['form#composer > div.actions-bar-with-a-rather-long-name > button.primary-save-button-with-a-very-long-class-name']]);
                const context = await b.newContext();
                try {
                    const page = await openPage(b, context, { width, height: 900, block: ['https://*'] });
                    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme.mode }] });
                    await page.send('Network.setCookie', { name: 'ov_theme_id', value: id, url: t.base });
                    const [cookie, ...value] = t.signIn(viewer).split('=');
                    await page.send('Network.setCookie', { name: cookie, value: value.join('='), url: t.base });
                    const url = `${t.base}/me/agents/${a.id}?tab=teach`;
                    // Measured once the document, its styles and the stored theme are in (the buttons' own 44 px rule
                    // has applied), so a half-loaded page is never judged.
                    const look = `(() => {
                        const li = [...document.querySelectorAll('.rt-routine')].find((x) => x.querySelector('h3').textContent === ${JSON.stringify(name)});
                        const btn = (words) => li && [...li.querySelectorAll('button.rt-btn')].find((x) => x.textContent.startsWith(words));
                        const box = (el) => { if (!el) return null; el.scrollIntoView({ block: 'center', behavior: 'instant' }); const r = el.getBoundingClientRect();
                            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                            return { h: r.height, right: r.right, hit: el === hit || el.contains(hit), on: hit ? hit.tagName + '.' + hit.className : null }; };
                        const root = document.documentElement;
                        const styled = li && getComputedStyle(li.querySelector('button.rt-btn') || li).minHeight;
                        const edge = document.getElementById('routines').getBoundingClientRect().right;
                        const wide = [...document.querySelectorAll('#routines *')].filter((x) => x.getBoundingClientRect().right > Math.min(edge, root.clientWidth) + 0.5).slice(0, 3).map((x) => x.tagName + '.' + x.className);
                        return { ready: document.readyState === 'complete' && Boolean(li) && (styled === '44px' || !li.querySelector('button.rt-btn')),
                            theme: root.dataset.themeMode, scroll: root.scrollWidth, client: root.clientWidth, wide,
                            repair: box(btn('Use what worked')), own: box(btn('Repair')), approve: box(btn('Approve')) };
                    })()`;
                    const press = (words) => page.evaluate(`[...document.querySelectorAll('.rt-routine')].find((x) => x.querySelector('h3').textContent === ${JSON.stringify(name)}).querySelector('button.rt-btn:is(${words})').click()`);
                    const where = `${width}px ${id}`;
                    const shown = async (want) => {
                        let seen;
                        await eventually(async () => {
                            seen = await page.evaluate(look);
                            assert.ok(seen.ready && want(seen), `${where}: ${JSON.stringify(seen)}`);
                            assert.strictEqual(seen.theme, theme.mode, `${where}: theme`);
                            assert.strictEqual(seen.scroll, seen.client, `${where}: no sideways scroll`);
                            assert.deepStrictEqual(seen.wide, [], `${where}: nothing runs past the routines' edge`);
                            for (const k of ['repair', 'own', 'approve']) if (seen[k]) {
                                assert.ok(seen[k].h >= 44, `${where}: ${k} is ${seen[k].h} px tall`);
                                assert.ok(seen[k].hit && seen[k].right <= seen.client, `${where}: ${k} is covered or off the page: ${JSON.stringify(seen[k])}`);
                            }
                        }, { timeout: 20000 });
                        return seen;
                    };
                    await page.send('Page.navigate', { url });
                    await shown((x) => x.repair && x.own && !x.approve);
                    await press('.pa-btn:not(.pa-primary)');
                    await eventually(async () => assert.deepStrictEqual((await versions(a, name)).map((v) => v.state), ['approved', 'approved', 'proposed']), { timeout: 20000 });
                    await shown((x) => x.approve);
                    await press('.pa-primary');
                    await eventually(async () => assert.strictEqual((await versions(a, name))[2].state, 'approved'), { timeout: 20000 });
                    await shown((x) => !x.repair && !x.approve);
                    assert.deepStrictEqual((await versions(a, name))[2].routine.steps[1].match, [['button.save']], `${where}: v3 took v1's match`);
                    await page.close();
                } finally { await context.dispose(); }
            }
        } finally { await b.close(); }
    });
}
