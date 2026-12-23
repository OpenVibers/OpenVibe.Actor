'use strict';
/**
 * Plan 18, AW-06: a task's own page counts the finished tool reads and actions its newest checkpoint credits to that
 * task (one session), by attempt. A replayed step is not counted twice, a fork's inherited work and work whose run is
 * not known are named apart, a checkpoint that does not open says so, and only the owner sees any of it.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, check, done } = require('./helpers/boot');
const store = require('../server/tasks/store');
const { noteSeen, sessionAccount, ownerOf } = require('../server/runtime/checkpoint-state');

const KEY = crypto.randomBytes(32).toString('hex');
const T = 'tsk_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const F = 'tsk_01JAB2C3D4E5F6G7H8J9K0MNPR';

/** The records a task, its two resumes and a fork of it leave, noted the way the loop notes them. */
function parentSeen() {
    const state = { taskId: T, seen: [] };
    state.seenBy = ownerOf(T, 0);
    noteSeen(state, { call_id: 'c1', step: 1, tool: 'lookup', kind: 'read' });
    noteSeen(state, { call_id: 'c2', step: 2, tool: 'send_note', kind: 'action' });
    noteSeen(state, { call_id: 'c3', step: 3, tool: 'lookup', kind: 'read', outcome: 'error' });
    state.seenBy = ownerOf(T, 2);
    noteSeen(state, { call_id: 'c2', step: 2, tool: 'send_note', kind: 'action', owner: ownerOf(T, 0) }); // a replayed step
    noteSeen(state, { call_id: 'c4', step: 4, tool: 'lookup', kind: 'read' });
    return state.seen;
}

(async () => {
    await check('the account credits only this task, by attempt, and keeps a fork\'s and unknown work apart', async () => {
        const seen = parentSeen();
        const own = sessionAccount(seen, T);
        assert.deepStrictEqual(own.total, { reads: 2, actions: 1 }, 'the error and the replayed step are not counted');
        assert.deepStrictEqual(own.attempts, [{ attempt: 0, reads: 1, actions: 1 }, { attempt: 2, reads: 1, actions: 0 }]);
        assert.deepStrictEqual(own.inherited, { reads: 0, actions: 0 });

        const fork = { taskId: F, seen: JSON.parse(JSON.stringify(seen)), seenBy: ownerOf(F, 0) };
        noteSeen(fork, { call_id: 'f1', step: 5, tool: 'lookup', kind: 'read' });
        fork.seen.push({ call_id: 'old', step: 1, tool: 'send_note', kind: 'action', outcome: 'done' }); // before AW-06: no owner
        const forked = sessionAccount(fork.seen, F);
        assert.deepStrictEqual(forked.total, { reads: 1, actions: 0 });
        assert.deepStrictEqual(forked.inherited, { reads: 2, actions: 1 });
        assert.deepStrictEqual(forked.unknown, { reads: 0, actions: 1 });
        assert.deepStrictEqual(sessionAccount(undefined, T).total, { reads: 0, actions: 0 });
    });

    await check('the owner\'s task page shows the run\'s own reads and actions; a stranger, a running task and a missing checkpoint show none', async () => {
        const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: KEY } });
        try {
            const s = t.ctx.s;
            const zoe = t.network.addUser('zoe');
            const lee = t.network.addUser('lee');
            const make = async (id, state) => {
                await store.insertTask(s, { id, requester: `user:${zoe.subject}`, task: `Look up the address and send the note (${id.slice(-2)})`, mode: 'balanced', budget_task: 0.05, budget_day: 0.25, created_at: s.iso() });
                await store.updateTask(s, id, { state, ...(state === 'running' ? {} : { finished_at: s.iso(), result: { answer: 'Sent.' } }) });
            };
            const seen = parentSeen();
            await make(T, 'succeeded');
            await t.ctx.checkpoints.save({ taskId: T, step: 4, state: { v: 1, seen } });
            const fork = { taskId: F, seen: JSON.parse(JSON.stringify(seen)), seenBy: ownerOf(F, 0) };
            noteSeen(fork, { call_id: 'f1', step: 5, tool: 'lookup', kind: 'read' });
            await make(F, 'succeeded');
            await t.ctx.checkpoints.save({ taskId: F, step: 5, state: { v: 1, seen: fork.seen } });

            const page = await t.get(`/tasks/${T}`, { as: zoe });
            assert.strictEqual(page.status, 200);
            assert.match(page.text, /What this run read and did/);
            assert.match(page.text, /2 reads and 1 action\./);
            assert.match(page.text, /First run: 1 read and 1 action/);
            assert.match(page.text, /Picked up again \(2\): 1 read and 0 actions/);
            assert.doesNotMatch(page.text, /Not counted here/);

            const forkPage = await t.get(`/tasks/${F}`, { as: zoe });
            assert.match(forkPage.text, /1 read and 0 actions\./, 'the fork claims only its own read');
            assert.match(forkPage.text, /Not counted here: 2 reads and 1 action from the run it was forked from/);
            assert.doesNotMatch(forkPage.text, /First run:/, 'one first run needs no breakdown');

            assert.strictEqual((await t.get(`/tasks/${T}`, { as: lee })).status, 404, 'a stranger reads nothing');

            const running = 'tsk_01JAB2C3D4E5F6G7H8J9K0MNPS';
            await make(running, 'running');
            await t.ctx.checkpoints.save({ taskId: running, step: 1, state: { v: 1, seen } });
            assert.doesNotMatch((await t.get(`/tasks/${running}`, { as: zoe })).text, /What this run read and did/, 'a running task is not counted mid-step');

            const bare = 'tsk_01JAB2C3D4E5F6G7H8J9K0MNPT';
            await make(bare, 'succeeded');
            assert.doesNotMatch((await t.get(`/tasks/${bare}`, { as: zoe })).text, /What this run read and did/, 'no checkpoint, no account');

            const broken = 'tsk_01JAB2C3D4E5F6G7H8J9K0MNPV';
            await make(broken, 'failed');
            await s.db.query('INSERT INTO actor_checkpoints (task_id, step, created_at, state_enc) VALUES ($1, 1, $2, $3)', [broken, s.iso(), 'v1:AAAA:AAAA:AAAA']);
            const unreadable = await t.get(`/tasks/${broken}`, { as: zoe });
            assert.strictEqual(unreadable.status, 200, 'a checkpoint that does not open never breaks the page');
            assert.match(unreadable.text, /Its saved steps could not be read, so its reads and actions are not shown\./);
        } finally { await t.close(); }
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
