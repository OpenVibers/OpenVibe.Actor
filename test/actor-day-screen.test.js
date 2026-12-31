'use strict';
// AW-02: a sign-in Ask gives its screen back to the Actor only while that screen is still open and is this task's own.
// A closed, missing or other task's screen is never saved to the Actor's sign-ins nor taken back; the answer is kept and
// says so, on the page and to the woken task, and a late second answer cannot restart it. An unreachable screen keeps
// the Ask. The screen controls, their picture and the end-of-task cleanup use the same check. One answer holds the Ask
// at a time; a Pause or the end of the wait stops it between steps; save and hand-back each happen once, count only when
// Run confirms them, and a step that worked is kept when a later one fails. The screen shown is the first of the task's
// screens Run confirms, so a closed one an Ask named cannot hide its replacement. The woken task gets the person's whole
// answer when it fits, and is told (and so is the person) when it does not.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { boot, done } = require('./helpers/boot');
const tasks = require('../server/tasks/store');
const http = require('node:http');
const { once } = require('node:events');
const { createComputers } = require('../server/agents/computers');
const SAME = { 'sec-fetch-site': 'same-origin' };
const SCREEN = 'ses_01J8Z4M2Q0R7T9YV3K6N8P1W2A';
// A local OpenVibe.Run stand-in for the desk a run starts itself: a sign-in Ask is only made for the task's own attached
// screen (day.handoff), so each run opens SCREEN bound to its task before it hands it over. What Run says about the
// screen when it is answered, controlled or ended is the test's own `seen` below.
const sessions = new Map();
const runMock = http.createServer(async (req, res) => {
    const send = (data, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    const subject = req.headers['x-ov-subject'];
    if (!subject || !req.headers.authorization) return send({}, 403);
    const where = new URL(req.url, 'http://127.0.0.1').pathname;
    if (where === '/api/v1/sessions' && req.method === 'POST') {
        let body = ''; for await (const chunk of req) body += chunk;
        const session = { id: SCREEN, task_id: JSON.parse(body).task_id, state: 'running' };
        sessions.set(subject, session);
        return send(session, 201);
    }
    const m = /^\/api\/v1\/sessions\/(ses_[0-9A-Z]{26})(\/[a-z/]+)?$/.exec(where);
    const session = sessions.get(subject);
    if (!m || !session || session.id !== m[1]) return send({}, 404);
    if (!m[2] && req.method === 'GET') return send(session);
    if (m[2] && req.method === 'POST') return send({ ok: true });
    return send({}, 404);
});
const REPLACEMENT = 'ses_01J8Z4M2Q0R7T9YV3K6N8P1W2C';
const OTHER_TASK = 'tsk_01J8Z4M2Q0R7T9YV3K6N8P1W2B';
async function until(fn) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) { const value = await fn(); if (value) return value; await new Promise((r) => setTimeout(r, 20)); }
    throw new Error('condition did not become true');
}

// public/js/you.js in a small stand-in page: one click on an Ask's button, with fetch answering as the server would.
async function clickAnswer(answerBody, { refreshFails = false } = {}) {
    const listeners = {};
    const page = { contains: () => true };
    const notice = { textContent: '', classList: { toggle() {}, contains: () => false } };
    // An error stands by what failed (plan 55): it is placed after the Ask's row of buttons.
    const shown = [];
    const actions = { after: (el) => shown.push(el) };
    const document = {
        querySelector: (sel) => (sel === '[data-actor-page]' ? page : sel === '#ay-notice' ? notice : null),
        querySelectorAll: () => [],
        createElement: () => ({ dataset: {}, textContent: '', setAttribute() {}, scrollIntoView() {} }),
        addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
        getElementById: () => null, hidden: false, head: { append() {} },
    };
    const fetched = [];
    const fetch = async (url, init) => {
        fetched.push(url);
        if (url === '/api/v1/me/actor/asks/ask_1/answer') return { ok: true, json: async () => answerBody };
        if (refreshFails && url === '/you?fragment=1') throw new Error('Failed to fetch');
        return { ok: false, json: async () => ({}) };
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/you.js'), 'utf8'), {
        document, window: { addEventListener() {}, scrollY: 0 }, fetch, setInterval: () => 0, clearInterval() {},
        requestAnimationFrame() {}, DOMParser: class {}, URL, FormData: class {}, console,
    });
    const button = { dataset: { answer: 'ask_1', text: 'Done' }, hasAttribute: () => false };
    button.closest = (sel) => (sel === 'button' ? button : sel === '[data-actor-page]' ? page : sel.split(',').includes('.ay-actions') ? actions : null);
    for (const fn of listeners.click) await fn({ target: button });
    assert.ok(fetched.includes('/api/v1/me/actor/asks/ask_1/answer'), 'the answer was sent');
    return { notice: notice.textContent, error: shown.map((el) => el.dataset.tone + ': ' + el.textContent).join('\n') };
}

(async () => {
    // The page says what became of the screen: the Ask itself leaves the page once answered.
    const note = 'That screen had already closed, so nothing on it was saved and your Actor did not take it back.';
    assert.deepEqual(await clickAnswer({ id: 'ask_1', answered: { decision: 'answer', text: 'Done', screen: 'closed', note } }), { notice: note, error: '' }, 'the closed-screen notice is shown');
    assert.deepEqual(await clickAnswer({ id: 'ask_1', answered: { decision: 'answer', text: 'Done', screen: 'returned' } }), { notice: '', error: '' }, 'a returned screen needs no notice');
    // A page that cannot refresh after the answer still says what became of the screen, and that the answer was sent,
    // by the Ask that was answered rather than in the top notice (plan 55).
    const kept = await clickAnswer({ id: 'ask_1', answered: { decision: 'answer', text: 'Done', screen: 'closed', note } }, { refreshFails: true });
    assert.equal(kept.notice, '', 'the top notice stays empty');
    assert.ok(kept.error.startsWith('error: ' + note), 'a refresh error does not lose the notice: ' + kept.error);
    assert.match(kept.error, /answer was sent, but this page could not be updated: Failed to fetch/);

    runMock.listen(0, '127.0.0.1');
    await once(runMock, 'listening');
    const runUrl = 'http://127.0.0.1:' + runMock.address().port;
    const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex'), ACTOR_RUN_URL: runUrl, ACTOR_BOT_URL: runUrl } });
    try {
        const user = t.network.addUser('screen');
        const owner = 'user:' + user.subject;
        const api = (p = '', json, method) => t.get('/api/v1/me/actor' + p, { as: user, json, method, headers: SAME });
        await api('', { computer: { kind: 'openvibe' }, caps: { usd: 1, minutes: 600, balance_floor_usd: 0 } }, 'PATCH');
        const goal = (await api('/goals', { text: 'Find a useful job', lane: 'find_work' })).json();
        assert.equal((await api('/resume', {})).status, 200);
        const calls = [];
        const used = [];
        const ends = [];
        let seen = async () => null;
        let act = null;
        // Run's own replies: a save says it saved, a hand-back or take-over names the new holder. `act` may answer otherwise.
        const replies = { save: { saved: true }, back: { lease: { holder: { kind: 'ai', subject: 'svc:actor' } } },
            take: { lease: { holder: { kind: 'person', subject: user.subject } } } };
        const signIns = [];
        t.ctx.computers.personSession = async (subject, sid, action, body, opts) => {
            calls.push(action); used.push(sid);
            if (action === 'back') signIns.push(opts && opts.token);
            const out = act ? await act(action, opts) : undefined;
            return out !== undefined ? out : replies[action] || {};
        };
        t.ctx.computers.sessionOf = async (...args) => seen(...args);
        t.ctx.computers.endSession = async (subject, machine) => { ends.push(machine); return { stopped: true }; };
        t.ctx.computers.still = async () => ({ type: 'image/png', bytes: Buffer.from('png') });
        t.providers.state.smart = 'tool';
        const own = (taskId) => async (subject, sid) => (subject === user.subject ? { id: sid, state: 'running', task_id: taskId } : null);
        // Park one sign-in Ask on SCREEN and return its task id and Ask. The run starts its own desk first (an approved
        // step), so SCREEN is this task's attached screen when it is handed over.
        async function park() {
            t.providers.reset();
            t.providers.state.script = [
                { content: 'Opening the desk.', tool_calls: [{ id: 'desk', type: 'function', function: { name: 'computer_desk', arguments: JSON.stringify({ machine: 'any', action: 'start' }) } }] },
                { content: 'Please sign in.', tool_calls: [{ id: 'sign', type: 'function', function: {
                    name: 'hand_to_person', arguments: JSON.stringify({ machine: 'any', what: 'Sign in on this screen' }) } }] }];
            const id = (await api('/do-now', { goal: goal.id })).json().active_task;
            assert.ok(id, 'the goal starts');
            const start = await until(async () => (await t.ctx.day.asks(owner)).find((q) => q.kind === 'approve_action'));
            await until(async () => (await t.ctx.s.db.maybe('SELECT w.remaining_ms FROM actor_waits w JOIN actor_day_asks q ON q.wait_id=w.id WHERE q.id=$1', [start.id])).remaining_ms != null);
            assert.equal((await api('/asks/' + start.id + '/answer', { text: 'Approve' })).status, 200, 'the desk start is approved');
            const ask = await until(async () => (await t.ctx.day.asks(owner)).find((q) => q.id !== start.id));
            assert.equal(ask.kind, 'sign_in');
            assert.equal(sessions.get(user.subject).task_id, id, 'the handed-over screen is this task\'s own session');
            await until(async () => (await t.ctx.s.db.maybe('SELECT w.remaining_ms FROM actor_waits w JOIN actor_day_asks q ON q.wait_id=w.id WHERE q.id=$1', [ask.id])).remaining_ms != null);
            calls.length = 0; used.length = 0; ends.length = 0; act = null;
            return { id, ask };
        }
        // The task's day card is closed (taskState ran, cleanup included).
        const settled = () => until(async () => !(await t.ctx.s.db.maybe('SELECT active_task FROM actors WHERE owner=$1', [owner])).active_task);
        const wake = async (askId) => (await t.ctx.s.db.maybe('SELECT w.status,w.woken_by FROM actor_waits w JOIN actor_day_asks q ON q.wait_id=w.id WHERE q.id=$1', [askId]));
        const row = (askId) => t.ctx.s.db.maybe('SELECT answered,answering FROM actor_day_asks WHERE id=$1', [askId]);
        const resumedWith = (text) => t.providers.requests.some((r) => JSON.stringify(r.body || {}).includes(text));

        // Unreachable: nothing is kept, the Ask stays usable, and the person is told to try again.
        let { id, ask } = await park();
        seen = async () => { throw new Error('Run is down'); };
        let r = await api('/asks/' + ask.id + '/answer', { text: 'Done' });
        assert.equal(r.status, 502, r.text);
        assert.match(r.json().detail, /not saved\. Try again/);
        assert.deepEqual(calls, [], 'nothing saved or taken back');
        assert.equal((await t.ctx.day.asks(owner))[0].id, ask.id, 'the Ask is still waiting');
        assert.equal((await api('/computer/take', {})).status, 502, 'a control is refused while Run cannot confirm the screen');
        assert.equal((await t.get('/api/v1/me/actor/computer/still', { as: user })).status, 502);
        // Run answers 200 with something that is not this session (no state, another session's id): the real Run read
        // throws rather than reading it as a closed screen, so the Ask is kept to try again and the person is not told
        // their screen had closed.
        for (const body of [{}, { id: REPLACEMENT, state: 'ended', task_id: id }]) {
            const real = createComputers({ config: { networkInternalUrl: 'http://network.test', oauth: { clientId: 'actor', clientSecret: 'x' }, services: { runUrl: 'http://run.test' } },
                tokens: { authHeaders: async () => ({}) }, fetchImpl: async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }) });
            seen = (subject, sid) => real.sessionOf(subject, sid);
            r = await api('/asks/' + ask.id + '/answer', { text: 'Done' });
            assert.equal(r.status, 502, 'a reply that is not the session is not a closed screen: ' + JSON.stringify(body) + ' ' + r.text);
            assert.match(r.json().detail, /not saved\. Try again/);
            assert.deepEqual(calls, [], 'nothing saved or taken back');
            assert.equal((await row(ask.id)).answered, null, 'the answer is not kept as closed');
            assert.equal((await t.ctx.day.asks(owner))[0].id, ask.id, 'the Ask is still waiting');
        }

        // Ended: the answer is kept and says the screen closed; the screen is neither saved nor taken back. A sign-in Ask
        // keeps none of the words sent with it (a credential typed there is never stored nor given to the task), so a long
        // one does not push that outcome out of what the woken task reads.
        seen = async (subject, sid) => ({ id: sid, state: 'ended', task_id: id });
        assert.equal((await api('/computer/take', {})).status, 409, 'a closed screen cannot be taken over');
        const resumed = (await t.ctx.s.db.maybe('SELECT resumes FROM tasks WHERE id=$1', [id])).resumes;
        r = await api('/asks/' + ask.id + '/answer', { text: 'Done. ' + 'x'.repeat(3000) });
        assert.equal(r.status, 200, r.text);
        assert.equal(r.json().answered.screen, 'closed');
        assert.match(r.json().answered.note, /already closed/);
        assert.equal(r.json().answered.note, note, 'only what became of the screen is said');
        assert.equal(r.json().answered.text, undefined, 'a sign-in answer keeps no words');
        assert.deepEqual(calls, [], 'a closed screen is not saved or taken back');
        assert.equal((await t.waitFor(id)).state, 'succeeded');
        const woken = await wake(ask.id);
        assert.equal(woken.status, 'woken');
        assert.equal(woken.woken_by.by, 'person', 'the person’s answer woke the same task');
        assert.equal((await t.ctx.s.db.maybe('SELECT resumes FROM tasks WHERE id=$1', [id])).resumes, Number(resumed) + 1, 'the task went on from its saved step');
        assert.ok(resumedWith('had already closed when they answered'), 'the woken task’s model is told the screen closed');
        const woke = await t.ctx.day.wakePayload(id);
        assert.match(JSON.stringify(woke.event.payload.latest), /already closed/, 'the latest outcome leads the event');
        assert.equal(woke.event.payload.latest.text, undefined, 'no words of a sign-in answer reach the task');
        assert.ok(!resumedWith('x'.repeat(200)), 'the woken task’s model reads none of them');
        await settled();
        assert.deepEqual(ends, [], 'a screen Run says has ended is not ended again');
        const before = await t.ctx.s.db.maybe('SELECT state,resumes FROM tasks WHERE id=$1', [id]);
        const late = await api('/asks/' + ask.id + '/answer', { text: 'Done again' });
        assert.equal(late.status, 200);
        assert.deepEqual(late.json().answered, r.json().answered, 'a late answer changes nothing');
        assert.deepEqual(await t.ctx.s.db.maybe('SELECT state,resumes FROM tasks WHERE id=$1', [id]), before, 'a late answer cannot restart the task');
        assert.deepEqual(await wake(ask.id), woken);

        // A question's answer is the person's own words for the task (a sign-in answer keeps none, above).
        async function question() {
            t.providers.reset();
            t.providers.state.script = [{ content: 'One question.', tool_calls: [{ id: 'q', type: 'function', function: {
                name: 'ask_person', arguments: JSON.stringify({ kind: 'answer_question', text: 'Which city should I research?' }) } }] }];
            const qid = (await api('/do-now', { goal: goal.id })).json().active_task;
            assert.ok(qid, 'the goal starts');
            const q = await until(async () => (await t.ctx.day.asks(owner)).find((x) => x.kind === 'answer_question'));
            await until(async () => (await t.ctx.s.db.maybe('SELECT w.remaining_ms FROM actor_waits w JOIN actor_day_asks q ON q.wait_id=w.id WHERE q.id=$1', [q.id])).remaining_ms != null);
            return { qid, q };
        }
        {
            const { qid, q } = await question();
            r = await api('/asks/' + q.id + '/answer', { text: 'Done. ' + 'x'.repeat(3000) });
            assert.equal(r.status, 200, r.text);
            await t.waitFor(qid);
            // Too long to give whole: the cut is said to the task and to the person, and the event fits what the run reads.
            const payload = (await t.ctx.day.wakePayload(qid)).event.payload;
            assert.ok(JSON.stringify(payload).length <= 2000, 'the event fits the run’s room');
            const cut = payload.latest.text_cut;
            assert.equal(cut.of, 3006);
            assert.equal(payload.latest.text.length, cut.shown);
            assert.ok(cut.shown > 1000, 'the latest answer gets the room: ' + cut.shown);
            assert.match(r.json().answered.note, new RegExp(`reads the first ${cut.shown} characters of your answer`), 'the person is told how much is read');
            assert.ok(resumedWith(`you have its first ${cut.shown} of 3006 characters`), 'the woken task is told its answer was cut');
            await settled();
        }
        // A 912-character answer fits what the woken task reads, so it reaches it whole and uncut.
        const whole = ('Done. ' + 'y'.repeat(1000)).slice(0, 904) + ' the-end';
        assert.equal(whole.length, 912);
        {
            const { qid, q } = await question();
            r = await api('/asks/' + q.id + '/answer', { text: whole });
            assert.equal(r.status, 200, r.text);
            assert.equal(r.json().answered.note, undefined, 'nothing to say about the length of an answer that fits');
            await t.waitFor(qid);
            const payload = (await t.ctx.day.wakePayload(qid)).event.payload;
            assert.equal(payload.latest.text, whole, 'the whole answer reaches the woken task');
            assert.equal(payload.latest.text_cut, undefined);
            assert.ok(resumedWith(whole), 'the woken task’s model reads all of it');
            await settled();
        }

        // Absent, and replaced by another task's screen: the same plain outcome. Another task's screen is not shown, cannot
        // be taken over, and is not ended with this task.
        for (const look of [async () => null, async (subject, sid) => ({ id: sid, state: 'running', task_id: OTHER_TASK })]) {
            ({ id, ask } = await park());
            seen = look;
            assert.equal((await api('/computer/take', {})).status, 409, 'no control of a screen that is not this task’s');
            assert.equal((await api('/computer/input', { kind: 'input', value: { action: 'type', text: 'x' } })).status, 409);
            assert.equal((await t.get('/api/v1/me/actor/computer/still', { as: user })).status, 404, 'no picture of it');
            assert.equal((await api('/page')).json().session_id, null);
            const text = whole;
            r = await api('/asks/' + ask.id + '/answer', { text });
            assert.equal(r.status, 200, r.text);
            assert.equal(r.json().answered.screen, 'closed');
            assert.equal(r.json().answered.note, note, 'only what became of the screen is said');
            assert.deepEqual(calls, []);
            await t.waitFor(id);
            const payload = (await t.ctx.day.wakePayload(id)).event.payload;
            assert.equal(payload.latest.screen, 'closed', 'the woken task is told the screen closed');
            assert.equal(payload.latest.text, undefined, 'no words of a sign-in answer reach the task');
            assert.ok(!resumedWith(whole), 'the woken task’s model reads none of them');
            await settled();
            assert.deepEqual(ends, [], 'another task’s screen is not ended with this one');
        }

        // The task's own open screen: the controls work, and two answers at once save and hand back once. The second (a
        // decline here) is refused while the first holds the Ask, then sees the first's answer.
        ({ id, ask } = await park());
        seen = own(id);
        assert.equal((await t.get('/api/v1/me/actor/computer/still', { as: user })).status, 200, 'its own screen is shown');
        assert.equal((await api('/page')).json().session_id, SCREEN);
        assert.equal((await api('/computer/take', {})).status, 200, r.text);
        assert.deepEqual(calls, ['take']);
        calls.length = 0;
        let open;
        const reached = new Promise((resolve) => { act = async (action) => { if (action === 'save') { resolve(); await new Promise((g) => { open = g; }); } }; });
        const first = api('/asks/' + ask.id + '/answer', { text: 'Done' });
        await reached;
        const second = await api('/asks/' + ask.id + '/decline', {});
        assert.equal(second.status, 409, second.text);
        assert.match(second.json().detail, /being answered already/);
        open();
        r = await first;
        assert.equal(r.status, 200, r.text);
        assert.equal(r.json().answered.decision, 'answer');
        assert.equal(r.json().answered.screen, 'returned');
        assert.deepEqual(calls, ['save', 'back'], 'saved and given back once');
        assert.equal((await api('/asks/' + ask.id + '/decline', {})).json().answered.decision, 'answer', 'the later decline changes nothing');
        await t.waitFor(id);
        assert.ok(resumedWith('They gave the screen back to you'), 'the woken task is told it has the screen');
        await settled();
        assert.deepEqual(ends, ['run:' + SCREEN], 'the task’s own screen ends with it');

        // Saved, then the hand-back fails: the sign-in stays saved, the Ask stays open, and trying again only hands back.
        ({ id, ask } = await park());
        seen = own(id);
        let refuse = 1;
        act = async (action) => { if (action === 'back' && refuse-- > 0) throw new Error('Run said no'); };
        r = await api('/asks/' + ask.id + '/answer', { text: 'Done' });
        assert.equal(r.status, 502, r.text);
        assert.match(r.json().detail, /sign-in was saved/);
        assert.equal((await row(ask.id)).answered, null);
        assert.ok((await row(ask.id)).answering.saved_at, 'the save is kept');
        assert.equal((await t.ctx.day.asks(owner))[0].id, ask.id, 'the Ask is still waiting');
        r = await api('/asks/' + ask.id + '/answer', { text: 'Done' });
        assert.equal(r.status, 200, r.text);
        assert.equal(r.json().answered.screen, 'returned');
        assert.deepEqual(calls, ['save', 'back', 'back'], 'saved once, handed back once it worked');
        await t.waitFor(id);
        await settled();

        // DESK-01: the hand-back is the person's own act at Run. An answer without their own Network sign-in (a Dock token)
        // is refused before the Ask is taken: nothing is saved or handed back, and the Ask stays open for them.
        ({ id, ask } = await park());
        seen = own(id);
        signIns.length = 0;
        const dock = t.network.dockToken(user, 'actor.me.write');
        r = await t.get('/api/v1/me/actor/asks/' + ask.id + '/answer', { bearer: dock, json: { text: 'Done' }, headers: SAME });
        assert.equal(r.status, 401, r.text);
        assert.match(r.json().detail, /own sign-in is needed/);
        assert.deepEqual(calls, [], 'nothing saved or handed back without the person\'s sign-in');
        assert.deepEqual(await row(ask.id), { answered: null, answering: null }, 'the Ask is not taken');
        // Run refuses the person's sign-in (expired) at the hand-back: the save is kept, the person is told to sign in again,
        // and once signed in the retry only hands back, with their own token.
        act = async (action) => { if (action === 'back') throw Object.assign(new Error('expired'), { status: 401 }); };
        r = await api('/asks/' + ask.id + '/answer', { text: 'Done' });
        assert.equal(r.status, 401, r.text);
        assert.match(r.json().detail, /sign-in was saved.*Sign in again/);
        assert.ok((await row(ask.id)).answering.saved_at, 'the save is kept');
        assert.equal((await row(ask.id)).answered, null);
        act = null;
        r = await api('/asks/' + ask.id + '/answer', { text: 'Done' });
        assert.equal(r.status, 200, r.text);
        assert.equal(r.json().answered.screen, 'returned');
        assert.deepEqual(calls, ['save', 'back', 'back']);
        assert.equal(signIns.length, 2);
        for (const token of signIns) assert.equal(JSON.parse(Buffer.from(String(token).split('.')[1] || '', 'base64url').toString() || '{}').subject_id, user.subject, 'each hand-back carries the person\'s own sign-in');
        await t.waitFor(id);
        await settled();

        // Saved, then the screen closes before the hand-back: the answer says the sign-in was saved.
        ({ id, ask } = await park());
        seen = own(id);
        act = async (action) => { if (action === 'back') throw new Error('Run said no'); };
        assert.equal((await api('/asks/' + ask.id + '/answer', { text: 'Done' })).status, 502);
        seen = async (subject, sid) => ({ id: sid, state: 'ended', task_id: id });
        r = await api('/asks/' + ask.id + '/answer', { text: 'Done' });
        assert.equal(r.status, 200, r.text);
        assert.equal(r.json().answered.screen, 'saved');
        assert.match(r.json().answered.note, /sign-in on that screen was saved/);
        assert.deepEqual(calls, ['save', 'back'], 'nothing saved twice');
        await t.waitFor(id);
        assert.ok(resumedWith('Their sign-in on the screen you handed over was saved'), 'the woken task is told');
        await settled();

        // A closed screen an Ask named does not hide the one the task opened in its place: the page shows it, its picture
        // comes, and Take over reaches it. The Ask's own screen is still not saved or taken back.
        ({ id, ask } = await park());
        await tasks.appendEvent(t.ctx.s, id, { kind: 'output', step: 'tool_result', tool: 'computer_desk', computer: { session_id: REPLACEMENT, machine: 'run:' + REPLACEMENT } });
        seen = async (subject, sid) => (subject !== user.subject ? null : { id: sid, state: sid === REPLACEMENT ? 'running' : 'ended', task_id: id });
        assert.equal((await api('/page')).json().session_id, REPLACEMENT, 'the replacement screen is shown');
        assert.equal((await t.get('/api/v1/me/actor/computer/still', { as: user })).status, 200, 'its picture comes');
        assert.equal((await api('/computer/take', {})).status, 200);
        assert.deepEqual(used, [REPLACEMENT], 'Take over reached the replacement');
        calls.length = 0;
        r = await api('/asks/' + ask.id + '/answer', { text: 'Done' });
        assert.equal(r.json().answered.screen, 'closed', 'the Ask’s own closed screen is not saved or taken back');
        assert.deepEqual(calls, []);
        await t.waitFor(id);
        await settled();

        // A reply that does not confirm the step is not taken as done: a save that does not say it saved, then a hand-back
        // that leaves someone else holding the screen. Each is tried again, and only the confirmed one is kept.
        ({ id, ask } = await park());
        seen = own(id);
        act = async (action) => (action === 'save' ? {} : undefined);
        r = await api('/asks/' + ask.id + '/answer', { text: 'Done' });
        assert.equal(r.status, 502, r.text);
        assert.match(r.json().detail, /did not confirm that your sign-in was saved/);
        assert.equal((await row(ask.id)).answering.saved_at, undefined, 'an unconfirmed save is not recorded as saved');
        assert.equal((await row(ask.id)).answered, null);
        act = async (action) => (action === 'back' ? { lease: { holder: { kind: 'person', subject: user.subject } } } : undefined);
        r = await api('/asks/' + ask.id + '/answer', { text: 'Done' });
        assert.equal(r.status, 502, r.text);
        assert.match(r.json().detail, /could not take its screen back/);
        assert.ok((await row(ask.id)).answering.saved_at, 'the confirmed save is kept');
        assert.equal((await row(ask.id)).answering.returned_at, undefined, 'an unconfirmed hand-back is not recorded');
        act = null;
        r = await api('/asks/' + ask.id + '/answer', { text: 'Done' });
        assert.equal(r.status, 200, r.text);
        assert.equal(r.json().answered.screen, 'returned');
        assert.deepEqual(calls, ['save', 'save', 'back', 'back'], 'each step tried until Run confirmed it, then not again');
        await t.waitFor(id);
        await settled();

        // Run says it saved, but the screen ended as it did (Run answers a save on an ended screen the same way): the
        // outcome is unknown, so neither the person nor the task is told it was saved, and the screen is not taken back.
        ({ id, ask } = await park());
        seen = own(id);
        act = async (action) => { if (action === 'save') seen = async (subject, sid) => ({ id: sid, state: 'ended', task_id: id }); };
        r = await api('/asks/' + ask.id + '/answer', { text: 'Done' });
        assert.equal(r.status, 200, r.text);
        assert.equal(r.json().answered.screen, 'unsure');
        assert.match(r.json().answered.note, /may not have been kept/);
        assert.deepEqual(calls, ['save'], 'not handed back');
        await t.waitFor(id);
        assert.ok(resumedWith('closed while their sign-in was being saved, so it may not have been kept'), 'the woken task is told it may not be saved');
        await settled();

        // The save's reply is lost, then the screen closes: the retry says the same, never that nothing was saved.
        ({ id, ask } = await park());
        seen = own(id);
        act = async (action) => { if (action === 'save') throw new Error('timed out'); };
        assert.equal((await api('/asks/' + ask.id + '/answer', { text: 'Done' })).status, 502);
        seen = async (subject, sid) => ({ id: sid, state: 'ended', task_id: id });
        r = await api('/asks/' + ask.id + '/answer', { text: 'Done' });
        assert.equal(r.status, 200, r.text);
        assert.equal(r.json().answered.screen, 'unsure');
        assert.deepEqual(calls, ['save']);
        await t.waitFor(id);
        await settled();

        // A Pause while the screen is being handed back: what Run confirmed is recorded as it happened, but the answer is
        // not sent and says why, so the paused task is not woken.
        ({ id, ask } = await park());
        seen = own(id);
        act = async (action) => { if (action === 'back') { act = null; await t.ctx.day.setEnabled(owner, false); } };
        r = await api('/asks/' + ask.id + '/answer', { text: 'Done' });
        assert.equal(r.status, 409, r.text);
        assert.match(r.json().detail, /paused/);
        assert.equal((await row(ask.id)).answered, null);
        assert.ok((await row(ask.id)).answering.saved_at);
        assert.ok((await row(ask.id)).answering.returned_at, 'the confirmed hand-back is recorded');
        assert.deepEqual(calls, ['save', 'back']);
        assert.equal((await t.waitFor(id)).state, 'cancelled');
        assert.equal((await api('/resume', {})).status, 200);

        // The wait ends while the screen is being handed back: the answer is not sent and says it ran out of time.
        ({ id, ask } = await park());
        seen = own(id);
        act = async (action) => { if (action === 'back') await t.ctx.s.db.query('UPDATE actor_waits SET deadline_at=$2 WHERE id=(SELECT wait_id FROM actor_day_asks WHERE id=$1)', [ask.id, '2000-01-01T00:00:00.000Z']); };
        r = await api('/asks/' + ask.id + '/answer', { text: 'Done' });
        assert.equal(r.status, 409, r.text);
        assert.match(r.json().detail, /ran out of time/);
        assert.equal((await row(ask.id)).answered, null, 'the answer is not sent past its wait');
        assert.equal((await wake(ask.id)).woken_by, null, 'the task is not woken');
        await api('/pause', {});
        await t.waitFor(id);
        assert.equal((await api('/resume', {})).status, 200);

        // A Pause while the sign-in is being saved: the screen is not handed back, the answer is not sent and says why,
        // and the save that happened is kept.
        ({ id, ask } = await park());
        seen = own(id);
        act = async (action) => { if (action === 'save') { act = null; await t.ctx.day.setEnabled(owner, false); } };
        r = await api('/asks/' + ask.id + '/answer', { text: 'Done' });
        assert.equal(r.status, 409, r.text);
        assert.match(r.json().detail, /paused/);
        assert.deepEqual(calls, ['save'], 'not handed back to a paused Actor');
        assert.equal((await row(ask.id)).answered, null, 'the answer is not sent');
        assert.ok((await row(ask.id)).answering.saved_at, 'the save that happened is kept');
        assert.equal((await t.waitFor(id)).state, 'cancelled');
        assert.equal((await api('/resume', {})).status, 200);

        // The wait ends while the screen is checked: nothing is saved or handed back, and the answer says it ran out of time.
        ({ id, ask } = await park());
        const look = own(id);
        seen = async (...args) => {
            seen = look;
            await t.ctx.s.db.query('UPDATE actor_waits SET deadline_at=$2 WHERE id=(SELECT wait_id FROM actor_day_asks WHERE id=$1)', [ask.id, '2000-01-01T00:00:00.000Z']);
            return look(...args);
        };
        r = await api('/asks/' + ask.id + '/answer', { text: 'Done' });
        assert.equal(r.status, 409, r.text);
        assert.match(r.json().detail, /ran out of time/);
        assert.deepEqual(calls, []);
        assert.equal((await row(ask.id)).answered, null);
        await api('/pause', {});
        process.stdout.write('actor day screen: a sign-in Ask returns only the task’s own open screen, once, while it still may\n');
    } finally { await t.close(); runMock.close(); }
    done();
})().catch((err) => { process.stderr.write((err.stack || String(err)) + '\n'); process.exit(1); });
