'use strict';
/**
 * Plan 247: each plan step carries the evidence gathered while it was the step in hand, and the task page shows those
 * items under that step as chips that open the same Evidence fold as the answer's citations.
 *   - the loop: two parallel reads on step 1 and one read on step 2 land on their own steps, in the result's plan;
 *     what the check's revision fetches lands on the step in hand (the last); a checkpoint written before step
 *     evidence existed resumes without claiming its earlier items for the step in hand;
 *   - the page: a finished task shows "Found" chips under each step, only for ids the result's evidence has, escaped;
 *     a task that did not succeed (no Evidence fold to open) shows none.
 */
const assert = require('assert');
const { createLoop } = require('../server/runtime/loop');
const configLib = require('../server/config');
const { boot, check, done } = require('./helpers/boot');

const SAME = { 'sec-fetch-site': 'same-origin' };
const call = (name, args, id) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const reply = ({ text = '', tools = [] } = {}) => ({
    message: { role: 'assistant', content: text || null, ...(tools.length ? { tool_calls: tools } : {}) },
    text, toolCalls: tools, cost_usd: 0.0001, model: 'fake-1', family: 'fake', provider: 'fake',
});

// A loop on a scripted model (the planner names two steps) and one read-only tool; `checkpoints` keeps what it saves.
function loopWith(smart, checkpoints = null) {
    let n = 0;
    const models = {
        resolve(tier) { return { tier, provider: 'fake', model: `fake-${tier}`, family: 'fake', available: true, rates: {} }; },
        async chat(req) {
            const sys = String((req.messages[0] || {}).content || '');
            if (/You read one task before an agent runs it/.test(sys)) return reply({ text: JSON.stringify({ kind: 'answer', deliverable: 'Answer', risk: 'low', ambiguity: 0.1 }) });
            if (/You plan one task/.test(sys)) return reply({ text: JSON.stringify({ assumptions: [], steps: [{ goal: 'Read A and B' }, { goal: 'Read C' }] }) });
            const next = smart[Math.min(n++, smart.length - 1)];
            if (next instanceof Error) throw next;
            return reply(next);
        },
    };
    const registry = {
        definitions: () => [{ type: 'function', function: { name: 'lookup', description: 'lookup', parameters: { type: 'object', properties: {} } } }],
        run: async (name, input) => ({ text: JSON.stringify({ name, input }), data: null, sources: [] }),
    };
    const cfg = configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0', ACTOR_LOOP_CHECK_REFLECTIONS: '0' });
    return createLoop({ config: cfg, models, registry, checkpoints, log: { warn() {}, log() {} }, store: null, stats: null });
}
const runArgs = (extra = {}) => ({
    task: 'Read A, B and C', requester: 'user:usr_01JZ0000000000000000000AAA', taskId: 'tsk_01JZ0000000000000000000AAA',
    mode: 'balanced', signal: undefined, emit: async () => {}, meter: async () => {}, budgetLeft: () => 1, ...extra,
});
// The keys a checkpoint had before plan 247 (server/runtime/checkpoint-state.js snapshot at v4.491.0).
const OLD_KEYS = Object.fromEntries(['v', 'saved_at', 'task', 'mode', 'tier', 'baseTier', 'model', 'family', 'provider', 'calls', 'lastText',
    'dayMessageIds', 'answered', 'acting', 'seen', 'stopped', 'selfReflections', 'fixedTier', 'readOutside', 'work', 'workHeld', 'context',
    'plan', 'messages', 'ledger', 'counts', 'allow', 'tools', 'brain', 'spent'].map((k) => [k, true]));
const checkpointStore = () => {
    const rows = [];
    return { rows, enabled: true, async save({ step, state }) { rows.push({ step, state: JSON.parse(JSON.stringify(state)) }); return step; } };
};

async function loopRun() {
    const loop = loopWith([
        { tools: [call('lookup', { q: 'a' }, 'c1'), call('lookup', { q: 'b' }, 'c2')] },
        { tools: [call('lookup', { q: 'c' }, 'c3')] },
        { text: 'A and B [E1][E2], then C [E3].' },
    ]);
    const out = await loop.run(runArgs());
    await loop.close(out.state);
    return out;
}

(async () => {
    await check('the loop puts each evidence item on the step that was in hand when it was found', async () => {
        const out = await loopRun();
        assert.deepStrictEqual(out.evidence.map((e) => e.id), ['E1', 'E2', 'E3']);
        assert.deepStrictEqual(out.plan.steps.map((s) => s.goal), ['Read A and B', 'Read C']);
        assert.deepStrictEqual(out.plan.steps[0].evidence, ['E1', 'E2'], 'both reads of the first turn are step 1\'s');
        assert.deepStrictEqual(out.plan.steps[1].evidence, ['E3'], 'the second turn\'s read is step 2\'s');
    });

    await check('what the check\'s revision fetches goes on the step in hand too (the last one), not on none', async () => {
        const loop = loopWith([
            { tools: [call('lookup', { q: 'a' }, 'c1')] },
            { tools: [call('lookup', { q: 'c' }, 'c2')] },
            { text: 'A [E1], C [E2], and D.' },
            { tools: [call('lookup', { q: 'd' }, 'c3')] },
            { text: 'A [E1], C [E2], and D [E3].' },
        ]);
        const out = await loop.run(runArgs());
        const revised = await loop.revise(out, ['D']);
        await loop.close(out.state);
        assert.deepStrictEqual(revised.evidence.map((e) => e.id), ['E1', 'E2', 'E3'], 'the revision read D');
        assert.deepStrictEqual(revised.citations, ['E1', 'E2', 'E3']);
        assert.deepStrictEqual(revised.plan.steps.map((s) => s.evidence), [['E1'], ['E2', 'E3']], 'E3 is under the last step');
    });

    await check('a checkpoint from the release before step evidence: its earlier items go on no step, the new ones on theirs', async () => {
        const cps = checkpointStore();
        const first = loopWith([
            { tools: [call('lookup', { q: 'a' }, 'c1')] },
            { tools: [call('lookup', { q: 'b' }, 'c2')] },
            new Error('the process stopped'),
        ], cps);
        await assert.rejects(first.run(runArgs()), /the process stopped/);
        const saved = cps.rows[cps.rows.length - 1];
        assert.deepStrictEqual(saved.state.plan.steps.map((s) => s.evidence), [['E1'], ['E2']], 'this release saves the ids with the steps');
        // The previous release wrote the same checkpoint without the ids on the steps (and without anything new).
        const legacy = JSON.parse(JSON.stringify(saved.state));
        legacy.plan.steps.forEach((s) => { delete s.evidence; });
        for (const k of Object.keys(legacy)) if (!(k in OLD_KEYS)) delete legacy[k];
        const second = loopWith([{ tools: [call('lookup', { q: 'c' }, 'c3')] }, { text: 'A [E1], B [E2], C [E3].' }]);
        const out = await second.run(runArgs({ resume: { step: saved.step, state: legacy } }));
        await second.close(out.state);
        assert.deepStrictEqual(out.evidence.map((e) => e.id), ['E1', 'E2', 'E3']);
        const placed = out.plan.steps.flatMap((s) => s.evidence || []);
        assert.deepStrictEqual(placed, ['E3'], 'only what the resumed run found has a step; E1 and E2 are not said to be step 2\'s');
        assert.deepStrictEqual(out.plan.steps[1].evidence, ['E3']);

        // And a checkpoint of this release resumes with its ids where they were.
        const third = loopWith([{ tools: [call('lookup', { q: 'c' }, 'c3')] }, { text: 'A [E1], B [E2], C [E3].' }]);
        const again = await third.run(runArgs({ resume: { step: saved.step, state: saved.state } }));
        await third.close(again.state);
        assert.deepStrictEqual(again.plan.steps.map((s) => s.evidence), [['E1'], ['E2', 'E3']]);
    });

    const t = await boot();
    const kim = t.network.addUser('kim');
    t.config.loop.selfReflections = 0;
    const s = t.ctx.s;
    t.providers.state.script = [{ content: 'done' }];
    const created = (await t.get('/api/v1/tasks', { as: kim, json: { task: 'Compare two offers' }, headers: SAME })).json();
    await t.waitFor(created.id);
    const row = await s.db.maybe('SELECT * FROM tasks WHERE id = $1', [created.id]);
    const result = typeof row.result === 'string' ? JSON.parse(row.result) : row.result;
    result.answer = 'A is €4.51 [E1], B is €6.74 [E2].';
    result.evidence = [
        { id: 'E1', tool: 'read_page', input: { url: 'https://a.example/pricing' }, text: 'A · €4.51', sources: [] },
        { id: 'E2', tool: 'search_web', input: { query: 'b price <b>' }, text: 'B · €6.74', sources: [] },
    ];
    result.citations = ['E1', 'E2'];
    result.plan = { assumptions: [], steps: [
        { goal: 'Read A', state: 'done', evidence: ['E1', 'E9'] },
        { goal: 'Find B', state: 'done', evidence: ['E2'] },
        { goal: 'Compare', state: 'done' },
    ] };
    await s.db.query('UPDATE tasks SET result = $2::jsonb WHERE id = $1', [created.id, JSON.stringify(result)]);
    const steps = (text) => {
        const from = text.indexOf('id="plan-steps"');
        return from < 0 ? '' : text.slice(from, text.indexOf('</ol>', from));
    };
    const item = (list, goal) => (list.split('<li').find((li) => li.includes(`>${goal}</span>`)) || '');

    try {
        await check('the task page shows what each step found, as chips that open the evidence', async () => {
            const r = await t.get(`/tasks/${created.id}`, { as: kim });
            assert.strictEqual(r.status, 200);
            const list = steps(r.text);
            assert.ok(list, 'the plan is on the page');
            const a = item(list, 'Read A');
            assert.ok(a.includes('<span class="ps-ev"><span class="ps-ev-k">Found</span>'), 'step 1 says what it found');
            assert.ok(a.includes('<a class="ev" href="#ev-E1" data-ev="E1"'), 'a chip that opens E1 in the Evidence fold');
            assert.ok(!a.includes('E9'), 'an id the result does not have is no chip');
            const b = item(list, 'Find B');
            assert.ok(b.includes('data-ev="E2"') && !b.includes('data-ev="E1"'), 'step 2 has only its own item');
            assert.ok(b.includes('aria-label="Evidence 2: Web search, b price &lt;b&gt;"') || b.includes('aria-label="Evidence 2: Web search, b price &#60;b&#62;"'), 'the chip says what it opens, escaped');
            assert.ok(!item(list, 'Compare').includes('ps-ev'), 'a step that found nothing shows nothing');
            assert.ok(r.text.includes('id="ev-E1"') && r.text.includes('<details class="evidence" id="evidence">'), 'the item the chip opens is on the page');
        });

        await check('a task that did not succeed shows no step chips (there is no Evidence fold to open)', async () => {
            await s.db.query("UPDATE tasks SET state = 'failed' WHERE id = $1", [created.id]);
            const r = await t.get(`/tasks/${created.id}`, { as: kim });
            assert.strictEqual(r.status, 200);
            assert.ok(!steps(r.text).includes('ps-ev'), 'no chips without the evidence they open');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
