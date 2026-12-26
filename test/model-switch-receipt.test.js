'use strict';
/**
 * A model switch keeps its evidence (plan 249): a turn's receipt lists every model the run used, in the order each was
 * first called, with what each took. Before, the receipt named only the last model, so a run that fell back from
 * OpenVibe's free AI to the person's key (or switched model mid-run) hid the earlier one, and the person's usage by
 * model put the whole task on the last model.
 *   node test/model-switch-receipt.test.js
 */
const assert = require('assert');
const { check, done } = require('./helpers/boot');
const { receiptOf } = require('../server/tasks/engine');
const { sumUsage } = require('../server/tasks/store');
const { receiptStep } = require('../server/http/runs-api');
const { noteCall } = require('../server/runtime/receipt-calls');

(async () => {
    const switched = [
        { rung: 'allowance', provider: 'deepseek', model: 'deepseek-chat', tokens: 4000, usd: 0.001, ms: 3000 },
        { rung: 'allowance', provider: 'deepseek', model: 'deepseek-chat', tokens: 1000, usd: 0.0005, ms: 1000 },
        { rung: 'key', provider: 'anthropic', model: 'claude-sonnet-5-5', tokens: 2000, usd: 0.004, ms: 2500 },
        { rung: 'machine', provider: 'machine', model: '', tokens: 0, usd: 0, ms: 500 },
    ];

    await check('a run that switched model: the receipt keeps every model, first used first', async () => {
        const r = receiptOf(switched);
        assert.deepStrictEqual(r.model, { id: 'claude-sonnet-5-5', provider: 'anthropic' }, 'the answer\'s model is still the last');
        assert.deepStrictEqual(r.models, [
            { id: 'deepseek-chat', provider: 'deepseek', rungs: ['allowance'], calls: 2, tokens: 5000, usd: 0.0015, seconds: 4 },
            { id: 'claude-sonnet-5-5', provider: 'anthropic', rungs: ['key'], calls: 1, tokens: 2000, usd: 0.004, seconds: 2.5 },
        ]);
        assert.strictEqual(r.cost.tokens, 7000);
        assert.strictEqual(r.models_more, undefined);
    });

    await check('the same model on two rungs is one entry; a turn with no named model has no list', async () => {
        const r = receiptOf([
            { rung: 'allowance', provider: 'deepseek', model: 'deepseek-chat', tokens: 10, usd: 0, ms: 0 },
            { rung: 'key', provider: 'deepseek', model: 'deepseek-chat', tokens: 20, usd: 0.1, ms: 0 },
        ]);
        assert.deepStrictEqual(r.models.map((m) => [m.id, m.rungs, m.calls, m.tokens]), [['deepseek-chat', ['allowance', 'key'], 2, 30]]);
        assert.strictEqual('models' in receiptOf([{ rung: 'machine', provider: 'machine', model: '', tokens: 0, usd: 0, ms: 10 }]), false);
    });

    await check('the list is bounded; the models past it are counted, not dropped silently', async () => {
        const many = Array.from({ length: 25 }, (_, i) => ({ rung: 'key', provider: 'openai', model: `m-${i}`, tokens: 1, usd: 0, ms: 0 }));
        const r = receiptOf(many);
        assert.strictEqual(r.models.length, 20);
        assert.strictEqual(r.models_more, 5);
        assert.strictEqual(r.cost.tokens, 25, 'the totals still count every call');
    });

    await check('past the bound the answer\'s model stays on the list and in usage; models_more counts models, not calls', async () => {
        const calls = Array.from({ length: 20 }, (_, i) => ({ rung: 'allowance', provider: 'deepseek', model: `m-${i}`, tokens: 10, usd: 0.001, ms: 0 }));
        for (let k = 0; k < 3; k++) calls.push({ rung: 'key', provider: 'anthropic', model: 'claude-sonnet-5-5', tokens: 1000, usd: 0.1, ms: 0 });
        const r = receiptOf(calls);
        assert.deepStrictEqual(r.model, { id: 'claude-sonnet-5-5', provider: 'anthropic' });
        assert.strictEqual(r.models.length, 20);
        assert.deepStrictEqual(r.models.map((m) => m.id), [...Array.from({ length: 19 }, (_, i) => `m-${i}`), 'claude-sonnet-5-5']);
        assert.strictEqual(r.models_more, 1, 'one model was left off, though it made three calls');
        const u = sumUsage([{ created_at: '2026-12-22T10:00:00Z', receipt: r }], '2026-12-22');
        assert.deepStrictEqual(u.models[0], { id: 'claude-sonnet-5-5', provider: 'anthropic', usd: 0.3, tokens: 3000, tasks: 1 });
    });

    await check('a long run past the call cap: folded calls count as the calls they stand for, first used first', async () => {
        // Main's receipt folding (runtime/receipt-calls.js): past 500 calls the oldest fold into one entry per model with
        // `calls`. The model list must read the same as the full list would: 3 calls folded are 3 calls, not 1.
        const full = [];
        for (let i = 0; i < 3; i++) full.push({ rung: 'allowance', provider: 'deepseek', model: 'deepseek-chat', tokens: 10, usd: 0.001, ms: 1000 });
        for (let i = 0; i < 600; i++) full.push({ rung: 'key', provider: 'anthropic', model: 'claude-sonnet-5-5', tokens: 2, usd: 0.0001, ms: 100 });
        const folded = [];
        for (const c of full) noteCall(folded, { ...c });
        assert.strictEqual(folded.length, 500, 'the list was folded');
        const r = receiptOf(folded);
        assert.deepStrictEqual(r.models, receiptOf(full).models);
        assert.deepStrictEqual(r.models.map((m) => [m.id, m.calls, m.tokens]), [['deepseek-chat', 3, 30], ['claude-sonnet-5-5', 600, 1200]]);
    });

    await check('usage by model: each model a task used gets its own share', async () => {
        const today = '2026-12-22';
        const u = sumUsage([
            { created_at: `${today}T10:00:00Z`, receipt: receiptOf(switched) },
            // A receipt from before the list: its one model counts for the whole task, as it did.
            { created_at: `${today}T09:00:00Z`, receipt: { cost: { usd: 0.01, tokens: 300, seconds: 1, by: { key: { usd: 0.01, tokens: 300, seconds: 1 } } }, model: { id: 'claude-sonnet-5-5', provider: 'anthropic' } } },
        ], today);
        assert.deepStrictEqual(u.models, [
            { id: 'deepseek-chat', provider: 'deepseek', usd: 0.0015, tokens: 5000, tasks: 1 },
            { id: 'claude-sonnet-5-5', provider: 'anthropic', usd: 0.014, tokens: 2300, tasks: 2 },
        ]);
        assert.deepStrictEqual([u.today.tasks, u.today.tokens], [2, 7300]);
    });

    await check('the answer step keeps the contract\'s shape: cost and the last model only', async () => {
        const step = receiptStep(receiptOf(switched));
        assert.deepStrictEqual(Object.keys(step).sort(), ['cost', 'model']);
        assert.deepStrictEqual(step.model, { id: 'claude-sonnet-5-5', provider: 'anthropic' });
    });

    done();
})().catch((err) => { console.error(err); process.exit(1); });
