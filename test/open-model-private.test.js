'use strict';
// "Private" on /agents (11-29): hosted Actor runs no model server of its own, so the open model said "Not running here
// now". With AI's router on, it is AI's private policy (OpenVibe-run capacity only): available, routed as the person.
const assert = require('assert');
const { createAdapters } = require('../server/agents/adapters');
const catalog = require('../server/agents/catalog');
const configLib = require('../server/config');
const { check, done } = require('./helpers/boot');

(async () => {
    const routed = configLib.load({ NODE_ENV: 'test', OV_NETWORK_URL: 'http://network.test', OV_OAUTH_CLIENT_ID: 'actor', OV_OAUTH_CLIENT_SECRET: 'actor-secret', ACTOR_AI_ROUTER: '1' });
    const bare = configLib.load({ NODE_ENV: 'test', OV_NETWORK_URL: 'http://network.test', ACTOR_AI_ROUTER: '0' });
    const openModel = catalog.byId ? catalog.byId('open-model') : catalog.AGENTS.find((a) => a.id === 'open-model');
    const ctx = (requester) => ({ task: 'What is the capital of France?', requester, signal: new AbortController().signal, meter: async (usd) => { ctx.spent += usd; } });
    ctx.spent = 0;

    await check('with the router on and no server here, the open model is available, on AI\'s private policy', async () => {
        assert.deepStrictEqual(catalog.availability(openModel, routed), { available: true });
        assert.strictEqual(catalog.modelOf(openModel, routed), 'openvibe/private');
        assert.strictEqual(routed.ai.models.private, 'openvibe/private');
    });

    await check('without the router or a server it stays off, and says why', async () => {
        const av = catalog.availability(openModel, bare);
        assert.strictEqual(av.available, false);
        assert.match(av.reason, /no open model/);
    });

    await check('a run asks the private tier as the person, meters it and answers', async () => {
        const asked = [];
        const models = { chat: async (a) => { asked.push(a); return { text: '  **Paris.**  ', model: 'local/qwen2.5-1.5b-instruct', cost_usd: 0.0001 }; } };
        const adapters = createAdapters({ config: routed, rates: catalog.RATES, tools: { definitions: async () => [] }, models });
        const out = await adapters.run['open-model'](ctx('user:usr_01M7ABCDEFGHJKMNPQRSTVWXYZ0'));
        assert.strictEqual(out.text, '**Paris.**');
        assert.strictEqual(out.model, 'local/qwen2.5-1.5b-instruct');
        assert.strictEqual(asked.length, 1);
        assert.strictEqual(asked[0].tier, 'private');
        assert.strictEqual(asked[0].subject, 'usr_01M7ABCDEFGHJKMNPQRSTVWXYZ0', 'the person rides along');
        assert.strictEqual(asked[0].messages[1].content, 'What is the capital of France?');
        assert.ok(ctx.spent > 0, 'metered');
        // From chat (no requester) the call is Actor's own.
        await adapters.run['open-model'](ctx(null));
        assert.strictEqual(asked[1].subject, null);
    });

    await check('without the router, no models are asked: the run is refused as before', async () => {
        const models = { chat: async () => { throw new Error('must not be called'); } };
        const adapters = createAdapters({ config: bare, rates: catalog.RATES, tools: { definitions: async () => [] }, models });
        await assert.rejects(() => adapters.run['open-model'](ctx(null)), (err) => err.code === 'actor.agent.unavailable');
    });

    done();
})();
