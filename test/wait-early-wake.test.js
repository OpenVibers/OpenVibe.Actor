'use strict';
/**
 * A wake that comes before the run has parked (plan 18, AW-06). The wait row is written inside the wait_for tool, so
 * an event, a "Wake now" or a deadline can end it while the run that asked is still saving its paused step. The
 * engine holds that wake until the run has let go of the task: the row does not say "queued" while the run is still
 * live, the page does not say "Nothing runs until it arrives" after it arrived, and the resumed attempt starts from
 * the paused step with the wake's notice.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, done } = require('./helpers/boot');
const store = require('../server/tasks/store');

const KEY = crypto.randomBytes(32).toString('hex');
const SAME = { 'sec-fetch-site': 'same-origin' };
const REPO = 'OpenVibers/OpenVibe.Actor';

(async () => {
    const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: KEY } });
    try {
        t.config.loop.selfReflections = 0;
        const bea = t.network.addUser('bea');
        // The paused step is saved after the tool returns: note each saved step, and what the row said at the wake.
        const saved = [];
        const realSave = t.ctx.checkpoints.save;
        t.ctx.checkpoints.save = async (args) => { const out = await realSave(args); saved.push(args.step); return out; };
        let atWake = null;
        // The row when engine.settled() says the run that parked is over (what a Feed request's Take over reads).
        let atSettled = null;
        const realCreate = t.ctx.waits.create;
        t.ctx.waits.create = async (args) => {
            const row = await realCreate(args);
            // Two wakes at once (a person's tap and a delivery of the same moment): the wait ends once.
            const both = await Promise.all([t.ctx.waits.wakeByPerson(row.id), t.ctx.waits.wakeByPerson(row.id)]);
            assert.strictEqual(both.filter(Boolean).length, 1, 'the wait is woken once');
            const task = await store.getTask(t.ctx.s, args.taskId);
            atWake = { state: task.state, resumes: Number(task.resumes) || 0, saved: saved.length };
            atSettled = t.ctx.engine.settled(args.taskId).then(() => store.getTask(t.ctx.s, args.taskId));
            return row;
        };

        t.providers.reset();
        t.providers.state.smart = 'tool';
        t.providers.state.script = [{ content: 'Waiting for the coding task.', tool_calls: [{ id: 'call_1', type: 'function', function: {
            name: 'wait_for', arguments: JSON.stringify({ source: 'codes', repo: REPO, seconds: 3600 }),
        } }] }];
        const created = await t.get('/api/v1/tasks', { as: bea, json: { task: 'Wait for the coding task, then tell me.', mode: 'balanced' }, headers: SAME });
        assert.strictEqual(created.status, 201, created.text);
        const id = created.json().id;
        const ended = await t.waitFor(id, ['succeeded', 'failed', 'cancelled']);
        assert.strictEqual(ended.state, 'succeeded', ended.error_detail || '');

        // The wake was held: while the run that parked was still live, the row stayed its own.
        assert.ok(atWake, 'the wake happened inside the wait tool');
        assert.deepStrictEqual({ state: atWake.state, resumes: atWake.resumes }, { state: 'running', resumes: 0 },
            'a wake before the paused step is saved does not requeue the task under the live run');
        assert.strictEqual(Number(ended.resumes), 1, 'the task resumed once, for the one wake');
        // The held wake is part of that run's end: it has queued the task again before settled() resolves, in one
        // step, not chained onto the run's end a second time (main's own deferral, which this hold replaces).
        assert.strictEqual(Number((await atSettled).resumes), 1, 'engine.settled() resolves after the held wake queued the task again');

        const events = (await t.ctx.s.db.query('SELECT body FROM task_events WHERE task_id = $1 ORDER BY seq', [id])).rows.map((r) => r.body);
        const queuedAt = events.findIndex((e, i) => i > 0 && e.kind === 'state' && e.state === 'queued');
        const resumedAt = events.findIndex((e) => e.step === 'resume');
        const toolResultAt = events.findIndex((e) => e.step === 'tool_result' && e.tool === 'wait_for');
        assert.ok(toolResultAt >= 0 && queuedAt > toolResultAt, 'the task is queued again only after the paused step ended');
        assert.ok(resumedAt > queuedAt, 'the resumed attempt comes after');
        assert.strictEqual(events.some((e) => /Nothing runs until it arrives/.test(String(e.text || ''))), false,
            'the page does not say it is still waiting for a wake that already came');

        // The resumed attempt started from the paused step, with the notice, and did not call wait_for again.
        // The paused step is the first one saved after the wake (the tool had returned by then).
        const pausedStep = saved[atWake.saved];
        assert.ok(Number.isInteger(pausedStep) && pausedStep >= 1, `the paused step was saved after the wake: ${saved}`);
        const resumed = events[resumedAt];
        assert.ok(new RegExp(`at step ${pausedStep}\\b`).test(resumed.text), `resumed from the paused step ${pausedStep}: ${resumed.text}`);
        assert.strictEqual(events.filter((e) => e.step === 'tool_call' && e.tool === 'wait_for').length, 1, 'wait_for ran once');
        const bodies = t.providers.requests.map((r) => JSON.stringify(r));
        assert.ok(bodies.some((b) => b.includes('The person woke this task')), 'the resumed attempt got the wake\'s notice');
        const waits = await t.ctx.waits.listForTask(id);
        assert.deepStrictEqual(waits.map((w) => w.status), ['woken']);
    } finally {
        await t.close();
    }
    done();
})().catch((err) => { process.stdout.write('wait-early-wake failed: ' + ((err && err.stack) || err) + '\n'); process.exit(1); });
