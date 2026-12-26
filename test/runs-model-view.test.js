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
    let kim = t.network.addUser('kim-model-view');
    let kimB = t.network.userToken(kim);
    const first = [kim, kimB];
    // A person of their own for each of the review's checks below, so the free tier's 20 runs a day never runs out.
    const person = (name) => { kim = t.network.addUser(name); kimB = t.network.userToken(kim); };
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

        // The chip's source (who pays) and name ride beside the id (main #920, migration 0092) wherever the run is read.
        const SONNET = { id: 'anthropic/claude-sonnet-5-5', source: 'openvibe', name: 'Sonnet 5.5' };
        const DEEPSEEK = { id: 'deepseek/deepseek-v4-flash', source: 'openvibe', name: 'DeepSeek' };
        await check('a conversation started on the chip\'s model says that model, on start and when it is read again', async () => {
            answer('Hello.');
            const r = await t.get('/api/v1/runs', { bearer: kimB, json: { text: 'Plan my week', model: { id: 'anthropic/claude-sonnet-5-5', source: 'openvibe', name: 'Sonnet 5.5' } } });
            assert.strictEqual(r.status, 201, r.text);
            runId = r.json().id;
            assert.deepStrictEqual(r.json().model, SONNET);
            await t.waitFor(runId);
            const run = await frameRead(runId);
            assert.deepStrictEqual(run.model, SONNET);
            valid(run);
            assert.deepStrictEqual((await listed(runId)).model, SONNET);
        });

        await check('the next message keeps it, and the run still says it', async () => {
            answer('Sure.');
            const r = await t.get(`/api/v1/runs/${runId}/messages`, { bearer: kimB, json: { text: 'Add a gym day' } });
            assert.strictEqual(r.status, 202, r.text);
            await t.waitFor(await newest());
            assert.deepStrictEqual((await frameRead(runId)).model, SONNET);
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
            assert.deepStrictEqual((await frameRead(id)).model, DEEPSEEK);
            answer('Lisbon.');
            assert.strictEqual((await say(id, { text: 'And Portugal?' })).status, 202);
            const kept = await turnRow(await newest());
            assert.deepStrictEqual(kept.engine, { kind: 'model', model: 'deepseek/deepseek-v4-flash' }, 'and keeps B after');
            assert.deepStrictEqual((await frameRead(id)).model, DEEPSEEK);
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

        // PR #891 review (launcher-precedence): a launcher names model A while the device's chip way carries B. The named
        // model is the choice, so the run runs A and says A: one choice, not a refusal and not B under A's name.
        await check('a launcher\'s model and the device\'s engine model are one choice: the launcher\'s', async () => {
            person('lee-launcher');
            answer('Oslo.');
            const r = await t.get('/api/v1/runs', { bearer: kimB, json: { text: 'Capital of Norway?', model: { id: 'deepseek/deepseek-v4-flash', source: 'openvibe' }, engine: { kind: 'model', model: 'openai/gpt-5.2' } } });
            assert.strictEqual(r.status, 201, r.text);
            assert.deepStrictEqual(r.json().model, { id: 'deepseek/deepseek-v4-flash', source: 'openvibe' });
            const row = await turnRow(r.json().id);
            assert.deepStrictEqual(row.engine, { kind: 'model', model: 'deepseek/deepseek-v4-flash' }, 'the engine runs the launcher\'s model');
            assert.deepStrictEqual(await asked(row.id), ['Asking deepseek/deepseek-v4-flash, one call, no tools.']);
            assert.strictEqual(row.model, 'deepseek/deepseek-v4-flash');
            assert.deepStrictEqual((await frameRead(row.id)).model, { id: 'deepseek/deepseek-v4-flash', source: 'openvibe' });
            answer('Planned.');
            const a = await t.get('/api/v1/runs', { bearer: kimB, json: { text: 'Plan a hike', model: 'deepseek/deepseek-v4-flash', engine: { kind: 'agent', model: 'openai/gpt-5.2' } } });
            assert.strictEqual(a.status, 201, a.text);
            const arow = await turnRow(a.json().id);
            assert.strictEqual(arow.model, 'deepseek/deepseek-v4-flash', 'the loop reads tasks.model: the launcher\'s');
            assert.deepStrictEqual(arow.engine, { kind: 'agent', model: 'deepseek/deepseek-v4-flash' });
            assert.deepStrictEqual((await frameRead(arow.id)).model, { id: 'deepseek/deepseek-v4-flash' });
            answer('Rain.');
            const d = await t.get('/api/v1/runs', { bearer: kimB, json: { text: 'Will it rain?', model: 'deepseek/deepseek-v4-flash', engine: 'decisions' } });
            assert.strictEqual(d.status, 201, d.text);
            const drow = await turnRow(d.json().id);
            assert.deepStrictEqual(drow.engine, { kind: 'decisions', model: 'deepseek/deepseek-v4-flash' }, 'an engine with no model takes the named one, not its own Auto');
            assert.deepStrictEqual((await frameRead(drow.id)).model, { id: 'deepseek/deepseek-v4-flash' });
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
            // The accepted turn ends before the next message (PostgreSQL review: 409 agents.run.busy while it still ran).
            assert.strictEqual((await turnRow(await newest())).model, 'anthropic/claude-sonnet-5-5');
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

        // PR #891 review (auto-engine): an explicit Auto clears the whole pin, the engine's model too, even when the body
        // names an engine with a model; a change of the way alone (an engine with no model) keeps the model it ran on.
        await check('an explicit Auto clears the engine\'s model too; an engine-only change keeps A', async () => {
            person('max-auto-engine');
            answer('Hello.');
            const r = await t.get('/api/v1/runs', { bearer: kimB, json: { text: 'Write a haiku', model: 'openai/gpt-5.2' } });
            assert.strictEqual(r.status, 201, r.text);
            const id = r.json().id;
            await t.waitFor(id);
            for (const [i, engine] of [{ kind: 'model' }, 'decisions', { kind: 'agent' }, 'auto'].entries()) {
                answer(`Kept ${i}.`);
                const m = await say(id, { text: `Another ${i}`, engine });
                assert.strictEqual(m.status, 202, m.text);
                assert.deepStrictEqual(m.json().run.model, { id: 'openai/gpt-5.2' }, `${JSON.stringify(engine)}: the run still says A`);
                const row = await turnRow(await newest());
                assert.strictEqual(row.model, 'openai/gpt-5.2', `${JSON.stringify(engine)}: the turn keeps A`);
                if (engine === 'auto') assert.strictEqual(row.engine, null);
                else assert.strictEqual(row.engine.model || row.model, 'openai/gpt-5.2', `${JSON.stringify(engine)}: the engine runs A, not its own Auto`);
                if (typeof engine === 'object' && engine.kind === 'model') assert.deepStrictEqual(await asked(row.id), ['Asking openai/gpt-5.2, one call, no tools.']);
                assert.deepStrictEqual((await frameRead(id)).model, { id: 'openai/gpt-5.2' });
            }
            answer('Auto.');
            const auto = await say(id, { text: 'Any model', model: null, engine: { kind: 'model', model: 'openai/gpt-5.2' } });
            assert.strictEqual(auto.status, 202, auto.text);
            assert.ok(!('model' in auto.json().run), 'the run says Auto at once');
            const row = await turnRow(await newest());
            assert.deepStrictEqual([row.model, row.engine], [null, { kind: 'model' }], 'no pin left, on the turn or the engine');
            assert.deepStrictEqual(await asked(row.id), ['Asking a model, one call, no tools.']);
            answer('Still auto.');
            assert.strictEqual((await say(id, { text: 'And again', engine: { kind: 'agent' } })).status, 202);
            const after = await turnRow(await newest());
            assert.deepStrictEqual([after.model, after.engine], [null, { kind: 'agent' }], 'an engine-only change after Auto stays Auto');
            assert.ok(!('model' in await frameRead(id)));
        });

        // PR #891 review (reopen-authoritative): a conversation pinned to A, reopened on another device whose chip keeps
        // B or nothing. What that device reads names A, and what it sends without a choice (the words alone, or its chip's
        // way with no model) keeps A; only a model it names moves the run.
        await check('reopened on another device, a send without a choice runs A until a model is chosen', async () => {
            person('noa-reopen');
            answer('Hi.');
            const r = await t.get('/api/v1/runs', { bearer: kimB, json: { text: 'Help me plan', model: { id: 'openai/gpt-5.2', source: 'openvibe' }, engine: { kind: 'model', model: 'openai/gpt-5.2' } } });
            assert.strictEqual(r.status, 201, r.text);
            const id = r.json().id;
            await t.waitFor(id);
            assert.deepStrictEqual((await listed(id)).model, { id: 'openai/gpt-5.2', source: 'openvibe' }, 'the other device\'s list names A');
            assert.deepStrictEqual((await frameRead(id)).model, { id: 'openai/gpt-5.2', source: 'openvibe' }, 'and so does its read of the session');
            for (const [i, body] of [{}, { engine: { kind: 'decisions' } }, { engine: { kind: 'model' } }].entries()) {
                answer(`Passive ${i}.`);
                const m = await say(id, { text: `Next ${i}`, ...body });
                assert.strictEqual(m.status, 202, m.text);
                const row = await turnRow(await newest());
                assert.strictEqual(row.engine.model, 'openai/gpt-5.2', `${JSON.stringify(body)}: runs A`);
                assert.strictEqual(row.model, 'openai/gpt-5.2');
                assert.deepStrictEqual((await frameRead(id)).model, { id: 'openai/gpt-5.2', source: 'openvibe' });
            }
            answer('Chosen.');
            assert.strictEqual((await say(id, { text: 'Use DeepSeek', model: { id: 'deepseek/deepseek-v4-flash' } })).status, 202);
            const chosen = await turnRow(await newest());
            assert.deepStrictEqual([chosen.model, chosen.engine], ['deepseek/deepseek-v4-flash', { kind: 'model', model: 'deepseek/deepseek-v4-flash' }], 'an explicit choice moves it');
            assert.deepStrictEqual(await asked(chosen.id), ['Asking deepseek/deepseek-v4-flash, one call, no tools.']);
        });

        await check('a model the message cannot mean is refused, not read as no change', async () => {
            [kim, kimB] = first;
            for (const model of [`vendor/${'m'.repeat(300)}`, 42, { name: 'no id' }, ['openai/gpt-5.2']]) {
                const r = await say(runId, { text: 'Hm', model });
                assert.strictEqual(r.status, 422, `${JSON.stringify(model).slice(0, 40)}: ${r.text}`);
                assert.strictEqual(r.json().code, 'agents.run.model');
            }
        });

        // The view names only a model the run executes: the turn's model is read by Actor's loop alone. A private task
        // stays on the open model on OpenVibe's own server, and a task pinned to another agent system runs that agent's
        // own model, so neither may say it runs the model on its row (it never saw the words).
        await check('a private run, or one pinned to another agent, names no model it never runs', async () => {
            person('ida-private');
            for (const body of [{ task: 'Summarise my notes', mode: 'private', model: 'openai/gpt-5.2' }, { task: 'What is 2+2?', agent: 'open-model', model: 'openai/gpt-5.2' }]) {
                answer('Four.');
                const r = await t.get('/api/v1/tasks', { bearer: kimB, json: body });
                assert.strictEqual(r.status, 201, r.text);
                const row = await t.waitFor(r.json().id);
                assert.strictEqual(row.model, 'openai/gpt-5.2', 'the row keeps what was asked');
                const run = (await t.get(`/api/v1/runs/${row.id}?shape=agents.run@1`, { bearer: kimB })).json();
                assert.strictEqual(run.model, undefined, `${body.mode || body.agent}: says ${JSON.stringify(run.model)}`);
                assert.strictEqual((await listed(row.id)).model, undefined);
            }
            // One model runs its engine's model in any mode, so that run still names it.
            answer('Paris.');
            const one = await t.get('/api/v1/tasks', { bearer: kimB, json: { task: 'Capital of France?', mode: 'private', engine: { kind: 'model', model: 'openai/gpt-5.2' } } });
            assert.strictEqual(one.status, 201, one.text);
            await t.waitFor(one.json().id);
            assert.deepStrictEqual((await t.get(`/api/v1/runs/${one.json().id}?shape=agents.run@1`, { bearer: kimB })).json().model, { id: 'openai/gpt-5.2' });
        });

        // A start sent to the release before this one, whose answer was lost in the deploy, and sent again after it: the
        // same Idempotency-Key and the same body. That release stored the hash of the engine as the request named it
        // (model A, engine.model B); this one aligns the engine to A. The retry is the same request and gets the same run.
        await check('a start retried across the release that aligns the engine gets the same run back, not a 409', async () => {
            person('ori-retry');
            answer('Hello.');
            const start = { text: 'Plan my week', model: 'deepseek/deepseek-v4-flash', engine: { kind: 'model', model: 'openai/gpt-5.2' } };
            const first = await t.get('/api/v1/runs', { bearer: kimB, headers: { 'idempotency-key': 'retry-key-0001' }, json: start });
            assert.strictEqual(first.status, 201, first.text);
            await t.waitFor(first.json().id);
            // The row as the release before stored it: its hash over the request's own engine (create.js of origin/main).
            const { allowance } = t.ctx.config;
            const before = require('crypto').createHash('sha256').update(JSON.stringify({ task: 'Plan my week', mode: 'balanced', budget: [allowance.perTaskUsd, allowance.perDayUsd], agent: null,
                model: 'deepseek/deepseek-v4-flash', engine: { kind: 'model', model: 'openai/gpt-5.2' } })).digest('hex');
            await db.query('UPDATE tasks SET idem_hash = $1 WHERE id = $2', [before, first.json().id]);
            const again = await t.get('/api/v1/runs', { bearer: kimB, headers: { 'idempotency-key': 'retry-key-0001' }, json: start });
            assert.strictEqual(again.status, 200, again.text);
            assert.strictEqual(again.json().id, first.json().id, 'the same run');
            // A different request under the same key is still refused.
            const other = await t.get('/api/v1/runs', { bearer: kimB, headers: { 'idempotency-key': 'retry-key-0001' }, json: { ...start, engine: { kind: 'model', model: 'anthropic/claude-sonnet-5-5' } } });
            assert.strictEqual(other.status, 409, other.text);
        });

        // The merge with main's source and name (#920): main's release hashed them only when the task's model was the
        // turn's, which an agent engine with its own model was not. The retry is matched on that too, not on the
        // aligned engine that now keeps them.
        await check('a start with the chip\'s source and name, retried across the alignment, is the same run', async () => {
            person('ori-retry-source');
            answer('Hello.');
            const chip = { id: 'deepseek/deepseek-v4-flash', source: 'keys', name: 'DeepSeek (my key)' };
            const start = { text: 'Plan my day', model: chip, engine: { kind: 'agent', model: 'openai/gpt-5.2' } };
            const first = await t.get('/api/v1/runs', { bearer: kimB, headers: { 'idempotency-key': 'retry-key-0002' }, json: start });
            assert.strictEqual(first.status, 201, first.text);
            await t.waitFor(first.json().id);
            const row = await db.maybe('SELECT model, model_source, model_name FROM tasks WHERE id = $1', [first.json().id]);
            assert.deepStrictEqual(row, { model: chip.id, model_source: 'keys', model_name: 'DeepSeek (my key)' }, 'the aligned run keeps the chip\'s source and name');
            assert.deepStrictEqual(first.json().model, chip);
            // What main's create.js hashed: the named engine, and no source or name (its model was the engine's, not the turn's).
            const { allowance } = t.ctx.config;
            const before = require('crypto').createHash('sha256').update(JSON.stringify({ task: 'Plan my day', mode: 'balanced', budget: [allowance.perTaskUsd, allowance.perDayUsd], agent: null,
                model: chip.id, engine: { kind: 'agent', model: 'openai/gpt-5.2' } })).digest('hex');
            await db.query('UPDATE tasks SET idem_hash = $1 WHERE id = $2', [before, first.json().id]);
            const again = await t.get('/api/v1/runs', { bearer: kimB, headers: { 'idempotency-key': 'retry-key-0002' }, json: start });
            assert.strictEqual(again.status, 200, again.text);
            assert.strictEqual(again.json().id, first.json().id, 'the same run');
        });

        // The source and name describe the turn's model: a way that brings its own model runs that one, and names no payer.
        await check('an engine\'s own model names no source or name the turn kept for another', async () => {
            person('uma-engine-own');
            answer('Hi.');
            const r = await t.get('/api/v1/runs', { bearer: kimB, json: { text: 'Hello there', model: { id: 'anthropic/claude-sonnet-5-5', source: 'keys', name: 'Sonnet (my key)' } } });
            assert.strictEqual(r.status, 201, r.text);
            const id = r.json().id;
            await t.waitFor(id);
            assert.deepStrictEqual((await frameRead(id)).model, { id: 'anthropic/claude-sonnet-5-5', source: 'keys', name: 'Sonnet (my key)' });
            answer('Rome.');
            const m = await say(id, { text: 'Capital of Italy?', engine: { kind: 'model', model: 'openai/gpt-5.2' } });
            assert.strictEqual(m.status, 202, m.text);
            const row = await db.maybe('SELECT model, model_source, model_name FROM tasks WHERE id = $1', [await newest()]);
            assert.deepStrictEqual(row, { model: 'openai/gpt-5.2', model_source: null, model_name: null });
            assert.deepStrictEqual((await frameRead(id)).model, { id: 'openai/gpt-5.2' }, 'not Sonnet\'s payer under GPT\'s id');
        });
    } finally {
        await done(t);
    }
})();
