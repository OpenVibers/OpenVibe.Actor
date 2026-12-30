'use strict';
/**
 * Actor #859 (item 98): a tier the person fixed stays fixed across a checkpoint restart, and a capped task on
 * hosted Actor's model layer (OpenVibe.AI's router, ACTOR_AI_ROUTER) still runs. The loop runs on the real model
 * layer with the router on, over a stand-in OpenVibe.AI that prices each run at PRICE; every task has a budget.
 *  - A fresh capped run and a resumed fixed-tier run are both sent through the router and answer (none is refused
 *    up front for want of a price this server cannot know).
 *  - The resumed run keeps its fixed tier: its calls go to that tier's router name, and its state is still fixed.
 *  - A fixed tier that is not available here after the restart fails as actor.model.unavailable; nothing is sent
 *    on another tier.
 *  - A fixed tier is never escalated: a failed check gets no tier rung.
 */
const assert = require('assert');
const { createLoop } = require('../server/runtime/loop');
const { createModels } = require('../server/runtime/models');
const { RATES } = require('../server/agents/catalog');
const configLib = require('../server/config');

const AI_URL = 'https://ai.test';
const PRICE = 0.0004;
const quiet = { log() {}, info() {}, warn() {}, error() {} };
const PLAN = { kind: 'answer', risk: 'low', facts: { given: [], lookup: ['the facts', 'their sources'], derive: [] }, assumptions: [], steps: [{ goal: 'Find the facts' }, { goal: 'Answer the person' }] };

let failed = 0;
const ok = async (name, fn) => {
    try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failed += 1; console.log(`  ✗ ${name}\n      ${(e.stack || String(e)).split('\n').slice(0, 7).join('\n      ')}`); }
};

/** The real model layer with the router on; `sent` lists each run AI got (its model name and whether it is a loop turn). */
function hosted({ unavailable = [] } = {}) {
    const config = configLib.load({
        NODE_ENV: 'test', ACTOR_AI_ROUTER: '1', ACTOR_EXCHANGE_ROUTER: '0', OV_AI_URL: AI_URL,
        OV_OAUTH_CLIENT_SECRET: 'stand-in-client-secret-for-tests', ACTOR_LOOP_SELF_REFLECTIONS: '0',
    });
    const sent = [];
    const reply = (status, obj) => ({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: async () => obj, text: async () => JSON.stringify(obj) });
    const fetchImpl = async (url, opts = {}) => {
        const u = String(url);
        if (u.endsWith('/oauth/token')) return reply(200, { access_token: 'tok_router', token_type: 'Bearer', expires_in: 300, scope: 'ai.run.create' });
        if (!u.startsWith(`${AI_URL}/`) || !u.includes('/api/v1/runs')) return reply(404, {});
        const input = (JSON.parse(String(opts.body || '{}')).input) || {};
        // The understand and plan passes run on the fast tier's name; every other call is a loop turn (a resumed run's
        // restored messages carry no system prompt of their own, so the tier is what tells them apart).
        const loop = input.model !== config.ai.models.fast;
        sent.push({ model: input.model || null, loop });
        const content = loop ? 'The facts, answered.' : JSON.stringify(PLAN);
        return reply(201, { run: { id: `run_${sent.length}`, status: 'succeeded', output: { choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], model: input.model }, usage: { tokens_in: 1000, tokens_out: 100, cost_usd: PRICE }, provenance: { model: input.model } } });
    };
    const real = createModels({ config, rates: RATES, fetchImpl, log: quiet });
    const models = Object.create(real);
    models.resolve = (tier, ...rest) => (unavailable.includes(tier) ? { ...real.resolve(tier, ...rest), available: false, reason: 'no model for this tier here' } : real.resolve(tier, ...rest));
    const registry = { definitions: () => [], run: async () => ({ text: '{}' }) };
    const loop = createLoop({ config, models, registry, log: quiet });
    return { config, models, loop, sent };
}

/** A capped task's run arguments: a fixed $1 budget, metered per call. */
function capped(extra = {}) {
    let spent = 0;
    const meters = [];
    return {
        meters,
        args: {
            task: 'Find the facts and answer', requester: 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT', taskId: 'tsk_01JAB2C3D4E5F6G7H8J9K0MNPQ',
            mode: 'balanced', emit: async () => {}, meter: async (c) => { meters.push(c); spent += Number(c) || 0; }, budgetLeft: () => 1 - spent, ...extra,
        },
    };
}

const savedAt = (tier, fixedTier) => ({
    v: 1, task: 'Find the facts and answer', tier, baseTier: tier, fixedTier,
    messages: [{ role: 'user', content: 'Find the facts and answer' }],
    plan: { assumptions: [], steps: [{ goal: 'Find the facts', state: 'active' }] },
});

(async () => {
    await ok('a fresh capped task on the router is sent and answers', async () => {
        const h = hosted();
        const { args, meters } = capped();
        const out = await h.loop.run(args);
        assert.strictEqual(out.text, 'The facts, answered.');
        assert.ok(h.sent.some((c) => c.loop), 'the loop turn went to OpenVibe.AI');
        assert.ok(meters.some((c) => c > 0), 'the calls were metered against the budget');
        await h.loop.close(out.state);
    });

    await ok('a resumed fixed-tier task keeps its tier on the router and answers', async () => {
        const h = hosted();
        const { args } = capped({ resume: { state: savedAt('best', true), step: 1 } });
        const out = await h.loop.run(args);
        assert.strictEqual(out.text, 'The facts, answered.');
        assert.strictEqual(out.state.fixedTier, true, 'still fixed after the restart');
        assert.strictEqual(out.state.tier, 'best');
        const turns = h.sent.filter((c) => c.loop);
        assert.ok(turns.length > 0, 'the resumed turn was sent');
        assert.ok(turns.every((c) => c.model === h.config.ai.models.best), `every loop turn ran at the fixed tier (${JSON.stringify(turns)})`);
        await h.loop.close(out.state);
    });

    await ok('a fixed tier no longer available after a restart fails as unavailable, nothing sent elsewhere', async () => {
        const h = hosted({ unavailable: ['best'] });
        const { args, meters } = capped({ resume: { state: savedAt('best', true), step: 1 } });
        await assert.rejects(h.loop.run(args), (e) => e.code === 'actor.model.unavailable' && /best/.test(e.message));
        assert.deepStrictEqual(h.sent, [], 'nothing ran on another tier in its place');
        assert.strictEqual(meters.filter((c) => c > 0).length, 0, 'nothing was metered');
        // A tier that was not fixed still falls back to one that is available, as before.
        const free = hosted({ unavailable: ['best'] });
        const run = capped({ resume: { state: savedAt('best', false), step: 1 } });
        const out = await free.loop.run(run.args);
        assert.strictEqual(out.text, 'The facts, answered.');
        assert.notStrictEqual(out.state.tier, 'best');
        await free.loop.close(out.state);
    });

    await ok('a fixed tier is not escalated after a failed check', async () => {
        const h = hosted();
        const { args } = capped({ mode: 'best', resume: { state: savedAt('smart', true), step: 1 } });
        const out = await h.loop.run(args);
        const before = h.sent.length;
        const esc = await h.loop.escalate(out, ['an unsupported claim']);
        assert.strictEqual(esc, null, 'no rung up from a tier the person fixed');
        assert.strictEqual(out.state.tier, 'smart');
        assert.strictEqual(h.sent.length, before, 'nothing more was sent');
        await h.loop.close(out.state);
    });

    console.log(failed ? `\n${failed} failed` : '\nall passed');
    process.exit(failed ? 1 : 0);
})();
