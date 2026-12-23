'use strict';
/**
 * The plan's steps in the loop (plan item 247): one tool turn moves only the step in hand to done, and the next step
 * becomes the one in hand. Before the fix one turn ticked every step but the last, so the live plan said the work was
 * nearly finished after the first tool call.
 */
const assert = require('assert');
const { createLoop } = require('../server/runtime/loop');
const configLib = require('../server/config');

const results = [];
const ok = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { results.push(e); console.log(`  ✗ ${name}\n      ${(e.stack || String(e)).split('\n').slice(0, 8).join('\n      ')}`); } };

const call = (name, args, id) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const reply = ({ text = '', tools = [] } = {}) => ({
    message: { role: 'assistant', content: text || null, ...(tools.length ? { tool_calls: tools } : {}) },
    text, toolCalls: tools, cost_usd: 0.0001, model: 'fake-1', family: 'fake', provider: 'fake',
});

const PLAN = { assumptions: [], steps: [{ goal: 'Find the prices' }, { goal: 'Compare them' }, { goal: 'Check the dates' }, { goal: 'Write the answer' }] };

function make(smart) {
    let n = 0;
    const models = {
        resolve(tier) { return { tier, provider: 'fake', model: `fake-${tier}`, family: 'fake', available: true, rates: {} }; },
        async chat(req) {
            const sys = String((req.messages[0] || {}).content || '');
            if (/You read one task before an agent runs it/.test(sys)) return reply({ text: JSON.stringify({ kind: 'research', deliverable: 'A comparison', risk: 'low', ambiguity: 0.1 }) });
            if (/You plan one task/.test(sys)) return reply({ text: JSON.stringify(PLAN) });
            return reply(smart[Math.min(n++, smart.length - 1)]);
        },
    };
    const registry = {
        definitions: () => ['lookup'].map((name) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } })),
        run: async (name, input) => ({ text: JSON.stringify({ name, input }), data: { name, input }, sources: [{ url: `https://example.org/${input.q}`, title: name }] }),
    };
    const cfg = configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0', ACTOR_LOOP_CHECK_REFLECTIONS: '0' });
    const loop = createLoop({ config: cfg, models, registry, log: { warn() {}, log() {} } });
    const events = [];
    const args = {
        task: 'Compare the train prices from Lisbon to Porto for next week, check the dates and tell me the cheapest day',
        requester: 'user:usr_01JZ0000000000000000000AAA', taskId: 'tsk_01JZ0000000000000000000AAA',
        mode: 'balanced', signal: undefined, emit: async (e) => events.push(e), meter: async () => {}, budgetLeft: () => 1,
    };
    return { loop, events, args };
}

// The marks of the four steps in one plan event: '✓' done, 'Now' in hand, '·' pending.
const marks = (text) => String(text).split('\n').filter((l) => /^(✓|Now|·) \d+\. /.test(l)).map((l) => l.split(' ')[0]);

(async () => {
    await ok('one tool turn moves only the step in hand to done', async () => {
        const m = make([
            { tools: [call('lookup', { q: 'prices' }, 'c1')] },
            { tools: [call('lookup', { q: 'compare' }, 'c2')] },
            { text: 'The cheapest day is Tuesday [E1].' },
        ]);
        const out = await m.loop.run(m.args);
        const plans = m.events.filter((e) => e.step === 'plan').map((e) => marks(e.text)).filter((x) => x.length === 4);
        assert.deepStrictEqual(plans[0], ['Now', '·', '·', '·'], 'the first step is in hand at the start');
        assert.ok(plans.some((p) => p.join() === ['✓', 'Now', '·', '·'].join()), `after the first tool turn only step 1 is done: ${JSON.stringify(plans)}`);
        assert.ok(plans.some((p) => p.join() === ['✓', '✓', 'Now', '·'].join()), `after the second only steps 1 and 2: ${JSON.stringify(plans)}`);
        assert.ok(!plans.slice(0, 2).some((p) => p.join() === ['✓', '✓', '✓', 'Now'].join()), 'no single turn ticks every step but the last');
        await m.loop.close(out.state);
    });

    if (results.length) { console.log(`\n${results.length} failed`); process.exit(1); }
    console.log('\nall passed');
})().catch((e) => { console.error(e); process.exit(1); });
