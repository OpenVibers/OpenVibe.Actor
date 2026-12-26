'use strict';
/**
 * Plan 18, AW-06: an old attempt that is still finishing never writes a checkpoint after a newer attempt of the same
 * task has started. The attempt is the task row's `resumes` when the run began; a save that names it lands only while
 * the row still counts it, so a late write cannot replace the step the newer attempt resumed from.
 *
 * Runs on a migrated PGlite database with the real sealed checkpoint store; the key is random per run.
 */
const assert = require('assert');
const crypto = require('crypto');
const { createCheckpoints } = require('../server/runtime/checkpoints');
const { createLoop } = require('../server/runtime/loop');
const configLib = require('../server/config');
const { statedRates } = require('./helpers/stated-rates');
const store = require('../server/tasks/store');
const { testDb } = require('./helpers/db');
const { createStore } = require('../server/db');

const KEY = crypto.randomBytes(32).toString('hex');
const SELF = 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT';
const failures = [];
const ok = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failures.push(e); console.log(`  ✗ ${name}\n      ${(e.stack || String(e)).split('\n').slice(0, 7).join('\n      ')}`); } };

const call = (name, args, id) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const reply = ({ text = '', tools = [] } = {}) => ({
    message: { role: 'assistant', content: text || null, ...(tools.length ? { tool_calls: tools } : {}) },
    text, toolCalls: tools, cost_usd: 0.0001, model: 'fake-1', family: 'fake', provider: 'fake',
});
function models(script) {
    let n = 0;
    return {
        // A stated card per tier: the run has a budget, and a capped run sends a call only on a stated price.
        resolve(tier) { return { tier, provider: 'fake', model: 'fake-1', family: 'fake', available: true, rates: statedRates(tier) }; },
        async chat(req) {
            if (req.tier === 'fast') return reply({ text: JSON.stringify({ kind: 'answer', risk: 'low', facts: { given: [], lookup: ['the address'], derive: [] }, assumptions: [], steps: [{ goal: 'Look it up' }, { goal: 'Answer' }] }) });
            return reply(script[Math.min(n++, script.length - 1)]);
        },
    };
}

(async () => {
    const d = await testDb();
    const s = createStore(d.db, { now: () => Date.now() });
    const warned = [];
    const log = { log() {}, info() {}, warn: (...a) => warned.push(a.join(' ')), error() {} };
    const cp = createCheckpoints({ store: s, config: { checkpoints: { key: KEY } }, log });
    const newTask = async () => {
        const id = s.newId('tsk');
        await store.insertTask(s, { id, requester: SELF, task: 'Find the address', mode: 'balanced', budget_task: 0.05, budget_day: 0.25, created_at: s.iso() });
        return id;
    };

    await ok('a save from an attempt that is no longer the newest writes nothing and keeps the newer step', async () => {
        const id = await newTask();
        // A first run (the row never counted a resume) is attempt 0.
        assert.strictEqual(await cp.save({ taskId: id, step: 1, state: { by: 'first' }, attempt: 0 }), 1);
        // A restart resumes the task: the row counts attempt 1, which picks up from step 1 and writes step 2.
        await store.updateTask(s, id, { resumes: 1 });
        assert.strictEqual(await cp.save({ taskId: id, step: 2, state: { by: 'second' }, attempt: 1 }), 2);
        // The first run was still finishing: its late writes are refused, a new step and an existing one alike.
        warned.length = 0;
        assert.strictEqual(await cp.save({ taskId: id, step: 2, state: { by: 'first, late' }, attempt: 0 }), null);
        assert.strictEqual(await cp.save({ taskId: id, step: 3, state: { by: 'first, late' }, attempt: 0 }), null);
        assert.deepStrictEqual((await cp.list(id)).map((r) => r.step), [1, 2]);
        assert.deepStrictEqual((await cp.last(id)).state, { by: 'second' });
        assert.ok(warned.some((w) => /newer attempt/.test(w)), 'the refusal is logged');
        // The newer attempt goes on writing.
        assert.strictEqual(await cp.save({ taskId: id, step: 3, state: { by: 'second' }, attempt: 1 }), 3);
    });

    await ok('an attempt that cannot be proven writes nothing; a caller that names none is not fenced', async () => {
        const id = await newTask();
        assert.strictEqual(await cp.save({ taskId: id, step: 1, state: { v: 1 }, attempt: -1 }), null);
        assert.strictEqual(await cp.save({ taskId: id, step: 1, state: { v: 1 }, attempt: 'next' }), null);
        assert.strictEqual(await cp.save({ taskId: id, step: 1, state: { v: 1 }, attempt: 2 }), null, 'an attempt the row has not reached');
        assert.strictEqual(await cp.save({ taskId: s.newId('tsk'), step: 1, state: { v: 1 }, attempt: 0 }), null, 'a task that is not there');
        assert.strictEqual(await cp.count(id), 0);
        assert.strictEqual(await cp.save({ taskId: id, step: 1, state: { v: 1 } }), 1);
    });

    await ok('a running loop stops writing checkpoints once a newer attempt of its task has started', async () => {
        const config = configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0' });
        const script = [{ tools: [call('lookup', { q: 'a' }, 'p1')] }, { tools: [call('lookup', { q: 'b' }, 'p2')] }, { text: 'It is 1 Main St [E1].' }];
        const runWith = async (id, attempt, bumpOn) => {
            let lookups = 0;
            const registry = {
                get: (name) => (name === 'lookup' ? { name: 'lookup', scope: 'public' } : null),
                definitions: () => [{ type: 'function', function: { name: 'lookup', description: 'lookup', parameters: { type: 'object', properties: {} } } }],
                run: async () => {
                    lookups += 1;
                    // A restart counted a newer attempt while this one was still in a tool call.
                    if (lookups === bumpOn) await store.updateTask(s, id, { resumes: attempt + 1 });
                    return { text: 'the address is 1 Main St', sources: [] };
                },
            };
            const loop = createLoop({ config, models: models(script), registry, checkpoints: cp, log: { warn() {}, log() {} } });
            return loop.run({ task: 'Find the address', requester: SELF, taskId: id, mode: 'balanced', emit: async () => {}, meter: async () => {}, budgetLeft: () => 1, attempt });
        };
        // The same run with no newer attempt: every step is written.
        const steady = await newTask();
        await runWith(steady, 0, 0);
        const all = (await cp.list(steady)).map((r) => r.step);
        assert.ok(all.length >= 2, `the steady run wrote its steps (${all})`);
        // A newer attempt starts during the second lookup: from then on this run writes nothing.
        const raced = await newTask();
        await runWith(raced, 0, 2);
        const kept = (await cp.list(raced)).map((r) => r.step);
        assert.ok(kept.length >= 1, 'the steps before the newer attempt are kept');
        assert.ok(kept.length < all.length, `the stale run wrote no step after the newer attempt began (${kept} of ${all})`);
        assert.ok(Math.max(...kept) < Math.max(...all));
    });

    await ok('a step edit on a run that is no longer the newest attempt is not written into the checkpoint', async () => {
        const config = configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0' });
        const script = [{ tools: [call('lookup', { q: 'a' }, 'p1')] }, { tools: [call('lookup', { q: 'b' }, 'p2')] }, { text: 'It is 1 Main St [E1].' }];
        // The person edits the steps during the second lookup, after the first step's checkpoint was written; in the
        // raced run a newer attempt of the task was counted just before.
        const runWith = async (id, bump) => {
            let lookups = 0;
            const control = { pending: [] };
            const edits = [];
            const registry = {
                get: (name) => (name === 'lookup' ? { name: 'lookup', scope: 'public' } : null),
                definitions: () => [{ type: 'function', function: { name: 'lookup', description: 'lookup', parameters: { type: 'object', properties: {} } } }],
                run: async () => {
                    lookups += 1;
                    if (lookups === 2) {
                        if (bump) await store.updateTask(s, id, { resumes: 1 });
                        edits.push(await control.editSteps('Check the map\nAnswer'));
                    }
                    return { text: 'the address is 1 Main St', sources: [] };
                },
            };
            const loop = createLoop({ config, models: models(script), registry, checkpoints: cp, log: { warn() {}, log() {} } });
            await loop.run({ task: 'Find the address', requester: SELF, taskId: id, mode: 'balanced', emit: async () => {}, meter: async () => {}, budgetLeft: () => 1, attempt: 0, control });
            const states = [];
            for (const r of await cp.list(id)) states.push((await cp.at(id, r.step)).state);
            return { edits, states };
        };
        // The newest attempt's edit is in the checkpoint a restart resumes from.
        const steady = await runWith(await newTask(), false);
        assert.strictEqual(steady.edits.length, 1);
        assert.strictEqual(steady.edits[0].ok, true);
        assert.ok(steady.states.some((st) => Number(st.planEdits) === 1), 'the steady run wrote the edit');
        // The stale run's edit write is refused like its own steps: the newer attempt's checkpoint is left as it was.
        const raced = await runWith(await newTask(), true);
        assert.strictEqual(raced.edits.length, 1);
        assert.ok(raced.states.length >= 1, 'the step written before the newer attempt is kept');
        assert.ok(raced.states.every((st) => !Number(st.planEdits) && !st.planNote), 'no checkpoint holds the stale run\'s edit');
    });

    await d.close();
    process.stdout.write(failures.length ? `\n${failures.length} failed\n` : '\nall passed\n');
    process.exit(failures.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
