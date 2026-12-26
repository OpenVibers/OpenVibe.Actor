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
const { noteSeen, sessionAccount, ownerOf, snapshot, restore, MAX_SEEN } = require('../server/runtime/checkpoint-state');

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

    await check('an action left in flight, a record cut at its cap and work from before the record are never shown as a full count', async () => {
        const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: KEY } });
        try {
            const s = t.ctx.s;
            const zoe = t.network.addUser('zoe');
            const make = async (id, state) => {
                await store.insertTask(s, { id, requester: `user:${zoe.subject}`, task: `Look up and send (${id.slice(-2)})`, mode: 'balanced', budget_task: 0.05, budget_day: 0.25, created_at: s.iso() });
                await store.updateTask(s, id, { state, finished_at: s.iso(), result: state === 'succeeded' ? { answer: 'Done.' } : null });
            };

            // Stopped inside an action: the loop checkpoints the intent before the action starts, and a cancel or a
            // restart leaves that checkpoint the newest. The action may have happened, so "0 actions" is not known.
            const A = 'tsk_01JAB2C3D4E5F6G7H8J9K0MNA1';
            const acting = { taskId: A, task: 'x', seen: [], seenBy: ownerOf(A, 0) };
            noteSeen(acting, { call_id: 'r1', step: 1, tool: 'lookup', kind: 'read' });
            acting.acting = [{ call_id: 'a1', tool: 'send_note', input: {}, step: 2, started_at: s.iso(), task_id: A, attempt: 0 }];
            await make(A, 'cancelled');
            await t.ctx.checkpoints.save({ taskId: A, step: 2, state: snapshot(acting) });
            const inFlight = (await t.get(`/tasks/${A}`, { as: zoe })).text;
            assert.match(inFlight, /1 action whose outcome is not recorded/, 'an action it started is never read as none');
            assert.deepStrictEqual(sessionAccount(acting.seen, A, { acting: acting.acting }).unsettled, 1);

            // More reads than the record keeps: the oldest fall off, so the count is a floor, not the whole.
            const B = 'tsk_01JAB2C3D4E5F6G7H8J9K0MNB1';
            const long = { taskId: B, task: 'x', seen: [], seenBy: ownerOf(B, 0) };
            for (let i = 0; i <= MAX_SEEN; i += 1) noteSeen(long, { call_id: `c${i}`, step: i, tool: 'lookup', kind: 'read' });
            await make(B, 'succeeded');
            await t.ctx.checkpoints.save({ taskId: B, step: MAX_SEEN, state: snapshot(long) });
            const cut = (await t.get(`/tasks/${B}`, { as: zoe })).text;
            assert.match(cut, new RegExp(`At least ${MAX_SEEN} reads`), 'a cut record is a floor');
            assert.match(cut, /Older reads and actions were not all recorded/);

            // Started before the record (a checkpoint with no `seen`), then picked up again: the first run's read is
            // in its messages but not in the record, so the total is not the whole run.
            const C = 'tsk_01JAB2C3D4E5F6G7H8J9K0MNC1';
            const old = snapshot({ task: 'x', messages: [{ role: 'user', content: 'x' }, { role: 'assistant', tool_calls: [{ id: 'o1', function: { name: 'lookup', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'o1', content: '{}' }] });
            delete old.seen; delete old.seen_partial;
            const resumed = restore(old);
            resumed.taskId = C; resumed.seenBy = ownerOf(C, 1);
            noteSeen(resumed, { call_id: 'n1', step: 2, tool: 'lookup', kind: 'read' });
            await make(C, 'succeeded');
            await t.ctx.checkpoints.save({ taskId: C, step: 2, state: snapshot(resumed) });
            const before = (await t.get(`/tasks/${C}`, { as: zoe })).text;
            assert.match(before, /At least 1 read and 0 actions\./, 'work from before the record is not claimed as none');
            assert.match(before, /Older reads and actions were not all recorded/);

            // A run that kept everything still states its exact count.
            const D = 'tsk_01JAB2C3D4E5F6G7H8J9K0MND1';
            const whole = { taskId: D, task: 'x', seen: [], seenBy: ownerOf(D, 0) };
            noteSeen(whole, { call_id: 'w1', step: 1, tool: 'lookup', kind: 'read' });
            await make(D, 'succeeded');
            await t.ctx.checkpoints.save({ taskId: D, step: 1, state: snapshot(whole) });
            const exact = (await t.get(`/tasks/${D}`, { as: zoe })).text;
            assert.match(exact, /<p class="account-total">1 read and 0 actions\.<\/p>/);
            assert.doesNotMatch(exact, /not all recorded|outcome is not recorded/);
        } finally { await t.close(); }
    });

    await check('an action the task\'s event log settled is counted the way boot recovery settles it (main\'s rule, #886)', async () => {
        const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: KEY } });
        try {
            const s = t.ctx.s;
            const zoe = t.network.addUser('zoe');
            const make = async (id, state) => {
                await store.insertTask(s, { id, requester: `user:${zoe.subject}`, task: `Send the notes (${id.slice(-2)})`, mode: 'balanced', budget_task: 0.05, budget_day: 0.25, created_at: s.iso() });
                await store.updateTask(s, id, { state, finished_at: s.iso(), result: null });
            };
            const intent = (id, call, tool, afterSeq) => ({ call_id: call, tool, input: {}, step: 2, started_at: s.iso(), task_id: id, attempt: 0, after_seq: afterSeq });

            // Stopped after four actions had started: the log records one finished, one refused before the tool ran,
            // one that ended in an error, and nothing for the fourth.
            const E = 'tsk_01JAB2C3D4E5F6G7H8J9K0MNE1';
            await make(E, 'cancelled');
            const run = { taskId: E, task: 'x', seen: [], seenBy: ownerOf(E, 0) };
            noteSeen(run, { call_id: 'r1', step: 1, tool: 'lookup', kind: 'read' });
            run.acting = [intent(E, 'a1', 'send_note', 0), intent(E, 'a2', 'send_mail', 0), intent(E, 'a3', 'tip', 0), intent(E, 'a4', 'post', 0)];
            await t.ctx.checkpoints.save({ taskId: E, step: 2, state: snapshot(run) });
            await store.appendEvent(s, E, { kind: 'output', step: 'tool_result', tool: 'send_note', call_id: 'a1', outcome: 'confirmed', text: 'Sent.' });
            await store.appendEvent(s, E, { kind: 'output', step: 'tool_result', tool: 'send_mail', call_id: 'a2', outcome: 'refused', is_error: true, text: 'Not allowed here.' });
            await store.appendEvent(s, E, { kind: 'output', step: 'tool_result', tool: 'tip', call_id: 'a3', is_error: true, text: 'Timed out.' });
            const page = (await t.get(`/tasks/${E}`, { as: zoe })).text;
            assert.match(page, /<p class="account-total">1 read and 1 action\.<\/p>/, 'the action the log says finished is counted, the refused one is not');
            assert.match(page, /Not counted here: 1 action whose outcome is not recorded; 1 action that ended without a clear result\./);
            assert.doesNotMatch(page, /4 actions whose outcome/, 'an action the log settled is never called unrecorded');

            // An older result of the same call id never settles a newer action (store.actionOutcomes' after_seq).
            const G = 'tsk_01JAB2C3D4E5F6G7H8J9K0MNG1';
            await make(G, 'cancelled');
            await store.appendEvent(s, G, { kind: 'output', step: 'tool_result', tool: 'send_note', call_id: 'g1', outcome: 'confirmed', text: 'Sent.' });
            const reused = { taskId: G, task: 'x', seen: [], seenBy: ownerOf(G, 0), acting: [intent(G, 'g1', 'send_note', 1)] };
            await t.ctx.checkpoints.save({ taskId: G, step: 2, state: snapshot(reused) });
            const old = (await t.get(`/tasks/${G}`, { as: zoe })).text;
            assert.match(old, /No reads or actions of its own yet\./);
            assert.match(old, /Not counted here: 1 action whose outcome is not recorded\./);

            // Without the log (it could not be read), nothing is settled.
            assert.strictEqual(sessionAccount(run.seen, E, { acting: run.acting }).unsettled, 4);
            const settled = sessionAccount(run.seen, E, { acting: run.acting, outcomes: new Map([['a1', { outcome: 'confirmed' }], ['a2', { outcome: 'refused' }], ['a3', { outcome: 'unknown' }]]) });
            assert.deepStrictEqual(settled.total, { reads: 1, actions: 1 });
            assert.deepStrictEqual(settled.attempts, [{ attempt: 0, reads: 1, actions: 1 }]);
            assert.strictEqual(settled.unsettled, 2);
            assert.strictEqual(settled.unclear, 1);
        } finally { await t.close(); }
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
