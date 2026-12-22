'use strict';
// AW-01 (actor Brains): an explicit saved Google choice keeps its friendly visible name while
// every dispatch path hands OpenVibe.AI its canonical credential provider (`gemini`), and Link's
// `own:node` alias reaches AI as `link`. An unavailable/denied explicit key is explained, never
// quietly swapped for another provider or funding source.
const assert = require('assert');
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
    console.log('model brain provider: Google/Link choices keep their visible labels and dispatch canonical gemini/link; unavailable/denied choices explain and never fall back');
})().catch((e) => { console.error(e); process.exit(1); });
