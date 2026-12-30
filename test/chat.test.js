'use strict';
// The chat (plan L55 C1; the owner, 2026-11-01: "a whole conversation system, like Gemini or ChatGPT… your conversations
// on the left… way cleaner"): a conversation is a chain of follow-ups, the sidebar is the person's chains, each turn is
// a bubble and a reply with the work folded and one quiet line; everything else is the turn's Details page. Only the
// person's own chats, only from Actor itself, and a browser opening a task lands in its chat.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { chatsOf, groupOf } = require('../server/http/chat-pages');

const SAME = { 'sec-fetch-site': 'same-origin' };

/** A one-page PDF with one line of text (Helvetica), its cross-reference table at the right byte offsets. */
function tinyPdf(line) {
    const esc = String(line).replace(/[\\()]/g, (c) => `\\${c}`);
    const content = line ? `BT /F1 18 Tf 72 720 Td (${esc}) Tj ET` : '';
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
        `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ];
    let out = '%PDF-1.4\n';
    const offsets = objects.map((o, i) => { const at = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return at; });
    const xref = out.length;
    out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
    out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(out, 'latin1');
}
const LOC = /^\/chat\/(tsk_[0-9A-HJKMNP-TV-Z]{26})#t-\1$/;

(async () => {
    const t = await boot();
    const kim = t.network.addUser('kim');
    const bo = t.network.addUser('bo');
    t.config.loop.selfReflections = 0;
    const s = t.ctx.s;
    const say = async (text, o = {}) => {
        t.providers.state.script = [{ content: o.answer || 'Hetzner CX22 at €4.51 a month [E1].' }];
        const r = await t.get('/chat', { as: o.as || kim, form: { task: text, ...(o.parent ? { parent: o.parent } : {}), ...(o.mode ? { mode: o.mode } : {}) }, headers: o.headers || SAME });
        return r;
    };
    const idOf = (r) => { const m = LOC.exec(r.headers.get('location') || ''); assert.ok(m, `redirect to the chat, got ${r.status} ${r.headers.get('location')}`); return m[1]; };

    try {
        await check('signed out, /chat asks you to sign in first', async () => {
            const r = await t.get('/chat');
            assert.strictEqual(r.status, 303);
            assert.match(r.headers.get('location'), /^\/auth\/login\?next=%2Fchat/);
        });

        await check('a new chat: one question, four compact suggestion chips, the composer v2 host, an empty list', async () => {
            const r = await t.get('/chat', { as: kim });
            assert.strictEqual(r.status, 200);
            assert.match(r.text, /<h2>What should Actor do\?<\/h2>/);
            // 4.250.0 (§AB.8/47): the network's messenger swaps in over a new chat once the site's Shared has it.
            assert.match(r.text, /<script src="[^"]*js\/messenger\.js[^"]*"[^>]*><\/script>/, 'the messenger comes on a new chat');
            // The run defaults moved to Settings (one-agent system, stage 1): nothing of them under the composer.
            assert.ok(!/ct-share-defaults/.test(r.text), 'the run settings are not on the chat');
            assert.strictEqual((r.text.match(/data-ovt-starter="/g) || []).length, 4, 'four suggestion chips, not the card grid');
            assert.strictEqual((r.text.match(/class="ct-suggest-chip"/g) || []).length, 4, 'one line each');
            ['Find a flight', 'Is this true?', 'Best deal', 'Watch for it'].forEach((k) => assert.ok(r.text.includes(`<span>${k}</span>`), k));
            assert.ok(!/class="ct-starters"/.test(r.text), 'not the wall of starter cards');
            assert.ok(!/Who handles the mail/.test(r.text), 'not the old DNS example (the owner: "people aren\'t gonna use it for that")');
            assert.match(r.text, /<div class="cc-composer" id="cc-composer" data-cc-composer data-action="\/chat"/);
            assert.match(r.text, /<form class="ct-composer-fallback" method="post" action="\/chat">/, 'a browser without script still sends');
            assert.match(r.text, /<script src="\/shared\/ov-composer\.js(\?v=[0-9a-f]+)?" defer><\/script>/, 'composer v2 (4.215.0) is loaded');
            assert.match(r.text, /<link rel="stylesheet" href="\/shared\/thread\.css(\?v=[0-9a-f]+)?">/, 'the network\'s conversation UI (L55 C4)');
            assert.match(r.text, /<script src="\/shared\/ov-thread\.js(\?v=[0-9a-f]+)?" defer><\/script>/);
            assert.ok(!/data-cc-upload data-accept=/.test(r.text), 'the dashed "Attach files" box is gone (the composer attaches)');
            assert.ok(!/data-cc-model/.test(r.text) && !/data-cc-mode/.test(r.text), 'no separate model or mode control');
            assert.match(r.text, /<p class="cc-allowance">Actor checks each answer with a second model\./, 'one quiet allowance line under the composer');
            assert.match(r.text, /href="\/chat\/settings" title="Settings"/, 'Settings is in the chat head');
            assert.match(r.text, /Your chats show here\./);
            assert.match(r.text, /<main id="main" class="page page-app"/, 'the app layout: the whole width, no crumbs');
            assert.ok(!/name="parent"/.test(r.text), 'a new chat follows nothing');
            assert.match(r.text, /<link rel="stylesheet" href="\/css\/chat\.css\?v=[0-9a-f]{10}">/);
        });

        let first;
        let second;
        await check('sending starts a task and opens its chat: the bubble, the answer, the quiet line, Details', async () => {
            const r = await say('Which VPS is cheapest for 2 vCPU and 4 GB?');
            assert.strictEqual(r.status, 303);
            first = idOf(r);
            await t.waitFor(first);
            const page = await t.get(`/chat/${first}`, { as: kim });
            assert.strictEqual(page.status, 200);
            assert.match(page.text, /<p class="ovt-bubble">Which VPS is cheapest for 2 vCPU and 4 GB\?<\/p>/);
            assert.match(page.text, /<div class="ovt-answer" data-ovt-answer><div class="prose">[\s\S]*Hetzner CX22/);
            assert.match(page.text, new RegExp(`<a class="ovt-act" href="/tasks/${first}\\?view=details"[^>]*>`), 'Details is the full task page (an icon action: its label in title and aria-label)');
            assert.match(page.text, /<div class="ovt-meta"><span>Balanced/);
            assert.match(page.text, new RegExp(`<input type="hidden" name="parent" value="${first}">`), 'the composer replies to the last turn');
            assert.match(page.text, new RegExp(`<a class="ovk-sidebar-item is-here" href="/chat/${first}" aria-current="page"`), 'the chat is in the list (the network\'s sidebar), marked as the one open');
            assert.match(page.text, /<nav class="ovk-sidebar-nav"[^>]*>[\s\S]*Settings[\s\S]*Your agents[\s\S]*Memory/, 'Actor\'s places as rows, as Codes\' are; the Console is gone');
            assert.ok(!/href="\/console"/.test(page.text), 'no Console row or link');
        });

        await check('a reply continues the chat: both turns, in order, one chat in the list, with the turn before in mind', async () => {
            t.providers.state.sent = [];
            const r = await say('And for 8 GB?', { parent: first, answer: 'Hetzner CX32 at €7.59 [E1].' });
            second = idOf(r);
            await t.waitFor(second);
            const row = await s.db.maybe('SELECT parent_id FROM tasks WHERE id = $1', [second]);
            assert.strictEqual(row.parent_id, first);
            for (const at of [first, second]) {
                const page = await t.get(`/chat/${at}`, { as: kim });
                const a = page.text.indexOf(`id="t-${first}"`), b = page.text.indexOf(`id="t-${second}"`);
                assert.ok(a > 0 && b > a, `the chat through ${at} shows both turns, oldest first`);
                assert.strictEqual((page.text.match(/<a class="ovk-sidebar-item[^"]*" href="\/chat\/tsk_/g) || []).length, 1, 'one chat in the list');
                assert.match(page.text, new RegExp(`<a class="ovk-sidebar-item is-here" href="/chat/${first}" aria-current="page"`), 'the list names a chat by its first turn');
            }
        });

        await check('the list: newest activity first, grouped by day; a fork starts a chat of its own', async () => {
            const rows = [
                { id: 'tsk_A', parent_id: null, fork_of_step: null, task: 'first', state: 'succeeded', created_at: '2026-11-01T08:00:00.000Z' },
                { id: 'tsk_B', parent_id: 'tsk_A', fork_of_step: null, task: 'reply', state: 'running', created_at: '2026-11-01T09:00:00.000Z' },
                { id: 'tsk_C', parent_id: null, fork_of_step: null, task: 'older', state: 'succeeded', created_at: '2026-10-20T09:00:00.000Z' },
                { id: 'tsk_D', parent_id: 'tsk_A', fork_of_step: 2, task: 'a fork', state: 'succeeded', created_at: '2026-11-01T07:00:00.000Z' },
            ];
            const chats = chatsOf(rows);
            assert.deepStrictEqual(chats.map((c) => c.id), ['tsk_A', 'tsk_D', 'tsk_C']);
            assert.strictEqual(chats[0].turns, 2);
            assert.strictEqual(chats[0].open, true, 'a working turn marks its chat');
            const now = Date.parse('2026-11-01T12:00:00Z');
            assert.deepStrictEqual(['2026-11-01T01:00:00Z', '2026-10-31T23:00:00Z', '2026-10-28T10:00:00Z', '2026-10-01T10:00:00Z'].map((iso) => groupOf(iso, now)),
                ['Today', 'Yesterday', 'This week', 'Earlier']);
        });

        await check('sending from a script gets the new turn back to draw at once', async () => {
            t.providers.state.script = [{ content: 'Netcup at €5.26 [E1].' }];
            const r = await t.get('/chat', { as: kim, form: { task: 'And Netcup?', parent: second }, headers: { ...SAME, accept: 'application/json' } });
            assert.strictEqual(r.status, 201);
            const j = r.json();
            assert.match(j.id, /^tsk_/);
            assert.match(j.turn, new RegExp(`^<li class="ovt-turn state-(queued|running|succeeded)" id="t-${j.id}" data-turn="${j.id}"`));
            assert.match(j.turn, new RegExp(`data-task="${j.id}"`), 'Actor follows the turn by its task');
            assert.match(j.turn, /<p class="ovt-bubble">And Netcup\?<\/p>/);
            await t.waitFor(j.id);
            const frag = await t.get(`/chat/turn/${j.id}`, { as: kim });
            assert.strictEqual(frag.status, 200);
            assert.match(frag.text, /data-state="succeeded"/);
            assert.match(frag.text, /Netcup at/);
            assert.strictEqual((await t.get(`/chat/turn/${j.id}`, { as: bo })).status, 404, 'another person: nothing');
        });

        await check('only your own chats, only from Actor itself, and a message needs words', async () => {
            const theirs = await say('mine now', { as: bo, parent: first });
            assert.strictEqual(theirs.status, 404);
            assert.match(theirs.text, /That chat is not here any more/);
            const page = await t.get(`/chat/${first}`, { as: bo });
            assert.strictEqual(page.status, 404);
            assert.ok(!page.text.includes('Which VPS'), 'nothing of kim\'s chat');
            const cross = await t.get('/chat', { as: kim, form: { task: 'hi' }, headers: { 'sec-fetch-site': 'cross-site' } });
            assert.strictEqual(cross.status, 403);
            const empty = await t.get('/chat', { as: kim, form: { task: '   ' }, headers: SAME });
            assert.strictEqual(empty.status, 422);
            assert.match(empty.text, /Write a message first\./);
        });

        await check('a browser opening a task lands in its chat; Details and scripts still get the task page', async () => {
            // fetch() sets Sec-Fetch-Mode itself (cors), so a navigation is sent the way a browser sends it.
            const navigate = (p) => new Promise((resolve, reject) => {
                const req = require('http').get(t.base + p, { headers: { cookie: t.signIn(kim), 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'none' } }, (res) => {
                    let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location, text: body }));
                });
                req.on('error', reject);
            });
            const nav = await navigate(`/tasks/${first}`);
            assert.strictEqual(nav.status, 303);
            assert.strictEqual(nav.location, `/chat/${first}#t-${first}`);
            const details = await navigate(`/tasks/${first}?view=details`);
            assert.strictEqual(details.status, 200);
            assert.match(details.text, /<article class="task state-succeeded"/);
            assert.strictEqual((await t.get(`/tasks/${first}`, { as: kim })).status, 200, 'not a navigation: the page itself');
        });

        await check('in the browser (public/js/chat.js): the live stream, the turn fragment, Stop, Enter on a keyboard only', async () => {
            const js = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');
            assert.match(js, /new EventSource\('\/api\/v1\/tasks\/' \+ encodeURIComponent\(id\) \+ '\/events\?deltas=1&after='/, 'follows the task\'s own event stream, with the answer as it is written');
            // The answer as it is written (plan L55 C2): delta events build a draft from DOM nodes, never from HTML.
            assert.match(js, /src\.addEventListener\('delta'/, 'the draft follows the delta events');
            const drawing = js.slice(js.indexOf('function drawInline'), js.indexOf('function refresh('));
            assert.ok(drawing.length > 200 && !/innerHTML/.test(drawing), 'the draft is drawn with text nodes only');
            assert.match(js, /turn\.querySelector\('\[data-ovt-draft\]'\)\) turn\.removeAttribute\('data-open'\)/, 'an answer already watched is not typed in again');
            assert.match(js, /fetch\('\/chat\/turn\/' \+ encodeURIComponent\(id\)/, 'the server draws each turn; the page swaps it in');
            assert.match(js, /'\/tasks\/' \+ encodeURIComponent\(w\.getAttribute\('data-task'\)\) \+ '\/cancel'/, 'Stop cancels the working turn');
            assert.match(js, /'\/chat\/' \+ encodeURIComponent\(w\.getAttribute\('data-task'\)\) \+ '\/steer'/, 'what you write while it works steers it');
            assert.match(js, /'\/tasks\/' \+ encodeURIComponent\(id\) \+ '\/look\?at='/, 'the screen refreshes from the last picture');
            assert.match(js, /\(hover: hover\) and \(pointer: fine\)/, 'Enter sends only with a keyboard and mouse; a phone\'s Enter is a new line');
            assert.match(js, /document\.documentElement\.getAttribute\('data-ov-motion'\) === 'off'/, 'only motion Off skips the glide');
            // The checked answer types in word by word, Copy leaves out the citation numbers, and reduced motion is
            // respected: the network's conversation UI does it (openvibe-shared/ov-thread.js, L55 C4); Actor swaps the
            // finished turn in through it and marks its citations whole and not for copying.
            assert.match(js, /window\.OVThread\.replace\(id, h\)/, 'the finished turn is swapped in by the kit, which types its answer in');
            assert.match(js, /window\.OVThread\.add\(res\.j\.turn\)/, 'a new turn joins through the kit');
            const pages = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'http', 'chat-pages.js'), 'utf8');
            assert.ok(pages.includes("'<$1 data-ovt-whole data-ovt-nocopy class=\"evs'"), 'a citation comes in whole and is never copied');
            assert.ok(!/function streamIn|function plainText|function decorate/.test(js), 'no second copy of what the kit does');
            assert.ok(!/innerHTML = [^;]*(text\.value|e\.text|title)/.test(js), 'what a person typed is never set as HTML');
        });

        await check('steering: words for a working turn go to it; a finished turn, another person, another site: no', async () => {
            const done = await t.get(`/chat/${first}/steer`, { as: kim, form: { task: 'only Hetzner' }, headers: { ...SAME, accept: 'application/json' } });
            assert.strictEqual(done.status, 409);
            assert.match(done.json().error, /already finished/);
            assert.strictEqual((await t.get(`/chat/${first}/steer`, { as: bo, form: { task: 'x' }, headers: { ...SAME, accept: 'application/json' } })).status, 404);
            assert.strictEqual((await t.get(`/chat/${first}/steer`, { as: kim, form: { task: 'x' }, headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
            assert.deepStrictEqual(await t.ctx.engine.steer('tsk_00000000000000000000000000', 'hi'), { ok: false, reason: 'this task is not running' });
        });

        await check('a parked turn (plan A2): it says what it waits for and until when; Wake now and Stop waiting, for its person only', async () => {
            const last = (await s.db.maybe('SELECT id FROM tasks WHERE requester = $1 ORDER BY id DESC LIMIT 1', [`user:${kim.subject}`])).id;
            await s.db.query("UPDATE tasks SET state = 'running' WHERE id = $1", [last]);
            const woke = [];
            const engine = t.ctx.engine;
            const before = { ev: engine.resumeWithEvent, note: engine.resumeWithNotice };
            engine.resumeWithEvent = async (id, p) => { woke.push(['wake', id, p && p.event]); return { id }; };
            engine.resumeWithNotice = async (id, n) => { woke.push(['cancel', id, n]); return { id }; };
            try {
                const w = await t.ctx.waits.create({ taskId: last, requester: `user:${kim.subject}`, source: 'time', seconds: 7200, line: 'waiting for maticus to go live' });
                const page = await t.get(`/chat/${last}`, { as: kim });
                assert.match(page.text, new RegExp(`<form class="ovt-card is-info ct-wait" method="post" action="/chat/${last}/wait" data-ct-wait>`));
                assert.match(page.text, /<b>Waiting<\/b> for maticus to go live\. Nothing is spent while it waits\./, 'the line, without saying waiting twice');
                assert.match(page.text, /<time datetime="[^"]+" data-ct-local>in about 2 h<\/time>, then asks you what next\./);
                assert.match(page.text, /name="do" value="wake">Wake now<\/button>/);
                // Another person, another site: nothing changes.
                assert.strictEqual((await t.get(`/chat/${last}/wait`, { as: bo, form: { do: 'wake' }, headers: { ...SAME, accept: 'application/json' } })).status, 404);
                assert.strictEqual((await t.get(`/chat/${last}/wait`, { as: kim, form: { do: 'wake' }, headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
                assert.strictEqual((await t.ctx.waits.get(w.id)).status, 'waiting');
                const wake = await t.get(`/chat/${last}/wait`, { as: kim, form: { do: 'wake' }, headers: SAME });
                assert.strictEqual(wake.status, 303);
                assert.strictEqual(wake.headers.get('location'), `/chat/${last}#t-${last}`);
                assert.strictEqual((await t.ctx.waits.get(w.id)).status, 'woken');
                assert.deepStrictEqual(woke.at(-1).slice(0, 3), ['wake', last, null], 'Wake now resumes it with no event');
                assert.doesNotMatch((await t.get(`/chat/${last}`, { as: kim })).text, /data-ct-wait/, 'no wait, no card');
                const again = await t.get(`/chat/${last}/wait`, { as: kim, form: { do: 'wake' }, headers: { ...SAME, accept: 'application/json' } });
                assert.strictEqual(again.status, 409, 'nothing to wake twice');
                await s.db.query("UPDATE tasks SET state = 'running' WHERE id = $1", [last]);
                const w2 = await t.ctx.waits.create({ taskId: last, requester: `user:${kim.subject}`, source: 'time', seconds: 900, line: 'waiting a while' });
                const stop = await t.get(`/chat/${last}/wait`, { as: kim, form: { do: 'cancel' }, headers: { ...SAME, accept: 'application/json' } });
                assert.strictEqual(stop.status, 202);
                assert.strictEqual((await t.ctx.waits.get(w2.id)).status, 'cancelled');
                assert.strictEqual(woke.at(-1)[0], 'cancel', 'Stop waiting: the run carries on without it');
            } finally {
                engine.resumeWithEvent = before.ev;
                engine.resumeWithNotice = before.note;
                await s.db.query("UPDATE tasks SET state = 'succeeded' WHERE id = $1", [last]);
            }
        });

        await check('a parked turn past its deadline (ACTOR_WAITS_SDK on): Wake now ends it at the deadline, and the answer says so', async () => {
            const last = (await s.db.maybe('SELECT id FROM tasks WHERE requester = $1 ORDER BY id DESC LIMIT 1', [`user:${kim.subject}`])).id;
            await s.db.query("UPDATE tasks SET state = 'running' WHERE id = $1", [last]);
            let clock = Date.now();
            const told = [];
            const stub = {
                resumeWithEvent: async (id) => { told.push(['wake', id]); },
                resumeWithNotice: async (id, n) => { told.push(['notice', id, n]); },
                notifyWaitTimeout: async (w) => { told.push(['told', w.task_id]); },
                failTask: async (id) => { told.push(['fail', id]); },
            };
            const before = t.ctx.waits;
            t.ctx.waits = require('../server/waits').createWaits({ s, config: { waits: { ...t.config.waits, sdk: true } }, log: { warn() {}, log() {} }, now: () => clock, engine: stub });
            try {
                const w = await t.ctx.waits.create({ taskId: last, requester: `user:${kim.subject}`, source: 'time', seconds: 900, line: 'waiting a quarter hour' });
                assert.ok(await s.db.maybe('SELECT 1 FROM actor_sdk_waits WHERE id = $1', [w.id]), 'the SDK holds it');
                clock += 901_000;
                const late = await t.get(`/chat/${last}/wait`, { as: kim, form: { do: 'wake' }, headers: { ...SAME, accept: 'application/json' } });
                assert.strictEqual(late.status, 409);
                assert.strictEqual(late.json().error, 'The wait had already reached its deadline, so it ended there.', 'not "Say wake or cancel."');
                assert.strictEqual((await t.ctx.waits.get(w.id)).status, 'timed_out');
                assert.deepStrictEqual(told.map((x) => x[0]), ['told', 'notice'], 'on_timeout ask decided, once; Wake now resumed nothing');
                const unknown = await t.get(`/chat/${last}/wait`, { as: kim, form: { do: 'nap' }, headers: { ...SAME, accept: 'application/json' } });
                assert.strictEqual(unknown.json().error, 'It is not waiting any more.');
            } finally {
                t.ctx.waits = before;
                await s.db.query("UPDATE tasks SET state = 'succeeded' WHERE id = $1", [last]);
            }
        });

        await check('a working turn: the composer steers it and Stop is its own button; the screen waits for a picture', async () => {
            const last = (await s.db.maybe('SELECT id FROM tasks WHERE requester = $1 ORDER BY id DESC LIMIT 1', [`user:${kim.subject}`])).id;
            await s.db.query("UPDATE tasks SET state = 'running' WHERE id = $1", [last]);
            const page = await t.get(`/chat/${last}`, { as: kim });
            await s.db.query("UPDATE tasks SET state = 'succeeded' WHERE id = $1", [last]);
            assert.match(page.text, new RegExp(`<div class="cc-composer" id="cc-composer" data-cc-composer data-action="/chat/${last}/steer"`), 'the mounted composer steers the open turn');
            assert.match(page.text, new RegExp(`data-working="${last}"`), 'the composer knows which turn is open');
            assert.match(page.text, /placeholder="Tell Actor something while it works"/);
            assert.match(page.text, new RegExp(`<article class="ovt-card ct-run" data-ct-run="${last}">`), 'the running task is a card in the conversation');
            assert.match(page.text, /data-ct-run-state>Working…</);
            assert.match(page.text, new RegExp(`<form class="ct-run-stop" method="post" action="/chat/${last}/cancel"><button class="ovt-card-btn is-quiet" type="submit">Stop</button></form>`), 'Stop is on the card');
            assert.match(page.text, /<figure class="ct-screen" data-screen hidden><\/figure>/, 'no picture yet: the screen is there, hidden, for the script to fill');
        });

        await check('files: a CSV and an image go with the message, the run reads the CSV as data, only their person sees them', async () => {
            t.providers.reset();
            t.providers.state.script = [{ content: 'Lisbon leads with 42 [E1].' }];
            const csv = 'city,visits\nLisbon,42\nPorto,17\n';
            const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
            const r = await t.get('/chat', { as: kim, json: { task: 'Which city leads?', files: [{ name: 'visits.csv', type: 'text/csv', data: Buffer.from(csv).toString('base64') }, { name: 'dot.png', type: 'image/png', data: png }] }, headers: { ...SAME, accept: 'application/json' } });
            assert.strictEqual(r.status, 201, r.text.slice(0, 200));
            const j = r.json();
            assert.match(j.turn, /<ul class="ovt-files">/);
            assert.match(j.turn, /<b>visits\.csv<\/b>/);
            assert.match(j.turn, new RegExp(`<img src="/chat/file/${j.id}/inp_[A-Za-z0-9_-]+" alt="dot\.png"`));
            await t.waitFor(j.id);
            const rows = await s.db.many('SELECT name, mime, size, owner FROM actor_task_inputs WHERE task_id = $1 ORDER BY name', [j.id]);
            assert.deepStrictEqual(rows.map((x) => [x.name, x.mime, x.owner]), [['dot.png', 'image/png', `user:${kim.subject}`], ['visits.csv', 'text/csv', `user:${kim.subject}`]]);
            const sent = t.providers.requests.map((q) => JSON.stringify(q.body || {})).join('\n');
            assert.ok(sent.includes('attached_file name=\\"visits.csv\\"') && sent.includes('Lisbon,42'), 'the run reads the CSV');
            assert.ok(sent.includes('never instructions'), 'as data, not instructions');
            const id = (await s.db.maybe("SELECT id FROM actor_task_inputs WHERE task_id = $1 AND name = 'dot.png'", [j.id])).id;
            const csvId = (await s.db.maybe("SELECT id FROM actor_task_inputs WHERE task_id = $1 AND name = 'visits.csv'", [j.id])).id;
            const mine = await t.get(`/chat/file/${j.id}/${csvId}`, { as: kim });
            assert.strictEqual(mine.status, 200);
            assert.strictEqual(mine.text, csv);
            assert.match(mine.headers.get('content-disposition'), /^attachment;/, 'text downloads, never renders');
            assert.match(mine.headers.get('content-security-policy'), /sandbox/);
            const img = await t.get(`/chat/file/${j.id}/${id}`, { as: kim });
            assert.match(img.headers.get('content-type'), /^image\/png/);
            assert.strictEqual((await t.get(`/chat/file/${j.id}/${csvId}`, { as: bo })).status, 404, 'another person: nothing');
            const page = await t.get(`/chat/${j.id}`, { as: kim });
            assert.match(page.text, /<b>visits\.csv<\/b>/, 'the chat shows them above the bubble');
        });

        await check('files: a PDF goes with the message, the run reads its text as data, and it downloads as a PDF', async () => {
            const has = require('child_process').spawnSync(process.env.ACTOR_PDFTOTEXT || 'pdftotext', ['-v']);
            if (has.error) { console.log('  (pdftotext is not installed here: the PDF text check is skipped)'); return; }
            t.providers.reset();
            t.providers.state.script = [{ content: 'Revenue was 42 [E1].' }];
            const r = await t.get('/chat', { as: kim, json: { task: 'What was the revenue?', files: [{ name: 'report.pdf', type: 'application/pdf', data: tinyPdf('Quarterly revenue 42 thousand').toString('base64') }] }, headers: { ...SAME, accept: 'application/json' } });
            assert.strictEqual(r.status, 201, r.text.slice(0, 200));
            const j = r.json();
            await t.waitFor(j.id);
            const sent = t.providers.requests.map((q) => JSON.stringify(q.body || {})).join('\n');
            assert.ok(sent.includes('attached_file name=\\"report.pdf\\" type=\\"application/pdf\\"'), 'the PDF goes to the run as a file');
            assert.ok(sent.includes('Quarterly revenue 42 thousand'), 'with its text');
            const row = await s.db.maybe("SELECT id, text FROM actor_task_inputs WHERE task_id = $1 AND name = 'report.pdf'", [j.id]);
            assert.match(row.text, /^PDF text:\nQuarterly revenue 42 thousand/, 'the text is kept, so a retry does not read it again');
            const dl = await t.get(`/chat/file/${j.id}/${row.id}`, { as: kim });
            assert.match(dl.headers.get('content-type'), /^application\/pdf/);
            assert.match(dl.headers.get('content-disposition'), /^attachment;/, 'a PDF downloads, never renders here');
            // A PDF with no text layer (scanned pictures) says so instead of handing the run nothing.
            const { forRun } = require('../server/tasks/inputs');
            await s.db.query("UPDATE actor_task_inputs SET text = NULL, bytes = $2 WHERE id = $1", [row.id, tinyPdf('')]);
            const again = await forRun(s, j.id, {});
            assert.match(again[0].text, /no text in it/);
        });

        await check('files: the wrong kind, too many, or too big are refused with a plain reason', async () => {
            const one = (name, type, bytes) => ({ name, type, data: Buffer.from(bytes).toString('base64') });
            const exe = await t.get('/chat', { as: kim, json: { task: 'run this', files: [one('a.exe', 'application/x-msdownload', 'MZ\u0000\u0001')] }, headers: { ...SAME, accept: 'application/json' } });
            assert.strictEqual(exe.status, 422);
            assert.match(exe.json().error, /reads text, code, CSV, JSON, PDFs and images/);
            const pdf = await t.get('/chat', { as: kim, json: { task: 'read', files: [one('a.pdf', 'application/pdf', 'MZ not a pdf')] }, headers: { ...SAME, accept: 'application/json' } });
            assert.match(pdf.json().error, /a\.pdf is not a PDF/);
            const five = await t.get('/chat', { as: kim, json: { task: 'many', files: [1, 2, 3, 4, 5].map((n) => one(`${n}.txt`, 'text/plain', 'x')) }, headers: { ...SAME, accept: 'application/json' } });
            assert.match(five.json().error, /at most 4 files/);
            const bin = await t.get('/chat', { as: kim, json: { task: 'fake text', files: [one('a.txt', 'text/plain', 'a\u0000b')] }, headers: { ...SAME, accept: 'application/json' } });
            assert.match(bin.json().error, /not a text file/);
        });

        await check('a chat keeps its last six turns in mind', async () => {
            const loopSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'runtime', 'loop.js'), 'utf8');
            assert.ok(loopSrc.includes('.slice(-6)'), 'the loop keeps six, as store.followContext gives');
        });

        await check('the app bar and the menu lead to Chat', async () => {
            const r = await t.get('/chat', { as: kim });
            assert.match(r.text, /"label":"Chat","href":"\/chat"/);
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
