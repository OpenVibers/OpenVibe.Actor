'use strict';
/**
 * Plan 18, AW-06, on the real engine: a wait that ends while its run is still parking (the person taps "Wake now",
 * or the event arrives, between the wait being written and the run saving the step it parks on) must not cost the
 * task that step. The next attempt is counted only once this process's run has ended, so the parking run's own
 * checkpoint is still written and the woken run continues from it, past the wait, instead of starting the step again
 * or failing because no step was saved.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, done } = require('./helpers/boot');
const store = require('../server/tasks/store');

const KEY = crypto.randomBytes(32).toString('hex');
const SAME = { 'sec-fetch-site': 'same-origin' };
const REPO = 'OpenVibers/OpenVibe.Actor';
const LINE = 'waiting for your Codes task on ' + REPO + ' to finish';

(async () => {
    const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: KEY } });
    try {
        t.config.loop.selfReflections = 0;
        const bea = t.network.addUser('bea');
        t.providers.reset();
        t.providers.state.smart = 'tool';
        t.providers.state.script = [{
            content: 'Waiting for the coding task to finish.',
            tool_calls: [{ id: 'call_1', type: 'function', function: {
                name: 'wait_for',
                arguments: JSON.stringify({ source: 'codes', repo: REPO, seconds: 3600, on_timeout: 'ask', line: LINE }),
            } }],
        }];

        // The person wakes the wait the moment it is written: the run has not saved the step it parks on yet.
        const realCreate = t.ctx.waits.create;
        let woke = null;
        t.ctx.waits.create = async (...args) => {
            const row = await realCreate.apply(t.ctx.waits, args);
            woke = await t.ctx.waits.wakeByPerson(row.id);
            return row;
        };

        const created = await t.get('/api/v1/tasks', { as: bea, json: { task: 'Start the coding task and wait for it to finish.', mode: 'balanced' }, headers: SAME });
        assert.strictEqual(created.status, 201, created.text);
        const id = created.json().id;

        const ended = await t.waitFor(id, ['succeeded', 'failed', 'cancelled']);
        assert.ok(woke && woke.status === 'woken', 'the wait was woken while the run parked');
        assert.strictEqual(ended.state, 'succeeded', `the woken run continued from the step it parked on (${ended.error_code || ''}: ${ended.error_detail || ''})`);
        assert.strictEqual(Number(ended.resumes), 1, 'the wake counted one newer attempt');
        const bodies = t.providers.requests.map((r) => JSON.stringify(r));
        assert.ok(bodies.some((b) => b.includes('The person woke this task')), 'the woken run was told the wait is over');
        const waits = await t.ctx.waits.listForTask(id);
        assert.strictEqual(waits.length, 1, 'the woken run did not wait again for what already happened');
        const row = await store.getTask(t.ctx.s, id);
        assert.strictEqual(row.state, 'succeeded');
        process.stdout.write('  ✓ a wait woken while its run parks resumes from the parked step\n');
    } finally {
        await t.close();
    }
    done();
})().catch((err) => { process.stdout.write('wake-while-parking failed: ' + ((err && err.stack) || err) + '\n'); process.exit(1); });
