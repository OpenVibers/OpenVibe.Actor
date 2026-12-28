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
// process.stdout, not console: test/helpers/boot captures console once it is loaded.
const ok = async (name, fn) => { try { await fn(); process.stdout.write(`  ✓ ${name}\n`); } catch (e) { results.push(e); process.stdout.write(`  ✗ ${name}\n      ${(e.stack || String(e)).split('\n').slice(0, 7).join('\n      ')}\n`); } };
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

    await ok('the answer\'s model is the last call that named one, also when that call was folded', async () => {
        const call = (rung, provider, model) => ({ rung, provider, model, tokens: 1, usd: 0, ms: 0 });
        const list = [];
        const every = [];
        const note = (c) => { noteCall(list, c); every.push({ ...c }); };
        // A, B, then A again, then 500 calls on the person's computer that name no model.
        for (const m of ['A', 'B', 'A']) note(call('allowance', 'deepseek', m));
        for (let i = 0; i < 500; i++) note(call('machine', 'machine', ''));
        assert.deepStrictEqual(list.slice(0, 2).map((c) => [c.model, c.calls]), [['A', 2], ['B', 1]], 'the first model stays first');
        const r = receiptOf(list);
        assert.deepStrictEqual(r.model, { id: 'A', provider: 'deepseek' }, 'as for a run that kept every call');
        assert.deepStrictEqual(r.model, receiptOf(every).model);
        assert.deepStrictEqual(r.models.map((m) => [m.id, m.calls]), [['A', 2], ['B', 1]]);
        // A failed call names a model but wrote nothing: once folded it never becomes the answer's model.
        const failed = [];
        noteCall(failed, call('allowance', 'deepseek', 'A'));
        noteCall(failed, { ...call('allowance', 'deepseek', 'B'), failed: true });
        for (let i = 0; i < 500; i++) noteCall(failed, call('machine', 'machine', ''));
        assert.deepStrictEqual(receiptOf(failed).model, { id: 'A', provider: 'deepseek' });
        // A kept call that names one is newer than every folded call.
        note(call('key', 'openai', 'C'));
        assert.deepStrictEqual(receiptOf(list).model, { id: 'C', provider: 'openai' });
        assert.deepStrictEqual(receiptOf(list).model, receiptOf(every).model);
    });

    await ok('latest-model-after-folded-name-cap: past 50 folded names the newest named call still names the answer', async () => {
        // 51 distinct models, then 500 calls on the person's computer that name no model. The 51st model folds into the
        // rung's total that names none (past MAX_FOLDED), yet it wrote the newest answer that named a model.
        const call = (model) => ({ rung: 'allowance', provider: 'openai', model, tokens: 1, usd: 0, ms: 0 });
        const list = [];
        const every = [];
        const note = (c) => { noteCall(list, c); every.push({ ...c }); };
        for (let i = 1; i <= 51; i++) note(call(`M${i}`));
        for (let i = 0; i < 500; i++) note({ ...call(''), rung: 'machine', provider: 'machine' });
        assert.strictEqual(list.length, 500, 'the list stays bounded');
        assert.strictEqual(callCount(list), 551, 'it stands for every call');
        assert.strictEqual(list.filter((c) => c.folded && c.model).length, 50, 'at most 50 folded totals name a model');
        const r = receiptOf(list);
        assert.deepStrictEqual(r.model, { id: 'M51', provider: 'openai' }, 'the newest named call wrote the answer');
        assert.deepStrictEqual(r.model, receiptOf(every).model, 'as for a run that kept every call');
        assert.strictEqual(r.cost.tokens, 551, 'the totals still count every call');
        assert.strictEqual(r.models.length, 20, 'the models list stays bounded');
        // With 50 names only, the 50th is the newest; a failed 51st that names a model never becomes the answer's.
        const fifty = [];
        for (let i = 1; i <= 50; i++) noteCall(fifty, call(`M${i}`));
        noteCall(fifty, { ...call('M51'), failed: true });
        for (let i = 0; i < 500; i++) noteCall(fifty, { ...call(''), rung: 'machine', provider: 'machine' });
        assert.deepStrictEqual(receiptOf(fifty).model, { id: 'M50', provider: 'openai' });
        // A kept call that names a model is newer than every folded one.
        note(call('K'));
        assert.deepStrictEqual(receiptOf(list).model, { id: 'K', provider: 'openai' });
    });

    await ok('the engine writes a call that came after the state, past the cap (setState and the turn\'s end)', async () => {
        // A run of 600 model calls, then one more while the end state is being written (the "done" notice here, a late
        // check in production). The receipt stored on the task must count that call too. The mark was the list's
        // length, which stops moving at the cap, so the late call was never written.
        const { boot } = require('./helpers/boot');
        const store = require('../server/tasks/store');
        let t = null;
        let calls = null;
        const ask = () => t.ctx.models.chat({ tier: 'smart', messages: [{ role: 'user', content: 'x' }] });
        const loop = {
            async run() {
                calls = t.ctx.models.currentMetering().receipt;
                for (let i = 0; i < 600; i++) await ask();
                return { text: 'Done.', evidence: [], sources: [], family: 'deepseek', state: {} };
            },
            async close() {}, planText: () => '', escalate: async () => null, revise: async () => null,
        };
        const notifier = {
            needsYou: async () => {},
            taskEnded: async () => { await t.ctx.models.withMetering({ task: 'actor.task', receipt: calls }, ask); },
        };
        t = await boot({ loop, notifier });
        try {
            t.providers.state.runtime = 'answer';
            const person = t.network.addUser('long-run');
            const made = await t.get('/api/v1/tasks', { as: person, headers: { 'sec-fetch-site': 'same-origin' }, json: { task: 'What is two plus two?' } });
            assert.strictEqual(made.status, 201, made.text);
            const row = await t.waitFor(made.json().id);
            assert.strictEqual(row.state, 'succeeded', JSON.stringify([row.error_code, row.error_detail]));
            // The turn's end (execute's finally) runs once the engine holds no task.
            const until = Date.now() + 15_000;
            while (t.ctx.engine.status().running) {
                if (Date.now() > until) throw new Error('the turn never ended');
                await new Promise((r) => setImmediate(r));
            }
            assert.strictEqual(calls.length, 500, 'the list stayed bounded');
            assert.ok(callCount(calls) > 601, `the late call was noted: ${callCount(calls)}`);
            const stored = store.parseJson((await store.getTask(t.ctx.s, row.id)).receipt);
            assert.deepStrictEqual(stored, receiptOf(calls), 'the stored receipt counts every call, the late one too');
        } finally {
            await t.close();
        }
    });

    if (results.length) { process.stdout.write(`${results.length} failed\n`); process.exit(1); }
    process.stdout.write('receipt-fold: all passed\n');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
