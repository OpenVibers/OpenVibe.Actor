'use strict';
// AW-02: a sign-in Ask gives its screen back to the Actor only while that screen is still open and is this task's own.
// A closed, missing or other task's screen is never saved to the Actor's sign-ins nor taken back; the answer is kept and
// says so, reaches the same task once, and a late second answer cannot restart it. An unreachable screen keeps the Ask.
const assert = require('assert');
const crypto = require('crypto');
const { boot, done } = require('./helpers/boot');
const SAME = { 'sec-fetch-site': 'same-origin' };
const SCREEN = 'ses_01J8Z4M2Q0R7T9YV3K6N8P1W2A';
async function until(fn) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) { const value = await fn(); if (value) return value; await new Promise((r) => setTimeout(r, 20)); }
    throw new Error('condition did not become true');
}
(async () => {
    const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex') } });
    try {
        const user = t.network.addUser('screen');
        const owner = 'user:' + user.subject;
        const api = (path = '', json, method) => t.get('/api/v1/me/actor' + path, { as: user, json, method, headers: SAME });
        await api('', { computer: { kind: 'openvibe' }, caps: { usd: 1, minutes: 600, balance_floor_usd: 0 } }, 'PATCH');
        const goal = (await api('/goals', { text: 'Find a useful job', lane: 'find_work' })).json();
        assert.equal((await api('/resume', {})).status, 200);
        const calls = [];
        let seen = async () => null;
        t.ctx.computers.personSession = async (subject, id, action) => { calls.push(action); return { done: true }; };
        t.ctx.computers.sessionOf = async (...args) => seen(...args);
        t.providers.state.smart = 'tool';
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
            calls.length = 0;
            return { id, ask };
        }
        const wake = async (askId) => (await t.ctx.s.db.maybe('SELECT w.status,w.woken_by FROM actor_waits w JOIN actor_day_asks q ON q.wait_id=w.id WHERE q.id=$1', [askId]));

        // Unreachable: nothing is kept, the Ask stays usable, and the person is told to try again.
        let { id, ask } = await park();
        seen = async () => { throw new Error('Run is down'); };
        let r = await api('/asks/' + ask.id + '/answer', { text: 'Done' });
        assert.equal(r.status, 502, r.text);
        assert.match(r.json().detail, /not saved\. Try again/);
        assert.deepEqual(calls, [], 'nothing saved or taken back');
        assert.equal((await t.ctx.day.asks(owner))[0].id, ask.id, 'the Ask is still waiting');

        // Ended: the answer is kept and says the screen closed; the screen is neither saved nor taken back.
        seen = async (subject, sid) => ({ id: sid, state: 'ended', task_id: id });
        r = await api('/asks/' + ask.id + '/answer', { text: 'Done' });
        assert.equal(r.status, 200, r.text);
        assert.equal(r.json().answered.screen, 'closed');
        assert.match(r.json().answered.note, /already closed/);
        assert.deepEqual(calls, [], 'a closed screen is not saved or taken back');
        assert.equal((await t.waitFor(id)).state, 'succeeded');
        const woken = await wake(ask.id);
        assert.equal(woken.status, 'woken');
        assert.equal(woken.woken_by.by, 'person', 'the person’s answer woke the same task');
        const modelCalls = t.providers.loopCalls();
        assert.match(JSON.stringify(await t.ctx.day.wakePayload(id)), /already closed/, 'the woken task is told the screen closed');
        const late = await api('/asks/' + ask.id + '/answer', { text: 'Done again' });
        assert.equal(late.status, 200);
        assert.equal(late.json().answered.text, 'Done', 'a late answer changes nothing');
        await new Promise((r) => setTimeout(r, 100));
        assert.equal(t.providers.loopCalls(), modelCalls, 'a late answer cannot restart the task');
        assert.equal((await t.ctx.s.db.maybe('SELECT state FROM tasks WHERE id=$1', [id])).state, 'succeeded');
        assert.deepEqual(await wake(ask.id), woken);

        // Absent, and replaced by another task's screen: the same plain outcome.
        for (const look of [async () => null, async (subject, sid) => ({ id: sid, state: 'running', task_id: 'tsk_01J8Z4M2Q0R7T9YV3K6N8P1W2B' })]) {
            ({ id, ask } = await park());
            seen = look;
            r = await api('/asks/' + ask.id + '/answer', { text: 'Done' });
            assert.equal(r.status, 200, r.text);
            assert.equal(r.json().answered.screen, 'closed');
            assert.deepEqual(calls, []);
            await t.waitFor(id);
        }

        // The task's own open screen: saved, then given back, exactly as before.
        ({ id, ask } = await park());
        seen = async (subject, sid) => (subject === user.subject ? { id: sid, state: 'running', task_id: id } : null);
        r = await api('/asks/' + ask.id + '/answer', { text: 'Done' });
        assert.equal(r.status, 200, r.text);
        assert.equal(r.json().answered.screen, undefined);
        assert.deepEqual(calls, ['save', 'back']);
        await t.waitFor(id);
        await api('/pause', {});
        console.log('actor day screen: a sign-in Ask returns only the task’s own open screen');
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
