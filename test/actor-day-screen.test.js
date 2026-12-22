'use strict';
// AW-02: a sign-in Ask gives its screen back to the Actor only while that screen is still open and is this task's own.
// A closed, missing or other task's screen is never saved to the Actor's sign-ins nor taken back; the answer is kept and
// says so, on the page and to the woken task, and a late second answer cannot restart it. An unreachable screen keeps
// the Ask. The screen controls, their picture and the end-of-task cleanup use the same check. One answer holds the Ask
// at a time; a Pause or the end of the wait stops it between steps; save and hand-back each happen once, and a step that
// worked is kept when a later one fails.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { boot, done } = require('./helpers/boot');
const SAME = { 'sec-fetch-site': 'same-origin' };
const SCREEN = 'ses_01J8Z4M2Q0R7T9YV3K6N8P1W2A';
const OTHER_TASK = 'tsk_01J8Z4M2Q0R7T9YV3K6N8P1W2B';
async function until(fn) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) { const value = await fn(); if (value) return value; await new Promise((r) => setTimeout(r, 20)); }
    throw new Error('condition did not become true');
}

// public/js/you.js in a small stand-in page: one click on an Ask's button, with fetch answering as the server would.
async function clickAnswer(answerBody) {
    const listeners = {};
    const page = {};
    const notice = { textContent: '', classList: { toggle() {} } };
    const document = {
        querySelector: (sel) => (sel === '[data-actor-page]' ? page : sel === '#ay-notice' ? notice : null),
        addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
        getElementById: () => null, hidden: false, head: { append() {} },
    };
    const fetched = [];
    const fetch = async (url, init) => {
        fetched.push(url);
        if (url === '/api/v1/me/actor/asks/ask_1/answer') return { ok: true, json: async () => answerBody };
        return { ok: false, json: async () => ({}) };
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/you.js'), 'utf8'), {
        document, window: { addEventListener() {}, scrollY: 0 }, fetch, setInterval: () => 0, clearInterval() {},
        requestAnimationFrame() {}, DOMParser: class {}, URL, FormData: class {}, console,
    });
    const button = { dataset: { answer: 'ask_1', text: 'Done' }, hasAttribute: () => false };
    button.closest = (sel) => (sel === 'button' ? button : sel === '[data-actor-page]' ? page : null);
    for (const fn of listeners.click) await fn({ target: button });
    assert.ok(fetched.includes('/api/v1/me/actor/asks/ask_1/answer'), 'the answer was sent');
    return notice.textContent;
}

(async () => {
    // The page says what became of the screen: the Ask itself leaves the page once answered.
    const note = 'That screen had already closed, so nothing on it was saved and your Actor did not take it back.';
    assert.equal(await clickAnswer({ id: 'ask_1', answered: { decision: 'answer', text: 'Done', screen: 'closed', note } }), note, 'the closed-screen notice is shown');
    assert.equal(await clickAnswer({ id: 'ask_1', answered: { decision: 'answer', text: 'Done', screen: 'returned' } }), '', 'a returned screen needs no notice');

    const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex') } });
    try {
        const user = t.network.addUser('screen');
        const owner = 'user:' + user.subject;
        const api = (p = '', json, method) => t.get('/api/v1/me/actor' + p, { as: user, json, method, headers: SAME });
        await api('', { computer: { kind: 'openvibe' }, caps: { usd: 1, minutes: 600, balance_floor_usd: 0 } }, 'PATCH');
        const goal = (await api('/goals', { text: 'Find a useful job', lane: 'find_work' })).json();
        assert.equal((await api('/resume', {})).status, 200);
        const calls = [];
        const ends = [];
        let seen = async () => null;
        let act = null;
        t.ctx.computers.personSession = async (subject, id, action) => { calls.push(action); if (act) await act(action); return { done: true }; };
        t.ctx.computers.sessionOf = async (...args) => seen(...args);
        t.ctx.computers.endSession = async (subject, machine) => { ends.push(machine); return { stopped: true }; };
        t.ctx.computers.still = async () => ({ type: 'image/png', bytes: Buffer.from('png') });
        t.providers.state.smart = 'tool';
        const own = (taskId) => async (subject, sid) => (subject === user.subject ? { id: sid, state: 'running', task_id: taskId } : null);
        // Park one sign-in Ask on SCREEN and return its task id and Ask.
        async function park() {
            t.providers.reset();
            t.providers.state.script = [{ content: 'Please sign in.', tool_calls: [{ id: 'sign', type: 'function', function: {
                name: 'hand_to_person', arguments: JSON.stringify({ machine: 'run:' + SCREEN, what: 'Sign in on this screen' }) } }] }];
            const id = (await api('/do-now', { goal: goal.id })).json().active_task;
            assert.ok(id, 'the goal starts');
            const ask = await until(async () => (await t.ctx.day.asks(owner))[0]);
            assert.equal(ask.kind, 'sign_in');
            await until(async () => (await t.ctx.s.db.maybe('SELECT w.remaining_ms FROM actor_waits w JOIN actor_day_asks q ON q.wait_id=w.id WHERE q.id=$1', [ask.id])).remaining_ms != null);
            calls.length = 0; ends.length = 0; act = null;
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

        // Ended: the answer is kept and says the screen closed; the screen is neither saved nor taken back. A long answer
        // does not push that outcome out of what the woken task reads.
        seen = async (subject, sid) => ({ id: sid, state: 'ended', task_id: id });
        assert.equal((await api('/computer/take', {})).status, 409, 'a closed screen cannot be taken over');
        r = await api('/asks/' + ask.id + '/answer', { text: 'Done. ' + 'x'.repeat(3000) });
        assert.equal(r.status, 200, r.text);
        assert.equal(r.json().answered.screen, 'closed');
        assert.match(r.json().answered.note, /already closed/);
        assert.deepEqual(calls, [], 'a closed screen is not saved or taken back');
        assert.equal((await t.waitFor(id)).state, 'succeeded');
        const woken = await wake(ask.id);
        assert.equal(woken.status, 'woken');
        assert.equal(woken.woken_by.by, 'person', 'the person’s answer woke the same task');
        assert.equal((await t.ctx.s.db.maybe('SELECT resumes FROM tasks WHERE id=$1', [id])).resumes, 1, 'the task went on from its saved step');
        assert.ok(resumedWith('had already closed when they answered'), 'the woken task’s model is told the screen closed');
        assert.match(JSON.stringify((await t.ctx.day.wakePayload(id)).event.payload.latest), /already closed/, 'the latest outcome leads the event');
        await settled();
        assert.deepEqual(ends, [], 'a screen Run says has ended is not ended again');
        const before = await t.ctx.s.db.maybe('SELECT state,resumes FROM tasks WHERE id=$1', [id]);
        const late = await api('/asks/' + ask.id + '/answer', { text: 'Done again' });
        assert.equal(late.status, 200);
        assert.match(late.json().answered.text, /^Done\. x/, 'a late answer changes nothing');
        assert.deepEqual(await t.ctx.s.db.maybe('SELECT state,resumes FROM tasks WHERE id=$1', [id]), before, 'a late answer cannot restart the task');
        assert.deepEqual(await wake(ask.id), woken);

        // Absent, and replaced by another task's screen: the same plain outcome. Another task's screen is not shown, cannot
        // be taken over, and is not ended with this task.
        for (const look of [async () => null, async (subject, sid) => ({ id: sid, state: 'running', task_id: OTHER_TASK })]) {
            ({ id, ask } = await park());
            seen = look;
            assert.equal((await api('/computer/take', {})).status, 409, 'no control of a screen that is not this task’s');
            assert.equal((await api('/computer/input', { kind: 'input', value: { action: 'type', text: 'x' } })).status, 409);
            assert.equal((await t.get('/api/v1/me/actor/computer/still', { as: user })).status, 404, 'no picture of it');
            assert.equal((await api('/page')).json().session_id, null);
            r = await api('/asks/' + ask.id + '/answer', { text: 'Done' });
            assert.equal(r.status, 200, r.text);
            assert.equal(r.json().answered.screen, 'closed');
            assert.deepEqual(calls, []);
            await t.waitFor(id);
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
    } finally { await t.close(); }
    done();
})().catch((err) => { process.stderr.write((err.stack || String(err)) + '\n'); process.exit(1); });
