'use strict';
// When the free allowance is spent, the person's own key answers (the owner, 11-17: "make it so users can configure their
// own API keys … all the different methods work interconnected"). Over a stand-in Exchange and OpenVibe.AI: Auto's call
// through Exchange answers 402 ai.allowance_spent; Actor asks AI which of the person's keys it may use and calls once on
// the first provider key (never the computer when a key is there), as that person; with no key allowed, the 402 stands;
// any other failure is never retried on the person's key.
//   node test/own-key-fallback.test.js
const assert = require('assert');
const { load } = require('../server/config');
const { createModels } = require('../server/runtime/models');

const subject = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const env = { NODE_ENV: 'production', OV_NETWORK_INTERNAL_URL: 'https://network.test', OV_OAUTH_CLIENT_SECRET: 'fixture-secret' };
const SPENT = { error: { code: 'ai.allowance_spent', message: `The free AI allowance for ${subject} is spent, and the calling service has no budget to cover this run. Add a key for the person, or wait for the allowance to reset.` } };
const OK = { model: 'anthropic/claude', choices: [{ message: { role: 'assistant', content: 'on your key' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3 } };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function stand({ keys, exchange = () => json(402, SPENT), config = {} }) {
    const calls = [];
    const fetchImpl = async (url, opts = {}) => {
        const u = String(url);
        if (u.endsWith('/oauth/token')) return json(200, { access_token: 'fixture-token', expires_in: 300 });
        calls.push({ url: u, headers: opts.headers || {}, body: opts.body ? JSON.parse(opts.body) : null });
        if (u.includes('/api/v1/allowed-keys/')) return keys ? json(200, { subject, providers: keys }) : json(404, { error: { code: 'credential.not_found' } });
        if (opts.headers && opts.headers['x-openvibe-credential']) return json(200, OK);
        return exchange();
    };
    return { calls, models: createModels({ config: load({ ...env, ...config }), fetchImpl, log: { warn() {} } }) };
}

(async () => {
    {
        const { calls, models } = stand({ keys: ['link', 'anthropic'] });
        const r = await models.chat({ tier: 'smart', subject, messages: [{ role: 'user', content: 'hi' }] });
        assert.strictEqual(r.text, 'on your key');
        assert.strictEqual(r.own_key, 'anthropic', 'a provider key before their computer');
        const own = calls.find((c) => c.headers['x-openvibe-credential']);
        assert.strictEqual(own.headers['x-openvibe-credential'], `anthropic:${subject}`, 'as that person, on that key');
        assert.ok(calls.some((c) => c.url.endsWith(`/api/v1/allowed-keys/${subject}`)), 'asks which keys it may use');
    }
    {
        const { models } = stand({ keys: ['link'] });
        const r = await models.chat({ tier: 'smart', subject, messages: [{ role: 'user', content: 'hi' }] });
        assert.strictEqual(r.own_key, 'link', 'their computer when it is all they allowed');
    }
    {
        const { calls, models } = stand({ keys: null });
        await assert.rejects(models.chat({ tier: 'smart', subject, messages: [{ role: 'user', content: 'hi' }] }), (e) => e.status === 402 && /free AI allowance/.test(e.message), 'no key allowed: the 402 stands');
        assert.ok(!calls.some((c) => c.headers['x-openvibe-credential']));
    }
    {
        const { calls, models } = stand({ keys: ['anthropic'], exchange: () => json(500, { error: { message: 'upstream broke' } }) });
        await assert.rejects(models.chat({ tier: 'smart', subject, messages: [{ role: 'user', content: 'hi' }] }));
        assert.ok(!calls.some((c) => c.url.includes('/allowed-keys/')), 'another failure never reaches for the person\'s key');
    }
    // A private tier, a route pinned by the person or the operator, and a target are not Auto.
    for (const [tier, choice, config, expected] of [
        ['private', null, {}, 'openvibe/private'],
        ['smart', { model: 'openvibe/private' }, {}, 'openvibe/private'],
        ['smart', { model: 'example/brain@v1' }, {}, 'example/brain@v1'],
        ['smart', null, { ACTOR_AI_MODEL_SMART: 'example/brain@v1' }, 'example/brain@v1'],
        ['smart', { target: 'example' }, {}, 'openvibe/balanced'],
    ]) {
        const { calls, models } = stand({ keys: ['link', 'anthropic'], config });
        await assert.rejects(models.withChoice(choice, () => models.chat({ tier, subject, messages: [{ role: 'user', content: 'hi' }] })));
        assert.strictEqual(calls.length, 1, expected + ': no key lookup or second attempt');
        assert.strictEqual((calls[0].body.input || calls[0].body).model, expected);
    }
    for (const code of ['ai.run_budget_reached', 'ai.free_unavailable', 'billing.insufficient_funds', 'billing.payer_required', null]) {
        const { calls, models } = stand({ keys: ['anthropic'], exchange: () => json(402, { error: { code, message: code ? SPENT.error.message : 'Payment required' } }) });
        await assert.rejects(models.chat({ subject, messages: [] }), (err) => err.status === 402);
        assert.strictEqual(calls.length, 1, 'a different 402 never uses a key: ' + code);
    }
    {
        const { calls, models } = stand({ keys: ['anthropic'], config: { ACTOR_AI_MODEL_SMART: 'example/operator-pin' },
            exchange: () => json(402, { error: { code: 'ai.allowance_spent', message: 'Try tomorrow.' } }) });
        const r = await models.withChoice({ model: 'openvibe/auto' }, () => models.chat({ subject, messages: [] }));
        assert.strictEqual(calls[0].body.model, 'openvibe/auto', 'the explicit Auto overrides the operator pin');
        assert.strictEqual(r.own_key, 'anthropic', 'that same Auto may fall back on the structured code alone');
        assert.strictEqual(calls.filter((c) => c.headers['x-openvibe-credential']).length, 1);
    }
    {
        const { calls, models } = stand({ keys: ['anthropic'] });
        const privateCall = () => models.chat({ tier: 'private', subject, messages: [] });
        await assert.rejects(models.withChoice({ provider: 'anthropic', subject }, privateCall), /private mode/);
        assert.strictEqual(calls.length, 0, 'an ambient key cannot replace a private route');
    }
    for (const code of ['ai.allowance_spent', 'ai.run_budget_reached']) {
        const exchange = () => new Response('data: ' + JSON.stringify({ error: { code, message: 'No capacity' } }) + '\n\n', { headers: { 'content-type': 'text/event-stream' } });
        const { calls, models } = stand({ keys: ['anthropic'], exchange });
        const reply = models.chat({ subject, messages: [], onDelta() {} });
        if (code === 'ai.allowance_spent') assert.strictEqual((await reply).own_key, 'anthropic');
        else {
            await assert.rejects(reply, /No capacity/);
            assert.strictEqual(calls.length, 1, 'streamed budget refusals never switch routes');
        }
    }
    // Item 98 review: the own-key fallback is a route of its own. It is priced and admitted before it is sent, never on
    // the strength of the refused primary; a paid key the budget cannot pay is not tried after the 402.
    {
        const { calls, models } = stand({ keys: ['anthropic'] });
        const routes = [];
        const admit = (route) => { routes.push(route); return route.provider === 'openvibe-ai'; };
        await assert.rejects(models.withAdmission(admit, () => models.chat({ tier: 'smart', subject, messages: [] })),
            (e) => e.code === 'actor.budget.exceeded', 'a paid key the budget cannot pay is refused');
        assert.deepStrictEqual(routes.map((r) => r.provider), ['openvibe-ai', 'anthropic'], 'the primary, then the fallback, each priced on its own');
        assert.ok(!calls.some((c) => c.headers['x-openvibe-credential']), 'the paid key was never sent');
    }
    {
        const { models } = stand({ keys: ['link'] });
        const r = await models.withAdmission((route) => route.provider === 'openvibe-ai' || route.free === true, () => models.chat({ tier: 'smart', subject, messages: [] }));
        assert.strictEqual(r.own_key, 'link', 'the person\'s computer is known to be free and is admitted');
    }
    {
        const { calls, models } = stand({ keys: ['anthropic'] });
        await assert.rejects(models.withAdmission(() => false, () => models.chat({ tier: 'smart', subject, messages: [] })), (e) => e.code === 'actor.budget.exceeded');
        assert.strictEqual(calls.length, 0, 'a refused primary sends nothing and asks for no key');
    }
    {
        // Pricing a call reads no remote state: the allowed-keys lookup happens only after a real 402.
        const { calls, models } = stand({ keys: ['anthropic'] });
        const est = await models.estimateCall({ tier: 'smart', choice: { subject } });
        assert.strictEqual(est.provider, 'openvibe-ai');
        assert.strictEqual(calls.length, 0, 'no allowed-keys request just to price a call');
    }
    console.log('own-key-fallback: all passed');
})().catch((err) => { console.error(err); process.exitCode = 1; });
