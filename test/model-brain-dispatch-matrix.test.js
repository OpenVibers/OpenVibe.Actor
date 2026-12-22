'use strict';
/**
 * AW-01 dispatch matrix: the saved friendly choice stays friendly while dispatch uses the canonical provider;
 * Auto (with and without a saved choice), OpenVibe, catalogue ids, every own-key provider and both Link labels
 * classify their funding rung truthfully; unavailable/denied choices explain themselves; catalogue and task
 * overrides behave as before.
 */
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const { boot } = require('./helpers/boot');
const { createModels } = require('../server/runtime/models');
const prefs = require('../server/runtime/model-prefs');

const PERSON = 'usr_01JZ0000000000000000000MTRX';
const OWNER = 'user:' + PERSON;
const SAME = { 'sec-fetch-site': 'same-origin' };
const CANON = { openai: 'openai', anthropic: 'anthropic', deepseek: 'deepseek', google: 'gemini', openrouter: 'openrouter', mistral: 'mistral' };
const reply = (status, obj) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(obj), json: async () => obj });
const quiet = { log() {}, warn() {}, error() {} };

function directConfig() {
    return {
        models: { tiers: {}, providerOrder: ['openai'], listTimeoutMs: 200 },
        providers: { openai: { apiKey: 'sk-fixture-operator', baseUrl: 'https://api.openai.test/v1', model: 'gpt-5.1' } },
        ai: { url: 'https://ai.openvibe.test', audience: 'openvibe.ai', scope: 'ai.run.create', clientId: 'actor', clientSecret: 'actor-secret', timeoutMs: 5000 },
        networkInternalUrl: 'https://network.test', networkUrl: 'https://openvibe.network',
    };
}

function aiFetch(calls, failStatus = 0) {
    return async (url, opts = {}) => {
        const u = String(url);
        if (u.includes('/oauth/token')) return reply(200, { access_token: 'tok_service', token_type: 'Bearer', expires_in: 300 });
        const headers = opts.headers || {};
        const call = { url: u, method: opts.method || 'GET', headers, body: opts.body ? JSON.parse(opts.body) : null };
        calls.push(call);
        if (failStatus) {
            return reply(failStatus, { error: { code: failStatus === 403 ? 'ai.credential_not_allowed' : 'credential.not_found',
                message: failStatus === 403 ? 'allow Actor to use your key at ai.openvibe.services/settings' : 'no credential stored' } });
        }
        const provider = String(headers['x-openvibe-credential'] || '').split(':')[0];
        return reply(200, {
            choices: [{ message: { role: 'assistant', content: 'from ' + provider + ' key' }, finish_reason: 'stop' }],
            model: provider + '-model', usage: { prompt_tokens: 10, completion_tokens: 5 }, x_openvibe: { cost_usd: 0.001 },
        });
    };
}

(async () => {
    // ── Friendly saved choices and canonical dispatch for every registered provider + both Link labels ──
    for (const provider of prefs.KEY_PROVIDERS) assert.strictEqual(prefs.credentialProvider(provider), CANON[provider], provider);
    assert.strictEqual(prefs.credentialProvider('node'), 'link');
    assert.deepStrictEqual(prefs.parse({ choice: 'own:node' }), { choice: 'own:link', provider: 'link', model: null }, 'own:node is accepted and saved as the friendly own:link');
    assert.deepStrictEqual(prefs.parse({ choice: 'own:google' }), { choice: 'own:google', provider: 'google', model: null }, 'saved Google stays friendly');

    const rows = [
        ...prefs.KEY_PROVIDERS.map((p) => ({ choice: 'own:' + p, friendly: p, provider: CANON[p] })),
        { choice: 'own:link', friendly: 'link', provider: 'link' },
        { choice: 'own:node', friendly: 'node', provider: 'link' },
    ];
    for (const row of rows) {
        assert.deepStrictEqual(prefs.wire({ choice: row.choice, model: null, runs_on: 'openvibe', updated_at: null }),
            { choice: row.choice, provider: row.friendly, model: null, runs_on: 'openvibe', updated_at: null }, `${row.choice} keeps its friendly visible provider`);
        const choice = await prefs.choiceFor({ db: { maybe: async () => ({ requester: OWNER, choice: row.choice, model: null }) } }, OWNER);
        assert.deepStrictEqual(choice, { subject: PERSON, provider: row.provider, model: null }, `${row.choice} dispatches as canonical ${row.provider}`);

        const calls = [];
        const models = createModels({ config: directConfig(), fetchImpl: aiFetch(calls), log: quiet });
        const receipt = [];
        const answer = await models.withMetering({ taskId: 'tsk_matrix', task: 'actor.task', startedAt: Date.now(), seq: 0, receipt }, () =>
            models.withChoice(choice, () => models.chat({ tier: 'smart', messages: [{ role: 'user', content: 'hello' }] })));
        assert.strictEqual(calls.length, 1, `${row.choice}: one AI call`);
        assert.strictEqual(calls[0].headers['x-openvibe-credential'], row.provider + ':' + PERSON, `${row.choice}: canonical credential header`);
        assert.strictEqual(calls[0].body.prefer.provider, row.provider, `${row.choice}: canonical prefer.provider`);
        assert.strictEqual(answer.provider, 'openvibe-ai');
        assert.strictEqual(answer.cost_usd, 0.001);
        const last = receipt[receipt.length - 1];
        assert.deepStrictEqual({ rung: last.rung, provider: last.provider, model: last.model },
            row.provider === 'link' ? { rung: 'machine', provider: 'machine', model: 'link-model' }
                : { rung: 'key', provider: row.provider, model: row.provider + '-model' }, `${row.choice}: funding classification`);

        for (const [status, code] of [[404, 'actor.model.no_own_key'], [403, 'actor.model.not_allowed']]) {
            const failedCalls = [];
            const failing = createModels({ config: directConfig(), fetchImpl: aiFetch(failedCalls, status), log: quiet });
            await assert.rejects(
                () => failing.withChoice(choice, () => failing.chat({ tier: 'smart', messages: [{ role: 'user', content: 'hello' }] })),
                (err) => {
                    assert.strictEqual(err.code, code, `${row.choice}/${status}`);
                    assert.ok(err.message.startsWith(status === 404 ? 'Add your ' : 'Allow Actor'), `${row.choice}/${status}: explains what to fix (${err.message})`);
                    return true;
                },
            );
            assert.strictEqual(failedCalls.length, 1, `${row.choice}/${status}: no silent fallback to another provider`);
            assert.strictEqual(failedCalls[0].headers['x-openvibe-credential'], row.provider + ':' + PERSON);
        }
    }

    // ── Engine/boot matrix: Auto, saved choice, OpenVibe, catalogue ids, task override and visible labels ──
    const ai = { calls: [], failDecisions: false };
    const catalog = {
        object: 'list',
        data: [
            { id: 'openvibe/auto', object: 'model', dynamic: true, policy: 'auto', display_name: 'Auto', availability: 'available' },
            { id: 'openvibe/fast', object: 'model', dynamic: true, policy: 'fast', display_name: 'Fast', availability: 'available' },
            { id: 'acme/model@rev', object: 'model', dynamic: false, display_name: 'Acme Model', availability: 'available', capabilities: { tools: true }, retail_rate: { output_nano_usd_per_m: '2500000000' } },
        ],
    };
    const aiServer = http.createServer((req, res) => {
        const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            let body = {};
            try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
            const path = new URL(req.url, 'http://x').pathname;
            if (path === '/oauth/token') return json(200, { access_token: 'tok_service', token_type: 'Bearer', expires_in: 300 });
            if (path === '/v1/models') return json(200, catalog);
            ai.calls.push({ path, headers: req.headers, body });
            if (path === '/api/v1/decisions') {
                if (ai.failDecisions) return json(503, { error: { code: 'ai.unavailable', message: 'decisions unavailable' } });
                return json(200, { answers: { class: { type: 'choice', choice: 'answer', probabilities: { answer: 0.95 } } }, calibrated: false,
                    receipt: { cost_usd: 0.0002, provider: 'fixture', model: 'fixture-decisions' } });
            }
            if (path === '/v1/chat/completions') {
                const provider = String(req.headers['x-openvibe-credential'] || '').split(':')[0];
                return json(200, { choices: [{ message: { role: 'assistant', content: 'from ' + provider + ' key' }, finish_reason: 'stop' }],
                    model: provider + '-model', usage: { prompt_tokens: 10, completion_tokens: 5 }, x_openvibe: { cost_usd: 0.001 } });
            }
            if (path === '/api/v1/runs') {
                const input = body.input || {};
                const classifier = Array.isArray(input.messages) && input.messages.some((m) => typeof m.content === 'string' && m.content.startsWith('You sort one task'));
                const content = classifier ? '{"class":"answer"}' : 'fixture answer';
                const model = 'routed:' + (input.model || 'none');
                return json(201, { run: { id: 'run_' + ai.calls.length, status: 'succeeded',
                    output: { choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], model },
                    usage: { tokens_in: 10, tokens_out: 5, cost_usd: 0.001 }, provenance: { model } } });
            }
            return json(404, { error: { code: 'not_found', message: 'no route' } });
        });
    });
    await new Promise((resolve) => aiServer.listen(0, '127.0.0.1', resolve));
    const aiUrl = `http://127.0.0.1:${aiServer.address().port}`;
    const loopChoices = [];
    let t = null;
    const loop = {
        close: async () => {},
        run: async ({ task, meter }) => {
            const active = t.ctx.models.currentChoice();
            loopChoices.push(active);
            const r = await t.ctx.models.chat({ tier: 'smart', messages: [{ role: 'user', content: task }] });
            await meter(Number(r.cost_usd) || 0);
            return { text: r.text || 'fixture answer', sources: [], evidence: [], model: r.model || 'fixture-model',
                state: { brain: { understanding: { known: true, kind: 'answer', risk: 'low', facts: { lookup: [], derive: [] } }, tiers: [], tools: [] } } };
        },
    };
    try {
        t = await boot({
            env: { OV_AI_URL: aiUrl, ACTOR_AI_ROUTER: '1', ACTOR_AI_CATALOG: '1', ACTOR_AI_TIMEOUT_MS: '5000', ACTOR_AI_WAIT_MS: '1000',
                ACTOR_AI_MODEL_FAST: 'openvibe/economy', ACTOR_AI_MODEL_SMART: 'openvibe/balanced', ACTOR_A4_MODEL_SWITCH: '1',
                ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex') },
            loop,
        });
        const apiOf = (user) => (path = '', body, method) => t.get('/api/v1/me/actor' + path, { as: user, json: body, method, headers: SAME });
        const runDay = async (user, extra = {}) => {
            const api = apiOf(user);
            const goal = await api('/goals', { text: 'Say hello to the fixture.', lane: 'brief_me', ...extra });
            assert.strictEqual(goal.status, 201, goal.text);
            assert.strictEqual((await api('/resume', {})).status, 200);
            const ids = await t.ctx.day.tick();
            const mine = [];
            for (const id of ids) {
                const row = await require('../server/tasks/store').getTask(t.ctx.s, id);
                if (row.requester === 'user:' + user.subject) mine.push(id);
            }
            assert.strictEqual(mine.length, 1, 'the new goal starts once');
            return t.waitFor(mine[0]);
        };
        const byOf = (row) => row.receipt && row.receipt.cost && row.receipt.cost.by || {};
        const fresh = () => { ai.calls.length = 0; loopChoices.length = 0; t.providers.reset(); require('../server/agents/classify').forget(); };

        // Auto without a saved choice: Decisions classifier + router run on the person's free allowance.
        const autoPlain = t.network.addUser('matrix-auto-plain');
        fresh(); ai.failDecisions = false;
        let row = await runDay(autoPlain);
        assert.strictEqual(row.state, 'succeeded', row.error_detail);
        assert.ok(ai.calls.some((c) => c.path === '/api/v1/decisions'), 'Auto classifies');
        assert.ok(ai.calls.filter((c) => c.path === '/api/v1/runs').some((c) => c.body.on_behalf_of && c.body.on_behalf_of.id === autoPlain.subject && c.body.input.model === 'openvibe/balanced'));
        assert.ok(byOf(row).allowance && byOf(row).allowance.usd > 0 && !byOf(row).key && !byOf(row).machine, 'Auto pays from the allowance');
        assert.deepStrictEqual([loopChoices[0].provider, loopChoices[0].subject], [undefined, autoPlain.subject]);
        assert.strictEqual(t.providers.requests.length, 0);

        // Auto with a saved own-key choice: saved Google stays friendly in the API, dispatch uses gemini under key.
        const autoSaved = t.network.addUser('matrix-auto-saved');
        let put = await t.get('/api/v1/me/model', { as: autoSaved, method: 'PUT', json: { choice: 'own:google' }, headers: SAME });
        assert.strictEqual(put.status, 200, put.text);
        assert.deepStrictEqual([put.json().choice, put.json().provider], ['own:google', 'google'], 'friendly saved choice retained');
        assert.match((await t.get('/chat/model', { as: autoSaved })).text, /value="own:google" checked/, 'friendly saved radio stays selected');
        fresh();
        row = await runDay(autoSaved);
        assert.strictEqual(row.state, 'succeeded', row.error_detail);
        assert.ok(!ai.calls.some((c) => c.path === '/api/v1/decisions'), 'saved own key never uses Auto classifier');
        const ownCalls = ai.calls.filter((c) => c.path === '/v1/chat/completions');
        assert.ok(ownCalls.length >= 1 && ownCalls.every((c) => c.headers['x-openvibe-credential'] === 'gemini:' + autoSaved.subject));
        assert.ok(ownCalls.every((c) => c.body.prefer.provider === 'gemini'));
        assert.ok(byOf(row).key && byOf(row).key.usd > 0 && !byOf(row).allowance && !byOf(row).machine, 'own key is the key rung');
        assert.strictEqual(row.receipt.model && row.receipt.model.provider, 'gemini');
        assert.strictEqual(loopChoices[0].provider, 'gemini');
        assert.strictEqual(t.providers.requests.length, 0);

        // OpenVibe: the platform key route (allowance), no own-key call.
        const openUser = t.network.addUser('matrix-openvibe');
        fresh();
        row = await runDay(openUser, { brain_override: 'openvibe' });
        assert.strictEqual(row.state, 'succeeded', row.error_detail);
        assert.ok(ai.calls.some((c) => c.path === '/api/v1/decisions'));
        assert.ok(ai.calls.some((c) => c.path === '/api/v1/runs' && c.body.input.model === 'openvibe/balanced' && c.body.on_behalf_of.id === openUser.subject));
        assert.ok(!ai.calls.some((c) => c.path === '/v1/chat/completions'));
        assert.ok(byOf(row).allowance && !byOf(row).key && !byOf(row).machine, 'OpenVibe is allowance-funded');
        assert.strictEqual(loopChoices[0].provider, undefined);
        assert.strictEqual(t.providers.requests.length, 0);

        // Catalogue exact id: explicit route skips the Auto classifier, names the exact model on the AI router.
        const catUser = t.network.addUser('matrix-catalogue');
        fresh();
        row = await runDay(catUser, { brain_override: 'acme/model@rev' });
        assert.strictEqual(row.state, 'succeeded', row.error_detail);
        assert.ok(!ai.calls.some((c) => c.path === '/api/v1/decisions'), 'pinned catalogue id skips Auto classifier');
        assert.ok(ai.calls.some((c) => c.path === '/api/v1/runs' && c.body.input.model === 'acme/model@rev' && c.body.on_behalf_of.id === catUser.subject));
        assert.ok(byOf(row).allowance && !byOf(row).key && !byOf(row).machine);
        assert.strictEqual(loopChoices[0].model, 'acme/model@rev');
        assert.strictEqual(t.providers.requests.length, 0);

        // Ordinary task override + Auto classifier fallback: Auto alias override still classifies on the fast tier
        // with no person attribution (main's behaviour), then the loop runs with the override and person route.
        const overUser = t.network.addUser('matrix-override');
        fresh(); ai.failDecisions = true;
        let made = await t.get('/api/v1/tasks', { as: overUser, json: { task: 'Say something friendly.', model: 'openvibe/auto' }, headers: SAME });
        assert.strictEqual(made.status, 201, made.text);
        row = await t.waitFor(made.json().id);
        assert.strictEqual(row.state, 'succeeded', row.error_detail);
        const runs = ai.calls.filter((c) => c.path === '/api/v1/runs');
        const classifierCall = runs.find((c) => c.body.input.messages && c.body.input.messages.some((m) => String(m.content).startsWith('You sort one task')));
        assert.ok(classifierCall, 'decisions fell back to the fast model');
        assert.strictEqual(classifierCall.body.input.model, 'openvibe/economy', 'classifier keeps the fast tier, not the task override');
        assert.ok(!classifierCall.body.on_behalf_of, 'classifier keeps its old unattributed call');
        assert.ok(runs.some((c) => c.body.input.model === 'openvibe/auto' && c.body.on_behalf_of && c.body.on_behalf_of.id === overUser.subject), 'loop runs with the override on the person route');
        assert.ok(byOf(row).allowance && !byOf(row).key && !byOf(row).machine);
        ai.failDecisions = false;

        // Explicit catalogue/model task override skips the classifier and reaches the selected model.
        fresh();
        made = await t.get('/api/v1/tasks', { as: overUser, json: { task: 'Say hello in one word.', model: 'openvibe/fast' }, headers: SAME });
        assert.strictEqual(made.status, 201, made.text);
        row = await t.waitFor(made.json().id);
        assert.strictEqual(row.state, 'succeeded', row.error_detail);
        assert.ok(!ai.calls.some((c) => c.path === '/api/v1/decisions'));
        assert.ok(ai.calls.some((c) => c.path === '/api/v1/runs' && c.body.input.model === 'openvibe/fast' && c.body.on_behalf_of.id === overUser.subject));

        // An ordinary task whose model was explicitly selected (task model override or saved own key) keeps that
        // selection on a code-related explanatory task, in both hosted unified-code mode and its rollback mode.
        for (const unified of [true, false]) {
            const previousUnified = t.config.unifiedCodeRuns;
            t.config.unifiedCodeRuns = unified;
            try {
                const explicitTask = t.network.addUser('matrix-explicit-task-' + unified);
                fresh();
                let reply = await t.get('/api/v1/tasks', { as: explicitTask, json: {
                    task: 'Explain what this code does without running it: function add(a, b) { return a + b; }',
                    model: 'openvibe/fast',
                }, headers: SAME });
                assert.ok(reply.status < 300, reply.text);
                let explicitRow = await t.waitFor(reply.json().id);
                assert.strictEqual(explicitRow.state, 'succeeded', `explicit task model (${unified}): ${explicitRow.error_detail}`);
                assert.ok(!ai.calls.some((c) => c.path === '/api/v1/decisions'), 'explicit task model skips the Auto classifier');
                assert.ok(ai.calls.some((c) => c.path === '/api/v1/runs' && c.body.input.model === 'openvibe/fast'
                    && c.body.on_behalf_of && c.body.on_behalf_of.id === explicitTask.subject), 'explicit task model reaches the selected model');
                assert.deepStrictEqual([loopChoices[0].provider, loopChoices[0].model], [undefined, 'openvibe/fast']);

                const explicitKey = t.network.addUser('matrix-explicit-key-' + unified);
                assert.strictEqual((await t.get('/api/v1/me/model', { as: explicitKey, method: 'PUT', json: { choice: 'own:google' }, headers: SAME })).status, 200);
                fresh();
                reply = await t.get('/api/v1/tasks', { as: explicitKey, json: {
                    task: 'Explain what this code does without running it: function add(a, b) { return a + b; }',
                }, headers: SAME });
                assert.ok(reply.status < 300, reply.text);
                explicitRow = await t.waitFor(reply.json().id);
                assert.strictEqual(explicitRow.state, 'succeeded', `explicit saved key (${unified}): ${explicitRow.error_detail}`);
                assert.ok(!ai.calls.some((c) => c.path === '/api/v1/decisions'), 'explicit saved key skips the Auto classifier');
                assert.ok(ai.calls.some((c) => c.path === '/v1/chat/completions' && c.headers['x-openvibe-credential'] === 'gemini:' + explicitKey.subject), 'explicit saved key reaches its canonical provider');
                assert.strictEqual(loopChoices[0].provider, 'gemini');
            } finally {
                t.config.unifiedCodeRuns = previousUnified;
            }
        }

        // Both Link labels save/accept and the Actor page shows friendly labels and one shared checkmark.
        const linkUser = t.network.addUser('matrix-link');
        put = await t.get('/api/v1/me/model', { as: linkUser, method: 'PUT', json: { choice: 'own:node' }, headers: SAME });
        assert.strictEqual(put.status, 200, put.text);
        assert.deepStrictEqual([put.json().choice, put.json().provider], ['own:link', 'link'], 'own:node saves as the friendly own:link');
        const api = apiOf(linkUser);
        assert.strictEqual((await api('', { brain: 'own:google' }, 'PATCH')).status, 200);
        let page = await t.get('/you', { as: linkUser });
        assert.strictEqual(page.status, 200);
        assert.ok(page.text.includes('<small>Your Google key</small>'), 'the saved Google choice has a friendly visible label');
        assert.ok(!/<small>Your (google|gemini)<\/small>/.test(page.text), 'no raw or lowercase provider label in the Brain summary');
        assert.strictEqual((await api('', { brain: 'own:node' }, 'PATCH')).status, 200);
        assert.strictEqual((await api('', { brain: 'own:link' }, 'PATCH')).status, 200);
        page = await t.get('/you', { as: linkUser });
        assert.match(page.text, /data-brain="own:node"[\s\S]*?<span>Your Link computer<\/span><small>No model charge<\/small><span aria-label="Selected">✓<\/span>/, 'saved own:link marks the friendly Link choice');
        assert.strictEqual((await api('', { brain: 'own:node' }, 'PATCH')).status, 200);
        page = await t.get('/you', { as: linkUser });
        assert.match(page.text, /data-brain="own:node"[\s\S]*?<span>Your Link computer<\/span><small>No model charge<\/small><span aria-label="Selected">✓<\/span>/, 'saved own:node keeps the same friendly Link choice selected');
    } finally {
        if (t) await t.close();
        await new Promise((resolve) => aiServer.close(resolve));
    }
    console.log('model brain matrix: every provider/Link label dispatches canonical provider and funding rung; Auto saved/plain, OpenVibe, catalogue and override paths prove allowance/key/machine; friendly labels and unavailable/denied explanations hold');
})().catch((e) => { process.stderr.write((e && (e.stack || e.message)) ? (e.stack || e.message) : String(e)); process.stderr.write('\n'); process.exit(1); });
