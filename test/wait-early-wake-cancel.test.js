'use strict';
/**
 * A wake held for the run that parked (plan 18, AW-06), and then the person cancels the task before that run has
 * let go of it. The cancel's abort reaches a run that is already past its last model call (it is saving its paused
 * step), so that run ends without setting a state; the held wake must not queue the cancelled task again. It ends
 * cancelled, the model is not called again and the task is not resumed. engine.settled() (what a Feed request's Take
 * over waits on before it reads the row) resolves only once that cancel has ended the task.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, done } = require('./helpers/boot');
const store = require('../server/tasks/store');

const KEY = crypto.randomBytes(32).toString('hex');
const SAME = { 'sec-fetch-site': 'same-origin' };
const REPO = 'OpenVibers/OpenVibe.Actor';
const CODES_TASK = 'tsk_01M4XENCR31NXDJQYDCCW2J9R9';
const PAGE = `https://openvibe.codes/run/tasks/${CODES_TASK}`;

async function run(t, bea, { cancelAt, codes = false }) {
    let woke = null;
    // A run that started a Codes task before it parked: its events name that task, so the cancel passes the Stop on.
    const stops = [];
    t.ctx.adapters.stop = { codes: async (args) => { stops.push(args); return { state: 'cancelled' }; } };
    let cancelled = null;
    // The row as a Take over reads it: right when engine.settled() says the run is over, after the cancel.
    let atSettled = null;
    const watch = (taskId) => { atSettled = t.ctx.engine.settled(taskId).then(() => store.getTask(t.ctx.s, taskId)); };
    const realCreate = t.ctx.waits.create;
    const realRemaining = t.ctx.waits.setRemaining;
    t.ctx.waits.create = async (args) => {
        const row = await realCreate(args);
        if (codes) await store.appendEvent(t.ctx.s, args.taskId, { kind: 'output', step: 'tool_result', tool: 'codes.task.start', text: `Sent to your machine: ${PAGE}` });
        woke = await t.ctx.waits.wakeByPerson(row.id);
        if (cancelAt === 'tool') { cancelled = await t.ctx.engine.cancel(args.taskId, bea.requester || null); watch(args.taskId); }
        return row;
    };
    // The last thing the parked run does before it returns: the cancel comes here, after its paused step is saved.
    t.ctx.waits.setRemaining = async (waitId, ms) => {
        if (cancelAt === 'parked') {
            const wait = await t.ctx.waits.get(waitId);
            cancelled = await t.ctx.engine.cancel(wait.task_id, null);
            watch(wait.task_id);
        }
        return realRemaining(waitId, ms);
    };
    try {
        t.providers.reset();
        t.providers.state.smart = 'tool';
        t.providers.state.script = [{ content: 'Waiting for the coding task.', tool_calls: [{ id: 'call_1', type: 'function', function: {
            name: 'wait_for', arguments: JSON.stringify({ source: 'codes', repo: REPO, seconds: 3600 }),
        } }] }];
        const created = await t.get('/api/v1/tasks', { as: bea, json: { task: 'Wait for the coding task, then tell me.', mode: 'balanced' }, headers: SAME });
        assert.strictEqual(created.status, 201, created.text);
        const id = created.json().id;
        const ended = await t.waitFor(id, ['succeeded', 'failed', 'cancelled']);
        assert.ok(woke, `${cancelAt}: the wait was woken inside the run`);
        assert.ok(cancelled, `${cancelAt}: the cancel was taken`);
        const calls = t.providers.requests.length;
        assert.strictEqual((await atSettled).state, 'cancelled', `${cancelAt}: engine.settled() resolves after the held wake ended the cancelled task`);
        assert.strictEqual(ended.state, 'cancelled', `${cancelAt}: a cancelled task is not resumed by the wake held for its run (${ended.state})`);
        assert.strictEqual(Number(ended.resumes) || 0, 0, `${cancelAt}: no resume is counted for a cancelled task`);
        const events = (await t.ctx.s.db.query('SELECT body FROM task_events WHERE task_id = $1 ORDER BY seq', [id])).rows.map((r) => r.body);
        assert.strictEqual(events.some((e) => e.step === 'resume'), false, `${cancelAt}: no resumed attempt ran`);
        assert.strictEqual(t.providers.requests.length, calls, `${cancelAt}: the model is not called after the cancel`);
        // Nothing is left behind for the task: a later wake cannot reopen it either.
        const again = await t.ctx.engine.resumeWithNotice(id, 'late');
        assert.strictEqual(again, null, `${cancelAt}: a late wake does not reopen a cancelled task`);
        assert.strictEqual((await store.getTask(t.ctx.s, id)).state, 'cancelled');
        // It ends as every cancel does: a Codes task the run started gets the Stop once, and the row keeps its link.
        if (codes) {
            assert.deepStrictEqual(stops.map((a) => a.taskId), [CODES_TASK], `${cancelAt}: the Stop is passed on to the Codes task`);
            assert.deepStrictEqual(store.parseJson(ended.result) && store.parseJson(ended.result).handoff,
                { to: 'codes', state: 'cancelled', task_id: CODES_TASK, url: PAGE, stop: true }, `${cancelAt}: the cancelled row keeps the Codes link`);
        } else {
            assert.strictEqual(stops.length, 0, `${cancelAt}: no Stop is passed on where no Codes task was started`);
        }
    } finally {
        t.ctx.waits.create = realCreate;
        t.ctx.waits.setRemaining = realRemaining;
    }
}

(async () => {
    const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: KEY } });
    try {
        t.config.loop.selfReflections = 0;
        const bea = t.network.addUser('bea');
        await run(t, bea, { cancelAt: 'parked' });
        await run(t, bea, { cancelAt: 'tool' });
        await run(t, bea, { cancelAt: 'parked', codes: true });
    } finally {
        await t.close();
    }
    done();
})().catch((err) => { process.stdout.write('wait-early-wake-cancel failed: ' + ((err && err.stack) || err) + '\n'); process.exit(1); });
