'use strict';
/**
 * A long run keeps its first model on the receipt (plan 249). A turn's receipt holds at most 500 calls; past that the
 * oldest call is folded into a running total for its model (runtime/receipt-calls.js) instead of being dropped, so the
 * model the run started on, and what every call took, stay on the receipt. Before, the 501st call dropped the first.
 *   node test/receipt-fold.test.js
 */
const assert = require('assert');
const configLib = require('../server/config');
const { createModels } = require('../server/runtime/models');
const { RATES } = require('../server/agents/catalog');
const { receiptOf } = require('../server/tasks/engine');
const { noteCall, callCount } = require('../server/runtime/receipt-calls');

const results = [];
const ok = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { results.push(e); console.log(`  ✗ ${name}\n      ${(e.stack || String(e)).split('\n').slice(0, 7).join('\n      ')}`); } };
const quiet = { log() {}, warn() {}, error() {} };
const json = (status, obj) => ({ ok: true, status, headers: { get: () => 'application/json' }, json: async () => obj, text: async () => JSON.stringify(obj) });

const env = {
    NODE_ENV: 'test',
    ACTOR_DEEPSEEK_API_KEY: 'ds', ACTOR_DEEPSEEK_BASE_URL: 'https://deepseek.test',
    ACTOR_MODEL_FAST: 'deepseek:deepseek-v4-flash',
    ACTOR_MODEL_SMART: 'deepseek:deepseek-v4-pro',
};

function provider() {
    const fetchImpl = async (url, opts = {}) => {
        if (String(url).endsWith('/models')) return json(200, { data: [{ id: 'deepseek-v4-flash' }, { id: 'deepseek-v4-pro' }] });
        const body = JSON.parse(opts.body);
        return json(200, { model: body.model, choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 3 } });
    };
    return { fetchImpl };
}

(async () => {
    await ok('a run past 500 calls keeps the model it started on, and counts every call', async () => {
        let t = 1000;
        const models = createModels({ config: configLib.load(env), rates: RATES, fetchImpl: provider().fetchImpl, log: quiet, now: () => (t += 10) });
        await models.warm();
        const receipt = [];
        await models.withMetering({ taskId: 'tsk_long', task: 'actor.task', startedAt: 0, seq: 0, receipt }, async () => {
            for (let i = 0; i < 3; i++) await models.chat({ tier: 'fast', messages: [{ role: 'user', content: 'x' }] });
            for (let i = 0; i < 600; i++) await models.chat({ tier: 'smart', messages: [{ role: 'user', content: 'x' }] });
        });
        assert.strictEqual(receipt.length, 500, 'the list stays bounded');
        assert.strictEqual(callCount(receipt), 603, 'it stands for every call');
        const first = receipt[0];
        assert.deepStrictEqual([first.model, first.folded, first.calls, first.tokens], ['deepseek-v4-flash', true, 3, 30], 'the first model stays, folded');
        assert.deepStrictEqual([receipt[1].model, receipt[1].folded, receipt[1].calls], ['deepseek-v4-pro', true, 102]);
        assert.ok(receipt.slice(2).every((c) => !c.folded && c.model === 'deepseek-v4-pro'), 'the newest calls stay one by one');
        const r = receiptOf(receipt);
        assert.strictEqual(r.cost.tokens, 603 * 10, 'the totals count the folded calls');
        assert.strictEqual(r.cost.by.allowance.tokens, 603 * 10);
        assert.deepStrictEqual(r.model, { id: 'deepseek-v4-pro', provider: 'deepseek' }, 'the answer\'s model is still the last call\'s');
    });

    await ok('the written mark moves with each call past the cap (a late call is still written)', async () => {
        const list = [];
        for (let i = 0; i < 500; i++) noteCall(list, { rung: 'allowance', provider: 'deepseek', model: 'a', tokens: 1, usd: 0, ms: 0 });
        const written = callCount(list);
        noteCall(list, { rung: 'allowance', provider: 'deepseek', model: 'a', tokens: 1, usd: 0, ms: 0 });
        assert.strictEqual(list.length, 500);
        assert.notStrictEqual(callCount(list), written, 'the length alone would not have moved');
        assert.strictEqual(receiptOf(list).cost.tokens, 501);
    });

    await ok('many models: the list stays bounded, the first ones keep their names', async () => {
        const list = [];
        for (let i = 0; i < 2000; i++) noteCall(list, { rung: i % 2 ? 'key' : 'allowance', provider: 'openai', model: `m-${i}`, tokens: 1, usd: 0.001, ms: 1 });
        assert.ok(list.length <= 500, String(list.length));
        assert.strictEqual(callCount(list), 2000);
        assert.deepStrictEqual(list.slice(0, 2).map((c) => [c.model, c.calls]), [['m-0', 1], ['m-1', 1]]);
        const rest = list.filter((c) => c.folded && c.model === '');
        assert.deepStrictEqual(rest.map((c) => c.rung).sort(), ['allowance', 'key'], 'models past the named ones fold per rung');
        const r = receiptOf(list);
        assert.deepStrictEqual([r.cost.tokens, r.cost.usd, r.model.id], [2000, 2, 'm-1999']);
    });

    if (results.length) { console.error(`${results.length} failed`); process.exit(1); }
    console.log('receipt-fold: all passed');
})().catch((err) => { console.error(err); process.exit(1); });
