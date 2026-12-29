'use strict';
/**
 * Item 98 (II.10 persistence/recovery/migration): checkpoint migration acceptance.
 * A snapshot saved by an older build (fewer fields — every field added since landed with a default on the
 * restore side) still restores and continues: missing brain/work/acting/ledger come back as their empty
 * defaults, an acting intent saved before the crash survives for the needs-you card, and a secret tool
 * result is stored redacted. A snapshot from an unknown version restores to null (the task is interrupted,
 * never re-run blind). Tier fixing survives the restart too.
 */
const assert = require('assert');
const cs = require('../server/runtime/checkpoint-state');

let failed = 0;
function check(name, fn) {
    return Promise.resolve().then(fn).then(
        () => process.stdout.write(`  ✓ ${name}\n`),
        (e) => { failed++; process.stdout.write(`  ✗ ${name}\n      ${e.stack || e}\n`); });
}

(async () => {
    await check('a sparse older v1 snapshot restores with defaults instead of dying', async () => {
        const restored = cs.restore({
            v: 1,
            task: 'book the train',
            messages: [{ role: 'user', content: 'book it' }],
            // no brain, no acting, no ledger, no work: an older build's shape
        });
        assert.ok(restored, 'the sparse snapshot restores');
        assert.strictEqual(restored.task, 'book the train');
        assert.deepStrictEqual(restored.acting, []);
        assert.deepStrictEqual(restored.work, []);
        assert.ok(restored.brain && Array.isArray(restored.brain.steps), 'brain defaults are rebuilt');
        assert.strictEqual(restored.ledger.items.length, 0);
    });

    await check('an unknown future version restores to null, never a guess', async () => {
        assert.strictEqual(cs.restore({ v: 99, task: 'x' }), null);
        assert.strictEqual(cs.restore({ task: 'x' }), null);
        assert.strictEqual(cs.restore(null), null);
    });

    await check('round-trip: acting intent, fixed tier and counts survive; secrets stay redacted', async () => {
        const state = {
            task: 'pay the invoice',
            tier: 'smart',
            fixedTier: true,
            calls: 3,
            acting: [{ call_id: 'call_1', tool: 'wallet_pay', input: { amount: 5 } }],
            messages: [
                { role: 'user', content: 'pay it' },
                { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', function: { name: 'wallet_pay', arguments: '{"amount":5}' } }] },
                { role: 'tool', tool_call_id: 'call_0', content: JSON.stringify({ secret: true, token: 'do-not-store' }) },
            ],
            brain: { steps: [{ step_kind: 'work', ok: true }], tools: new Set(['wallet_pay']) },
            ledger: { items: [{ id: 'E1', tool: 'wallet_pay', text: 'paid' }] },
        };
        const snap = cs.snapshot(state, { spent: 0.25 });
        assert.ok(!JSON.stringify(snap).includes('do-not-store'), 'the sealed snapshot holds no secret content');
        const restored = cs.restore(snap);
        assert.ok(restored);
        assert.strictEqual(restored.fixedTier, true, 'a tier fixed before the restart stays fixed after it');
        assert.deepStrictEqual(restored.acting, [{ call_id: 'call_1', tool: 'wallet_pay', input: { amount: 5 } }],
            'the in-flight acting intent survives for the needs-you card');
        assert.strictEqual(restored.calls, 3);
        assert.strictEqual(restored.ledger.items.length, 1);
        assert.strictEqual(restored.ledger.items[0].id, 'E1', 'evidence ids stay stable across the restart');
    });

    process.stdout.write(failed ? `\n${failed} failed\n` : '\nall passed\n');
    process.exit(failed ? 1 : 0);
})();
