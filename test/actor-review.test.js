'use strict';
// Review the day (plan 125): a real day run parks on an Ask, the person answers, and the review brings the run's
// lane, its journal receipt, the caps and floor and the day's decisions together, for that person only.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { boot, done } = require('./helpers/boot');
const { render } = require('../server/day/page');
const SAME = { 'sec-fetch-site': 'same-origin' };
// public/js/you.js in a stand-in page: its 15 s refresh runs once against `fragment`; the ids of the cards it replaced.
async function refreshedCards(fragment) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'you.js'), 'utf8');
    const replaced = [], intervals = [];
    let finished;
    const done = new Promise((resolve) => { finished = resolve; });
    const card = (id) => ({ id, classList: { contains: () => false, add() {} }, replaceWith(next) { replaced.push(next.id); } });
    const document = { hidden: false, head: { append() {} }, addEventListener() {}, getElementById: card,
        querySelector: (sel) => (sel === '[data-actor-page]' ? {} : null) };
    vm.runInNewContext(src, { document, console, URL,
        window: { addEventListener() {}, scrollY: 0, OpenVibeKitWeb: { enhance: () => finished() } },
        fetch: async () => ({ ok: true, text: async () => fragment }),
        DOMParser: class { parseFromString(html) { return { getElementById: (id) => (html.includes('id="' + id + '"') ? { id } : null) }; } },
        setInterval: (fn, ms) => { intervals.push([fn, ms]); return intervals.length; }, clearInterval() {} });
    intervals.find(([, ms]) => ms === 15000)[0]();
    await done;
    return replaced;
}
async function until(fn) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) { const value = await fn(); if (value) return value; await new Promise((r) => setTimeout(r, 25)); }
    throw new Error('condition did not become true');
}
(async () => {
    const clock = Date.now();
    const t = await boot({ now: () => clock, env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex') },
        notifier: { needsYou: async () => {}, taskEnded: async () => {} } });
    const api = (user, path = '', json, method) => t.get('/api/v1/me/actor' + path, { as: user, json, method, headers: SAME });
    try {
        const ana = t.network.addUser('ana');
        const other = t.network.addUser('other');
        const owner = 'user:' + ana.subject;
        const today = new Date(clock).toISOString().slice(0, 10);

        // Reading the review never creates an Actor for someone who has none.
        const nobody = t.network.addUser('nobody');
        const none = await api(nobody, '/review');
        assert.equal(none.status, 200, none.text);
        assert.deepEqual([none.json().runs, none.json().decisions.waiting], [[], []]);
        assert.equal((await t.ctx.s.db.one('SELECT count(*)::int AS n FROM actors WHERE owner=$1', ['user:' + nobody.subject])).n, 0, 'GET /review provisions no Actor');
        assert.equal((await api(nobody, '/review?day=2026-13-45')).status, 422, 'an impossible month is a 422, not a 500');
        assert.equal((await t.ctx.s.db.one('SELECT count(*)::int AS n FROM actors WHERE owner=$1', ['user:' + nobody.subject])).n, 0);

        const empty = await api(ana, '/review');
        assert.equal(empty.status, 200, empty.text);
        assert.equal(empty.json().day, today);
        assert.deepEqual(empty.json().runs, []);
        assert.match(render({ actor: (await api(ana)).json(), review: empty.json() }), /Nothing ran today yet/);
        for (const bad of ['yesterday', '2026-02-30', '2026-13-45', '2026-00-10', '2999-01-01']) assert.equal((await api(ana, '/review?day=' + bad)).status, 422, bad);

        await api(ana, '', { caps: { usd: 1, minutes: 90, balance_floor_usd: 0.5 } }, 'PATCH');
        const goal = (await api(ana, '/goals', { text: 'Find two remote design roles', lane: 'find_work' })).json();
        assert.equal((await api(ana, '/resume', {})).status, 200);
        t.config.loop.selfReflections = 0;
        t.providers.reset(); t.providers.state.smart = 'tool';
        t.providers.state.script = [{ content: 'Which city?', tool_calls: [{ id: 'ask_1', type: 'function', function: {
            name: 'ask_person', arguments: JSON.stringify({ kind: 'answer_question', text: 'Remote only, or also Lisbon?', options: ['Remote', 'Lisbon'] }),
        } }] }];
        const [id] = await t.ctx.day.tick();
        assert.ok(id, 'the due goal starts');
        const ask = await until(async () => (await t.ctx.day.asks(owner))[0]);
        const q = await t.ctx.s.db.maybe('SELECT wait_id FROM actor_day_asks WHERE id=$1', [ask.id]);
        await until(async () => (await t.ctx.waits.get(q.wait_id)).remaining_ms != null);

        let rv = (await api(ana, '/review')).json();
        assert.equal(rv.runs.length, 1);
        assert.equal(rv.runs[0].lane, 'find_work');
        assert.equal(rv.lanes[0].open, 1, 'a parked run is still open');
        assert.deepEqual(rv.decisions.waiting.map((x) => x.id), [ask.id], 'the pending Ask is in the review');
        assert.equal(rv.money.balance_floor_usd, 0.5);
        assert.equal(rv.money.cap_usd, 1);
        assert.match(render({ actor: (await api(ana)).json(), review: rv }), /1 decision waits for you/);

        // An Ask whose wait has expired (before the deadline job marks it) or ended cannot be answered: it is not waiting.
        const wait = await t.ctx.s.db.one('SELECT deadline_at FROM actor_waits WHERE id=$1', [q.wait_id]);
        await t.ctx.s.db.query('UPDATE actor_waits SET deadline_at=$2 WHERE id=$1', [q.wait_id, new Date(clock - 1000).toISOString()]);
        rv = (await api(ana, '/review')).json();
        assert.deepEqual(rv.decisions.waiting, [], 'an expired Ask does not wait for you');
        assert.deepEqual(rv.decisions.lapsed.map((x) => x.id), [ask.id]);
        assert.doesNotMatch(render({ actor: (await api(ana)).json(), review: rv }), /decisions? waits? for you/);
        assert.deepEqual(await t.ctx.day.asks(owner), [], 'the Asks card offers no answer for it either');
        assert.equal((await api(ana, '/asks/' + ask.id + '/answer', { text: 'Remote' })).status, 409);
        await t.ctx.s.db.query("UPDATE actor_waits SET deadline_at=$2,status='timed_out' WHERE id=$1", [q.wait_id, wait.deadline_at]);
        assert.deepEqual((await api(ana, '/review')).json().decisions.waiting, [], 'an ended wait does not wait for you');
        await t.ctx.s.db.query("UPDATE actor_waits SET status='waiting' WHERE id=$1", [q.wait_id]);
        assert.deepEqual((await api(ana, '/review')).json().decisions.waiting.map((x) => x.id), [ask.id]);

        assert.equal((await api(ana, '/asks/' + ask.id + '/answer', { text: 'Remote' })).status, 200);
        const end = await t.waitFor(id);
        assert.equal(end.state, 'succeeded', end.error_detail);
        await until(async () => (await t.ctx.day.get(owner)).active_task == null);

        rv = (await api(ana, '/review?day=' + today)).json();
        const journal = await t.ctx.s.db.many('SELECT cost_usd FROM actor_day_journal WHERE task_id=$1', [id]);
        const receipt = journal.reduce((n, j) => n + Number(j.cost_usd), 0);
        assert.ok(receipt > 0);
        assert.ok(Math.abs(rv.runs[0].recorded_usd - receipt) < 1e-6, 'the run’s receipt is its journal charges');
        assert.ok(Math.abs(rv.money.recorded_usd - Number(end.cost_usd)) < 1e-6, 'receipts add up to what the run cost');
        assert.equal(rv.runs[0].state, 'succeeded');
        assert.deepEqual(rv.lanes.map((l) => [l.lane, l.runs, l.succeeded, l.open]), [['find_work', 1, 1, 0]]);
        assert.deepEqual(rv.decisions.waiting, []);
        assert.deepEqual(rv.decisions.decided.map((x) => [x.id, x.decision]), [[ask.id, 'answered']]);
        assert.equal(rv.runs[0].goal, goal.id);

        const page = render({ actor: (await api(ana)).json(), goals: [goal], review: rv });
        assert.match(page, /id="ay-review"/);
        assert.match(page, /Find work <small>1 run · 1 done/);
        assert.match(page, /keeps \$0\.50 of your balance/);
        assert.match(page, /You answered<\/b> · Remote only, or also Lisbon\?/);
        const html = await t.get('/you', { as: ana });
        assert.equal(html.status, 200);
        assert.match(html.text, /Review the day/);

        // The page's refresh brings a new review (spend and decisions), like the other live cards.
        const fragment = (await t.get('/you?fragment=1', { as: ana })).text;
        assert.match(fragment, /id="ay-review"/);
        assert.ok((await refreshedCards(fragment)).includes('ay-review'), 'refresh replaces the review card');

        // Editing the goal afterwards does not rewrite what ran: the run keeps its lane and goal text.
        assert.equal((await api(ana, '/goals/' + goal.id, { text: 'Brief me on design news', lane: 'brief_me' }, 'PATCH')).status, 200);
        rv = (await api(ana, '/review?day=' + today)).json();
        assert.deepEqual([rv.runs[0].lane, rv.runs[0].goal_text], ['find_work', 'Find two remote design roles']);
        assert.deepEqual(rv.lanes.map((l) => l.lane), ['find_work']);
        // Runs from before the snapshot columns take them from their own task's prompt (migrations/0090).
        await t.ctx.s.db.query('UPDATE actor_day_runs SET lane=NULL,goal_text=NULL WHERE task_id=$1', [id]);
        const backfill = fs.readFileSync(path.join(__dirname, '..', 'migrations', '0090_actor_day_run_goal_snapshot.sql'), 'utf8')
            .replace(/^--.*$/gm, '').split(';').map((x) => x.trim()).filter(Boolean);
        for (const sql of backfill) await t.ctx.s.db.query(sql);
        assert.deepEqual(await t.ctx.s.db.one('SELECT lane,goal_text FROM actor_day_runs WHERE task_id=$1', [id]),
            { lane: 'find_work', goal_text: 'Find two remote design roles' });

        const theirs = (await api(other, '/review?day=' + today)).json();
        assert.deepEqual([theirs.runs, theirs.lanes, theirs.decisions.decided, theirs.decisions.waiting], [[], [], [], []], 'another person sees none of it');
        assert.equal((await api(ana, '/review?day=2020-01-01')).json().runs.length, 0, 'another day has its own review');
        console.log('actor review: runs by lane, receipts, caps and floor, waiting and decided Asks, owner only');
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
