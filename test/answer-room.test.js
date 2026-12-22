'use strict';
/**
 * Room for the answer after the reasoning (plan 258): a call whose reasoning spent its whole allowance (finish "length",
 * no text, no tool call) is made once more with ANSWER_ROOM more tokens, and the person pays for both calls exactly.
 * A cut-off answer that has text, a tool call, a cancel or an allowance at its ceiling is never made again.
 */
const assert = require('assert');
const { createModels, reasoningAteAnswer, ANSWER_ROOM, MAX_ALLOWANCE } = require('../server/runtime/models');
const configLib = require('../server/config');
const { RATES } = require('../server/agents/catalog');
const { priceUsage } = require('../server/agents/providers');

const results = [];
const ok = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { results.push(e); console.log(`  ✗ ${name}\n      ${(e.stack || String(e)).split('\n').slice(0, 6).join('\n      ')}`); } };

/** A provider that answers each chat call with the next of `replies` (the last one repeats). */
function provider(replies) {
    const calls = [];
    const fetchImpl = async (url, opts = {}) => {
        const u = String(url);
        if (u.endsWith('/models')) {
            const ids = u.includes('openai') ? ['gpt-5.1', 'gpt-5-nano'] : ['deepseek-v4-pro'];
            return { ok: true, status: 200, json: async () => ({ data: ids.map((id) => ({ id })) }) };
        }
        const body = JSON.parse(opts.body);
        calls.push(body);
        const r = replies[Math.min(calls.length - 1, replies.length - 1)];
        const message = { role: 'assistant', content: r.text, ...(r.tools ? { tool_calls: r.tools } : {}) };
        const json = { model: body.model, choices: [{ message, finish_reason: r.finish }], usage: { prompt_tokens: 1000, completion_tokens: r.out, prompt_cache_hit_tokens: 0 } };
        return { ok: true, status: 200, text: async () => JSON.stringify(json), json: async () => json };
    };
    return { fetchImpl, calls };
}

const env = {
    NODE_ENV: 'test',
    ACTOR_OPENAI_API_KEY: 'oa', ACTOR_OPENAI_BASE_URL: 'https://openai.test/v1',
    ACTOR_DEEPSEEK_API_KEY: 'ds', ACTOR_DEEPSEEK_BASE_URL: 'https://deepseek.test',
};
const quiet = { log() {}, warn() {} };
const ATE = { text: '', finish: 'length', out: 5024 };
const msg = [{ role: 'user', content: 'Explain the tides.' }];

async function modelsWith(replies) {
    const p = provider(replies);
    const models = createModels({ config: configLib.load(env), rates: RATES, fetchImpl: p.fetchImpl, log: quiet });
    await models.warm();
    return { models, calls: p.calls };
}

(async () => {
    await ok('reasoning that ate the allowance gets one more call with room for the answer, and both are paid', async () => {
        const { models, calls } = await modelsWith([ATE, { text: 'The Moon pulls the sea.', finish: 'stop', out: 900 }]);
        const r = await models.chat({ tier: 'smart', messages: msg, maxTokens: 5000 });
        assert.strictEqual(calls.length, 2);
        assert.strictEqual(calls[0].max_completion_tokens, 5000 + 1024);
        assert.strictEqual(calls[1].max_completion_tokens, 5000 + ANSWER_ROOM + 1024, 'the second call has room for the answer');
        assert.strictEqual(r.text, 'The Moon pulls the sea.');
        assert.deepStrictEqual(r.usage, { input: 2000, cached: 0, output: 5924 });
        const rates = models.resolve('smart').rates;
        const want = priceUsage(rates, { input: 1000, output: 5024 }) + priceUsage(rates, { input: 1000, output: 900 });
        assert.ok(want > 0 && Math.abs(r.cost_usd - want) < 1e-12, `both calls priced: ${r.cost_usd} vs ${want}`);
        assert.deepStrictEqual(r.answer_room, { asked: 5000, raised: 5000 + ANSWER_ROOM, answered: true });
    });

    await ok('a second empty call is not tried a third time, and says it did not answer', async () => {
        const { models, calls } = await modelsWith([ATE]);
        const r = await models.chat({ tier: 'smart', messages: msg, maxTokens: 5000 });
        assert.strictEqual(calls.length, 2);
        assert.strictEqual(r.answer_room.answered, false);
    });

    await ok('an answer with text, a tool call, a normal stop or a full allowance is never made again', async () => {
        for (const reply of [
            { text: 'Half an ans', finish: 'length', out: 5000 },
            { text: '', finish: 'length', out: 5000, tools: [{ id: 'c1', type: 'function', function: { name: 'search_web', arguments: '{}' } }] },
            { text: '', finish: 'stop', out: 10 },
        ]) {
            const { models, calls } = await modelsWith([reply]);
            const r = await models.chat({ tier: 'smart', messages: msg, maxTokens: 5000 });
            assert.strictEqual(calls.length, 1, JSON.stringify(reply));
            assert.ok(!('answer_room' in r));
        }
        const { models, calls } = await modelsWith([ATE]);
        await models.chat({ tier: 'smart', messages: msg, maxTokens: MAX_ALLOWANCE });
        assert.strictEqual(calls.length, 1, 'no more room to give');
    });

    await ok('a cancelled call is not made again', async () => {
        const { models, calls } = await modelsWith([ATE]);
        const ac = new AbortController();
        const p = models.chat({ tier: 'smart', messages: msg, maxTokens: 5000, signal: ac.signal });
        ac.abort();
        await p.catch(() => null);
        assert.ok(calls.length <= 1);
    });

    await ok('the rule itself: only a stop at the allowance with nothing said', async () => {
        assert.strictEqual(reasoningAteAnswer({ finish: 'length', text: '  ', toolCalls: [] }), true);
        assert.strictEqual(reasoningAteAnswer({ finish: 'length', text: 'x', toolCalls: [] }), false);
        assert.strictEqual(reasoningAteAnswer({ finish: 'stop', text: '', toolCalls: [] }), false);
        assert.strictEqual(reasoningAteAnswer(null), false);
    });

    if (results.length) { console.log(`\n${results.length} failed`); process.exit(1); }
    console.log('\nall passed');
})();
