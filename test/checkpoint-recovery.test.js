'use strict';
/**
 * Boot recovery says why a stopped task was not continued (plan AW-06). A synthetic restart over tasks with a valid,
 * absent, unreadable, superseded and closed checkpoint: only the valid one is resumed, each failure names its own
 * reason, and an action the saved step had started without a recorded result is named and never run again. An action
 * whose result the event log holds is said to have finished; a fork is never started over from its parent's step once
 * it ran; the cap says its real numbers; and a retry after an unsure action waits for the person to say they checked.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, check, done } = require('./helpers/boot');
const store = require('../server/tasks/store');
const { recoveryDetail, recoveryUnsure, RECOVERY, RECOVERY_MAX } = require('../server/runtime/checkpoint-state');

const KEY = crypto.randomBytes(32).toString('hex');
const acting = [{ call_id: 'r1', tool: 'robot_steps', input: { robot: 'rob_secret_place', steps: ['forward 1'] }, step: 1 }];

(async () => {
    await check('recoveryDetail: each reason has its words; an open action is named and "ask again" is not offered bare', async () => {
        assert.strictEqual(recoveryDetail('absent'), RECOVERY.absent);
        assert.strictEqual(recoveryDetail('capped', { state: { acting: [] } }), RECOVERY.capped);
        const named = recoveryDetail('capped', { state: { acting } });
        assert.match(named, /interrupted twice/);
        assert.match(named, /An action had started and its result was never recorded \(robot_steps\)/);
        assert.match(named, /check it before you ask again\.$/);
        assert.ok(!/rob_secret_place|forward 1/.test(named), 'the action input is not written into the failure');
        assert.strictEqual(recoveryDetail('nonsense'), RECOVERY.absent);
    });

    await check('recoveryDetail: the cap says its real numbers, and a cap of 0 never says "twice"', async () => {
        const zero = recoveryDetail('capped', { resumes: 0, max: 0 });
        assert.ok(!/twice|third|second/.test(zero), zero);
        assert.match(zero, /resume limit of 0/);
        assert.match(recoveryDetail('capped', { resumes: 1, max: 1 }), /interrupted once before and resumed that time; Actor resumes a task at most once/);
        assert.match(recoveryDetail('capped', { resumes: 5, max: 5 }), /interrupted 5 times before .* at most 5 times/);
    });

    await check('recoveryDetail: twelve unsure actions keep the whole warning within the shown length', async () => {
        const many = Array.from({ length: 12 }, (_, i) => ({ call_id: `c${i}`, tool: `connector_tool_${String(i).padStart(2, '0')}_${'x'.repeat(60)}` }));
        const text = recoveryDetail('capped', { state: { acting: many }, recorded: new Set(['c0', 'c1']) });
        assert.ok(text.length <= RECOVERY_MAX, `${text.length} characters`);
        assert.match(text, /10 actions had started and their results were never recorded \(.* and 6 more\)\. They may or may not have happened, so they were not run again; check them before you ask again\.$/);
        assert.match(text, /The 2 actions it had started \(.*\) finished and their results are recorded/);
        assert.ok(recoveryUnsure({ code: 'actor.task.interrupted', detail: text }));
        assert.ok(!recoveryUnsure({ code: 'actor.task.interrupted', detail: RECOVERY.absent }), 'a stop known to be clear is not unsure');
        assert.ok(recoveryUnsure({ code: 'actor.task.interrupted', detail: RECOVERY.unreadable }), 'a step that does not open is not known to be clear');
    });

    const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: KEY } });
    const zoe = t.network.addUser('zoe');
    const owner = `user:${zoe.subject}`;
    const s = t.ctx.s;
    const cps = t.ctx.checkpoints;
    const task = async (name, fields) => {
        const id = s.newId('tsk');
        await store.insertTask(s, { id, requester: owner, task: name, mode: 'balanced', budget_task: 0.05, budget_day: 0.25, created_at: s.iso() });
        await store.updateTask(s, id, fields);
        return id;
    };
    try {
        await check('a synthetic restart resumes only the valid checkpoint and explains every other task', async () => {
            const valid = await task('valid', { state: 'running', resumes: 0 });
            await cps.save({ taskId: valid, step: 1, state: { v: 1 } });
            const absent = await task('absent', { state: 'running', resumes: 1 });
            const unreadable = await task('unreadable', { state: 'running', resumes: 0 });
            await s.db.query('INSERT INTO actor_checkpoints (task_id, step, created_at, state_enc) VALUES ($1, 1, $2, $3)', [unreadable, s.iso(), 'v1:AAAA:AAAA:AAAA']);
            const openAction = await task('open action', { state: 'running', resumes: 2 });
            await cps.save({ taskId: openAction, step: 1, state: { v: 1, acting } });
            const superseded = await task('superseded', { state: 'running', resumes: 2 });
            await cps.save({ taskId: superseded, step: 1, state: { v: 1, acting } });
            await cps.save({ taskId: superseded, step: 2, state: { v: 1, acting: [] } });
            const closed = await task('closed', { state: 'succeeded', resumes: 0, finished_at: s.iso() });
            await cps.save({ taskId: closed, step: 1, state: { v: 1, acting } });

            const out = await t.ctx.engine.resumeInterrupted();
            assert.deepStrictEqual(out.resumed, [valid]);
            assert.deepStrictEqual([...out.failed].sort(), [absent, unreadable, openAction, superseded].sort());
            const row = (id) => store.getTask(s, id);

            const a = await row(absent);
            assert.strictEqual(a.error_code, 'actor.task.interrupted');
            assert.strictEqual(a.error_detail, RECOVERY.absent);
            assert.strictEqual((await row(unreadable)).error_detail, RECOVERY.unreadable);
            const o = await row(openAction);
            assert.match(o.error_detail, /interrupted twice/);
            assert.match(o.error_detail, /never recorded \(robot_steps\)/);
            assert.strictEqual(Number(o.resumes), 2, 'the failure does not count as another resume');
            assert.strictEqual((await row(superseded)).error_detail, RECOVERY.capped, 'a later step recorded the result: nothing is uncertain');
            const c = await row(closed);
            assert.strictEqual(c.state, 'succeeded', 'a closed task is left alone');
            assert.strictEqual(c.error_detail, null);

            // The person reads the reason on the task, not a generic "ask again".
            const page = await t.get(`/tasks/${openAction}`, { as: zoe });
            assert.strictEqual(page.status, 200);
            assert.match(page.text, /its result was never recorded \(robot_steps\)/);
        });

        await check('a saved remember whose result the event log holds is reported finished, not unrecorded', async () => {
            const saved = await task('saved memory', { state: 'running', resumes: 2 });
            await cps.save({ taskId: saved, step: 1, state: { v: 1, acting: [{ call_id: 'm1', tool: 'remember', input: { text: 'I prefer metric units' }, step: 1 }] } });
            await store.appendEvent(s, saved, { kind: 'output', step: 'tool_result', tool: 'remember', call_id: 'm1', text: 'Saved for this person (mem_1). It is active now and will be recalled in later tasks.' });
            const mixed = await task('mixed', { state: 'running', resumes: 2 });
            await cps.save({ taskId: mixed, step: 1, state: { v: 1, acting: [{ call_id: 'm2', tool: 'remember', input: {}, step: 1 }, { call_id: 'r2', tool: 'robot_steps', input: {}, step: 1 }] } });
            await store.appendEvent(s, mixed, { kind: 'output', step: 'tool_result', tool: 'remember', call_id: 'm2', text: 'Saved for this person (mem_2).' });
            // A tool_call alone, or another task's result with the same id, is not this action's result.
            await store.appendEvent(s, mixed, { kind: 'output', step: 'tool_call', tool: 'robot_steps', call_id: 'r2' });
            await store.appendEvent(s, saved, { kind: 'output', step: 'tool_result', tool: 'robot_steps', call_id: 'r2', text: 'moved' });

            const out = await t.ctx.engine.resumeInterrupted();
            assert.ok(out.failed.includes(saved) && out.failed.includes(mixed));
            const a = (await store.getTask(s, saved)).error_detail;
            assert.ok(!/never recorded|may or may not/.test(a), a);
            assert.match(a, /The action it had started \(remember\) finished and its result is recorded on this task/);
            assert.match(a, /Ask again\.$/);
            assert.ok(!recoveryUnsure({ code: 'actor.task.interrupted', detail: a }));
            const b = (await store.getTask(s, mixed)).error_detail;
            assert.match(b, /\(remember\) finished and its result is recorded/);
            assert.match(b, /An action had started and its result was never recorded \(robot_steps\)\./);
        });

        await check('a fork is never started over from its parent\'s step once it ran; one only ever queued is not a resume', async () => {
            const parent = await task('parent', { state: 'succeeded', finished_at: s.iso() });
            await cps.save({ taskId: parent, step: 1, state: { v: 1 } });
            const fork = (name, fields) => task(name, { parent_id: parent, fork_of_step: 1, ...fields });
            const ranBare = await fork('fork ran, saved nothing', { state: 'running', resumes: 0 });
            const ranUnreadable = await fork('fork ran, own step unreadable', { state: 'running', resumes: 0 });
            await s.db.query('INSERT INTO actor_checkpoints (task_id, step, created_at, state_enc) VALUES ($1, 2, $2, $3)', [ranUnreadable, s.iso(), 'v1:AAAA:AAAA:AAAA']);
            const queued = await fork('fork never started', { state: 'queued', resumes: 0 });

            const out = await t.ctx.engine.resumeInterrupted();
            for (const id of [ranBare, ranUnreadable, queued]) assert.ok(!out.resumed.includes(id), `${id} is not resumed from the parent's step`);
            assert.ok(out.failed.includes(ranBare) && out.failed.includes(ranUnreadable));
            assert.strictEqual((await store.getTask(s, ranBare)).error_detail, RECOVERY.forkAbsent);
            assert.ok(!/was not started\./.test(RECOVERY.forkAbsent), 'a fork that ran is not said never to have started');
            assert.strictEqual((await store.getTask(s, ranUnreadable)).error_detail, RECOVERY.unreadable);
            assert.ok(out.requeued.includes(queued), 'a fork only ever queued starts as it would have');
            assert.strictEqual(Number((await store.getTask(s, queued)).resumes), 0, 'its first start is not counted as a resume');
        });

        await check('a resume cap of 0 says so, not "twice"', async () => {
            const max = t.config.checkpoints.maxResumes;
            t.config.checkpoints.maxResumes = 0;
            try {
                const first = await task('first interruption', { state: 'running', resumes: 0 });
                await cps.save({ taskId: first, step: 1, state: { v: 1 } });
                const out = await t.ctx.engine.resumeInterrupted();
                assert.ok(out.failed.includes(first));
                const detail = (await store.getTask(s, first)).error_detail;
                assert.ok(!/twice|third/.test(detail), detail);
                assert.match(detail, /resume limit of 0/);
            } finally { t.config.checkpoints.maxResumes = max; }
        });

        await check('the whole warning shows in Chat and on the task, and its retry waits for "I checked"; a clear stop keeps one tap', async () => {
            const many = Array.from({ length: 12 }, (_, i) => ({ call_id: `k${i}`, tool: `connector_tool_${String(i).padStart(2, '0')}_${'x'.repeat(60)}` }));
            const detail = recoveryDetail('capped', { state: { acting: many } });
            const unsure = await task('send twelve messages', { state: 'failed', error_code: 'actor.task.interrupted', error_detail: detail, finished_at: s.iso() });
            const clear = await task('a clear stop', { state: 'failed', error_code: 'actor.task.interrupted', error_detail: RECOVERY.absent, finished_at: s.iso() });
            const checkbox = /<input type="checkbox" name="checked" value="1" required>/;
            for (const path of [`/chat/${unsure}`, `/tasks/${unsure}`]) {
                const page = await t.get(path, { as: zoe });
                assert.strictEqual(page.status, 200, path);
                assert.ok(page.text.includes(detail), `${path} shows the whole warning`);
                assert.match(page.text, checkbox, `${path}: the retry asks the person to say they checked`);
            }
            for (const path of [`/chat/${clear}`, `/tasks/${clear}`]) {
                const page = await t.get(path, { as: zoe });
                assert.strictEqual(page.status, 200, path);
                assert.ok(page.text.includes(RECOVERY.absent), path);
                assert.match(page.text, /Try again in Best mode/, path);
                assert.ok(!checkbox.test(page.text), `${path}: a clear stop keeps the one-tap retry`);
            }
        });
    } finally {
        await t.close();
    }
    done();
})();
