'use strict';
/**
 * Run an installed Expert by its version (plan 254, for Link's `agent run`): POST /api/v1/me/agents/:id/run with
 * blueprint `bp_…@N` starts a run only while the agent's install is still that version of that blueprint, and only from
 * the agent row its prompt was made from. A version moved on, another blueprint, an agent made by hand or an agent that
 * changed as the run started run nothing. Without a blueprint the run is as before.
 *   node test/agent-run-pinned.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const blueprints = require('../server/agents/blueprints');
const personal = require('../server/agents/personal');

const SAME = { 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1' };
const ID = 'bp_stream_producer';
const WIDER = 'hands:ov:media.clip.create';

(async () => {
    const t = await boot();
    const s = t.ctx.s;
    try {
        const dee = t.network.addUser('pin-run-dee');
        const owner = `user:${dee.subject}`;
        const yes = await t.get(`/experts/${ID}/install`, { as: dee, method: 'POST', headers: SAME, form: { version: '1', input_channel: 'deestreams', agreed: 'all' } });
        assert.strictEqual(yes.status, 303, yes.text.slice(0, 300));
        const agent = /\/me\/agents\/(agt_[A-Za-z0-9]+)/.exec(yes.headers.get('location'))[1];
        await s.db.query('UPDATE actor_agents SET daily_runs_max = 10 WHERE id = $1', [agent]);
        const run = (json) => t.get(`/api/v1/me/agents/${agent}/run`, { as: dee, headers: SAME, json });
        const runs = async () => Number(await s.db.value('SELECT count(*) FROM tasks WHERE via = $1', [`agent:${agent}`]));
        const started = [];

        await check('the install names the version a caller pins', async () => {
            const r = await t.get(`/api/v1/agents/${agent}/install`, { as: dee });
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            assert.strictEqual(r.json().blueprint, `${ID}@1`);
        });

        await check('a pin that is not bp_…@N is refused, and nothing runs', async () => {
            for (const bad of [ID, `${ID}@0`, `${ID}@1.5`, 'stream_producer@1', 3, { id: ID }]) {
                const r = await run({ input: 'Plan tonight.', blueprint: bad });
                assert.strictEqual(r.status, 422, `${JSON.stringify(bad)}: ${r.text.slice(0, 200)}`);
                assert.strictEqual(r.json().code, 'actor.install.pin');
            }
            assert.strictEqual(await runs(), 0);
        });

        await check('pinned to the installed version: it runs, with that version\'s instructions, and says which', async () => {
            const r = await run({ input: 'Plan tonight.', blueprint: `${ID}@1` });
            assert.strictEqual(r.status, 201, r.text.slice(0, 300));
            assert.strictEqual(r.json().blueprint, `${ID}@1`);
            const task = await require('../server/tasks/store').getTask(s, r.json().id);
            assert.match(task.task, /You produce deestreams's live streams/);
            started.push(task.id);
        });

        await check('pinned to another blueprint, or an agent made by hand: 404, nothing runs', async () => {
            const other = await run({ input: 'Plan tonight.', blueprint: 'bp_budget_coach@1' });
            assert.deepStrictEqual([other.status, other.json().code], [404, 'actor.install.not_found'], other.text.slice(0, 200));
            const made = await t.get('/api/v1/me/agents', { as: dee, headers: SAME, json: { name: 'Hand made', instructions: 'Help.', mode: 'balanced', budget_per_run_usd: 0.02, daily_runs_max: 2, schedule: 'off', status: 'active' } });
            assert.strictEqual(made.status, 201, made.text.slice(0, 200));
            const hand = await t.get(`/api/v1/me/agents/${made.json().id}/run`, { as: dee, headers: SAME, json: { input: 'Hi.', blueprint: `${ID}@1` } });
            assert.deepStrictEqual([hand.status, hand.json().code], [404, 'actor.install.not_found']);
            assert.strictEqual(Number(await s.db.value('SELECT count(*) FROM tasks WHERE via = $1', [`agent:${made.json().id}`])), 0);
            assert.strictEqual(await runs(), 1);
        });

        await check('the agent changed after its prompt was made: nothing runs', async () => {
            const stale = await personal.get(s, owner, agent);
            await s.db.query('UPDATE actor_agents SET instructions = $2, updated_at = $3 WHERE id = $1', [agent, 'Something else.', new Date(Date.now() + 1000).toISOString()]);
            const out = await personal.run(t.ctx, stale, 'Plan tonight.', { pin: { blueprint: ID, version: 1 } });
            assert.deepStrictEqual([out.status, out.code], [409, 'actor.agent.changed'], JSON.stringify(out).slice(0, 200));
            assert.strictEqual(await runs(), 1);
        });

        // Version 2 asks for one thing more; dee says yes and the install moves to it.
        const v1 = (await blueprints.get(s, 'service:actor', ID)).doc;
        await blueprints.saveDraft(s, 'service:actor', ID, { ...v1, hands: { ...v1.hands, tools: [...v1.hands.tools, { tool: 'ov:media.clip.create', mode: 'allow' }] } });
        assert.strictEqual((await blueprints.publish(s, 'service:actor', ID)).doc.version, 2);

        await check('the install moved on while the run waited: the old version runs nothing', async () => {
            const stale = await personal.get(s, owner, agent);
            const moved = await blueprints.update(s, t.config, owner, agent, { version: 2, agreed: [WIDER] });
            assert.strictEqual(Number(moved.version), 2);
            const late = await personal.run(t.ctx, stale, 'Plan tonight.', { pin: { blueprint: ID, version: 1 } });
            assert.deepStrictEqual([late.status, late.code], [409, 'actor.install.version_moved']);
            const r = await run({ input: 'Plan tonight.', blueprint: `${ID}@1` });
            assert.deepStrictEqual([r.status, r.json().code], [409, 'actor.install.version_moved'], r.text.slice(0, 200));
            assert.match(r.json().detail, /now runs bp_stream_producer@2, not @1\. Nothing ran\./);
            assert.strictEqual(await runs(), 1);
        });

        await check('pinned to the new version it runs; without a pin it runs as before', async () => {
            const r = await run({ input: 'Plan tonight.', blueprint: `${ID}@2` });
            assert.strictEqual(r.status, 201, r.text.slice(0, 300));
            assert.strictEqual(r.json().blueprint, `${ID}@2`);
            const plain = await run({ input: 'Plan tonight.' });
            assert.strictEqual(plain.status, 201, plain.text.slice(0, 300));
            assert.strictEqual(plain.json().blueprint, undefined);
            started.push(r.json().id, plain.json().id);
            assert.strictEqual(await runs(), 3);
        });

        for (const id of started) await t.waitFor(id);
    } finally {
        await t.close();
    }
    done();
})();
