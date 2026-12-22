'use strict';
/**
 * Boot recovery says why a stopped task was not continued (plan AW-06). A synthetic restart over tasks with a valid,
 * absent, unreadable, superseded and closed checkpoint: only the valid one is resumed, each failure names its own
 * reason, and an action the saved step had started without a recorded result is named and never run again.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, check, done } = require('./helpers/boot');
const store = require('../server/tasks/store');
const { recoveryDetail, RECOVERY } = require('../server/runtime/checkpoint-state');

const KEY = crypto.randomBytes(32).toString('hex');
const acting = [{ call_id: 'r1', tool: 'robot_steps', input: { robot: 'rob_secret_place', steps: ['forward 1'] }, step: 1 }];

(async () => {
    await check('recoveryDetail: each reason has its words; an open action is named and "ask again" is not offered bare', async () => {
        assert.strictEqual(recoveryDetail('absent'), RECOVERY.absent);
        assert.strictEqual(recoveryDetail('capped', { acting: [] }), RECOVERY.capped);
        const named = recoveryDetail('capped', { acting });
        assert.match(named, /interrupted twice/);
        assert.match(named, /An action had started and its result was never recorded \(robot_steps\)/);
        assert.match(named, /check it before you ask again\.$/);
        assert.ok(!/rob_secret_place|forward 1/.test(named), 'the action input is not written into the failure');
        assert.strictEqual(recoveryDetail('nonsense'), RECOVERY.absent);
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
    } finally {
        await t.close();
    }
    done();
})();
