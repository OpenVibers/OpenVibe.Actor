'use strict';
/**
 * A task keeps who pays for its model and the model's display name (plan 59; agents.run@1 model source/name), not only
 * the bare id, from the first message through the next turn and a swap.
 */
const assert = require('assert');
const contracts = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    const kim = t.network.addUser('kim-model-source');
    const kimB = t.network.userToken(kim);
    const db = t.ctx.s.db;
    const answer = () => {
        t.providers.reset();
        t.providers.state.script = Array.from({ length: 10 }, () => ({ content: 'ok' }));
    };
    const newest = async () => (await db.maybe('SELECT id FROM tasks WHERE requester = $1 ORDER BY id DESC LIMIT 1', [`user:${kim.subject}`])).id;
    const rowOf = async (id) => {
        const row = await db.maybe('SELECT * FROM tasks WHERE id = $1', [id]);
        return { model: row.model, model_source: row.model_source, model_name: row.model_name };
    };
    const runOf = async (id) => {
        const r = await t.get(`/api/v1/runs/${id}?shape=agents.run@1`, { bearer: kimB });
        assert.strictEqual(r.status, 200, r.text);
        const run = r.json();
        assert.deepStrictEqual(contracts.validate('agents.run@1', run).errors, []);
        return run;
    };
    try {
        let root;
        const said = { id: 'anthropic/claude-sonnet-5-5', source: 'keys', name: 'Sonnet 5.5 (my key)' };

        await check('a new conversation keeps its model name and source on the task and the run', async () => {
            answer();
            const r = await t.get('/api/v1/runs', { bearer: kimB, json: { text: 'Plan my week', model: said } });
            assert.strictEqual(r.status, 201, r.text);
            root = r.json().id;
            await t.waitFor(root);
            assert.deepStrictEqual(await rowOf(root), { model: said.id, model_source: said.source, model_name: said.name });
            assert.deepStrictEqual(r.json().model, said);
            assert.deepStrictEqual((await runOf(root)).model, said);
        });

        await check('the next message keeps the model name and source it was running on', async () => {
            answer();
            const r = await t.get(`/api/v1/runs/${root}/messages`, { bearer: kimB, json: { text: 'Add a gym day' } });
            assert.strictEqual(r.status, 202, r.text);
            const next = await newest();
            assert.notStrictEqual(next, root);
            await t.waitFor(next);
            assert.deepStrictEqual(await rowOf(next), { model: said.id, model_source: said.source, model_name: said.name });
            const convo = await t.get(`/api/v1/runs/${root}?shape=agents.run@1&conversation=1`, { bearer: kimB });
            assert.strictEqual(convo.status, 200, convo.text);
            assert.deepStrictEqual(convo.json().model, said);
        });

        await check('a swap replaces the source and name, and a bare id names no source', async () => {
            const local = { id: 'qwen2.5-1.5b', source: 'machines', name: 'Qwen 2.5 on my computer' };
            answer();
            const r = await t.get(`/api/v1/runs/${root}/messages`, { bearer: kimB, json: { text: 'Use my computer', model: local } });
            assert.strictEqual(r.status, 202, r.text);
            const swapped = await newest();
            await t.waitFor(swapped);
            assert.deepStrictEqual(await rowOf(swapped), { model: local.id, model_source: local.source, model_name: local.name });
            assert.deepStrictEqual((await runOf(swapped)).model, local);

            answer();
            const bareId = 'deepseek/deepseek-v4-flash';
            const bare = await t.get(`/api/v1/runs/${root}/messages`, { bearer: kimB, json: { text: 'Bare id', model: bareId } });
            assert.strictEqual(bare.status, 202, bare.text);
            const swappedBare = await newest();
            await t.waitFor(swappedBare);
            assert.deepStrictEqual(await rowOf(swappedBare), { model: bareId, model_source: null, model_name: null });
            assert.deepStrictEqual((await runOf(swappedBare)).model, { id: bareId });
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
