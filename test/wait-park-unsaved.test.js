'use strict';
/**
 * Plan 18, AW-06, on the real engine: the step a run pauses on (a wait) could not be saved. The task says so while it
 * waits, and the attempt the wait wakes stops with that reason instead of going on, quietly, from the step saved before
 * the pause (which would run the paused turn again and wait again for what already happened).
 *
 * A checkpoint written before checkpoints named their wait (no parked_wait_id at all) still resumes as it did.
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
    } finally {
        await t.close();
    }
    done();
})().catch((err) => { process.stdout.write('wait-park-unsaved failed: ' + ((err && err.stack) || err) + '\n'); process.exit(1); });
