'use strict';
/**
 * A run says the model it was asked to use (plan 59, one agent runtime: "retain authorized model and harness choices
 * through resume, model changes and supported device handoffs"). The chip's model rode as the task's model (#531) and a
 * message could swap it, but the agents.run@1 view never named it: a session reopened on another device (Network's
 * /api/frame/runs, the shared session's "how it runs" line) showed the agent and the place, never the model. Now the
 * run's `model` is the newest turn's chosen model, read the way the Frame reads it, and Auto names none.
 */
const assert = require('assert');
const contracts = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    const kim = t.network.addUser('kim-model-view');
    const kimB = t.network.userToken(kim);
    const db = t.ctx.s.db;
    const answer = (content) => { t.providers.reset(); t.providers.state.script = [{ content }, { content }, { content }, { content }]; };
    const newest = async () => (await db.maybe('SELECT id FROM tasks WHERE requester = $1 ORDER BY id DESC LIMIT 1', [`user:${kim.subject}`])).id;
    // As Network's Frame reads one conversation, and as the list reads them all.
    const frameRead = async (id) => {
        const r = await t.get(`/api/v1/runs/${id}?shape=agents.run@1&conversation=1`, { bearer: kimB });
        assert.strictEqual(r.status, 200, r.text);
        return r.json();
    };
    const listed = async (id) => {
        const r = await t.get('/api/v1/runs?conversations=1', { bearer: kimB });
        assert.strictEqual(r.status, 200, r.text);
        return r.json().runs.find((x) => x.id === id);
    };
    // The model against the contract, beside the fields every run has (a conversation also carries Actor's own `turns`).
    const valid = (run) => {
        const { id, owner, agent, status, created_at, updated_at, model } = run;
        assert.deepStrictEqual(contracts.validate('agents.run@1', { id, owner, agent, status, created_at, updated_at, model }).errors, []);
    };
    try {
        let runId = null;

        await check('a conversation started on the chip\'s model says that model, on start and when it is read again', async () => {
            answer('Hello.');
            const r = await t.get('/api/v1/runs', { bearer: kimB, json: { text: 'Plan my week', model: { id: 'anthropic/claude-sonnet-5-5', source: 'openvibe', name: 'Sonnet 5.5' } } });
            assert.strictEqual(r.status, 201, r.text);
            runId = r.json().id;
            assert.deepStrictEqual(r.json().model, { id: 'anthropic/claude-sonnet-5-5' });
            await t.waitFor(runId);
            const run = await frameRead(runId);
            assert.deepStrictEqual(run.model, { id: 'anthropic/claude-sonnet-5-5' });
            valid(run);
            assert.deepStrictEqual((await listed(runId)).model, { id: 'anthropic/claude-sonnet-5-5' });
        });

        await check('the next message keeps it, and the run still says it', async () => {
            answer('Sure.');
            const r = await t.get(`/api/v1/runs/${runId}/messages`, { bearer: kimB, json: { text: 'Add a gym day' } });
            assert.strictEqual(r.status, 202, r.text);
            await t.waitFor(await newest());
            assert.deepStrictEqual((await frameRead(runId)).model, { id: 'anthropic/claude-sonnet-5-5' });
        });

        await check('a swap mid-conversation shows the new model wherever the run is read', async () => {
            answer('Done.');
            const r = await t.get(`/api/v1/runs/${runId}/messages`, { bearer: kimB, json: { text: 'Shorter, please', model: 'deepseek/deepseek-v4-flash' } });
            assert.strictEqual(r.status, 202, r.text);
            assert.deepStrictEqual(r.json().run.model, { id: 'deepseek/deepseek-v4-flash' });
            await t.waitFor(await newest());
            assert.deepStrictEqual((await frameRead(runId)).model, { id: 'deepseek/deepseek-v4-flash' });
            assert.deepStrictEqual((await listed(runId)).model, { id: 'deepseek/deepseek-v4-flash' });
        });

        await check('the one-model engine\'s model is the run\'s model too', async () => {
            answer('Paris.');
            const r = await t.get('/api/v1/runs', { bearer: kimB, json: { text: 'Capital of France?', engine: { kind: 'model', model: 'openai/gpt-5.2' } } });
            assert.strictEqual(r.status, 201, r.text);
            await t.waitFor(r.json().id);
            const run = await frameRead(r.json().id);
            assert.deepStrictEqual(run.model, { id: 'openai/gpt-5.2' });
            valid(run);
        });

        await check('Auto names no model, so the run never claims one nobody chose', async () => {
            answer('Hi.');
            const r = await t.get('/api/v1/runs', { bearer: kimB, json: { text: 'Another thing', model: { id: 'openvibe/auto' } } });
            assert.strictEqual(r.status, 201, r.text);
            await t.waitFor(r.json().id);
            assert.ok(!('model' in await frameRead(r.json().id)));
        });

        await check('a stored id the contract would refuse is left out, not cut', async () => {
            answer('Hi.');
            const r = await t.get('/api/v1/runs', { bearer: kimB, json: { text: 'One more' } });
            assert.strictEqual(r.status, 201, r.text);
            await t.waitFor(r.json().id);
            await db.query('UPDATE tasks SET model = $1 WHERE id = $2', [`vendor/${'m'.repeat(220)}`, r.json().id]);
            assert.ok(!('model' in await frameRead(r.json().id)));
        });
    } finally {
        await done(t);
    }
})();
