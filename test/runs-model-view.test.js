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

        // PR #891 review (1): one selection. What a turn runs and what the run says it runs on are the same model.
        const turnRow = async (id) => {
            const row = await t.waitFor(id);
            const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
            return { ...row, engine: parse(row.engine) };
        };
        // What the one-model engine was called with: its own first words, "Asking <model>, one call, no tools."
        const asked = async (id) => (await db.many(`SELECT body->>'text' AS text FROM task_events WHERE task_id = $1 AND body->>'agent' = 'one-model'
            AND body->>'step' = 'plan' AND body->>'text' LIKE 'Asking %' ORDER BY seq`, [id])).map((x) => x.text);
        const say = async (id, body) => {
            const r = await t.get(`/api/v1/runs/${id}/messages`, { bearer: kimB, json: body });
            return r;
        };

        await check('a one-model conversation swapped from A to B runs B, and says B', async () => {
            answer('Rome.');
            const r = await t.get('/api/v1/runs', { bearer: kimB, json: { text: 'Capital of Italy?', engine: { kind: 'model', model: 'openai/gpt-5.2' } } });
            assert.strictEqual(r.status, 201, r.text);
            const id = r.json().id;
            await t.waitFor(id);
            answer('Madrid.');
            const m = await say(id, { text: 'And Spain?', model: { id: 'deepseek/deepseek-v4-flash', source: 'openvibe', name: 'DeepSeek' } });
            assert.strictEqual(m.status, 202, m.text);
            const row = await turnRow(await newest());
            assert.deepStrictEqual(row.engine, { kind: 'model', model: 'deepseek/deepseek-v4-flash' }, 'the engine runs the swapped model');
            assert.deepStrictEqual(await asked(row.id), ['Asking deepseek/deepseek-v4-flash, one call, no tools.'], 'the one-model engine was called with B');
            assert.strictEqual(row.model, 'deepseek/deepseek-v4-flash');
            assert.deepStrictEqual((await frameRead(id)).model, { id: 'deepseek/deepseek-v4-flash' });
            answer('Lisbon.');
            assert.strictEqual((await say(id, { text: 'And Portugal?' })).status, 202);
            const kept = await turnRow(await newest());
            assert.deepStrictEqual(kept.engine, { kind: 'model', model: 'deepseek/deepseek-v4-flash' }, 'and keeps B after');
            assert.deepStrictEqual((await frameRead(id)).model, { id: 'deepseek/deepseek-v4-flash' });
        });

        await check('an agent-engine conversation swapped from A to B runs B in the loop, and says B', async () => {
            answer('Noted.');
            const r = await t.get('/api/v1/runs', { bearer: kimB, json: { text: 'Plan a trip', engine: { kind: 'agent', model: 'openai/gpt-5.2' } } });
            assert.strictEqual(r.status, 201, r.text);
            const id = r.json().id;
            await t.waitFor(id);
            answer('Shorter.');
            assert.strictEqual((await say(id, { text: 'Shorter', model: 'deepseek/deepseek-v4-flash' })).status, 202);
            const row = await turnRow(await newest());
            assert.strictEqual(row.model, 'deepseek/deepseek-v4-flash', 'the loop reads tasks.model: B');
            assert.deepStrictEqual(row.engine, { kind: 'agent', model: 'deepseek/deepseek-v4-flash' });
            assert.deepStrictEqual((await frameRead(id)).model, { id: 'deepseek/deepseek-v4-flash' });
        });

        await check('a model and an engine model that disagree are refused in words, never one run under the other\'s name', async () => {
            const r = await t.get('/api/v1/runs', { bearer: kimB, json: { text: 'Hi', model: 'deepseek/deepseek-v4-flash', engine: { kind: 'model', model: 'openai/gpt-5.2' } } });
            assert.strictEqual(r.status, 422, r.text);
            assert.match(r.text, /two different models/);
        });

        await check('an engine that runs no chosen model says none, though the turn carries one', async () => {
            const r = await t.get('/api/v1/runs', { bearer: kimB, json: { text: 'Search the news', model: 'deepseek/deepseek-v4-flash', engine: 'openai-agent' } });
            assert.strictEqual(r.status, 201, r.text);
            assert.ok(!('model' in r.json()), JSON.stringify(r.json().model));
            await t.waitFor(r.json().id);
        });

        // PR #891 review (2): a message says no change (no model), Auto, or a swap, and each is told apart.
        await check('Auto on the next message unpins the model; no model keeps it; a swap moves it', async () => {
            answer('Hello.');
            const r = await t.get('/api/v1/runs', { bearer: kimB, json: { text: 'Draft a note', model: 'anthropic/claude-sonnet-5-5' } });
            assert.strictEqual(r.status, 201, r.text);
            const id = r.json().id;
            await t.waitFor(id);
            answer('Kept.');
            assert.strictEqual((await say(id, { text: 'Go on' })).status, 202);
            assert.strictEqual((await turnRow(await newest())).model, 'anthropic/claude-sonnet-5-5', 'no model: no change');
            answer('Auto.');
            const auto = await say(id, { text: 'Any model will do', model: { id: 'openvibe/auto', source: 'openvibe', name: 'Auto' } });
            assert.strictEqual(auto.status, 202, auto.text);
            assert.ok(!('model' in auto.json().run), 'the run says Auto at once');
            assert.strictEqual((await turnRow(await newest())).model, null, 'Auto is not the old pin');
            assert.ok(!('model' in await frameRead(id)));
            answer('Still auto.');
            assert.strictEqual((await say(id, { text: 'Thanks' })).status, 202);
            assert.strictEqual((await turnRow(await newest())).model, null, 'and stays Auto');
            answer('Swapped.');
            assert.strictEqual((await say(id, { text: 'Use Sonnet', model: 'anthropic/claude-sonnet-5-5' })).status, 202);
            assert.deepStrictEqual((await frameRead(id)).model, { id: 'anthropic/claude-sonnet-5-5' });
            answer('Null.');
            assert.strictEqual((await say(id, { text: 'Auto again', model: null })).status, 202);
            assert.strictEqual((await turnRow(await newest())).model, null, 'null is Auto too');
        });

        await check('Auto on a one-model conversation gives the engine back its own Auto', async () => {
            answer('Rome.');
            const r = await t.get('/api/v1/runs', { bearer: kimB, json: { text: 'Capital of Italy?', engine: { kind: 'model', model: 'openai/gpt-5.2' } } });
            const id = r.json().id;
            await t.waitFor(id);
            answer('Bern.');
            assert.strictEqual((await say(id, { text: 'And Switzerland?', model: null })).status, 202);
            const row = await turnRow(await newest());
            assert.deepStrictEqual(row.engine, { kind: 'model' });
            assert.deepStrictEqual(await asked(row.id), ['Asking a model, one call, no tools.'], 'not still A');
            assert.ok(!('model' in await frameRead(id)));
        });

        await check('a model the message cannot mean is refused, not read as no change', async () => {
            for (const model of [`vendor/${'m'.repeat(300)}`, 42, { name: 'no id' }, ['openai/gpt-5.2']]) {
                const r = await say(runId, { text: 'Hm', model });
                assert.strictEqual(r.status, 422, `${JSON.stringify(model).slice(0, 40)}: ${r.text}`);
                assert.strictEqual(r.json().code, 'agents.run.model');
            }
        });
    } finally {
        await done(t);
    }
})();
