'use strict';
/**
 * A pinned run keeps its idempotency_key (plan 254, Link's `agent run`): POST /api/v1/me/agents/:id/run with
 * blueprint `bp_…@N` and an idempotency_key starts one run for that agent, pin and input. The same request again (a
 * retry after a lost reply, or two sent at once) answers 200 with that first run and starts no second; the same key with
 * another input or pin is 409 and runs nothing; a key that is not one is 422. The agent's notes changing, or its install
 * moving on, does not turn a retry into a new run.
 *   node test/agent-run-pinned-idempotency.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const blueprints = require('../server/agents/blueprints');

const SAME = { 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1' };
const ID = 'bp_stream_producer';
const PIN = `${ID}@1`;

(async () => {
    const t = await boot();
    const s = t.ctx.s;
    try {
        const eve = t.network.addUser('pin-key-eve');
        const owner = `user:${eve.subject}`;
        const yes = await t.get(`/experts/${ID}/install`, { as: eve, method: 'POST', headers: SAME, form: { version: '1', input_channel: 'evestreams', agreed: 'all' } });
        assert.strictEqual(yes.status, 303, yes.text.slice(0, 300));
        const agent = /\/me\/agents\/(agt_[A-Za-z0-9]+)/.exec(yes.headers.get('location'))[1];
        await s.db.query('UPDATE actor_agents SET daily_runs_max = 10 WHERE id = $1', [agent]);
        const run = (json) => t.get(`/api/v1/me/agents/${agent}/run`, { as: eve, headers: SAME, json });
        const runs = async () => Number(await s.db.value('SELECT count(*) FROM tasks WHERE via = $1', [`agent:${agent}`]));
        const started = [];
        let first = null;

        await check('a pinned run with a key starts once; the retry after a lost reply gets that run back', async () => {
            const a = await run({ input: 'Plan tonight.', blueprint: PIN, idempotency_key: 'link-run-0001' });
            assert.strictEqual(a.status, 201, a.text.slice(0, 300));
            first = a.json().id;
            started.push(first);
            const b = await run({ input: 'Plan tonight.', blueprint: PIN, idempotency_key: 'link-run-0001' });
            assert.strictEqual(b.status, 200, b.text.slice(0, 300));
            assert.strictEqual(b.json().id, first);
            assert.strictEqual(b.json().blueprint, PIN);
            assert.strictEqual(b.headers.get('location'), `/api/v1/tasks/${first}`);
            assert.strictEqual(await runs(), 1);
        });

        await check('two sent at once with one key: one run, both answers name it', async () => {
            const both = await Promise.all([0, 1].map(() => run({ input: 'Plan the weekend.', blueprint: PIN, idempotency_key: 'link-run-0002' })));
            for (const r of both) assert.ok([200, 201].includes(r.status), r.text.slice(0, 300));
            assert.deepStrictEqual(both.map((r) => r.status).sort(), [200, 201]);
            assert.strictEqual(both[0].json().id, both[1].json().id);
            started.push(both[0].json().id);
            assert.strictEqual(await runs(), 2);
        });

        await check('the same key with another input or another pin: 409, nothing runs', async () => {
            const other = await run({ input: 'Something else.', blueprint: PIN, idempotency_key: 'link-run-0001' });
            assert.deepStrictEqual([other.status, other.json().code], [409, 'actor.idempotency.conflict'], other.text.slice(0, 200));
            const otherPin = await run({ input: 'Plan tonight.', blueprint: `${ID}@2`, idempotency_key: 'link-run-0001' });
            assert.deepStrictEqual([otherPin.status, otherPin.json().code], [409, 'actor.idempotency.conflict'], otherPin.text.slice(0, 200));
            assert.strictEqual(await runs(), 2);
        });

        await check('a key that is not one is refused with a pin, and nothing runs', async () => {
            for (const bad of ['short', 'has space in it', 'x'.repeat(129), 12345678, '']) {
                const r = await run({ input: 'Plan tonight.', blueprint: PIN, idempotency_key: bad });
                assert.deepStrictEqual([r.status, r.json().code], [422, 'actor.task.invalid'], `${JSON.stringify(bad)}: ${r.text.slice(0, 200)}`);
            }
            assert.strictEqual(await runs(), 2);
        });

        await check('the agent\'s words changed since: the retry is still the first run, not a second', async () => {
            await s.db.query('UPDATE actor_agents SET instructions = $2, updated_at = $3 WHERE id = $1', [agent, 'Plan shorter streams.', new Date(Date.now() + 1000).toISOString()]);
            const r = await run({ input: 'Plan tonight.', blueprint: PIN, idempotency_key: 'link-run-0001' });
            assert.deepStrictEqual([r.status, r.json().id], [200, first], r.text.slice(0, 200));
            assert.strictEqual(await runs(), 2);
        });

        await check('the install moved on: the retry gets the run it made; a new key runs nothing at the old version', async () => {
            const v1 = (await blueprints.get(s, 'service:actor', ID)).doc;
            await blueprints.saveDraft(s, 'service:actor', ID, { ...v1, hands: { ...v1.hands, tools: [...v1.hands.tools, { tool: 'ov:media.clip.create', mode: 'allow' }] } });
            assert.strictEqual((await blueprints.publish(s, 'service:actor', ID)).doc.version, 2);
            await blueprints.update(s, t.config, owner, agent, { version: 2, agreed: ['hands:ov:media.clip.create'] });
            const again = await run({ input: 'Plan tonight.', blueprint: PIN, idempotency_key: 'link-run-0001' });
            assert.deepStrictEqual([again.status, again.json().id, again.json().blueprint], [200, first, PIN], again.text.slice(0, 200));
            const fresh = await run({ input: 'Plan tonight.', blueprint: PIN, idempotency_key: 'link-run-0003' });
            assert.deepStrictEqual([fresh.status, fresh.json().code], [409, 'actor.install.version_moved'], fresh.text.slice(0, 200));
            assert.strictEqual(await runs(), 2);
        });

        await check('without a pin a key is as before: each run is its own', async () => {
            const a = await run({ input: 'Plan tonight.', idempotency_key: 'link-run-0004' });
            const b = await run({ input: 'Plan tonight.', idempotency_key: 'link-run-0004' });
            assert.deepStrictEqual([a.status, b.status], [201, 201], a.text.slice(0, 200) + b.text.slice(0, 200));
            started.push(a.json().id, b.json().id);
            assert.strictEqual(await runs(), 4);
        });

        for (const id of started) await t.waitFor(id);
    } finally {
        await t.close();
    }
    done();
})();
