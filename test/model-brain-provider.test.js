'use strict';
// AW-01 (actor Brains): an explicit saved Google choice keeps its friendly visible name while
// every dispatch path hands OpenVibe.AI its canonical credential provider (`gemini`), and Link's
// `own:node` alias reaches AI as `link`. An unavailable/denied explicit key is explained, never
// quietly swapped for another provider or funding source.
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const { boot } = require('./helpers/boot');
const { createModels } = require('../server/runtime/models');
const prefs = require('../server/runtime/model-prefs');
const { createPageData } = require('../server/day/page-data');

const PERSON = 'usr_01JZ0000000000000000000AAA';
const OWNER = 'user:' + PERSON;
const reply = (status, obj) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(obj), json: async () => obj });

const config = {
    models: { tiers: {}, providerOrder: ['openai'], listTimeoutMs: 200 },
    providers: { openai: { apiKey: 'sk-fixture-operator', baseUrl: 'https://api.openai.test/v1', model: 'gpt-5.1' } },
    ai: { url: 'https://ai.openvibe.services', audience: 'openvibe.ai', scope: 'ai.run.create', clientId: 'actor', clientSecret: 'actor-secret', timeoutMs: 5000 },
    networkInternalUrl: 'https://network.test', networkUrl: 'https://openvibe.network',
    oauth: { clientId: 'actor', clientSecret: 'actor-secret' },
};
const fakeAi = (calls, failStatus = 0) => async (url, opts = {}) => {
    if (String(url).includes('/oauth/token')) return reply(200, { access_token: 'tok_service', token_type: 'Bearer', expires_in: 300 });
    const call = { url: String(url), headers: opts.headers || {}, body: opts.body ? JSON.parse(opts.body) : null };
    calls.push(call);
    if (failStatus) return reply(failStatus, { error: failStatus === 403
        ? { code: 'ai.credential_not_allowed', message: 'allow Actor to use your key at ai.openvibe.services/settings' }
        : { code: 'credential.not_found', message: 'no gemini credential stored' } });
    // The real AI contract accepts Gemini under its canonical provider id only.
    if (!String(call.headers['x-openvibe-credential'] || '').startsWith('gemini:')) return reply(404, { error: { code: 'credential.not_found', message: 'unknown provider' } });
    return reply(200, { choices: [{ message: { role: 'assistant', content: 'from gemini key' }, finish_reason: 'stop' }], model: 'gemini-flash', usage: { prompt_tokens: 10, completion_tokens: 5 }, x_openvibe: { cost_usd: 0.001 } });
};
const storeRow = (choice, model = null) => ({ db: { maybe: async () => ({ requester: OWNER, choice, model, runs_on: 'openvibe', updated_at: null }) } });

(async () => {
    // Friendly names stay visible; dispatch identifiers are canonical.
    assert.strictEqual(typeof prefs.credentialProvider, 'function');
    for (const [from, to] of [['openai', 'openai'], ['anthropic', 'anthropic'], ['deepseek', 'deepseek'], ['google', 'gemini'], ['openrouter', 'openrouter'], ['mistral', 'mistral'], ['node', 'link'], ['link', 'link']]) {
        assert.strictEqual(prefs.credentialProvider(from), to, from);
    }
    assert.deepStrictEqual(prefs.wire({ choice: 'own:google', model: null }), { choice: 'own:google', provider: 'google', model: null, runs_on: 'openvibe', updated_at: null });
    assert.deepStrictEqual(await prefs.choiceFor(storeRow('own:google'), OWNER), { subject: PERSON, provider: 'gemini', model: null });
    assert.strictEqual(await prefs.choiceFor(storeRow('auto'), OWNER), null);
    assert.strictEqual(await prefs.choiceFor(storeRow('openvibe'), OWNER), null);

    // The all-day Actor dispatch path normalizes both explicit Google and either Link label.
    const runRow = (brain) => ({ owner: OWNER, model_override: null, brain });
    let brain = 'own:google';
    const today = createPageData({ s: { db: {} }, computers: {} }, { run: async () => runRow(brain) });
    assert.deepStrictEqual(await today.modelChoice('tsk_1'), { subject: PERSON, provider: 'gemini', model: null });
    brain = 'own:link';
    assert.deepStrictEqual(await today.modelChoice('tsk_1'), { subject: PERSON, provider: 'link', model: null });
    brain = 'own:node';
    assert.deepStrictEqual(await today.modelChoice('tsk_1'), { subject: PERSON, provider: 'link', model: null });

    // Fake AI using the real provider contract: saved Google must arrive as gemini, not be rejected or switched.
    const calls = [];
    const models = createModels({ config, fetchImpl: fakeAi(calls), log: { log() {}, warn() {}, error() {} } });
    const choice = await prefs.choiceFor(storeRow('own:google'), OWNER);
    const answer = await models.withChoice(choice, () => models.chat({ tier: 'smart', messages: [{ role: 'user', content: 'hello' }] }));
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].headers['x-openvibe-credential'], 'gemini:' + PERSON);
    assert.strictEqual(calls[0].body.prefer.provider, 'gemini');
    assert.deepStrictEqual([answer.provider, answer.text, answer.cost_usd], ['openvibe-ai', 'from gemini key', 0.001]);

    // A missing or denied explicit Google key explains what to fix and never falls back to the operator key.
    for (const [status, code] of [[404, 'actor.model.no_own_key'], [403, 'actor.model.not_allowed']]) {
        const asked = [];
        const refused = createModels({ config, fetchImpl: fakeAi(asked, status), log: { log() {}, warn() {}, error() {} } });
        await assert.rejects(
            () => refused.withChoice(choice, () => refused.chat({ tier: 'smart', messages: [{ role: 'user', content: 'hello' }] })),
            (err) => { assert.strictEqual(err.code, code); assert.strictEqual(asked.length, 1); assert.strictEqual(asked[0].headers['x-openvibe-credential'], 'gemini:' + PERSON); return true; },
        );
    }
    // The API and the task engine: both Link labels are accepted at every entry point, and the selected route
    // is resolved before classification. An explicit key or Link run never reaches the Auto classifier or meter;
    // a missing/denied key fails with its own explanation and costs nothing; Auto still classifies as before.
    const SAME = { 'sec-fetch-site': 'same-origin' };
    const ai = { calls: [], deny: null, cost: 0.001 };
    const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const aiServer = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            let body = {};
            try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
            const path = new URL(req.url, 'http://x').pathname;
            ai.calls.push({ path, headers: req.headers, body });
            if (path === '/v1/models') return json(res, 200, { data: [] });
            if (path === '/api/v1/decisions') {
                return json(res, 200, { answers: { class: { type: 'choice', choice: 'answer', probabilities: { answer: 0.9 } } }, calibrated: false,
                    receipt: { cost_usd: 0.0002, provider: 'fixture', model: 'fixture-decisions' } });
            }
            if (path === '/v1/chat/completions') {
                if (ai.deny) return json(res, ai.deny.status, { error: { code: ai.deny.code, message: ai.deny.message } });
                return json(res, 200, { choices: [{ message: { role: 'assistant', content: 'fixture answer' }, finish_reason: 'stop' }], model: 'fixture-model',
                    usage: { prompt_tokens: 10, completion_tokens: 5 }, x_openvibe: { cost_usd: ai.cost, resolved_model: 'fixture-model' } });
            }
            if (path === '/api/v1/runs') {
                if (ai.deny) return json(res, ai.deny.status, { error: { code: ai.deny.code, message: ai.deny.message } });
                return json(res, 201, { run: { id: 'run_' + ai.calls.length, status: 'succeeded',
                    output: { choices: [{ message: { role: 'assistant', content: 'fixture answer' }, finish_reason: 'stop' }], model: 'fixture-model' },
                    usage: { tokens_in: 10, tokens_out: 5, cost_usd: ai.cost }, provenance: { model: 'fixture-model' } } });
            }
            return json(res, 404, { error: { code: 'not_found', message: 'no route' } });
        });
    });
    await new Promise((resolve) => aiServer.listen(0, '127.0.0.1', resolve));
    const aiUrl = `http://127.0.0.1:${aiServer.address().port}`;
    const choices = [];
    const loopState = { choices };
    let t = null;
    const loop = {
        close: async () => {},
        run: async ({ task, meter }) => {
            const active = t.ctx.models.currentChoice();
            choices.push(active);
            const r = await t.ctx.models.chat({ tier: 'smart', messages: [{ role: 'user', content: task }] });
            await meter(Number(r.cost_usd) || 0);
            return { text: 'fixture answer', sources: [], evidence: [], model: r.model || 'fixture-model',
                state: { brain: { understanding: { known: true, kind: 'answer', risk: 'low', facts: { lookup: [], derive: [] } }, tiers: [], tools: [] } } };
        },
    };
    try {
        t = await boot({
            env: { OV_AI_URL: aiUrl, ACTOR_AI_ROUTER: '1', ACTOR_AI_TIMEOUT_MS: '5000', ACTOR_AI_WAIT_MS: '1000',
                ACTOR_A4_MODEL_SWITCH: '1', ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex') },
            loop,
        });
        const apiOf = (user) => (path = '', body, method) => t.get('/api/v1/me/actor' + path, { as: user, json: body, method, headers: SAME });
        const taskOf = (user, task) => t.get('/api/v1/tasks', { as: user, json: { task }, headers: SAME });
        const runDayGoal = async (user, goal) => {
            const api = apiOf(user);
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

        // Both Link labels are accepted by Actor settings, goal settings and an active step, and a bad one stays 422.
        const labels = t.network.addUser('brain-labels');
        const lbl = apiOf(labels);
        for (const brain of ['own:link', 'own:node']) {
            const r = await lbl('', { brain }, 'PATCH');
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json().brain, brain);
        }
        assert.strictEqual((await lbl('', { brain: 'own:nope' }, 'PATCH')).status, 422);
        const goal = await lbl('/goals', { text: 'Say hello to the fixture.', lane: 'brief_me', brain_override: 'own:node' });
        assert.strictEqual(goal.status, 201, goal.text);
        assert.strictEqual(goal.json().brain_override, 'own:node');
        assert.strictEqual((await lbl('/goals/' + goal.json().id, { brain_override: 'own:link' }, 'PATCH')).status, 200);
        assert.strictEqual((await lbl('/goals/' + goal.json().id, { brain_override: 'own:nope' }, 'PATCH')).status, 422);
        // Reserve a queued run without running it, then switch its next-step model through both Link labels.
        const submit = t.ctx.engine.submit;
        t.ctx.engine.submit = () => {};
        try {
            assert.strictEqual((await lbl('/resume', {})).status, 200);
            const [id] = await t.ctx.day.tick();
            assert.ok(id, 'a queued day run');
            for (const [model, expected] of [['own:node', 'own:link'], ['own:link', 'own:link']]) {
                const r = await lbl('/runs/' + id + '/model', { model }, 'POST');
                assert.strictEqual(r.status, 200, r.text);
                assert.strictEqual(r.json().model, expected);
            }
            assert.strictEqual((await lbl('/runs/' + id + '/model', { model: 'own:nope' }, 'POST')).status, 422);
            assert.strictEqual((await lbl('/pause', {})).status, 200);
        } finally { t.ctx.engine.submit = submit; }

        // Missing and denied explicit keys fail under their own canonical provider before any Auto classifier or meter.
        for (const [name, deny, code, phrase] of [
            ['brain-missing', { status: 404, code: 'credential.not_found', message: 'no gemini credential stored' }, 'actor.model.no_own_key', /Add your gemini key/],
            ['brain-denied', { status: 403, code: 'ai.credential_not_allowed', message: 'allow Actor to use your key at ai.openvibe.services/settings' }, 'actor.model.not_allowed', /Allow Actor to use your key/],
        ]) {
            const user = t.network.addUser(name);
            const api = apiOf(user);
            const saved = await api('/goals', { text: 'Say hello to the fixture.', lane: 'brief_me', brain_override: 'own:google' });
            assert.strictEqual(saved.status, 201, saved.text);
            ai.calls.length = 0; ai.deny = deny; choices.length = 0;
            t.providers.reset();
            const row = await runDayGoal(user);
            assert.strictEqual(row.state, 'failed');
            assert.strictEqual(row.error_code, code, row.error_detail);
            assert.match(row.error_detail, phrase);
            assert.strictEqual(Number(row.cost_usd || 0), 0, 'no classifier charge when the chosen key is missing or denied');
            assert.strictEqual(ai.calls.length, 1, 'only the chosen route is attempted, never the Auto classifier');
            assert.strictEqual(ai.calls[0].path, '/v1/chat/completions');
            assert.strictEqual(ai.calls[0].headers['x-openvibe-credential'], 'gemini:' + user.subject);
            assert.ok(!ai.calls.some((c) => c.path === '/api/v1/decisions'), 'no Decisions Auto classifier');
            assert.strictEqual(t.providers.requests.length, 0, 'no operator/Auto provider call');
            assert.strictEqual(choices[0].provider, 'gemini', 'the loop resolved the saved Google choice to gemini');
            await api('/pause', {});
        }

        // A goal's own:node Link label works end to end: every model call goes to Link (their computer), with zero cost.
        const linkUser = t.network.addUser('brain-link');
        const linkApi = apiOf(linkUser);
        const linkGoal = await linkApi('/goals', { text: 'Say hello to the fixture.', lane: 'brief_me', brain_override: 'own:node' });
        assert.strictEqual(linkGoal.status, 201, linkGoal.text);
        ai.calls.length = 0; ai.deny = null; ai.cost = 0; choices.length = 0;
        t.providers.reset();
        const linkRow = await runDayGoal(linkUser);
        assert.strictEqual(linkRow.state, 'succeeded', linkRow.error_detail);
        assert.ok(ai.calls.length >= 1);
        assert.ok(ai.calls.every((c) => c.path === '/v1/chat/completions'), 'no Auto classifier or Decisions call');
        assert.ok(ai.calls.every((c) => c.headers['x-openvibe-credential'] === 'link:' + linkUser.subject), 'every call goes to their computer');
        assert.strictEqual(t.providers.requests.length, 0);
        assert.strictEqual(Number(linkRow.cost_usd || 0), 0, 'Link is their computer, not free-AI spend');
        assert.strictEqual(choices[0].provider, 'link');
        await linkApi('/pause', {});

        // Auto controls: with no explicit choice, the Auto classifier still runs and its cost is metered on the task.
        const autoUser = t.network.addUser('brain-auto');
        ai.calls.length = 0; ai.deny = null; ai.cost = 0.001; choices.length = 0;
        t.providers.reset();
        const made = await taskOf(autoUser, 'Say hello to the fixture.');
        assert.strictEqual(made.status, 201, made.text);
        const autoRow = await t.waitFor(made.json().id);
        assert.strictEqual(autoRow.state, 'succeeded', autoRow.error_detail);
        assert.ok(ai.calls.some((c) => c.path === '/api/v1/decisions' && JSON.stringify(c.body).includes('Say hello to the fixture.')), 'Auto still classifies the task');
        assert.ok(ai.calls.some((c) => c.path === '/api/v1/runs' && c.body.on_behalf_of && c.body.on_behalf_of.id === autoUser.subject), 'the Auto loop runs on the person route');
        assert.ok(Number(autoRow.cost_usd || 0) >= 0.0012, 'classifier and run costs are metered: ' + autoRow.cost_usd);
        assert.ok(choices[0] && !choices[0].provider && choices[0].subject === autoUser.subject, 'Auto resolves to the person route, not a pinned provider');
    } finally {
        if (t) await t.close();
        await new Promise((resolve) => aiServer.close(resolve));
    }
    console.log('model brain provider: Google/Link choices keep their visible labels and dispatch canonical gemini/link; unavailable/denied choices explain and never fall back; explicit routes avoid the Auto classifier and meter');
})().catch((e) => { process.stderr.write((e && (e.stack || e.message)) ? (e.stack || e.message) : String(e)); process.stderr.write('\n'); process.exit(1); });
