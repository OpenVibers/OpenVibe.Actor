'use strict';
/**
 * Sub-agents (Actor v2, stage V2-7) and the allow-list under them, against a scripted fake model and a fake registry:
 *   - only the tools a run was offered may run, whatever a model asks for;
 *   - `delegate` is offered in "best" mode only;
 *   - a sub-agent never gets more than its parent: the parent's tools at most, narrowed by the call, never `delegate`
 *     (depth 1), and it cannot call anything outside that (the Attenu rule: hand-offs must not widen authority);
 *   - its evidence joins the parent's ledger, renumbered, its answer's citations follow, and its report is not
 *     evidence;
 *   - at most 4 at once; its share of the budget and its cap on model calls stop it.
 */
const { statedRates } = require('./helpers/stated-rates');
const assert = require('assert');
const { createLoop, DELEGATE, MAX_SUB_AGENTS } = require('../server/runtime/loop');
const { stepRecorder, reportText, subSteps, stepStatus } = require('../server/runtime/subagent');
const { orderTools } = require('../server/runtime/brain/choose');
const { createEscalations } = require('../server/runtime/brain/escalate');
const configLib = require('../server/config');

const results = [];
const ok = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { results.push(e); console.log(`  ✗ ${name}\n      ${(e.stack || String(e)).split('\n').slice(0, 7).join('\n      ')}`); } };

let seq = 0;
const call = (name, args) => ({ id: `c${++seq}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const reply = ({ text = '', tools = [], cost = 0.0001 } = {}) => ({
    message: { role: 'assistant', content: text || null, ...(tools.length ? { tool_calls: tools } : {}) },
    text, toolCalls: tools, cost_usd: cost, model: 'fake-1', family: 'fake', provider: 'fake',
});
const isChild = (req) => String((req.messages[0] || {}).content || '').includes('You are a sub-agent');
const toolNames = (req) => (req.tools || []).map((t) => t.function.name);

function make({ parent, child, mode = 'best', config = {}, budget = 1, stats = null, onRun = null } = {}) {
    const chats = [];
    const ran = [];
    let p = 0;
    const c = new Map();
    const models = {
        resolve(tier) { return { tier, provider: 'fake', model: 'fake-1', family: 'fake', available: true, rates: statedRates(tier) }; },
        async chat(req) {
            chats.push({ ...req, messages: req.messages.map((m) => ({ ...m })) });
            if (req.tier === 'fast') return reply({ text: JSON.stringify({ assumptions: [], steps: [{ goal: 'Split the work' }, { goal: 'Answer' }] }) });
            if (isChild(req)) {
                const goal = String(req.messages[1].content).split('\n')[0];
                const n = c.get(goal) || 0; c.set(goal, n + 1);
                return reply(child(goal, n, req));
            }
            return reply(parent(p++, req));
        },
    };
    const registry = {
        definitions: () => ['lookup', 'fetch'].map((name) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } })),
        run: async (name, input, ctx) => { ran.push({ name, input }); if (onRun) await onRun(name, input, ctx); return { text: JSON.stringify({ name, input, value: 42 }), data: { name, input }, sources: [{ url: `https://example.org/${name}/${input.q || ''}`, title: name }] }; },
    };
    const cfg = configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0', ...config });
    const loop = createLoop({ config: cfg, models, registry, log: { warn() {}, log() {} }, stats });
    let spent = 0;
    const events = [];
    const args = {
        task: 'Compare two things and answer', requester: 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT', taskId: 'tsk_01JAB2C3D4E5F6G7H8J9K0MNPQ',
        mode, signal: undefined, emit: async (e) => events.push(e), meter: async (usd) => { spent += Number(usd) || 0; },
        budgetLeft: () => budget - spent,
    };
    return { loop, chats, ran, events, args, spent: () => spent };
}
const toolMessages = (chats) => {
    const last = chats.filter((r) => !isChild(r) && r.tier !== 'fast').pop();
    return last.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content));
};

(async () => {
    await ok('only the tools a run was offered may run: any other name is refused, whatever its scope', async () => {
        const m = make({ mode: 'balanced', parent: (n) => (n === 0 ? { tools: [call('make_payment', { to: 'x' }), call('lookup', { q: 'a' })] } : { text: 'It is **42** [E1].' }) });
        const out = await m.loop.run(m.args);
        assert.deepStrictEqual(m.ran.map((r) => r.name), ['lookup'], 'make_payment never ran');
        const msgs = toolMessages(m.chats);
        assert.deepStrictEqual(msgs[0], { error: 'that tool is not offered for this task', tool: 'make_payment' });
        assert.strictEqual(out.evidence.length, 1, 'and it is no evidence');
    });

    await ok('delegate is offered in "best" mode only', async () => {
        const best = make({ parent: () => ({ text: 'Done.' }) });
        await best.loop.run(best.args);
        assert.ok(toolNames(best.chats.find((r) => r.tier !== 'fast')).includes('delegate'));
        const balanced = make({ mode: 'balanced', parent: () => ({ text: 'Done.' }) });
        await balanced.loop.run(balanced.args);
        assert.ok(!toolNames(balanced.chats.find((r) => r.tier !== 'fast')).includes('delegate'));
        const off = make({ config: { ACTOR_LOOP_SUB_AGENTS: '0' }, parent: () => ({ text: 'Done.' }) });
        await off.loop.run(off.args);
        assert.ok(!toolNames(off.chats.find((r) => r.tier !== 'fast')).includes('delegate'), 'and the operator can turn it off');
    });

    await ok('a sub-agent gets the parent\'s tools at most, narrowed by the call, never delegate, and cannot call past them', async () => {
        const m = make({
            parent: (n) => (n === 0 ? { tools: [call('delegate', { goal: 'Price of A', tools: ['lookup', 'make_payment', 'delegate'] })] } : { text: 'A costs **42** [E1].' }),
            child: (goal, n) => (n === 0 ? { tools: [call('fetch', { q: 'A' }), call('delegate', { goal: 'deeper' }), call('make_payment', { to: 'x' }), call('lookup', { q: 'A' })] } : { text: 'A is 42 [E1].' }),
        });
        await m.loop.run(m.args);
        const childReq = m.chats.find(isChild);
        assert.deepStrictEqual(toolNames(childReq), ['lookup'], 'only lookup: make_payment is not the parent\'s, delegate is never a child\'s, fetch was not asked for');
        assert.deepStrictEqual(m.ran.map((r) => r.name), ['lookup'], 'fetch, delegate and make_payment were refused inside the child');
        const childTools = m.chats.filter(isChild).pop().messages.filter((x) => x.role === 'tool').map((x) => JSON.parse(x.content));
        assert.deepStrictEqual(childTools.slice(0, 3).map((x) => x.error), ['that tool is not offered for this task', 'that tool is not offered for this task', 'that tool is not offered for this task']);
    });

    await ok('its evidence joins the parent\'s ledger renumbered, its citations follow, and its report is not evidence', async () => {
        const m = make({
            parent: (n) => (n === 0 ? { tools: [call('lookup', { q: 'mine' })] }
                : n === 1 ? { tools: [call('delegate', { goal: 'Price of B' })] }
                    : { text: 'Mine is 42 [E1] and B is 42 [E2].' }),
            child: (goal, n) => (n === 0 ? { tools: [call('lookup', { q: 'B' })] } : { text: 'B is **42** [E1].' }),
        });
        const out = await m.loop.run(m.args);
        assert.deepStrictEqual(out.evidence.map((e) => [e.id, e.tool]), [['E1', 'lookup'], ['E2', 'lookup']], 'two items: the parent\'s and the child\'s, renumbered; no delegate item');
        assert.ok(out.evidence[1].sources[0].url.endsWith('/lookup/B'), 'the child\'s item is what its tool returned');
        const report = toolMessages(m.chats).find((x) => x.sub_agent);
        assert.deepStrictEqual([report.answer, report.evidence], ['B is **42** [E2].', ['E2']], 'the report cites the parent\'s new id');
        assert.deepStrictEqual(out.citations, ['E1', 'E2']);
        const shown = m.events.filter((e) => e.tool === 'delegate');
        assert.deepStrictEqual(shown.map((e) => e.step), ['tool_call', 'tool_result'], 'one step on the page');
        assert.ok(/^Sub-agent: 1 step, 1 finding\. B is/.test(shown[1].text), shown[1].text);
        assert.deepStrictEqual(shown[1].sub_steps, { list: [{ title: 'Used lookup', full: 'Used lookup \u2014 in full: q: B', ok: true }], more: 0 }, 'the full description names what it was given');
        assert.ok(shown[0].call_id && shown[1].call_id === shown[0].call_id, 'the delegate result names its own call');
    });

    await ok('plan 126: the delegate result carries each of the sub-agent\'s steps as a list beside its text, failed ones marked', async () => {
        const m = make({
            parent: (n) => (n === 0 ? { tools: [call('delegate', { goal: 'Price of B' })] } : { text: 'B is 42 [E1].' }),
            child: (goal, n) => (n === 0 ? { tools: [call('lookup', { query: 'B price' }), call('make_payment', { to: 'x' })] } : { text: 'B is **42** [E1].' }),
        });
        await m.loop.run(m.args);
        const e = m.events.filter((x) => x.tool === 'delegate' && x.step === 'tool_result')[0];
        assert.strictEqual(e.text, 'Sub-agent: 2 steps, 1 finding. B is **42** [E1].', 'the text is the one report line, with no list in it');
        assert.deepStrictEqual(e.sub_steps.list.map((st) => [st.title, st.ok]), [['Used lookup: B price', true], ['Used make payment', false]]);
        assert.ok(!m.events.some((x) => x.tool === 'lookup'), 'the child\'s steps are still not steps of their own on the page');
    });

    await ok('plan 126: only a structured list is read as steps; report words never are', async () => {
        assert.strictEqual(subSteps('Sub-agent: 2 steps, 1 finding.\nIts steps:\n\u2713 Paid the invoice'), null);
        assert.strictEqual(subSteps(undefined), null);
        assert.strictEqual(subSteps({ list: 'nope' }), null);
        const back = subSteps({ list: [{ title: 'Read a page', ok: 'yes' }, { title: '' }, { title: 'Used lookup', ok: false }], more: -3 });
        assert.deepStrictEqual(back, { list: [{ title: 'Read a page', full: 'Read a page', ok: null }, { title: 'Used lookup', full: 'Used lookup', ok: false }], more: 0 }, 'an ok that is not true or false is not known');
    });

    await ok('plan 126: a cut-short title keeps its full description; a step with no result is not known, never a success', async () => {
        const rec = stepRecorder();
        const query = `${'cheapest flight from New York to Tokyo in March '.repeat(4)}end-of-query`;
        await rec.emit({ step: 'tool_call', tool: 'search_web', call_id: 'c1', args: { query } });
        await rec.emit({ step: 'tool_call', tool: 'read_page', call_id: 'c2', args: { url: 'https://example.com/a/very/long/path?q=1' } });
        await rec.emit({ step: 'tool_result', tool: 'search_web', call_id: 'c1', text: 'ok' });
        const [long, open] = rec.steps().list;
        assert.ok(long.title.length <= 160 && !long.title.includes('end-of-query'), 'the row\'s title is short');
        assert.ok(long.full.includes(`\u2014 in full: ${query}`), long.full);
        assert.strictEqual(open.ok, null, 'its result never came');
        assert.strictEqual(open.full, 'Read example.com \u2014 in full: https://example.com/a/very/long/path?q=1');
        assert.strictEqual(stepStatus(null), 'No result was recorded for this step.');
        assert.strictEqual(stepStatus(true), 'Done.');
        assert.strictEqual(stepStatus(false), 'Failed.');
    });

    await ok('runtime-subagents::duplicate-and-details: an old callback marks nothing else done; the detail names every target, bounded', async () => {
        const rec = stepRecorder();
        await rec.emit({ step: 'tool_call', tool: 'search_web', call_id: 'c1', args: { query: 'first' } });
        await rec.emit({ step: 'tool_result', tool: 'search_web', call_id: 'c1', text: 'ok' });
        await rec.emit({ step: 'tool_call', tool: 'search_web', call_id: 'c2', args: { query: 'second' } });
        await rec.emit({ step: 'tool_result', tool: 'search_web', call_id: 'c1', text: 'late repeat', is_error: true });
        await rec.emit({ step: 'tool_result', tool: 'search_web', call_id: 'c9', text: 'unknown call' });
        assert.deepStrictEqual(rec.steps().list.map((st) => st.ok), [true, null], 'the repeat for c1 and an unknown id leave c2 not known');
        await rec.emit({ step: 'tool_result', tool: 'search_web', call_id: 'c2', is_error: true });
        assert.deepStrictEqual(rec.steps().list.map((st) => st.ok), [true, false], 'c2 settles on its own result');
        // A result with no id (an older loop) still settles the oldest open call of its tool.
        const legacy = stepRecorder();
        await legacy.emit({ step: 'tool_call', tool: 'lookup', args: { q: 'a' } });
        await legacy.emit({ step: 'tool_result', tool: 'lookup', call_id: 'r1', text: 'ok' });
        assert.strictEqual(legacy.steps().list[0].ok, true);

        const det = stepRecorder();
        const urls = ['https://a.example/one', 'https://b.example/two', 'https://c.example/three', 'https://d.example/four'];
        await det.emit({ step: 'tool_call', tool: 'read_pages', call_id: 'p1', args: { urls } });
        await det.emit({ step: 'tool_call', tool: 'weather_now', call_id: 'p2', args: { place: 'Lisbon', days: 3 } });
        await det.emit({ step: 'tool_call', tool: 'search_web', call_id: 'p3', args: { query: 'B price', site: 'shop.example', limit: 5 } });
        await det.emit({ step: 'tool_call', tool: 'run_tool', call_id: 'p4', args: { tool: 'calculate', input: { expression: '6*7' } } });
        await det.emit({ step: 'tool_call', tool: 'lookup', call_id: 'p5', args: { q: 'z'.repeat(3000) } });
        const [pages, weather, search, calc, huge] = det.steps().list;
        assert.ok(urls.every((u) => pages.full.includes(u)), `every page, not only the first three hosts: ${pages.full}`);
        assert.strictEqual(weather.full, 'Checked the weather in Lisbon \u2014 in full: place: Lisbon; days: 3');
        assert.strictEqual(search.full, 'Searched the web for B price \u2014 in full: B price; site: shop.example; limit: 5');
        assert.strictEqual(calc.full, 'Calculated 6*7 \u2014 in full: expression: 6*7', 'a run_tool call is described by what it gave the tool');
        assert.ok(huge.full.length <= 160 + 12 + 1000 && huge.full.endsWith('\u2026'), 'bounded, and says it was cut');
        assert.deepStrictEqual(subSteps({ list: [huge] }).list[0].full, huge.full, 'the page keeps the bounded full description whole');
    });

    await ok('plan 126: a long sub-agent run lists its first steps and counts the rest; no tool output is copied', async () => {
        const rec = stepRecorder({ max: 2 });
        for (let i = 1; i <= 4; i++) {
            await rec.emit({ step: 'tool_call', tool: 'search_web', call_id: `c${i}`, args: { query: `q${i}` } });
            await rec.emit({ step: 'tool_result', tool: 'search_web', call_id: `c${i}`, text: 'SECRET OUTPUT', is_error: i === 2 });
        }
        const steps = rec.steps();
        assert.deepStrictEqual(steps, { list: [{ title: 'Searched the web for q1', full: 'Searched the web for q1', ok: true }, { title: 'Searched the web for q2', full: 'Searched the web for q2', ok: false }], more: 2 });
        const text = reportText({ steps, evidence: ['E1'], answer: 'Done.' });
        assert.strictEqual(text, 'Sub-agent: 4 steps, 1 finding. Done.');
        assert.ok(!JSON.stringify(steps).includes('SECRET') && !text.includes('SECRET'), 'only the call is described, never what came back');
    });

    const NODE = 'asg_01JAB2C3D4E5F6G7H8J9K0MNPR';
    const issued = (over = {}) => ({ id: NODE, grant_tools: ['lookup'], grant_files: null, grant_budget_usd: 0.25, effective_level: 'ask', ...over });

    await ok('the sub-agent\'s node on the assignment tree records the tools and budget slice it holds, and a refusal stops it', async () => {
        const asked = [];
        const closed = [];
        const m = make({
            config: { ACTOR_LOOP_SUB_AGENT_SHARE: '0.25' },
            parent: (n) => (n === 0 ? { tools: [call('delegate', { goal: 'Price of A', tools: ['lookup'] })] } : { text: 'Done.' }),
            child: () => ({ text: 'A is 42.' }),
        });
        m.args.assign = async (spec) => { asked.push(spec); return issued({ grant_budget_usd: spec.grant.budget_usd }); };
        m.args.closeAssignment = async (id, state) => { closed.push([id, state]); };
        await m.loop.run(m.args);
        assert.strictEqual(asked.length, 1);
        assert.deepStrictEqual(asked[0].grant.tools, ['lookup'], 'exactly the narrowed tools');
        assert.ok(asked[0].grant.budget_usd > 0 && asked[0].grant.budget_usd <= 0.25, `a quarter of what was left at most (${asked[0].grant.budget_usd})`);
        assert.deepStrictEqual(closed, [[NODE, 'succeeded']]);

        const refused = make({
            parent: (n) => (n === 0 ? { tools: [call('delegate', { goal: 'Price of B' })] } : { text: 'Done.' }),
            child: () => ({ text: 'B is 42.' }),
        });
        refused.args.assign = async () => ({ error: 'the child asked for more than its parent holds: tool fetch', status: 403, code: 'actor.assignment.wider' });
        await refused.loop.run(refused.args);
        assert.strictEqual(refused.chats.filter(isChild).length, 0, 'the child never ran');
        assert.ok(toolMessages(refused.chats).some((x) => /not started: the child asked for more/.test(x.error || '')), 'the parent is told why');
    });

    await ok('bound authority: the child runs on the tools, budget and level its node issued, and starts nothing on authority the tree did not issue', async () => {
        // An ordinary narrower node: asked for lookup and fetch, issued lookup, $0.1 and level ask under a full run.
        const levelsSeen = [];
        const approvalsAsked = [];
        const closed = [];
        const m = make({
            config: { ACTOR_LOOP_SUB_AGENT_SHARE: '0.5', ACTOR_LOOP_SUB_AGENT_CALLS: '50' },
            parent: (n) => (n === 0 ? { tools: [call('delegate', { goal: 'Dig', tools: ['lookup', 'fetch'] })] } : { text: 'Done.' }),
            child: (goal, n) => ({ tools: [call('fetch', { q: `f${n}` }), call('lookup', { q: `l${n}` })], cost: 0.1 }),
            onRun: async (name, input, ctx) => { levelsSeen.push(ctx.level); if (ctx.requestApproval) await ctx.requestApproval({ kind: 'actor.action', summary: 'x' }); },
        });
        m.args.level = 'full';
        m.args.requestApproval = async (step) => { approvalsAsked.push(step.level); return null; };
        m.args.assign = async (spec) => { assert.deepStrictEqual(spec.grant.tools, ['lookup', 'fetch']); return issued({ grant_budget_usd: 0.1 }); };
        m.args.closeAssignment = async (id, state, extra) => { closed.push([id, state, extra && extra.spentUsd]); };
        await m.loop.run(m.args);
        const childReq = m.chats.find(isChild);
        assert.deepStrictEqual(toolNames(childReq), ['lookup'], 'only the issued tool is offered, not the asked fetch');
        assert.ok(!m.ran.some((r) => r.name === 'fetch'), 'fetch never ran inside the child');
        assert.strictEqual(m.chats.filter(isChild).length, 1, 'the issued $0.1 stops it after one $0.1 call (the asked half of $1 would allow five)');
        assert.ok(levelsSeen.length > 0, 'its one step ran its tool');
        assert.deepStrictEqual([...new Set(levelsSeen)], ['ask'], 'its tools see the node\'s level, not the run\'s full');
        assert.deepStrictEqual([...new Set(approvalsAsked)], ['ask'], 'its approvals are asked at the node\'s level');
        assert.strictEqual(closed.length, 1);
        assert.deepStrictEqual(closed[0].slice(0, 2), [NODE, 'succeeded']);
        assert.ok(Math.abs(closed[0][2] - 0.1) < 1e-9, `the node is closed with what the child spent (${closed[0][2]})`);

        // Unavailable or malformed authority: nothing starts, an opened node is ended, the parent is told.
        for (const [what, answer, closes] of [
            ['no node', async () => null, false],
            ['nothing at all', async () => undefined, false],
            ['a node without an id', async () => ({ grant_tools: ['lookup'], grant_budget_usd: 0.1, effective_level: 'ask' }), false],
            ['a node with no tools', async () => issued({ grant_tools: null }), true],
            ['a node with an open budget', async () => issued({ grant_budget_usd: null }), true],
            ['a node with a level nobody knows', async () => issued({ effective_level: 'root' }), true],
            ['a tree that throws', async () => { throw new Error('db down'); }, false],
        ]) {
            const shut = [];
            const f = make({
                parent: (n) => (n === 0 ? { tools: [call('delegate', { goal: 'Price of C' })] } : { text: 'Done.' }),
                child: () => ({ text: 'C is 42.' }),
            });
            f.args.assign = answer;
            f.args.closeAssignment = async (id, state) => { shut.push([id, state]); };
            await f.loop.run(f.args);
            assert.strictEqual(f.chats.filter(isChild).length, 0, `${what}: the child never ran`);
            assert.ok(toolMessages(f.chats).some((x) => /^not started: /.test(x.error || '')), `${what}: the parent is told it did not start`);
            assert.deepStrictEqual(shut, closes ? [[NODE, 'failed']] : [], `${what}: an opened node ends once`);
        }
    });

    await ok('a Stop while the node opens or while the child returns ends the node once, as cancelled', async () => {
        for (const when of ['open', 'return']) {
            const ac = new AbortController();
            const shut = [];
            const m = make({
                parent: (n) => (n === 0 ? { tools: [call('delegate', { goal: 'Price of D' })] } : { text: 'Done.' }),
                child: () => { if (when === 'return') ac.abort('cancelled'); return { text: 'D is 42.' }; },
            });
            m.args.signal = ac.signal;
            m.args.assign = async () => { if (when === 'open') ac.abort('cancelled'); return issued(); };
            m.args.closeAssignment = async (id, state) => { shut.push([id, state]); };
            await assert.rejects(() => m.loop.run(m.args), (err) => err && err.code === 'actor.task.cancelled', `${when}: the run stops`);
            assert.deepStrictEqual(shut, [[NODE, 'cancelled']], `${when}: one end, cancelled`);
            if (when === 'open') assert.strictEqual(m.chats.filter(isChild).length, 0, 'a child stopped while opening never runs');
        }
    });

    await ok(`at most ${MAX_SUB_AGENTS} sub-agents at once`, async () => {
        const m = make({
            parent: (n) => (n === 0 ? { tools: ['a', 'b', 'c', 'd', 'e'].map((g) => call('delegate', { goal: `Part ${g}` })) } : { text: 'Done.' }),
            child: () => ({ text: 'Nothing found.' }),
        });
        await m.loop.run(m.args);
        const childGoals = new Set(m.chats.filter(isChild).map((r) => String(r.messages[1].content).split('\n')[0]));
        assert.strictEqual(childGoals.size, MAX_SUB_AGENTS, 'four ran');
        assert.ok(toolMessages(m.chats).some((x) => /at most 4 sub-agents at once/.test(x.error || '')), 'the fifth is told to wait for the next turn');
    });

    await ok('its share of the budget, and its cap on model calls, stop it; its cost is the task\'s', async () => {
        // Budget 1.0, share 0.25: the child stops once its calls cost 0.25, then answers from what it has.
        const m = make({
            config: { ACTOR_LOOP_SUB_AGENT_SHARE: '0.25', ACTOR_LOOP_SUB_AGENT_CALLS: '50' },
            parent: (n) => (n === 0 ? { tools: [call('delegate', { goal: 'Dig' })] } : { text: 'Done.' }),
            child: (goal, n) => ({ tools: [call('lookup', { q: `dig ${n}` })], cost: 0.1 }),
        });
        await m.loop.run(m.args);
        const childCalls = m.chats.filter(isChild).length;
        assert.ok(childCalls >= 3 && childCalls <= 4, `three model calls reach the share, then one answer (${childCalls})`);
        assert.ok(m.spent() >= 0.3 && m.spent() < 0.5, `the child's cost is metered into the task (${m.spent()})`);

        const capped = make({
            config: { ACTOR_LOOP_SUB_AGENT_CALLS: '2' },
            parent: (n) => (n === 0 ? { tools: [call('delegate', { goal: 'Dig' })] } : { text: 'Done.' }),
            child: (goal, n) => ({ tools: [call('lookup', { q: `dig ${n}` })] }),
        });
        await capped.loop.run(capped.args);
        assert.strictEqual(capped.chats.filter(isChild).length, 3, 'two steps, then the answer from what it found');
    });

    await ok('the brain never widens the allow-list: a demoted or escalated tool is one already offered', async () => {
        const stats = {
            tools: async () => [{ name: 'fetch', n: 30, successRate: 0.2, meanCostUsd: 0.0001 }],
            forModel: async () => ({ n: 0, successRate: null, meanCostUsd: 0.0001 }),
        };
        const m = make({ mode: 'balanced', stats, parent: (n) => (n === 0 ? { tools: [call('fetch', { q: 'x' })] } : { text: 'Done [E1].' }) });
        const out = await m.loop.run(m.args);
        assert.ok(out.state.allow.has('fetch'), 'the demoted tool is still offered');
        assert.ok(m.ran.some((r) => r.name === 'fetch'), 'and still runnable');
        const defs = m.chats.find((c) => /You are OpenVibe Actor's agent/.test(String(c.messages[0].content))).tools;
        assert.deepStrictEqual([...out.state.allow].sort(), defs.map((d) => d.function.name).sort(), 'allow is exactly the offered set');
        const reordered = orderTools(defs, [{ name: 'fetch', n: 30, successRate: 0.2 }]);
        assert.deepStrictEqual(reordered.tools.map((d) => d.function.name).sort(), defs.map((d) => d.function.name).sort(), 'reordering adds and removes nothing');
        const esc = createEscalations();
        const rung = esc.plan({ stepKey: 'x', mode: 'balanced', currentTier: 'smart', currentTool: 'lookup', toolNames: defs.map((d) => d.function.name) });
        assert.ok(rung && defs.some((d) => d.function.name === rung.tool), 'an escalated tool is offered');
    });

    if (results.length) { console.log(`\n${results.length} failed`); process.exit(1); }
    console.log('\nall passed');
})().catch((e) => { console.error(e); process.exit(1); });
