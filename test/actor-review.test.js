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
// A small stand-in DOM for public/js/you.js: a tree of elements with attributes, focus, and the selectors the page uses
// (tag, #id, .class, [attr], [attr="value"], and the descendant combinator).
class El {
    constructor(tag, attrs = {}, children = []) {
        this.tagName = tag.toUpperCase(); this.attrs = { ...attrs }; this.children = []; this.parentElement = null; this.owner = null;
        if (/^(INPUT|TEXTAREA|SELECT)$/.test(this.tagName)) this.value = attrs.value || '';
        for (const c of children) this.append(c);
        const self = this;
        this.classList = { contains: (c) => (self.attrs.class || '').split(/\s+/).includes(c), add: (c) => { if (!self.classList.contains(c)) self.attrs.class = ((self.attrs.class || '') + ' ' + c).trim(); },
            remove: (c) => { self.attrs.class = (self.attrs.class || '').split(/\s+/).filter((x) => x && x !== c).join(' '); }, toggle() {} };
        this.dataset = new Proxy({}, { get: (_, k) => self.getAttribute('data-' + String(k).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())) ?? undefined });
    }
    get id() { return this.attrs.id || ''; }
    get type() { return this.attrs.type || ''; }
    get attributes() { return Object.entries(this.attrs).map(([name, value]) => ({ name, value })); }
    get hidden() { return this.hasAttribute('hidden'); }
    get textContent() { return this.children.map((c) => c.textContent).join(''); }
    set tabIndex(v) { this.attrs.tabindex = String(v); }
    removeAttribute(a) { delete this.attrs[a]; }
    addEventListener() {}
    append(c) { c.parentElement = this; this.children.push(c); }
    hasAttribute(a) { return a in this.attrs; }
    getAttribute(a) { return a in this.attrs ? this.attrs[a] : null; }
    setAttribute(a, v) { this.attrs[a] = String(v); }
    contains(n) { for (; n; n = n.parentElement) if (n === this) return true; return false; }
    matches(sel) { return compound(sel)(this); }
    closest(sel) { for (let n = this; n; n = n.parentElement) if (n.matches(sel)) return n; return null; }
    *descendants() { for (const c of this.children) { yield c; yield* c.descendants(); } }
    querySelector(sel) {
        const parts = splitSelector(sel).map(compound);
        for (const n of this.descendants()) {
            if (!parts.at(-1)(n)) continue;
            let i = parts.length - 2;
            for (let a = n.parentElement; a && i >= 0; a = a.parentElement) if (parts[i](a)) i--;
            if (i < 0) return n;
        }
        return null;
    }
    querySelectorAll(tag) { return [...this.descendants()].filter((n) => n.tagName === tag.toUpperCase()); }
    replaceWith(next) { const p = this.parentElement; p.children[p.children.indexOf(this)] = next; next.parentElement = p; this.parentElement = null; }
    focus() { let r = this; while (r.parentElement) r = r.parentElement; if (r.owner) r.owner.activeElement = this; }
}
function splitSelector(sel) {
    const out = []; let cur = '', depth = 0, quoted = false;
    for (let i = 0; i < sel.length; i++) {
        const ch = sel[i];
        if (ch === '\\') { cur += ch + sel[++i]; continue; }
        if (ch === '"') quoted = !quoted; else if (!quoted && ch === '[') depth++; else if (!quoted && ch === ']') depth--;
        if (!quoted && !depth && /\s/.test(ch)) { if (cur) out.push(cur); cur = ''; } else cur += ch;
    }
    if (cur) out.push(cur);
    return out;
}
function compound(sel) {
    const tests = [];
    const re = /^(?:([a-z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="((?:[^"\\]|\\.)*)")?\])/i;
    for (let rest = sel, m; rest; rest = rest.slice(m[0].length)) {
        m = re.exec(rest);
        if (!m) throw new Error('the stand-in DOM does not know the selector ' + sel);
        const [, tag, id, cls, attr, value] = m;
        if (tag) tests.push((n) => n.tagName === tag.toUpperCase());
        else if (id) tests.push((n) => n.getAttribute('id') === id);
        else if (cls) tests.push((n) => n.classList.contains(cls));
        else tests.push((n) => n.hasAttribute(attr) && (value === undefined || n.getAttribute(attr) === value.replace(/\\(.)/g, '$1')));
    }
    return (n) => tests.every((t) => t(n));
}
const flush = () => new Promise((resolve) => setImmediate(resolve));
// public/js/you.js on a stand-in page: `cards()` builds the page's cards for a version; each page read waits until the
// test answers it with resolveRead(i, version), in any order (the reply's cards are cards(version)).
function youPage(cards) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'you.js'), 'utf8');
    const root = new El('div', { 'data-actor-page': '' }, cards('before'));
    const document = { hidden: false, activeElement: null, body: root, head: { append() {} }, listeners: [],
        addEventListener(type, fn) { if (type === 'click') this.listeners.push(fn); },
        querySelector: (sel) => root.matches(sel) ? root : root.querySelector(sel), querySelectorAll: () => [],
        getElementById: (id) => root.querySelector('[id="' + id + '"]') };
    root.owner = document;
    const reads = [], intervals = [];
    const page = { document, reads, enhanced: 0 };
    vm.runInNewContext(src, { document, console, URL,
        window: { addEventListener() {}, scrollY: 0, OpenVibeKitWeb: { enhance: () => { page.enhanced++; } } },
        fetch: async (url) => {
            if (String(url).startsWith('/api/')) return { ok: true, json: async () => ({}) };
            return new Promise((resolve) => reads.push((html) => resolve({ ok: true, text: async () => html })));
        },
        DOMParser: class { parseFromString(html) {
            const built = new El('div', {}, cards(html));
            return { getElementById: (id) => built.querySelector('[id="' + id + '"]') };
        } },
        setInterval: (fn, ms) => { intervals.push([fn, ms]); return intervals.length; }, clearInterval() {} });
    page.poll = () => intervals.find(([, ms]) => ms === 15000)[0]();
    page.card = (id) => document.getElementById(id);
    page.click = (target) => { document.activeElement = target; for (const fn of document.listeners) fn({ target }); };
    page.resolveRead = async (i, version) => {
        assert.ok(reads[i], 'page read ' + (i + 1) + ' was asked for');
        reads[i](version); await flush(); await flush();
    };
    return page;
}
// The cards of /you in a version: an Ask that waits ('before', or 'stale': drawn before you answered) or none ('after',
// drawn hidden as server/day/page.js draws it), Now, the review and a goal's switch.
const youCards = (v) => [
    new El('section', { id: 'ay-now', 'data-v': v }),
    v === 'before' || v === 'stale' ? new El('section', { id: 'ay-asks', 'data-v': v }, [new El('article', { class: 'ay-ask', 'data-ask': 'q1' }, [
        new El('button', { 'data-answer': 'q1', 'data-text': 'Remote' }), new El('button', { 'data-decline': 'q1' }),
        new El('form', { 'data-answer-form': 'q1' }, [new El('input', { name: 'text' })])])]) : new El('div', { id: 'ay-asks', hidden: '', 'data-v': v }),
    new El('section', { id: 'ay-review', 'data-v': v }, [new El('a', { 'data-jump': 'ay-asks' })]),
    new El('section', { id: 'ay-goals', 'data-v': v }, [new El('input', { type: 'checkbox', 'data-goal-toggle': 'g1' })]),
];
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
        const real = youPage((v) => (v === 'before' ? youCards('before') : ['ay-header', 'ay-now', 'ay-asks', 'ay-today', 'ay-review', 'ay-goals']
            .filter((cid) => v.includes('id="' + cid + '"')).map((cid) => new El('section', { id: cid, 'data-v': 'fragment' }))));
        real.poll();
        await real.resolveRead(0, fragment);
        assert.equal(real.card('ay-review').getAttribute('data-v'), 'fragment', 'refresh replaces the review card');

        // ::both-reply-orders: a poll leaves, and you answer the Ask while it is out. Main's rule for the page's refresh
        // (plan 55) holds: one page read at a time, the answer's refresh runs after the poll's, and the poll's reply, drawn
        // before the answer, is dropped and the page read again. The page ends on the newer one (the Ask gone, the new
        // spend), never on "Waiting for you" again, and the keyboard stays in the card it was in.
        {
            const page = youPage(youCards);
            const answerButton = page.card('ay-asks').querySelector('[data-answer="q1"]');
            page.document.activeElement = answerButton;
            page.poll();
            page.click(answerButton);
            await flush(); await flush();
            assert.equal(page.reads.length, 1, 'one page read at a time: the answer waits for the poll out');
            await page.resolveRead(0, 'stale');
            assert.equal(page.card('ay-asks').getAttribute('data-v'), 'before', 'the reply drawn before the answer is dropped');
            assert.equal(page.reads.length, 2, 'the answer reads the page again after the poll');
            await page.resolveRead(1, 'after');
            assert.deepEqual(['ay-asks', 'ay-review', 'ay-goals'].map((cid) => page.card(cid).getAttribute('data-v')), ['after', 'after', 'after'],
                'the older reply never puts the Waiting Ask back');
            // Main's rule (#890): the answered Ask is drawn hidden and cannot hold the keyboard, so Now, always shown, does.
            assert.equal(page.document.activeElement, page.card('ay-now'), 'the keyboard stays on the page, in Now');
            assert.equal(page.reads.length, 2, 'and nothing more is read');
        }
        // A poll while you are on a goal's switch, or typing an answer, leaves you there with what you typed.
        const typing = youPage(youCards);
        const field = typing.card('ay-asks').querySelector('[data-answer-form="q1"] [name="text"]');
        field.value = 'Lis';
        typing.document.activeElement = field;
        typing.poll();
        await typing.resolveRead(0, 'before');
        const again = typing.card('ay-asks').querySelector('[data-answer-form="q1"] [name="text"]');
        assert.notEqual(again, field, 'the card was replaced');
        assert.equal(typing.document.activeElement, again, 'the answer field keeps the keyboard');
        assert.equal(again.value, 'Lis', 'and what was typed');
        typing.document.activeElement = typing.card('ay-goals').querySelector('[data-goal-toggle="g1"]');
        typing.poll();
        await typing.resolveRead(1, 'after');
        assert.equal(typing.document.activeElement, typing.card('ay-goals').querySelector('[data-goal-toggle="g1"]'));
        assert.equal(typing.card('ay-goals').getAttribute('data-v'), 'after');
        // The review's own link (its decisions waiting) is the same control in the new review, so it keeps the keyboard.
        typing.document.activeElement = typing.card('ay-review').querySelector('[data-jump="ay-asks"]');
        typing.poll();
        await typing.resolveRead(2, 'later');
        assert.equal(typing.card('ay-review').getAttribute('data-v'), 'later');
        assert.equal(typing.document.activeElement, typing.card('ay-review').querySelector('[data-jump="ay-asks"]'), 'the review link keeps the keyboard');

        // Editing the goal afterwards does not rewrite what ran: the run keeps its lane and goal text.
        assert.equal((await api(ana, '/goals/' + goal.id, { text: 'Brief me on design news', lane: 'brief_me' }, 'PATCH')).status, 200);
        rv = (await api(ana, '/review?day=' + today)).json();
        assert.deepEqual([rv.runs[0].lane, rv.runs[0].goal_text], ['find_work', 'Find two remote design roles']);
        assert.deepEqual(rv.lanes.map((l) => l.lane), ['find_work']);
        // ::UTC-crossover: the run started at 23:50 and asked at 23:55 yesterday; you answered at 00:05 today and it
        // charged again at 00:10. Today's review has the run, today's charge and today's decision; yesterday's has its
        // own charges; each shows the whole run's receipt apart from the day's figure.
        const yesterday = new Date(Date.parse(today) - 86400000).toISOString().slice(0, 10);
        const steps = await t.ctx.s.db.many('SELECT id FROM actor_day_journal WHERE task_id=$1 ORDER BY id', [id]);
        assert.ok(steps.length >= 2, 'the run journaled more than one step');
        const lastStep = steps.at(-1).id;
        await t.ctx.s.db.query('UPDATE actor_day_runs SET day=$2,created_at=$3 WHERE task_id=$1', [id, yesterday, yesterday + 'T23:50:00.000Z']);
        await t.ctx.s.db.query('UPDATE actor_day_journal SET created_at=$2,cost_usd=0.01 WHERE task_id=$1 AND id<>$3', [id, yesterday + 'T23:56:00.000Z', lastStep]);
        await t.ctx.s.db.query('UPDATE actor_day_journal SET created_at=$2,cost_usd=0.02 WHERE id=$1', [lastStep, today + 'T00:10:00.000Z']);
        await t.ctx.s.db.query("UPDATE actor_day_asks SET created_at=$2,answered=jsonb_set(answered,'{at}',to_jsonb($3::text)) WHERE id=$1",
            [ask.id, yesterday + 'T23:55:00.000Z', today + 'T00:05:00.000Z']);
        const before = Math.round(0.01 * (steps.length - 1) * 1e6) / 1e6, whole = Math.round((before + 0.02) * 1e6) / 1e6;
        rv = (await api(ana, '/review?day=' + today)).json();
        assert.deepEqual(rv.runs.map((r) => [r.task_id, r.started_day, r.day_usd, r.recorded_usd]), [[id, yesterday, 0.02, whole]], 'today has the run that crossed midnight');
        assert.equal(rv.money.recorded_usd, 0.02, 'today counts what was charged today');
        assert.deepEqual(rv.lanes.map((l) => [l.lane, l.runs, l.recorded_usd]), [['find_work', 1, 0.02]]);
        assert.deepEqual(rv.decisions.decided.map((x) => [x.id, x.decided_on]), [[ask.id, today]], 'the decision made after midnight is today’s');
        const crossed = render({ actor: (await api(ana)).json(), review: rv });
        assert.match(crossed, /Started \d{4}-\d{2}-\d{2}<\/p>/);
        assert.ok(crossed.includes('$0.02 <small>whole run $' + whole.toFixed(2) + '</small>'), 'the whole run’s receipt is shown apart');
        rv = (await api(ana, '/review?day=' + yesterday)).json();
        assert.deepEqual(rv.runs.map((r) => [r.task_id, r.day_usd, r.recorded_usd]), [[id, before, whole]], 'yesterday keeps its own charges');
        assert.equal(rv.money.recorded_usd, before);
        assert.deepEqual(rv.decisions.decided.map((x) => [x.id, x.decided_on]), [[ask.id, today]], 'the Ask raised yesterday says when it was decided');
        assert.match(render({ actor: (await api(ana)).json(), review: rv }), /Decided \d{4}-\d{2}-\d{2}<\/p>/);

        // ::previous-release: the release before this one, still running after migrations/0095 ran (a rollback, or both
        // running while one replaces the other), starts runs with its own INSERT, without lane or goal_text. Their prompt
        // still names both, and the review says them instead of "not recorded".
        await t.ctx.s.db.query('UPDATE actor_day_runs SET lane=NULL,goal_text=NULL WHERE task_id=$1', [id]);
        rv = (await api(ana, '/review?day=' + today)).json();
        assert.deepEqual([rv.runs[0].lane, rv.runs[0].goal_text, rv.lanes.map((l) => l.lane)], ['find_work', 'Find two remote design roles', ['find_work']],
            'a run the previous release started is read from its own prompt');
        // Runs from before the snapshot columns take them from their own task's prompt (migrations/0095). Only its UPDATE
        // runs here: the service's own role may change rows, not tables (on PostgreSQL the owner role ran the ALTERs).
        const backfill = fs.readFileSync(path.join(__dirname, '..', 'migrations', '0095_actor_day_run_goal_snapshot.sql'), 'utf8')
            .replace(/^--.*$/gm, '').split(';').map((x) => x.trim()).filter((x) => /^UPDATE /.test(x));
        assert.equal(backfill.length, 1, 'the backfill is one UPDATE from the run’s own task');
        await t.ctx.s.db.query('UPDATE actor_day_runs SET lane=NULL,goal_text=NULL WHERE task_id=$1', [id]);
        for (const sql of backfill) await t.ctx.s.db.query(sql);
        assert.deepEqual(await t.ctx.s.db.one('SELECT lane,goal_text FROM actor_day_runs WHERE task_id=$1', [id]),
            { lane: 'find_work', goal_text: 'Find two remote design roles' });
        // ::legacy-unknown: a run whose prompt does not name them stays unknown; the goal as it is now was edited since.
        await t.ctx.s.db.query('UPDATE actor_day_runs SET lane=NULL,goal_text=NULL WHERE task_id=$1', [id]);
        await t.ctx.s.db.query("UPDATE tasks SET task='A prompt from before the day loop named its goal' WHERE id=$1", [id]);
        for (const sql of backfill) await t.ctx.s.db.query(sql);
        assert.deepEqual(await t.ctx.s.db.one('SELECT lane,goal_text FROM actor_day_runs WHERE task_id=$1', [id]), { lane: null, goal_text: null },
            'the backfill never copies the edited goal into an old run');
        rv = (await api(ana, '/review?day=' + today)).json();
        assert.deepEqual([rv.runs[0].lane, rv.runs[0].goal_text, rv.lanes.map((l) => l.lane)], [null, null, [null]], 'the review says unknown');
        const legacy = render({ actor: (await api(ana)).json(), review: rv });
        assert.match(legacy, /Lane not recorded/);
        assert.match(legacy, /Goal not recorded/);
        const legacyCard = legacy.slice(legacy.indexOf('id="ay-review"'), legacy.indexOf('</section>', legacy.indexOf('id="ay-review"')));
        assert.doesNotMatch(legacyCard, /Brief me|design news/, 'the review card names neither the edited goal nor its lane');

        const theirs = (await api(other, '/review?day=' + today)).json();
        assert.deepEqual([theirs.runs, theirs.lanes, theirs.decisions.decided, theirs.decisions.waiting], [[], [], [], []], 'another person sees none of it');
        assert.equal((await api(ana, '/review?day=2020-01-01')).json().runs.length, 0, 'another day has its own review');
        console.log('actor review: runs by lane, receipts, caps and floor, waiting and decided Asks, owner only');
    } finally { await t.close(); }
    done();
// boot.js captures console.*: the cause goes straight to stderr, or CI shows an exit 1 with nothing under it.
})().catch((err) => { process.stderr.write((err && err.stack) || String(err)); process.stderr.write('\n'); process.exit(1); });
