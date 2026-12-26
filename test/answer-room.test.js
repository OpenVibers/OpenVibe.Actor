'use strict';
/**
 * Room for the answer after the reasoning (plan 258): a call Actor makes straight to a provider whose reasoning spent its
 * whole allowance (finish "length", no text, no tool call) may be made once more with ANSWER_ROOM more tokens, only when
 * the caller admits it against what its budget has left, and the person pays for both calls exactly. A call OpenVibe.AI
 * serves is never made again here (AI's provider already does that: one owner of the retry). No retry when the room does
 * not fit under the ceiling or the call stopped below the allowance it was sent; a blank or refused retry is no answer;
 * a retry that fails still names the first call's cost.
 */
const assert = require('assert');
const { createModels, reasoningAteAnswer, usableAnswer, ANSWER_ROOM, MAX_ALLOWANCE } = require('../server/runtime/models');
const configLib = require('../server/config');
const { RATES } = require('../server/agents/catalog');
const { priceUsage } = require('../server/agents/providers');

const results = [];
const ok = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { results.push(e); console.log(`  ✗ ${name}\n      ${(e.stack || String(e)).split('\n').slice(0, 6).join('\n      ')}`); } };

/**
 * A provider that answers each chat call with the next of `replies` (the last one repeats). A reply may be a function
 * (body, opts) → a reply, or { status } for an HTTP failure.
 */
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
        let r = replies[Math.min(calls.length - 1, replies.length - 1)];
        if (typeof r === 'function') r = await r(body, opts);
        if (r.status) return { ok: false, status: r.status, headers: { get: () => null }, text: async () => JSON.stringify({ error: { message: 'upstream broke' } }), json: async () => ({ error: { message: 'upstream broke' } }) };
        const message = { role: 'assistant', content: r.refusal ? null : r.text, ...(r.refusal ? { refusal: r.refusal } : {}), ...(r.tools ? { tool_calls: r.tools } : {}) };
        const json = { model: body.model, choices: [{ message, finish_reason: r.finish }], ...(r.out == null ? {} : { usage: { prompt_tokens: 1000, completion_tokens: r.out, prompt_cache_hit_tokens: 0 } }) };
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
// gpt-5.1 is a reasoning model: a maxTokens of 5000 is sent as 6024 (1024 to think in), and all of it was used.
const ATE = { text: '', finish: 'length', out: 6024 };
const msg = [{ role: 'user', content: 'Explain the tides.' }];
const yes = () => true;

async function modelsWith(replies) {
    const p = provider(replies);
    const models = createModels({ config: configLib.load(env), rates: RATES, fetchImpl: p.fetchImpl, log: quiet });
    await models.warm();
    return { models, calls: p.calls };
}

(async () => {
    await ok('reasoning that ate the allowance gets one more call with room for the answer, admitted once and both paid', async () => {
        const { models, calls } = await modelsWith([ATE, { text: 'The Moon pulls the sea.', finish: 'stop', out: 900 }]);
        const admitted = [];
        const r = await models.chat({ tier: 'smart', messages: msg, maxTokens: 5000, admit: (a) => { admitted.push(a); return true; } });
        assert.strictEqual(calls.length, 2);
        assert.strictEqual(calls[0].max_completion_tokens, 5000 + 1024);
        assert.strictEqual(calls[1].max_completion_tokens, 5000 + ANSWER_ROOM + 1024, 'the second call has room for the answer');
        assert.strictEqual(r.text, 'The Moon pulls the sea.');
        assert.deepStrictEqual(r.usage, { input: 2000, cached: 0, output: 6924 });
        const rates = models.resolve('smart').rates;
        const firstCost = priceUsage(rates, { input: 1000, output: 6024 });
        const want = firstCost + priceUsage(rates, { input: 1000, output: 900 });
        assert.ok(want > 0 && Math.abs(r.cost_usd - want) < 1e-12, `both calls priced: ${r.cost_usd} vs ${want}`);
        assert.deepStrictEqual(r.answer_room, { asked: 5000, raised: 5000 + ANSWER_ROOM, admitted: true, answered: true, sent: 5000 + 1024, sent_raised: 5000 + ANSWER_ROOM + 1024 });
        assert.strictEqual(admitted.length, 1, 'admitted once');
        assert.ok(Math.abs(admitted[0].cost_usd - firstCost) < 1e-12, 'the admission is told what the first call cost');
    });

    await ok('budget: no admission, no retry; a caller that admits nothing never pays a second call', async () => {
        for (const admit of [undefined, null, () => false, async () => false, () => 'yes']) {
            const { models, calls } = await modelsWith([ATE, { text: 'never', finish: 'stop', out: 10 }]);
            const r = await models.chat({ tier: 'smart', messages: msg, maxTokens: 5000, ...(admit !== undefined ? { admit } : {}) });
            assert.strictEqual(calls.length, 1, String(admit));
            assert.deepStrictEqual(r.answer_room, { asked: 5000, raised: 5000 + ANSWER_ROOM, admitted: false, answered: false, sent: 5000 + 1024, sent_raised: 5000 + ANSWER_ROOM + 1024 });
            assert.strictEqual(r.text, '');
        }
    });

    await ok('a second empty call is not tried a third time, and says it did not answer', async () => {
        const { models, calls } = await modelsWith([ATE, { ...ATE, out: 5000 + ANSWER_ROOM + 1024 }]);
        const r = await models.chat({ tier: 'smart', messages: msg, maxTokens: 5000, admit: yes });
        assert.strictEqual(calls.length, 2);
        assert.strictEqual(r.answer_room.answered, false);
    });

    await ok('nested-retry: a call OpenVibe.AI serves is never made again here (AI owns that retry), nor handed to the person\'s key', async () => {
        const subject = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
        const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
        const EMPTY = { model: 'openvibe/balanced', choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'length' }], usage: { prompt_tokens: 1000, completion_tokens: 6024 }, x_openvibe: { cost_usd: 0.004 } };
        const SPENT = { error: { code: 'ai.allowance_spent', message: 'The free AI allowance is spent.' } };
        const calls = [];
        const admitted = [];
        let n = 0;
        const fetchImpl = async (url, opts = {}) => {
            const u = String(url);
            if (u.endsWith('/oauth/token')) return json(200, { access_token: 'fixture-token', expires_in: 300 });
            calls.push(u);
            if (u.includes('/api/v1/allowed-keys/')) return json(200, { subject, providers: ['anthropic'] });
            if (opts.headers && opts.headers['x-openvibe-credential']) return json(200, EMPTY);
            // Exchange: the first call is empty at the limit; a second would find the free allowance spent.
            return n++ === 0 ? json(200, EMPTY) : json(402, SPENT);
        };
        const config = configLib.load({ NODE_ENV: 'production', OV_NETWORK_INTERNAL_URL: 'https://network.test', OV_OAUTH_CLIENT_SECRET: 'fixture-secret' });
        const models = createModels({ config, fetchImpl, log: quiet });
        const r = await models.chat({ tier: 'smart', subject, messages: msg, maxTokens: 5000, admit: (a) => { admitted.push(a); return true; } });
        assert.strictEqual(calls.length, 1, `one call to Exchange, none on the person's key: ${calls.join(', ')}`);
        assert.strictEqual(r.cost_usd, 0.004);
        assert.ok(!('answer_room' in r));
        assert.strictEqual(admitted.length, 0);
        // A person's own key through OpenVibe.AI: the same, one call.
        calls.length = 0;
        const own = await models.withChoice({ provider: 'openai', subject, model: null }, () => models.chat({ tier: 'smart', messages: msg, maxTokens: 5000, admit: yes }));
        assert.strictEqual(calls.filter((u) => u.endsWith('/v1/chat/completions')).length, 1, calls.join(', '));
        assert.ok(!('answer_room' in own));
    });

    await ok('cap-and-refusal: no retry when the full room does not fit under the ceiling or the model stopped below the allowance', async () => {
        for (const [maxTokens, reply, why] of [
            [MAX_ALLOWANCE, { ...ATE, out: MAX_ALLOWANCE + 1024 }, 'at the ceiling'],
            [MAX_ALLOWANCE - ANSWER_ROOM + 1, { ...ATE, out: MAX_ALLOWANCE - ANSWER_ROOM + 1 + 1024 }, 'near the ceiling: the raise would be cut short'],
            [5000, { ...ATE, out: 4096 }, 'stopped at the model\'s own ceiling, below the 6024 sent'],
            [5000, { text: '', finish: 'length' }, 'no usage: not known to have stopped at Actor\'s allowance'],
        ]) {
            const { models, calls } = await modelsWith([reply, { text: 'never', finish: 'stop', out: 10 }]);
            const r = await models.chat({ tier: 'smart', messages: msg, maxTokens, admit: yes });
            assert.strictEqual(calls.length, 1, why);
            assert.ok(!('answer_room' in r), why);
        }
        // The largest allowance that still has the whole room under the ceiling is raised.
        const { models, calls } = await modelsWith([{ ...ATE, out: MAX_ALLOWANCE - ANSWER_ROOM + 1024 }, { text: 'Fits.', finish: 'stop', out: 10 }]);
        const r = await models.chat({ tier: 'smart', messages: msg, maxTokens: MAX_ALLOWANCE - ANSWER_ROOM, admit: yes });
        assert.strictEqual(calls.length, 2);
        assert.strictEqual(calls[1].max_completion_tokens, MAX_ALLOWANCE + 1024);
        assert.strictEqual(r.answer_room.answered, true);
    });

    await ok('cap-and-refusal: a blank, refused or filtered retry is no answer, and is still paid', async () => {
        for (const [second, why] of [
            [{ text: '   ', finish: 'stop', out: 3 }, 'blank'],
            [{ text: '', refusal: 'I can\'t help with that.', finish: 'stop', out: 12 }, 'a refusal'],
            [{ text: 'Half a sent', finish: 'content_filter', out: 20 }, 'cut by a content filter'],
        ]) {
            const { models, calls } = await modelsWith([ATE, second]);
            const r = await models.chat({ tier: 'smart', messages: msg, maxTokens: 5000, admit: yes });
            assert.strictEqual(calls.length, 2, why);
            assert.strictEqual(r.answer_room.answered, false, why);
            assert.strictEqual(r.text, '', why);
            assert.strictEqual(r.message.content, '', why);
            const rates = models.resolve('smart').rates;
            const want = priceUsage(rates, { input: 1000, output: 6024 }) + priceUsage(rates, { input: 1000, output: second.out });
            assert.ok(Math.abs(r.cost_usd - want) < 1e-12, `${why}: both calls paid`);
        }
    });

    await ok('a retry that fails (a refusal, a timeout, a cancel) is thrown with the first call\'s cost and usage', async () => {
        const rates = (await modelsWith([ATE])).models.resolve('smart').rates;
        const firstCost = priceUsage(rates, { input: 1000, output: 6024 });
        // An HTTP refusal of the second call.
        {
            const { models, calls } = await modelsWith([ATE, { status: 400 }]);
            const err = await models.chat({ tier: 'smart', messages: msg, maxTokens: 5000, admit: yes }).then(() => null, (e) => e);
            assert.ok(err, 'the failure is thrown');
            assert.strictEqual(calls.length, 2);
            assert.ok(Math.abs(err.cost_usd - firstCost) < 1e-12, `known cost on the error: ${err.cost_usd}`);
            assert.deepStrictEqual(err.usage, { input: 1000, cached: 0, output: 6024 });
            assert.strictEqual(err.answer_room.admitted, true);
        }
        // A cancel while the second call runs.
        {
            const ac = new AbortController();
            const { models } = await modelsWith([ATE, () => { ac.abort(); const e = new Error('aborted'); e.name = 'AbortError'; throw e; }]);
            const err = await models.chat({ tier: 'smart', messages: msg, maxTokens: 5000, signal: ac.signal, admit: yes }).then(() => null, (e) => e);
            assert.ok(err, 'the cancel is thrown');
            assert.ok(Math.abs(err.cost_usd - firstCost) < 1e-12, `known cost on the cancel: ${err.cost_usd}`);
        }
        // An admission that itself fails.
        {
            const { models, calls } = await modelsWith([ATE]);
            const err = await models.chat({ tier: 'smart', messages: msg, maxTokens: 5000, admit: () => { throw new Error('meter down'); } }).then(() => null, (e) => e);
            assert.strictEqual(calls.length, 1);
            assert.ok(Math.abs(err.cost_usd - firstCost) < 1e-12);
        }
    });

    await ok('a cancel before the retry: no second call', async () => {
        const ac = new AbortController();
        const { models, calls } = await modelsWith([ATE]);
        const r = await models.chat({ tier: 'smart', messages: msg, maxTokens: 5000, signal: ac.signal, admit: () => { ac.abort(); return true; } });
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(r.answer_room.admitted, false);
    });

    await ok('an answer with text, a tool call or a normal stop is never made again', async () => {
        for (const reply of [
            { text: 'Half an ans', finish: 'length', out: 6024 },
            { text: '', finish: 'length', out: 6024, tools: [{ id: 'c1', type: 'function', function: { name: 'search_web', arguments: '{}' } }] },
            { text: '', finish: 'stop', out: 10 },
        ]) {
            const { models, calls } = await modelsWith([reply]);
            const r = await models.chat({ tier: 'smart', messages: msg, maxTokens: 5000, admit: yes });
            assert.strictEqual(calls.length, 1, JSON.stringify(reply));
            assert.ok(!('answer_room' in r));
        }
    });

    await ok('the rules themselves', async () => {
        assert.strictEqual(reasoningAteAnswer({ finish: 'length', text: '  ', toolCalls: [] }), true);
        assert.strictEqual(reasoningAteAnswer({ finish: 'length', text: 'x', toolCalls: [] }), false);
        assert.strictEqual(reasoningAteAnswer({ finish: 'stop', text: '', toolCalls: [] }), false);
        assert.strictEqual(reasoningAteAnswer(null), false);
        assert.strictEqual(usableAnswer({ finish: 'stop', text: 'x' }), true);
        assert.strictEqual(usableAnswer({ finish: 'stop', text: '', toolCalls: [{ id: 'c' }] }), true);
        assert.strictEqual(usableAnswer({ finish: 'stop', text: ' ' }), false);
        assert.strictEqual(usableAnswer({ finish: 'stop', text: '', message: { refusal: 'no' } }), false);
        assert.strictEqual(usableAnswer({ finish: 'content_filter', text: 'x' }), false);
    });

    if (results.length) { console.log(`\n${results.length} failed`); process.exit(1); }
    console.log('\nall passed');
})();
