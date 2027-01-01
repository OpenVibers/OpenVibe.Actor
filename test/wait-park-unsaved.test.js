'use strict';
/**
 * Plan 18, AW-06, on the real engine: the step a run pauses on (a wait) could not be saved. The task says so while it
 * waits, and the attempt the wait wakes stops with that reason instead of going on, quietly, from the step saved before
 * the pause (which would run the paused turn again and wait again for what already happened).
 *
 * A checkpoint written before checkpoints named their wait (no parked_wait_id at all) still resumes as it did.
 *
 * Two waits in a row: the pause on A was saved, nothing from A's wake on was. Wake B finds A's pause as the newest step;
 * its wake names B, so it stops instead of going back to A ("second-wait"). With B saved it resumes. A pause whose step
 * could not be read back is said as unchecked, never as a stop that the wake (finding it saved) would not make.
 *
 * One turn that pauses on two waits (ACTOR_WAIT_PER_TASK=2) saves both in its step: the wake of either goes on ("both-waits").
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, done } = require('./helpers/boot');
const store = require('../server/tasks/store');
const { RECOVERY, recoveryUnsure } = require('../server/runtime/checkpoint-state');

const KEY = crypto.randomBytes(32).toString('hex');
const SAME = { 'sec-fetch-site': 'same-origin' };
const REPO = 'OpenVibers/OpenVibe.Actor';
const LINE = 'waiting for your Codes task on ' + REPO + ' to finish';
const NOT_SAVED = 'Its place could not be saved while it waits';
const UNCHECKED = 'Actor could not check that its place was saved while it waits';
const LINE_B = 'waiting for your second Codes task on ' + REPO + ' to finish';

const waitFor = async (fn, ms = 10_000) => {
    const until = Date.now() + ms;
    for (;;) {
        const value = await fn();
        if (value) return value;
        if (Date.now() > until) throw new Error('timed out waiting');
        await new Promise((r) => setTimeout(r, 25));
    }
};

const script = () => [
    { content: 'Working it out first.', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'calculate', arguments: JSON.stringify({ expression: '2 + 2' }) } }] },
    { content: 'Waiting for the coding task to finish.', tool_calls: [{ id: 'call_2', type: 'function', function: {
        name: 'wait_for', arguments: JSON.stringify({ source: 'codes', repo: REPO, seconds: 3600, on_timeout: 'ask', line: LINE }),
    } }] },
];

const twoWaits = () => [
    ...script(),
    { content: 'Waiting for the next coding task too.', tool_calls: [{ id: 'call_3', type: 'function', function: {
        name: 'wait_for', arguments: JSON.stringify({ source: 'codes', repo: REPO, seconds: 3600, on_timeout: 'ask', line: LINE_B }),
    } }] },
];

const parkedWait = (t, id, not = null) => waitFor(async () => {
    const rows = await t.ctx.waits.listForTask(id);
    return rows.find((w) => w.id !== not && w.status === 'waiting' && w.remaining_ms != null) || null;
});

async function texts(t, id) {
    const rows = await t.ctx.s.db.many('SELECT body FROM task_events WHERE task_id = $1 ORDER BY seq', [id]);
    return rows.map((r) => (typeof r.body === 'string' ? JSON.parse(r.body) : r.body)).map((b) => String(b.text || ''));
}

/** Start a task, let it pause on its wait with `save` standing in for checkpoint writes after the wait, then wake it. */
async function pauseAndWake(t, person, save) {
    t.providers.reset();
    t.providers.state.smart = 'tool';
    t.providers.state.script = script();
    const realSave = t.ctx.checkpoints.save;
    let paused = false;
    const realCreate = t.ctx.waits.create;
    t.ctx.waits.create = async (...args) => { const row = await realCreate.apply(t.ctx.waits, args); paused = true; return row; };
    t.ctx.checkpoints.save = (args) => (paused ? save(realSave, args) : realSave(args));
    try {
        const created = await t.get('/api/v1/tasks', { as: person, json: { task: 'Add up, then start the coding task and wait for it.', mode: 'balanced' }, headers: SAME });
        assert.strictEqual(created.status, 201, created.text);
        const id = created.json().id;
        const wait = await waitFor(async () => {
            const rows = await t.ctx.waits.listForTask(id);
            return rows[0] && rows[0].remaining_ms != null ? rows[0] : null;
        });
        const calls = t.providers.loopCalls();
        await t.ctx.waits.wakeByPerson(wait.id);
        const ended = await t.waitFor(id, ['succeeded', 'failed', 'cancelled']);
        return { id, ended, calls, waits: await t.ctx.waits.listForTask(id) };
    } finally {
        t.ctx.checkpoints.save = realSave;
        t.ctx.waits.create = realCreate;
    }
}

/**
 * Pause on wait A, wake it, pause on wait B, wake B. From A's wake on, checkpoint writes go to `after` (the real save
 * by default).
 */
async function wakeTwice(t, person, after = null) {
    t.providers.reset();
    t.providers.state.smart = 'tool';
    t.providers.state.script = twoWaits();
    const realSave = t.ctx.checkpoints.save;
    let woken = false;
    t.ctx.checkpoints.save = (args) => (woken && after ? after(realSave, args) : realSave(args));
    try {
        const created = await t.get('/api/v1/tasks', { as: person, json: { task: 'Start two coding tasks, one after the other, and wait for each.', mode: 'balanced' }, headers: SAME });
        assert.strictEqual(created.status, 201, created.text);
        const id = created.json().id;
        const a = await parkedWait(t, id);
        woken = true;
        await t.ctx.waits.wakeByPerson(a.id);
        const b = await parkedWait(t, id, a.id);
        const calls = t.providers.loopCalls();
        await t.ctx.waits.wakeByPerson(b.id);
        const ended = await t.waitFor(id, ['succeeded', 'failed', 'cancelled']);
        return { id, ended, calls, a, b, waits: await t.ctx.waits.listForTask(id) };
    } finally {
        t.ctx.checkpoints.save = realSave;
    }
}

(async () => {
    const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: KEY } });
    try {
        t.config.loop.selfReflections = 0;
        const bea = t.network.addUser('bea');

        // The store refuses every write once the wait is written: the real save() logs it and answers null.
        const realMaybe = t.ctx.s.db.maybe;
        let refused = 0;
        const failing = async (realSave, args) => {
            t.ctx.s.db.maybe = async (sql, params) => {
                if (/INSERT INTO actor_checkpoints/.test(String(sql))) { refused += 1; throw new Error('disk full'); }
                return realMaybe.call(t.ctx.s.db, sql, params);
            };
            try { return await realSave(args); } finally { t.ctx.s.db.maybe = realMaybe; }
        };
        const lost = await pauseAndWake(t, bea, failing);
        assert.ok(refused >= 1, 'the paused step was offered to the store and refused');
        const said = await texts(t, lost.id);
        assert.ok(said.some((x) => x.startsWith(NOT_SAVED)), 'the task said, while it waited, that its place was not saved');
        assert.strictEqual(lost.ended.state, 'failed', 'the woken attempt did not go on from the earlier step');
        assert.strictEqual(lost.ended.error_code, 'actor.task.interrupted');
        assert.strictEqual(lost.ended.error_detail, RECOVERY.unsavedPark, 'it says why, in its own words');
        assert.ok(recoveryUnsure({ code: lost.ended.error_code, detail: lost.ended.error_detail }), 'its retry asks for a check first');
        assert.strictEqual(t.providers.loopCalls(), lost.calls, 'no model ran the paused turn again after the wake');
        assert.strictEqual(lost.waits.length, 1, 'it did not wait again for what already happened');
        assert.ok(!said.some((x) => /^Picked up after a restart/.test(x)), 'it never claimed to pick up where it paused');
        const row = await store.getTask(t.ctx.s, lost.id);
        assert.strictEqual(Number(row.resumes), 1, 'the wake counted one attempt, and that attempt stopped');
        process.stdout.write('  ✓ an unsaved pause is said on the task, and the woken attempt stops with the reason\n');

        // Born before this change: the step the woken attempt reads was saved the way an older release wrote it (no
        // parked_wait_id). Only the wake side can meet one: a pause is always saved by the release that runs it.
        const older = (realSave, args) => {
            const state = { ...args.state };
            delete state.parked_wait_id;
            return realSave({ ...args, state });
        };
        const kept = await pauseAndWake(t, bea, older);
        assert.strictEqual(kept.ended.state, 'succeeded', `an older saved pause resumes as before (${kept.ended.error_code || ''}: ${kept.ended.error_detail || ''})`);
        process.stdout.write('  ✓ a pause saved before the wait was named resumes as it did\n');

        // second-wait: A's pause was saved; every write from A's wake through B's pause is refused. The newest step names
        // A, which is not null: the wake of B must still not go back to it.
        refused = 0;
        const stale = await wakeTwice(t, bea, failing);
        assert.ok(refused >= 1, 'the steps after A\'s wake were offered to the store and refused');
        const staleSaid = await texts(t, stale.id);
        assert.strictEqual((await t.ctx.checkpoints.last(stale.id)).state.parked_wait_id, stale.a.id, 'the newest step is still the pause on A');
        assert.ok(staleSaid.some((x) => x.startsWith(NOT_SAVED)), 'the task said, while it waited on B, that its place was not saved');
        assert.strictEqual(stale.ended.state, 'failed', `the wake of B did not go back to A (${stale.ended.error_code || ''})`);
        assert.strictEqual(stale.ended.error_code, 'actor.task.interrupted');
        assert.strictEqual(stale.ended.error_detail, RECOVERY.unsavedPark, 'it says why, in its own words');
        assert.strictEqual(t.providers.loopCalls(), stale.calls, 'no model ran again after the wake of B');
        assert.strictEqual(staleSaid.filter((x) => /^Picked up after a restart/.test(x)).length, 1, 'only the wake of A picked up, never a second time from A');
        assert.strictEqual(stale.waits.length, 2, 'it did not wait again');
        process.stdout.write('  ✓ second-wait: B unsaved over a saved A, the wake of B stops instead of going back to A\n');

        // The same two waits, every step saved: the wake of B names the step it finds and goes on from it.
        const saved = await wakeTwice(t, bea);
        const savedSaid = await texts(t, saved.id);
        assert.strictEqual(saved.ended.state, 'succeeded', `a saved B resumes (${saved.ended.error_code || ''}: ${saved.ended.error_detail || ''})`);
        assert.ok(!savedSaid.some((x) => x.startsWith(NOT_SAVED) || x.startsWith(UNCHECKED)), 'nothing was said about an unsaved place');
        assert.strictEqual(savedSaid.filter((x) => /^Picked up after a restart/.test(x)).length, 2, 'each wake picked up where it paused');
        process.stdout.write('  ✓ second-wait: with B saved, the wake of B resumes from B\n');

        // The pause was saved, but reading it back at the park fails once: nothing is known, so no stop is promised,
        // and the wake (which reads it fine) goes on from it.
        const realLast = t.ctx.checkpoints.last;
        let failRead = false;
        let readFailed = 0;
        const realCreate = t.ctx.waits.create;
        t.ctx.waits.create = async (...args) => { const row = await realCreate.apply(t.ctx.waits, args); failRead = true; return row; };
        t.ctx.checkpoints.last = async (...args) => {
            if (failRead) { failRead = false; readFailed += 1; throw new Error('read failed'); }
            return realLast.apply(t.ctx.checkpoints, args);
        };
        let unread;
        try {
            t.providers.reset();
            t.providers.state.smart = 'tool';
            t.providers.state.script = script();
            const created = await t.get('/api/v1/tasks', { as: bea, json: { task: 'Add up, then start the coding task and wait for it.', mode: 'balanced' }, headers: SAME });
            assert.strictEqual(created.status, 201, created.text);
            const id = created.json().id;
            const wait = await parkedWait(t, id);
            await t.ctx.waits.wakeByPerson(wait.id);
            unread = { id, ended: await t.waitFor(id, ['succeeded', 'failed', 'cancelled']) };
        } finally {
            t.ctx.checkpoints.last = realLast;
            t.ctx.waits.create = realCreate;
        }
        assert.strictEqual(readFailed, 1, 'the park\'s read-back failed once');
        const unreadSaid = await texts(t, unread.id);
        assert.ok(!unreadSaid.some((x) => x.startsWith(NOT_SAVED)), 'it did not promise a stop it would not make');
        assert.ok(unreadSaid.some((x) => x.startsWith(UNCHECKED)), 'it said its place could not be checked');
        assert.strictEqual(unread.ended.state, 'succeeded', `the saved pause resumed (${unread.ended.error_code || ''}: ${unread.ended.error_detail || ''})`);
        process.stdout.write('  ✓ a pause that could not be read back is said as unchecked, and resumes when it was saved\n');
    } finally {
        await t.close();
    }

    // both-waits: with two waits open per task (ACTOR_WAIT_PER_TASK=2), one turn pauses on both and its step is saved.
    // The first wait ends first: that wake goes on from the saved step. Before, the step named only the last wait, so
    // the wake of the first was taken for a lost pause and the task stopped, saying its place could not be saved.
    const two = await boot({ env: { ACTOR_CHECKPOINT_KEY: KEY, ACTOR_WAIT_PER_TASK: '2' } });
    try {
        two.config.loop.selfReflections = 0;
        const cai = two.network.addUser('cai');
        const waitOn = (id, repo, line) => ({ id, type: 'function', function: { name: 'wait_for', arguments: JSON.stringify({ source: 'codes', repo, seconds: 3600, on_timeout: 'ask', line }) } });
        two.providers.reset();
        two.providers.state.smart = 'tool';
        two.providers.state.script = [
            script()[0],
            { content: 'Waiting for both coding tasks.', tool_calls: [waitOn('call_2', REPO, LINE), waitOn('call_3', 'OpenVibers/OpenVibe.Chat', LINE_B)] },
        ];
        const created = await two.get('/api/v1/tasks', { as: cai, json: { task: 'Start two coding tasks and wait for both.', mode: 'balanced' }, headers: SAME });
        assert.strictEqual(created.status, 201, created.text);
        const id = created.json().id;
        await parkedWait(two, id);
        const both = await two.ctx.waits.listForTask(id);
        assert.strictEqual(both.filter((w) => w.status === 'waiting').length, 2, 'the turn paused on both waits');
        const first = both.find((w) => w.line === LINE);
        const newest = (await two.ctx.checkpoints.last(id)).state;
        assert.notStrictEqual(newest.parked_wait_id, first.id, 'the saved step names the other wait last');
        await two.ctx.waits.wakeByPerson(first.id);
        const ended = await two.waitFor(id, ['succeeded', 'failed', 'cancelled']);
        const said = await texts(two, id);
        assert.ok(!said.some((x) => x.startsWith(NOT_SAVED) || x.startsWith(UNCHECKED)), 'nothing was said about an unsaved place');
        assert.strictEqual(ended.state, 'succeeded', `the wake of the first wait went on from the saved step (${ended.error_code || ''}: ${ended.error_detail || ''})`);
        assert.strictEqual(said.filter((x) => /^Picked up after a restart/.test(x)).length, 1, 'it picked up where it paused');
        assert.deepStrictEqual([...(newest.parked_wait_ids || [])].sort(), both.map((w) => w.id).sort(), 'the saved step named both waits');
        process.stdout.write('  ✓ both-waits: one turn paused on two waits, and the wake of either goes on from the saved step\n');
    } finally {
        await two.close();
    }
    done();
})().catch((err) => { process.stdout.write('wait-park-unsaved failed: ' + ((err && err.stack) || err) + '\n'); process.exit(1); });
