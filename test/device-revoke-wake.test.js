'use strict';
/**
 * A location taken back while its answer is queued for the run (plan item 166), on the real engine.
 *
 * The run parks on a wait; the person answers the device request, which queues the answer for the run; before the
 * run starts again, the person takes the location back. The parked run has no live control, so it cannot be told at
 * once. When it resumes, the engine checks first: the coordinates never reach the model, and the run is told the
 * location was taken back. A taking-back that comes after that check, while the run is still being prepared, is
 * queued for the run and heard at its first turn.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, check, done } = require('./helpers/boot');
const approvals = require('../server/agents/approvals');

const KEY = crypto.randomBytes(32).toString('hex');
const SAME = { 'sec-fetch-site': 'same-origin' };
const REPO = 'OpenVibers/OpenVibe.Actor';

/** A condition that comes true as the engine works: yields to it, never sleeps. */
async function until(fn, ms = 10_000) {
    const end = Date.now() + ms;
    for (;;) {
        const value = await fn();
        if (value) return value;
        if (Date.now() > end) throw new Error('timed out');
        await new Promise((resolve) => setImmediate(resolve));
    }
}

(async () => {
    const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: KEY } });
    try {
        t.config.loop.selfReflections = 0;
        const bea = t.network.addUser('bea');
        const owner = `user:${bea.subject}`;

        /** A run parks on a wait, the person answers its location request, and the answer is queued, not yet run. */
        async function parkAndAnswer() {
            t.providers.reset();
            t.providers.state.smart = 'tool';
            t.providers.state.script = [{
                content: 'Waiting.',
                tool_calls: [{ id: 'call_1', type: 'function', function: {
                    name: 'wait_for',
                    arguments: JSON.stringify({ source: 'codes', repo: REPO, seconds: 3600, on_timeout: 'ask', line: 'waiting for the location' }),
                } }],
            }];
            const created = await t.get('/api/v1/tasks', { as: bea, json: { task: 'Find a shelter near me.', mode: 'balanced' }, headers: SAME });
            assert.strictEqual(created.status, 201, created.text);
            const id = created.json().id;
            const wait = await until(async () => {
                const rows = await t.ctx.waits.listForTask(id);
                return rows.length && rows[0].remaining_ms != null ? rows[0] : null;
            });
            // The run's device request, bound to the wait it parked on (as server/runtime/tools/_device.js writes it).
            const ask = await approvals.request(t.ctx.s, { owner, agentId: t.ctx.s.newId('agt'), taskId: id, kind: 'device.location',
                summary: 'Share your location once with your agent', payload: { why: 'Find a shelter nearby', precise: false } });
            await t.ctx.s.db.query('UPDATE actor_approvals SET device_wait_id = $2 WHERE id = $1', [ask.id, wait.id]);

            // The answer is queued for the run, and the run has not started yet.
            const resume = t.ctx.engine.resumeWithEvent;
            let held = null;
            t.ctx.engine.resumeWithEvent = async (...args) => { held = args; };
            try {
                const answered = await t.get(`/api/v1/me/approvals/${ask.id}/answer`, { as: bea, headers: SAME,
                    json: { decision: 'answer', location: { lat: 37.77, lng: -122.42, accuracy_m: 100, precise: false } } });
                assert.strictEqual(answered.status, 200, answered.text);
            } finally {
                t.ctx.engine.resumeWithEvent = resume;
            }
            assert.ok(held, 'the answer was queued for the run');
            assert.match(JSON.stringify(held), /37\.77/);
            return { id, ask, wake: () => resume(...held) };
        }

        await check('a location taken back while its answer is queued never reaches the model', async () => {
            const { id, ask, wake } = await parkAndAnswer();
            const revoked = await t.get(`/api/v1/me/approvals/${ask.id}/revoke`, { as: bea, method: 'POST', headers: SAME });
            assert.strictEqual(revoked.status, 200, revoked.text);
            assert.strictEqual(revoked.json().run_told, false, 'a parked run cannot hear it at once');

            await wake();
            const ended = await t.waitFor(id);
            assert.strictEqual(ended.state, 'succeeded', ended.error_detail || '');
            const bodies = t.providers.requests.map((r) => JSON.stringify(r)).join('\n');
            assert.doesNotMatch(bodies, /37\.77|-122\.42/, 'the coordinates never reached the model');
            assert.match(bodies, /took the location back before you read it/, 'the run was told');
            assert.ok((await approvals.get(t.ctx.s, owner, ask.id)).answer_revoke_told_at);
        });

        // The resumed run passed the engine's check with the answer still shared, and is still being prepared (its loop
        // has not taken the wake yet) when the person takes the location back. The run has the coordinates, so it must
        // hear the taking-back, and the person must not be told that it will not get them.
        await check('a location taken back after the resumed run was screened is still told to that run', async () => {
            const { id, ask, wake } = await parkAndAnswer();
            const screen = approvals.screenWake;
            let revoked = null;
            approvals.screenWake = async (...args) => {
                const out = await screen(...args);
                revoked = await t.get(`/api/v1/me/approvals/${ask.id}/revoke`, { as: bea, method: 'POST', headers: SAME });
                return out;
            };
            try {
                await wake();
                const ended = await t.waitFor(id);
                assert.strictEqual(ended.state, 'succeeded', ended.error_detail || '');
            } finally {
                approvals.screenWake = screen;
            }
            assert.ok(revoked, 'the location was taken back while the run was being prepared');
            assert.strictEqual(revoked.status, 200, revoked.text);
            assert.strictEqual(revoked.json().run_told, true, 'the run that is starting hears it');
            const row = await approvals.get(t.ctx.s, owner, ask.id);
            assert.strictEqual(row.answer, null);
            assert.ok(row.answer_revoke_told_at, 'marked as heard');
            // The model got the coordinates with the wake, and the taking-back after them, before it answered.
            const heard = t.providers.requests.map((r) => JSON.stringify(r)).find((b) => b.includes('I took back the location I shared'));
            assert.ok(heard, 'the run was told');
            const shared = heard.indexOf('37.77');
            assert.ok(shared >= 0 && shared < heard.indexOf('I took back the location I shared'), 'it was told after it read them');
            // The page does not say the run never got it.
            const page = await t.get(`/me/approvals/${ask.id}`, { as: bea });
            assert.doesNotMatch(page.text, /an answer still on its way is not given to it/);
        });
    } finally {
        await t.close();
    }
    done();
})().catch((err) => { process.stdout.write('device-revoke-wake failed: ' + ((err && err.stack) || err) + '\n'); process.exit(1); });
