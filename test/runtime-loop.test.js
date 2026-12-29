'use strict';
/**
 * The one loop (Actor v2) against a scripted fake model and a fake registry: understand → plan → act (parallel reads) →
 * observe → reflect → answer with citations. It stops on the budget, the task's clock, a loop detector (the same
 * tool and input three times) or the answer. No 10-turn cap.
 */
const assert = require('assert');
const { createLoop, SYSTEM, withoutMeta, splitCheck } = require('../server/runtime/loop');
const configLib = require('../server/config');
const { statedRates } = require('./helpers/stated-rates');

const results = [];
const ok = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { results.push(e); console.log(`  ✗ ${name}\n      ${(e.stack || String(e)).split('\n').slice(0, 7).join('\n      ')}`); } };

const call = (name, args, id = `c${Math.random().toString(16).slice(2)}`) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const reply = ({ text = '', tools = [] } = {}) => ({
    message: { role: 'assistant', content: text || null, ...(tools.length ? { tool_calls: tools } : {}) },
    text, toolCalls: tools, cost_usd: 0.0001, model: 'fake-1', family: 'fake', provider: 'fake',
});

function fakeModels(smart, fast = null, estimateCall = null) {
    const chats = [];
    let n = 0;
    return {
        chats,
        ...(estimateCall ? { estimateCall } : {}),
        resolve(tier) { return { tier, provider: 'fake', model: 'fake-1', family: 'fake', available: true, rates: statedRates(tier) }; },
        async chat(req) {
            // A snapshot: the loop keeps pushing on its own array, so the request is kept as it was sent.
            chats.push({ ...req, messages: req.messages.map((m) => ({ ...m })) });
            // One fast reply serves both the understand pass and the planner: a task with two things to look up (work, so
            // it is planned and its answer reviewed; 11-21 a quick ask is neither).
            if (req.tier === 'fast') return reply({ text: JSON.stringify(fast || { kind: 'answer', risk: 'low', facts: { given: [], lookup: ['the facts', 'their sources'], derive: [] }, assumptions: ['a stand-in assumption'], steps: [{ goal: 'Find the facts' }, { goal: 'Answer the person' }] }) });
            const r = typeof smart === 'function' ? smart(req, n++) : smart[Math.min(n++, smart.length - 1)];
            return reply(r);
        },
    };
}

function fakeRegistry(runImpl) {
    const calls = [];
    return {
        calls,
        definitions: () => [{ type: 'function', function: { name: 'lookup', description: 'look up', parameters: { type: 'object', properties: {} } } }],
        run: async (name, input, ctx) => {
            calls.push({ name, input });
            return runImpl ? runImpl(name, input, ctx) : { text: JSON.stringify({ ok: true, name, input }), data: { name, input }, sources: [{ url: `https://example.org/${name}`, title: name }] };
        },
    };
}

function make({ smart, fast = null, run, config = {}, budgetLeft, estimateCall = null, models: given = null, stats = null } = {}) {
    const models = given || fakeModels(smart, fast, estimateCall);
    const registry = fakeRegistry(run);
    const cfg = configLib.load({ NODE_ENV: 'test', ...config });
    const loop = createLoop({ config: cfg, models, registry, log: { warn() {}, log() {} }, ...(stats ? { stats } : {}) });
    const events = [];
    const meters = [];
    return { models, registry, loop, events, meters, cfg, budgetLeft };
}

const runArgs = (m, extra = {}) => ({
    task: 'Find the facts and answer', requester: 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT', taskId: 'tsk_01JAB2C3D4E5F6G7H8J9K0MNPQ',
    mode: 'balanced', signal: undefined, emit: async (e) => m.events.push(e), meter: async (c) => m.meters.push(c),
    budgetLeft: m.budgetLeft || (() => 1), ...extra,
});

(async () => {
    for (const raw of ['{"q":', 'null', '[]', '"text"', '7', 'false', '']) {
        await ok(`invalid tool arguments ${JSON.stringify(raw)} are returned to the model without executing, then corrected`, async () => {
            const bad = call('lookup', {}, 'bad');
            bad.function.arguments = raw;
            const m = make({
                smart: [{ tools: [bad] }, { tools: [call('lookup', { q: 'fixed' }, 'fixed')] }, { text: 'Found it [E1].' }],
                config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' },
            });
            const out = await m.loop.run(runArgs(m));
            assert.deepStrictEqual(m.registry.calls.map((c) => c.input), [{ q: 'fixed' }], 'only corrected arguments execute');
            const feedback = m.models.chats.flatMap((c) => c.messages).find((msg) => msg.tool_call_id === 'bad');
            assert.match(JSON.parse(feedback.content).error, /JSON object/);
            assert.strictEqual(out.evidence.length, 1, 'invalid calls produce no evidence or side effects');
        });
    }

    await ok('repeated malformed calls still stop at the loop detector without executing', async () => {
        const bad = (id) => ({ id, type: 'function', function: { name: 'lookup', arguments: '{"q":' } });
        const m = make({
            smart: [{ tools: [bad('bad1'), bad('bad2'), bad('bad3')] }, { text: 'I could not complete the lookup.' }],
            config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' },
        });
        const out = await m.loop.run(runArgs(m));
        assert.strictEqual(m.registry.calls.length, 0);
        assert.match(out.stopped, /three times/);
        assert.strictEqual(m.models.chats[m.models.chats.length - 1].tools, null);
    });

    await ok('resuming an interrupted batch refuses malformed arguments in its remaining read', async () => {
        const m = make({ smart: [{ text: 'The action happened; the read needs correcting.' }], config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' } });
        const action = call('lookup', { q: 'already happened' }, 'action');
        const bad = call('lookup', {}, 'bad-resume');
        bad.function.arguments = '{"q":';
        const saved = require('../server/runtime/checkpoint-state').snapshot({
            task: 'Continue the task', tier: 'smart', tools: m.registry.definitions(), allow: new Set(['lookup']),
            messages: [{ role: 'system', content: 'Complete the task.' }, { role: 'user', content: 'Continue the task' }, reply({ tools: [action, bad] }).message],
            acting: [{ call_id: 'action', tool: 'lookup', input: { q: 'already happened' } }],
        });
        await m.loop.run(runArgs(m, { resume: { state: saved }, askPerson: async () => 'It happened, go on' }));
        assert.strictEqual(m.registry.calls.length, 0, 'neither the confirmed action nor malformed read executes');
        const feedback = m.models.chats.flatMap((c) => c.messages).find((msg) => msg.tool_call_id === 'bad-resume');
        assert.match(JSON.parse(feedback.content).error, /JSON object/);
    });

    await ok('computer actions finish in call order between parallel read groups', async () => {
        const order = [];
        let page = 'old', filled = null, readers = 0, peakReaders = 0;
        const m = make({
            smart: [{ tools: [
                call('lookup', { q: 'before-a' }, 'b1'), call('lookup', { q: 'before-b' }, 'b2'),
                call('computer_browser', { action: 'open', url: 'https://example.org/new' }, 'open'),
                call('computer_browser', { action: 'fill', text: 'hello' }, 'fill'),
                call('lookup', { q: 'after-a' }, 'a1'), call('lookup', { q: 'after-b' }, 'a2'),
            ] }, { text: 'Done [E6].' }],
            run: async (name, input) => {
                const label = input.action || input.q;
                order.push(`start:${label}`);
                if (input.action === 'fill') filled = page;
                if (name === 'lookup') peakReaders = Math.max(peakReaders, ++readers);
                await new Promise((resolve) => setImmediate(resolve));
                if (input.action === 'open') page = input.url;
                if (name === 'lookup') readers -= 1;
                order.push(`end:${label}`);
                return { text: JSON.stringify({ label, page, filled }), sources: [] };
            },
            config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' },
        });
        const browser = require('../server/runtime/tools/computer_browser');
        const defs = m.registry.definitions();
        m.registry.definitions = () => [...defs, { type: 'function', function: { name: browser.name, description: browser.description, parameters: browser.input } }];
        m.registry.get = (name) => name === browser.name ? browser : null;
        const out = await m.loop.run(runArgs(m));
        assert.ok(order.indexOf('start:open') > order.indexOf('end:before-b'), JSON.stringify(order));
        assert.ok(order.indexOf('start:fill') > order.indexOf('end:open'), JSON.stringify(order));
        assert.ok(order.indexOf('start:after-a') > order.indexOf('end:fill'), JSON.stringify(order));
        assert.strictEqual(peakReaders, 2, 'independent reads still overlap');
        assert.strictEqual(filled, 'https://example.org/new');
        assert.deepStrictEqual(out.evidence.map((e) => e.id), ['E1', 'E2', 'E3', 'E4', 'E5', 'E6']);
    });

    await ok('cancelling an action prevents later queued tools from starting', async () => {
        const controller = new AbortController();
        const m = make({
            smart: [{ tools: [call('lookup', { q: 'first' }), call('lookup', { q: 'second' })] }, { text: 'Done.' }],
            run: async () => {
                await new Promise((resolve) => setImmediate(resolve));
                controller.abort();
                return { text: 'finished the first action', sources: [] };
            },
            config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' },
        });
        m.registry.get = () => ({ acts: true });
        await assert.rejects(() => m.loop.run(runArgs(m, { signal: controller.signal })), (err) => err.code === 'actor.task.cancelled');
        assert.strictEqual(m.registry.calls.length, 1, 'no queued action starts after cancellation');
    });

    await ok('a Stop between steps keeps the link of a Codes hand-off an earlier step already answered', async () => {
        const url = 'https://openvibe.codes/run/tasks/tsk_01M4XENCR31NXDJQYDCCW2J9R9';
        const stop = async (handoff) => {
            const controller = new AbortController();
            const m = make({
                smart: [{ tools: [call('lookup', { q: 'codes' })] }, { text: 'Done.' }],
                run: async () => { controller.abort(); return { text: 'Your machine is working on it.', data: { handoff }, sources: [{ url }] }; },
                config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' },
            });
            return m.loop.run(runArgs(m, { signal: controller.signal })).then(() => null, (err) => err);
        };
        const running = await stop({ state: 'running', task_id: 'tsk_01M4XENCR31NXDJQYDCCW2J9R9', url });
        assert.strictEqual(running.code, 'actor.task.cancelled');
        assert.deepStrictEqual(running.handoff, { to: 'codes', state: 'running', task_id: 'tsk_01M4XENCR31NXDJQYDCCW2J9R9', url, unstopped: true }, 'the stopped run keeps the link, still running and marked as not yet stopped: never said stopped');
        const unknown = await stop({ state: 'unknown', task_id: null, url: 'https://openvibe.codes/run' });
        assert.deepStrictEqual([unknown.handoff.state, unknown.handoff.url], ['unknown', 'https://openvibe.codes/run']);
        const ended = await stop({ state: 'succeeded', task_id: 'tsk_01M4XENCR31NXDJQYDCCW2J9R9', url });
        assert.strictEqual(ended.handoff, undefined, 'a hand-off that ended is no link to keep');
    });

    await ok('plan first, then independent tool calls in parallel, then an answer citing each result', async () => {
        const m = make({
            smart: [
                { text: 'Looking in two places.', tools: [call('lookup', { q: 'a' }, 'c1'), call('lookup', { q: 'b' }, 'c2')] },
                { text: 'Both agree: **42** [E1] and **43** [E2].' },
            ],
            run: async (name, input) => {
                await new Promise((r) => setTimeout(r, 40));
                return { text: JSON.stringify({ name, input, url: `https://example.org/${input.q}` }), data: { name, input }, sources: [{ url: `https://example.org/${input.q}`, title: input.q }] };
            },
            config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' },
        });
        let active = 0;
        let peak = 0;
        const baseRun = m.registry.run;
        m.registry.run = async (...a) => { active += 1; peak = Math.max(peak, active); try { return await baseRun(...a); } finally { active -= 1; } };
        const out = await m.loop.run(runArgs(m));
        assert.strictEqual(out.text, 'Both agree: **42** [E1] and **43** [E2].');
        assert.strictEqual(peak, 2, 'both calls ran at once');
        assert.deepStrictEqual(out.evidence.map((e) => e.id), ['E1', 'E2']);
        assert.deepStrictEqual(out.citations, ['E1', 'E2']);
        assert.deepStrictEqual(out.sources, ['https://example.org/a', 'https://example.org/b']);
        assert.strictEqual(out.plan.steps.length, 2);
        assert.deepStrictEqual(out.plan.assumptions, ['a stand-in assumption']);
        const plans = m.events.filter((e) => e.step === 'plan');
        assert.ok(plans.length >= 2 && /Find the facts/.test(plans[0].text), 'the plan is emitted and updated');
        assert.ok(m.events.some((e) => e.step === 'tool_call' && e.tool === 'lookup'));
        assert.ok(m.events.some((e) => e.step === 'tool_result' && /example\.org\/a/.test(e.text)));
        assert.ok(m.meters.length >= 2, 'every model call is metered');
        await m.loop.close(out.state);
    });

    await ok('reordered nested arguments share the third-call stop', async () => {
        const inputs = [
            { q: 'same', filters: { city: 'Oslo', tags: [{ a: 1, b: 2 }] } },
            { filters: { tags: [{ b: 2, a: 1 }], city: 'Oslo' }, q: 'same' },
            { q: 'same', filters: { tags: [{ a: 1, b: 2 }], city: 'Oslo' } },
        ];
        const m = make({ smart: [...inputs.map((args, i) => ({ tools: [call('lookup', args, `order-${i}`)] })), { text: 'Done [E1].' }], config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' } });
        const out = await m.loop.run(runArgs(m));
        assert.strictEqual(m.registry.calls.length, 2);
        assert.deepStrictEqual(m.registry.calls.map((c) => c.input), inputs.slice(0, 2), 'identity must not change tool inputs');
        assert.match(out.stopped, /three times/);
        await m.loop.close(out.state);
    });

    await ok('array order and value types remain different tool inputs', async () => {
        const inputs = [{ q: [1, 2] }, { q: [2, 1] }, { q: ['1', '2'] }];
        const m = make({ smart: [...inputs.map((args, i) => ({ tools: [call('lookup', args, `distinct-${i}`)] })), { text: 'Done [E1].' }], config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' } });
        const out = await m.loop.run(runArgs(m));
        assert.deepStrictEqual(m.registry.calls.map((c) => c.input), inputs);
        assert.strictEqual(out.stopped, 'answer');
        await m.loop.close(out.state);
    });

    await ok('a resumed legacy checkpoint combines counts for reordered arguments', async () => {
        const { snapshot } = require('../server/runtime/checkpoint-state');
        const m = make({ smart: [{ tools: [call('lookup', { filters: { b: 2, a: 1 }, q: 'same' }, 'resumed')] }, { text: 'Done.' }], config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' } });
        const saved = snapshot({
            task: 'Continue the task', tier: 'smart', tools: m.registry.definitions(), allow: new Set(['lookup']),
            messages: [{ role: 'system', content: 'Complete the task.' }, { role: 'user', content: 'Continue the task' }],
            counts: new Map([
                ['lookup|{"q":"same","filters":{"a":1,"b":2}}', 1],
                ['lookup|{"q":"same","filters":{"b":2,"a":1}}', 1],
            ]),
        });
        const out = await m.loop.run(runArgs(m, { resume: { state: saved } }));
        assert.strictEqual(m.registry.calls.length, 0, 'the two earlier executions already used the allowance');
        assert.match(out.stopped, /three times/);
        await m.loop.close(out.state);
    });

    await ok('the loop detector stops the same tool and input on its third call, then answers with what it has', async () => {
        const m = make({
            smart: [
                { tools: [call('lookup', { q: 'same' }, 'c1')] },
                { tools: [call('lookup', { q: 'same' }, 'c2')] },
                { tools: [call('lookup', { q: 'same' }, 'c3')] },
                { text: 'I kept repeating a step, so here is what I have [E1].' },
            ],
            config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' },
        });
        const out = await m.loop.run(runArgs(m));
        assert.strictEqual(m.registry.calls.length, 2, 'the third identical call was not run');
        assert.match(out.stopped, /three times/);
        assert.match(out.text, /\[E1\]/);
        assert.strictEqual(m.models.chats[m.models.chats.length - 1].tools, null, 'the forced answer has no tools');
        await m.loop.close(out.state);
    });

    await ok('the budget stops the next paid call; the answer is what the evidence already supports', async () => {
        let budget = 0.01;
        const m = make({
            smart: [
                { text: 'Working', tools: [call('lookup', { q: 'a' }, 'c1')] },
                { text: 'A second answer that must not be paid for.' },
            ],
            config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' },
        });
        m.budgetLeft = () => budget;
        const base = m.registry.run;
        m.registry.run = async (...a) => { budget = 0; return base(...a); };
        const out = await m.loop.run(runArgs(m));
        assert.match(out.stopped, /budget/);
        assert.strictEqual(out.text, 'Working');
        assert.strictEqual(m.models.chats.length, 3, 'understand + plan + the one tool turn; no further paid call');
        await m.loop.close(out.state);
    });

    await ok('a restored fixed tier is admitted only when the budget can pay for it', async () => {
        const snapshot = () => ({ v: 1, task: 'Find the facts', tier: 'best', baseTier: 'best', fixedTier: true,
            messages: [{ role: 'user', content: 'Find the facts' }],
            plan: { assumptions: [], steps: [{ goal: 'Find the facts', state: 'active' }] } });
        // $0.005 left: the saved best tier (expected $0.020) must not dispatch a turn.
        const poor = make({ smart: [{ text: 'expensive turn' }], config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' } });
        await poor.loop.run(runArgs(poor, { resume: { state: snapshot() }, budgetLeft: () => 0.005 }));
        assert.ok(!poor.models.chats.some((c) => c.tier === 'best'), 'no best-tier call was dispatched on $0.005');
        // Affordable: the saved tier is kept.
        const rich = make({ smart: [{ text: 'kept tier answer' }], config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' } });
        await rich.loop.run(runArgs(rich, { resume: { state: snapshot() }, budgetLeft: () => 1 }));
        assert.ok(rich.models.chats.some((c) => c.tier === 'best'), 'the saved tier runs when the budget can pay');
    });

    await ok('admission prices the actual route: pin, free self-hosted, own-key fallback, and an explicit fork stops', async () => {
        const snapshot = () => ({ v: 1, task: 'Find the facts', tier: 'best', baseTier: 'best', fixedTier: true,
            messages: [{ role: 'user', content: 'Find the facts' }],
            plan: { assumptions: [], steps: [{ goal: 'Find the facts', state: 'active' }] } });
        const CFG = { ACTOR_LOOP_SELF_REFLECTIONS: '0' };
        // An Exchange-pinned route expected to meter $0.08 with $0.005 left: not dispatched, and not downgraded.
        const pinned = make({ smart: [{ text: 'expensive pin turn' }], config: CFG, estimateCall: async () => ({ estimate: 0.08, fallbackEstimate: null, model: 'pin-1' }) });
        await pinned.loop.run(runArgs(pinned, { resume: { state: snapshot() }, budgetLeft: () => 0.005 }));
        assert.ok(!pinned.models.chats.some((c) => c.tier === 'best'), 'the $0.08 pinned route was not dispatched on $0.005');
        assert.ok(!pinned.models.chats.some((c) => c.tier === 'fast' || c.tier === 'smart'), 'no silent downgrade to a cheaper tier');

        // Explicitly free self-hosted route: estimate 0 always admits.
        const free = make({ smart: [{ text: 'free answer' }], config: CFG, estimateCall: async () => ({ estimate: 0, fallbackEstimate: null, model: 'local-1' }) });
        await free.loop.run(runArgs(free, { resume: { state: snapshot() }, budgetLeft: () => 0.005 }));
        assert.ok(free.models.chats.some((c) => c.tier === 'best'), 'a free route runs even with almost nothing left');

        // A paid primary is never admitted on the strength of a cheap fallback: the primary is what is sent first
        // (the fallback, sent only after a 402, is admitted on its own route by the model layer).
        const ownKey = make({ smart: [{ text: 'own key answer' }], config: CFG, estimateCall: async () => ({ estimate: 0.08, fallbackEstimate: 0, model: 'pin-1' }) });
        await ownKey.loop.run(runArgs(ownKey, { resume: { state: snapshot() }, budgetLeft: () => 0.005 }));
        assert.ok(!ownKey.models.chats.some((c) => c.tier === 'best'), 'a $0.08 primary is not sent because a fallback would be cheap');

        // An explicit Best fork that cannot be afforded stops instead of running Economy.
        const forked = make({ smart: [{ text: 'fork answer' }], config: CFG, estimateCall: async () => ({ estimate: 0.08, fallbackEstimate: null, model: 'pin-1' }) });
        await forked.loop.run(runArgs(forked, { fork: { checkpoint: { state: snapshot() }, change: { kind: 'tier', tier: 'best' } }, budgetLeft: () => 0.005 }));
        assert.ok(!forked.models.chats.some((c) => c.tier === 'best'), 'the explicit Best fork was not dispatched unaffordable');
        assert.ok(!forked.models.chats.some((c) => c.tier === 'fast'), 'and did not silently run at the economy tier');
    });

    // ── Item 98 review: admission binds the route actually sent, on every call of a run ─────────────────────────
    // A fake model layer with the real contract: withChoice/withAdmission are async stores, estimateCall prices the
    // route chat() would take, and chat() itself asks the run's admission about the route it is about to send.
    const { AsyncLocalStorage } = require('node:async_hooks');
    const LINK = { provider: 'link', subject: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPT', model: null };
    const PRICEY = { subject: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPT', model: 'pricey' };
    const priceOf = ({ paid = 0.08, unknown = false, local = false, unreachable = false } = {}) => (tier, choice) => {
        if (unreachable) return { tier, provider: 'openvibe-ai', model: 'openvibe', estimate: null, free: false, available: false, code: 'actor.model.unavailable', reason: 'OpenVibe.AI is not configured on this server (no Network client secret)' };
        if (choice && choice.provider === 'link') return { tier, provider: 'link', model: null, estimate: 0, free: true };
        if (local) return { tier, provider: 'local', model: 'local-1', estimate: 0, free: true };
        if (choice && choice.model === 'pricey') return { tier, provider: 'openvibe-ai', model: 'pricey', estimate: paid, free: false };
        return { tier, provider: 'openvibe-ai', model: 'openvibe', estimate: unknown ? null : paid, free: false };
    };
    function routedModels({ price, turns = [], unavailable = [] }) {
        const admitStore = new AsyncLocalStorage();
        const choiceStore = new AsyncLocalStorage();
        const sent = [];
        const refused = [];
        let n = 0;
        const current = () => choiceStore.getStore() || null;
        return {
            sent, refused,
            resolve(tier) { return { tier, provider: 'fake', model: 'fake-1', family: 'fake', available: !unavailable.includes(tier), ...(unavailable.includes(tier) ? { reason: `no ${tier} model here` } : {}) }; },
            withChoice(choice, fn) { return choiceStore.run(choice || null, fn); },
            currentChoice: current,
            withAdmission(admit, fn) { return admitStore.run(admit, fn); },
            async estimateCall({ tier, choice } = {}) { return price(tier, choice !== undefined ? choice : current()); },
            async chat(req) {
                const choice = current();
                const route = price(req.tier, choice);
                // As models.chat: a route that cannot be sent is refused as unavailable before any price is asked.
                if (route.available === false) throw Object.assign(new Error(route.reason), { code: route.code });
                const admit = admitStore.getStore();
                if (admit && !(await admit(route))) {
                    refused.push({ tier: req.tier, choice, route });
                    throw Object.assign(new Error('the task\'s budget cannot pay for this call'), { code: 'actor.budget.exceeded' });
                }
                sent.push({ tier: req.tier, choice, route });
                const r = req.json ? { text: '{}' } : (turns[n++] || { text: 'done' });
                return { ...reply(r), cost_usd: route.estimate || 0 };
            },
        };
    }
    const savedAt = (tier, fixed) => ({ v: 1, task: 'Find the facts', tier, baseTier: tier, fixedTier: fixed,
        messages: [{ role: 'user', content: 'Find the facts' }],
        plan: { assumptions: [], steps: [{ goal: 'Find the facts', state: 'active' }] } });
    const NOREFLECT = { ACTOR_LOOP_SELF_REFLECTIONS: '0' };

    await ok('fresh, resumed and forked runs: no call is sent on a $0.08 route with $0.005 left (understand and plan too)', async () => {
        for (const [name, extra] of [
            ['fresh', {}],
            ['resumed', { resume: { state: savedAt('smart', false) } }],
            ['forked', { fork: { checkpoint: { state: savedAt('smart', false) }, change: { kind: 'tier', tier: 'smart' } } }],
        ]) {
            const models = routedModels({ price: priceOf({ paid: 0.08 }) });
            const m = make({ models, config: NOREFLECT });
            await m.loop.run(runArgs(m, { budgetLeft: () => 0.005, ...extra }));
            assert.deepStrictEqual(models.sent, [], `${name}: nothing was sent on an unaffordable route`);
            assert.strictEqual(m.meters.filter((c) => c > 0).length, 0, `${name}: nothing was metered`);
        }
    });

    await ok('a Day route switched mid-run is repriced, and the route priced is the route sent', async () => {
        let reads = 0;
        const day = { run: async () => null, modelChoice: async () => (++reads === 1 ? LINK : PRICEY) };
        const models = routedModels({ price: priceOf({ paid: 0.08 }), turns: [{ tools: [call('lookup', { q: 'x' })] }, { text: 'never sent' }] });
        const m = make({ models, config: NOREFLECT });
        await m.loop.run(runArgs(m, { resume: { state: savedAt('smart', false) }, budgetLeft: () => 0.005, day }));
        assert.strictEqual(models.sent.length, 1, 'only the call priced on the free Link route went out');
        assert.strictEqual(models.sent[0].choice, LINK, 'the call went on the route it was priced on');
        assert.ok(!models.sent.some((c) => c.choice === PRICEY), 'the $0.08 route the person switched to was not sent on $0.005');
    });

    await ok('known-free routes run at zero remaining without a paid live mean; an unknown cost does not', async () => {
        const paidHistory = { forModel: async () => ({ meanCostUsd: 0.05, n: 20, successRate: 1 }), tools: async () => [] };
        // A restored fixed Best tier on a self-hosted local model: free, so it runs with nothing left.
        const local = routedModels({ price: priceOf({ local: true }), turns: [{ text: 'local answer' }] });
        const m1 = make({ models: local, stats: paidHistory, config: NOREFLECT });
        const out1 = await m1.loop.run(runArgs(m1, { resume: { state: savedAt('best', true) }, budgetLeft: () => 0 }));
        assert.ok(local.sent.some((c) => c.tier === 'best'), 'the free local route ran at $0 left');
        assert.strictEqual(out1.text, 'local answer');
        // A fresh run on the person's computer (Link), chosen by the engine: understand, plan and turns all run at $0.
        const link = routedModels({ price: priceOf({ paid: 0.08 }), turns: [{ text: 'linked answer' }] });
        const m2 = make({ models: link, stats: paidHistory, config: NOREFLECT });
        const out2 = await link.withChoice(LINK, () => m2.loop.run(runArgs(m2, { budgetLeft: () => 0 })));
        assert.strictEqual(out2.text, 'linked answer', 'the Link route answered with nothing left');
        assert.ok(link.sent.length && link.sent.every((c) => c.route.free), 'every call went out on the free route');
        // Unknown cost is not free: nothing is sent at $0, nor with money left (never priced at a tier default).
        for (const left of [0, 0.005]) {
            const unknown = routedModels({ price: priceOf({ unknown: true }) });
            const m3 = make({ models: unknown, config: NOREFLECT });
            await m3.loop.run(runArgs(m3, { resume: { state: savedAt('best', true) }, budgetLeft: () => left }))
                .catch((e) => assert.strictEqual(e.code, 'actor.budget.exceeded'));
            assert.deepStrictEqual(unknown.sent, [], `an unknown-cost Best route is not sent with $${left} left`);
        }
    });

    // Review of 1ac6b436 (money): a capped run sends a call only on a stated price. An unknown price is refused whatever
    // is left (no tier default, no live mean), the run says why, and a stand-in with no card is unknown too.
    await ok('unknown-price-with-positive-budget: no call is sent on a route with no stated price, whatever is left', async () => {
        for (const [name, extra] of [
            ['fresh', {}],
            ['resumed', { resume: { state: savedAt('smart', false) } }],
            ['forked', { fork: { checkpoint: { state: savedAt('smart', false) }, change: { kind: 'tier', tier: 'smart' } } }],
        ]) {
            const models = routedModels({ price: priceOf({ unknown: true }) });
            const m = make({ models, config: NOREFLECT, stats: { forModel: async () => ({ meanCostUsd: 0.0001, n: 20, successRate: 1 }), tools: async () => [] } });
            // Nothing written yet, so the task fails and says why (not an empty "success", not "the budget ran out").
            await assert.rejects(m.loop.run(runArgs(m, { budgetLeft: () => 1, ...extra })),
                (e) => e.code === 'actor.budget.exceeded' && e.unpriced === true && /no known price/.test(e.message), `${name}: refused for its price`);
            assert.deepStrictEqual(models.sent, [], `${name}: nothing was sent on an unpriced route with $1 left`);
            assert.strictEqual(m.meters.filter((c) => c > 0).length, 0, `${name}: nothing was metered`);
        }
        // The same with a model layer that prices nothing itself: a card with a missing field is unknown, not $0.
        const bare = make({ smart: [{ text: 'never sent' }], config: NOREFLECT });
        bare.models.resolve = (tier) => ({ tier, provider: 'fake', model: 'fake-1', family: 'fake', available: true, rates: { input_usd_per_mtok: 1 } });
        await assert.rejects(bare.loop.run(runArgs(bare, { resume: { state: savedAt('smart', false) }, budgetLeft: () => 1 })), (e) => e.unpriced === true);
        assert.ok(!bare.models.chats.some((c) => c.tier === 'smart'), 'a card without an output price does not admit a turn');
        // With an answer already written (a resumed run), that answer is delivered and the stop says the price is unknown.
        const written = routedModels({ price: priceOf({ unknown: true }) });
        const m5 = make({ models: written, config: NOREFLECT });
        const out5 = await m5.loop.run(runArgs(m5, { resume: { state: { ...savedAt('smart', false), lastText: 'What I found so far.' } }, budgetLeft: () => 1 }));
        assert.deepStrictEqual(written.sent, []);
        assert.strictEqual(out5.text, 'What I found so far.');
        assert.match(out5.stopped, /no known price/);
        // Review of 727c693e: a line said before a tool call is not an answer. Fresh, the run says "Let me look that up."
        // with a lookup, and the next turn has no stated price; resumed, the saved text is a question the person
        // answered through ask_person. Neither is delivered as the task's answer: the task fails for its price.
        let pricedNow = true;
        const preamble = routedModels({ price: (tier, choice) => (pricedNow ? priceOf({ paid: 0.0001 })(tier, choice) : priceOf({ unknown: true })(tier, choice)),
            turns: [{ text: 'Let me look that up.', tools: [call('lookup', { q: 'facts' })] }, { text: 'never sent' }] });
        const m6 = make({ models: preamble, config: NOREFLECT, run: (name, input) => { pricedNow = false; return { text: JSON.stringify({ ok: true, name, input }), data: { name, input }, sources: [] }; } });
        await assert.rejects(m6.loop.run(runArgs(m6, { budgetLeft: () => 1 })),
            (e) => e.code === 'actor.budget.exceeded' && e.unpriced === true && /no known price/.test(e.message), 'a preamble before a tool call is not delivered');
        assert.ok(!preamble.sent.some((c) => c.route.estimate == null), 'nothing went out on the unpriced route');
        const asked = routedModels({ price: priceOf({ unknown: true }) });
        const m7 = make({ models: asked, config: NOREFLECT });
        const askedState = { ...savedAt('smart', false), lastText: 'I need your preferred city.', messages: [
            { role: 'user', content: 'Find the facts' },
            { role: 'assistant', content: 'I need your preferred city.', tool_calls: [call('ask_person', { text: 'Which city?' }, 'ask_1')] },
            { role: 'tool', tool_call_id: 'ask_1', content: '{"waiting":true}' },
            { role: 'user', content: 'The person answered: Berlin' },
        ] };
        await assert.rejects(m7.loop.run(runArgs(m7, { resume: { state: askedState }, budgetLeft: () => 1 })),
            (e) => e.code === 'actor.budget.exceeded' && e.unpriced === true, 'a question already answered is not delivered as the answer');
        assert.deepStrictEqual(asked.sent, []);
        // Uncapped, the same unpriced route runs: the rule is the cap's, not a ban on the route.
        const open = routedModels({ price: priceOf({ unknown: true }), turns: [{ text: 'uncapped answer' }] });
        const m4 = make({ models: open, config: NOREFLECT });
        const out4 = await m4.loop.run(runArgs(m4, { resume: { state: savedAt('smart', false) }, budgetLeft: () => Infinity }));
        assert.strictEqual(out4.text, 'uncapped answer');
    });

    // Review of 40120cd7 (task-turns): a route the model layer cannot send is unavailable, and a capped run fails in
    // those words; the loop's own admission must not turn it into "no known price".
    await ok('unreachable-route-is-unavailable: a capped run on a route that cannot be sent fails as unavailable', async () => {
        for (const [name, extra] of [
            ['fresh', {}],
            ['resumed', { resume: { state: savedAt('smart', false) } }],
            ['fixed', { resume: { state: savedAt('best', true) } }],
        ]) {
            const models = routedModels({ price: priceOf({ unreachable: true }) });
            const m = make({ models, config: NOREFLECT });
            await assert.rejects(m.loop.run(runArgs(m, { budgetLeft: () => 1, ...extra })),
                (e) => e.code === 'actor.model.unavailable' && /OpenVibe\.AI is not configured/.test(e.message) && e.unpriced !== true, `${name}: unavailable, not unpriced`);
            assert.deepStrictEqual(models.sent, [], `${name}: nothing was sent`);
            assert.strictEqual(m.meters.filter((c) => c > 0).length, 0, `${name}: nothing was metered`);
        }
    });

    await ok('a live mean of a shared model id never makes a paid route look cheaper than its card', async () => {
        const cheapShared = { forModel: async () => ({ meanCostUsd: 0.0004, n: 20, successRate: 1 }), tools: async () => [] };
        const models = routedModels({ price: priceOf({ paid: 0.08 }) });
        const m = make({ models, stats: cheapShared, config: NOREFLECT });
        await m.loop.run(runArgs(m, { resume: { state: savedAt('best', true) }, budgetLeft: () => 0.005 }));
        assert.deepStrictEqual(models.sent, [], 'the $0.08 route was not admitted on a $0.0004 shared mean');
    });

    await ok('a fixed tier that is unavailable stops the run instead of running another tier', async () => {
        const resumed = routedModels({ price: priceOf({ paid: 0 }), unavailable: ['best'] });
        const m1 = make({ models: resumed, config: NOREFLECT });
        await assert.rejects(m1.loop.run(runArgs(m1, { resume: { state: savedAt('best', true) }, budgetLeft: () => 1 })),
            (e) => e.code === 'actor.model.unavailable' && /best/.test(e.message));
        assert.deepStrictEqual(resumed.sent, [], 'nothing ran at Smart in its place');
        const forked = routedModels({ price: priceOf({ paid: 0 }), unavailable: ['best'] });
        const m2 = make({ models: forked, config: NOREFLECT });
        await assert.rejects(m2.loop.run(runArgs(m2, { fork: { checkpoint: { state: savedAt('smart', false) }, change: { kind: 'tier', tier: 'best' } }, budgetLeft: () => 1 })),
            (e) => e.code === 'actor.model.unavailable');
        assert.deepStrictEqual(forked.sent, [], 'a fork to an unavailable Best never runs Smart');
    });

    await ok('a fixed tier is not escalated after a failed check', async () => {
        const models = routedModels({ price: priceOf({ paid: 0 }), turns: [{ text: 'first answer' }, { text: 'escalated answer' }] });
        const m = make({ models, config: NOREFLECT });
        const out = await m.loop.run(runArgs(m, { mode: 'best', fork: { checkpoint: { state: savedAt('smart', false) }, change: { kind: 'tier', tier: 'smart' } }, budgetLeft: () => 1 }));
        assert.strictEqual(out.state.fixedTier, true);
        const esc = await m.loop.escalate(out, ['an unsupported claim']);
        assert.strictEqual(esc, null, 'no rung up from a tier the person fixed');
        assert.strictEqual(out.state.tier, 'smart');
        assert.ok(!models.sent.some((c) => c.tier === 'best'), 'nothing ran at Best');
    });

    // budget-and-settlement (plan 258): a work turn whose reasoning ate its allowance goes through the real models layer
    // on a stand-in provider. The first call is counted at once; the retry is admitted only on what the budget has left
    // after it; a retry that fails or is cancelled still settles the first call's cost; nothing is counted twice.
    const ATE = { text: '', finish: 'length', out: 6024 };
    async function settled(replies, { budget = 1, signal = undefined } = {}) {
        const { createModels } = require('../server/runtime/models');
        const { RATES } = require('../server/agents/catalog');
        const { priceUsage } = require('../server/agents/providers');
        const calls = [];
        const fetchImpl = async (url, opts = {}) => {
            if (String(url).endsWith('/models')) return { ok: true, status: 200, json: async () => ({ data: [{ id: 'gpt-5.1' }] }) };
            const body = JSON.parse(opts.body);
            calls.push(body);
            let r = replies[Math.min(calls.length - 1, replies.length - 1)];
            if (typeof r === 'function') r = await r();
            if (r.status) return { ok: false, status: r.status, headers: { get: () => null }, text: async () => '{"error":{"message":"upstream broke"}}', json: async () => ({ error: { message: 'upstream broke' } }) };
            const j = { model: body.model, choices: [{ message: { role: 'assistant', content: r.text }, finish_reason: r.finish }], usage: { prompt_tokens: 1000, completion_tokens: r.out } };
            return { ok: true, status: 200, text: async () => JSON.stringify(j), json: async () => j };
        };
        const env = { NODE_ENV: 'test', ACTOR_OPENAI_API_KEY: 'oa', ACTOR_OPENAI_BASE_URL: 'https://openai.test/v1' };
        const real = createModels({ config: configLib.load(env), rates: RATES, fetchImpl, log: { warn() {}, log() {} } });
        await real.warm();
        const rates = real.resolve('smart').rates;
        const fast = { kind: 'answer', risk: 'low', facts: { given: [], lookup: ['the facts', 'their sources'], derive: [] }, assumptions: [], steps: [{ goal: 'Find the facts' }, { goal: 'Answer the person' }] };
        // The understand and plan passes are free stand-ins; every other turn is the real layer on the smart tier.
        const models = {
            resolve: (tier) => ({ tier, provider: 'openai', model: 'gpt-5.1', family: 'openai', available: true, rates }),
            chat: (req) => (req.tier === 'fast' ? Promise.resolve({ ...reply({ text: JSON.stringify(fast) }), cost_usd: 0 }) : real.chat({ ...req, tier: 'smart' })),
        };
        const loop = createLoop({ config: configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0' }), models, registry: fakeRegistry(), log: { warn() {}, log() {} } });
        let spent = 0;
        const meters = [];
        const out = await loop.run({
            task: 'Explain the tides', requester: 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT', taskId: 'tsk_01JAB2C3D4E5F6G7H8J9K0MNPQ', mode: 'balanced', signal,
            emit: async () => {}, meter: async (c) => { meters.push(c); spent += Number(c) || 0; }, budgetLeft: () => budget - spent,
        }).then((o) => ({ ok: o }), (err) => ({ err }));
        if (out.ok) await loop.close(out.ok.state);
        return { calls, meters, spent, out, cost: (o) => priceUsage(rates, { input: 1000, output: o }) };
    }

    await ok('budget-and-settlement: a budget the first call used up admits no retry, and that call is counted once', async () => {
        const probe = await settled([{ text: 'x', finish: 'stop', out: 6024 }]);
        const first = probe.cost(6024);
        const s = await settled([ATE, { text: 'never paid', finish: 'stop', out: 900 }], { budget: first });
        assert.strictEqual(s.calls.length, 1, 'no second paid call past the budget');
        assert.ok(Math.abs(s.spent - first) < 1e-12, `the first call counted once: ${s.spent} vs ${first}`);
    });

    await ok('budget-and-settlement: an admitted retry settles both calls exactly, nothing twice', async () => {
        const s = await settled([ATE, { text: 'The Moon pulls the sea.', finish: 'stop', out: 900 }]);
        assert.strictEqual(s.calls.length, 2);
        assert.strictEqual(s.calls[1].max_completion_tokens, 5000 + 4096 + 1024);
        const want = s.cost(6024) + s.cost(900);
        assert.ok(Math.abs(s.spent - want) < 1e-12, `both calls, once: ${s.spent} vs ${want}`);
        assert.ok(s.out.ok && /Moon/.test(s.out.ok.text));
    });

    await ok('budget-and-settlement: a retry refused or cancelled still settles the first call\'s cost', async () => {
        const refused = await settled([ATE, { status: 400 }]);
        assert.strictEqual(refused.calls.length, 2);
        assert.ok(refused.out.err, 'the failure reaches the caller');
        assert.ok(Math.abs(refused.spent - refused.cost(6024)) < 1e-12, `refused: ${refused.spent}`);
        const ac = new AbortController();
        const cancelled = await settled([ATE, () => { ac.abort(); const e = new Error('aborted'); e.name = 'AbortError'; throw e; }], { signal: ac.signal });
        assert.strictEqual(cancelled.calls.length, 2);
        assert.ok(cancelled.out.err, 'the cancel reaches the caller');
        assert.ok(Math.abs(cancelled.spent - cancelled.cost(6024)) < 1e-12, `cancelled: ${cancelled.spent}`);
    });

    await ok('reflection before delivery: a draft is challenged, a tool is fetched, the final answer cites it', async () => {
        const m = make({
            smart: [
                { text: 'A draft with a price but no evidence.' },
                { tools: [call('lookup', { q: 'price' }, 'c1')] },
                { text: 'The price is **42** [E1].' },
            ],
            config: { ACTOR_LOOP_SELF_REFLECTIONS: '1' },
        });
        const out = await m.loop.run(runArgs(m));
        assert.strictEqual(m.models.chats.length, 5, 'understand + plan + draft + tool turn + final');
        assert.match(String(m.models.chats[3].messages[m.models.chats[3].messages.length - 1].content), /Reflect before this is delivered/);
        assert.strictEqual(out.text, 'The price is **42** [E1].');
        assert.deepStrictEqual(out.citations, ['E1']);
        await m.loop.close(out.state);
    });

    await ok('there is no 10-turn cap: twelve distinct tool turns still finish', async () => {
        let i = 0;
        const m = make({
            smart: () => (i < 12 ? { tools: [call('lookup', { q: `q${i++}` })] } : { text: 'Done after twelve turns [E1].' }),
            config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' },
        });
        const out = await m.loop.run(runArgs(m));
        assert.strictEqual(m.registry.calls.length, 12);
        assert.strictEqual(out.turns, 13, 'twelve tool turns plus the answer');
        assert.strictEqual(out.stopped, 'answer');
        await m.loop.close(out.state);
    });

    await ok('artifacts a tool made travel in the result and in its event, once each', async () => {
        const task = 'tsk_01JAB2C3D4E5F6G7H8J9K0MNPQ';
        const chart = { kind: 'chart', name: 'revenue.svg', mime: 'image/svg+xml', url: `https://openvibe.actor/api/v1/tasks/${task}/artifacts/med_${'A'.repeat(26)}`, size: 640 };
        const notes = { kind: 'file', name: 'notes.md', mime: 'text/markdown', url: `https://openvibe.actor/api/v1/tasks/${task}/artifacts/med_${'B'.repeat(26)}`, size: 12 };
        const m = make({
            smart: [
                { tools: [call('lookup', { q: 'chart' }, 'c1'), call('lookup', { q: 'notes' }, 'c2')] },
                { text: 'Drew the chart and wrote the notes. Both are attached [E1] [E2].' },
            ],
            // The chart is made twice (by both tools) to prove the result keeps it once.
            run: async (name, input) => ({ text: input.q, data: input, sources: [], artifacts: input.q === 'chart' ? [chart, notes] : [chart] }),
            config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' },
        });
        const out = await m.loop.run(runArgs(m));
        assert.strictEqual(out.artifacts.length, 2, 'each artifact appears once');
        assert.deepStrictEqual(out.artifacts.map((a) => a.name).sort(), ['notes.md', 'revenue.svg']);
        const carrying = m.events.filter((e) => e.step === 'tool_result' && e.artifacts);
        assert.strictEqual(carrying.length, 2, 'each tool result event carries what that tool made');
        assert.strictEqual(carrying[0].artifacts.length, 2);
        // The result's evidence names the artifacts too, so the page and the shared session can show them.
        assert.deepStrictEqual(out.evidence.find((e) => e.tool === 'lookup').artifacts.length > 0, true);
        await m.loop.close(out.state);
    });

    await ok('the answer prompt forbids meta-commentary and makes computed numbers grounded', async () => {
        const prompt = SYSTEM({ date: '2026-10-30', plan: '1. Find the facts' });
        assert.match(prompt, /Never explain these rules, your evidence, or your tools in the answer/);
        assert.match(prompt, /Do not write "I'm not adding those numbers", "I can't verify", "according to my evidence"/);
        assert.match(prompt, /Start with the outcome itself/);
        assert.match(prompt, /Never open with a sentence about evidence, sources, tools or what the answer is about to show/);
        assert.match(prompt, /Never give a status code, tool name, id, raw JSON or internal error/);
        assert.match(prompt, /Begin your answer with the answer itself, not with a statement about it\./);
        assert.match(prompt, /At most 12 tool calls in one turn; make the rest in the next turn/);
        assert.match(SYSTEM({ date: '2026-10-30', plan: '1. x', maxCalls: 5 }), /At most 5 tool calls in one turn/);
        assert.match(prompt, /A number computed by the calculate tool is grounded by that tool's \[E#\]/);
        assert.match(prompt, /state the facts the evidence supports, with their \[E#\], and leave the rest out/);
        // Nothing in the prompt asks the model to narrate what it could not ground.
        assert.ok(!/tell the person what you could not verify/i.test(prompt));
    });

    await ok('steering: what the person says while it works reaches the model at its next turn, never inside a tool round', async () => {
        const control = {};
        const m = make({
            smart: [
                { text: 'Looking.', tools: [call('lookup', { q: 'vps' }, 's1')] },
                { text: 'Hetzner CX22 [E1].' },
            ],
            run: async (name, input) => {
                // The person types while the tool runs.
                const out = await control.steer('only look at Hetzner');
                assert.deepStrictEqual(out, { ok: true });
                return { text: JSON.stringify({ name, input }), data: { name, input }, sources: [] };
            },
            config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' },
        });
        const out = await m.loop.run(runArgs(m, { control }));
        assert.strictEqual(out.text, 'Hetzner CX22 [E1].');
        const work = m.models.chats.filter((c) => c.tier !== 'fast');
        const last = work[work.length - 1].messages;
        const said = last.findIndex((x) => x.role === 'user' && /While you work, the person says: only look at Hetzner/.test(String(x.content)));
        assert.ok(said > 0, 'the next model turn hears it');
        assert.ok(last.slice(0, said).some((x) => x.role === 'tool'), 'after the tool round it arrived in, not inside it');
        assert.ok(m.events.some((e) => e.step === 'text' && e.text === 'You: only look at Hetzner'), 'the steps show it as the person\'s');
        const emitted = m.events.find((e) => e.text === 'You: only look at Hetzner');
        assert.deepStrictEqual(emitted.trajectory, { role: 'steer', text: 'only look at Hetzner' }, 'the actual control attests the human source');
        const { buildTrajectory } = require('../server/agents/atif');
        const traj = buildTrajectory({ id: 'tsk_runtime', task: 'Find a fixture.', result: { answer: out.text } }, m.events);
        assert.ok(traj.steps.some((e) => e.source === 'user' && e.message === 'only look at Hetzner'));
        assert.deepStrictEqual(await control.steer('   '), { ok: false, reason: 'nothing was said' });
        await m.loop.close(out.state);
    });

    await ok('a reviewed answer is delivered once: the draft and the review talk are never steps (11-17, 11-21)', async () => {
        const draft = 'The agent is up and answering; ov-node-01 is offline, last seen at 14:02 with 3 desks free and the build queue empty, so a run there would start now. '.repeat(6).trim();
        const reviewed = 'Checked by openvibe-ai (same family): every claim is supported by E1.\n\n**Final answer**\n\nThe agent is up; ov-node-01 is offline [E1].';
        const m = make({ smart: [{ text: draft }, { text: reviewed }], config: { ACTOR_LOOP_SELF_REFLECTIONS: '2' } });
        const out = await m.loop.run(runArgs(m));
        assert.strictEqual(out.text, 'The agent is up; ov-node-01 is offline [E1].');
        const texts = m.events.filter((e) => e.step === 'text');
        assert.strictEqual(texts.length, 0, `no draft and no "Checked by" note in the chat (${texts.map((e) => e.text.slice(0, 40)).join(' | ')})`);
        assert.match((out.state && out.state.brain && out.state.brain.selfCheck) || '', /^Checked by/, 'the review notes stay on the run');
        await m.loop.close(out.state);
    });

    await ok('a quick ask ("Test", "Search Google") gets no planner call, no plan card and no review: understand + one call (11-21)', async () => {
        const m = make({ fast: { kind: 'answer', risk: 'low', facts: { given: [], lookup: [], derive: [] }, assumptions: [] }, smart: [{ text: 'Working. What should I do?' }, { text: 'must not run' }] });
        const out = await m.loop.run(runArgs(m, { task: 'Test' }));
        assert.strictEqual(out.text, 'Working. What should I do?');
        assert.deepStrictEqual(m.models.chats.map((c) => c.tier), ['fast', 'smart'], 'understand, then the answer: no planner, no review');
        assert.strictEqual(m.events.filter((e) => e.step === 'plan').length, 0, 'no "Plan · 0 of 1" card');
        await m.loop.close(out.state);
    });

    await ok('a reply that asks the person something is not reviewed: one call, the turn is theirs (11-21)', async () => {
        const ask = 'What should I search for? Give me the words and I will run them.';
        const m = make({ smart: [{ text: ask }, { text: 'a review that must not run' }], config: { ACTOR_LOOP_SELF_REFLECTIONS: '2' } });
        const out = await m.loop.run(runArgs(m));
        assert.strictEqual(out.text, ask);
        assert.strictEqual(m.events.filter((e) => e.step === 'text').length, 0, 'the question is said once, as the answer');
        await m.loop.close(out.state);
    });

    await ok('a reflection written out before a "Final answer" heading is the check, not the answer (2026-11-01)', async () => {
        const leaked = 'None of the claims in the existing draft are live facts, so no evidence is required, no tools need to be called.\n\n'
            + '**Claim-by-claim reflection**\n\nYour rule applies to:\n\n- Prices\n- Scores or standings\n\nThe draft I gave earlier only contains:\n\n- Descriptions of my capabilities\n\n'
            + 'Therefore:\n\n- There are **no claims that need tool-backed evidence or [E#] citations**.\n\n'
            + '**Final answer (unchanged in substance, now with your constraints in mind)**\n\n'
            + 'I can help you think, create, fix, and decide.\n\nIf you tell me what you are working on, I can start.';
        assert.strictEqual(withoutMeta(leaked), 'I can help you think, create, fix, and decide.\n\nIf you tell me what you are working on, I can start.');
        assert.match(splitCheck(leaked).check, /^None of the claims/);
        assert.match(splitCheck(leaked).check, /no claims that need tool-backed evidence/);
        // A heading named "Final answer" in an answer that has no check before it stays as it is.
        const plain = 'Here are the scores.\n\n## Final answer\nArsenal won 2–1 [E1].';
        assert.strictEqual(splitCheck(plain).text, plain);
        assert.strictEqual(splitCheck('Final answer: 42 [E1].').text, 'Final answer: 42 [E1].');
    });

    await ok('a grounding preamble or postamble is dropped, a cited fact paragraph is not', async () => {
        assert.strictEqual(
            withoutMeta('**All numbers below are backed by tool results.**\n\n## Answer\nThe price is **42** [E1].'),
            '## Answer\nThe price is **42** [E1].',
        );
        assert.strictEqual(
            withoutMeta('The price is **42** [E1].\n\nAccording to my evidence, every live fact here is grounded.'),
            'The price is **42** [E1].',
        );
        assert.strictEqual(
            withoutMeta('The price is **42** [E1], backed by the exchange feed.'),
            'The price is **42** [E1], backed by the exchange feed.',
            'a cited sentence is the answer, not meta-talk',
        );
        assert.strictEqual(withoutMeta('One fact [E1].\n\nAnother fact [E2].'), 'One fact [E1].\n\nAnother fact [E2].');
        assert.strictEqual(
            withoutMeta('**This run demonstrates how I combine lookups, with every live number grounded in tool results.**\n\nBerlin is **8.1 °C** [E1].'),
            'Berlin is **8.1 °C** [E1].',
        );

        const m = make({
            smart: [{ text: '**This run demonstrates everything, all backed by tool results.**\n\nThe price is **42** [E1].' }],
            config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' },
        });
        const out = await m.loop.run(runArgs(m));
        assert.strictEqual(out.text, 'The price is **42** [E1].', 'the delivered answer is the answer');
        await m.loop.close(out.state);
    });

    await ok('a turn with more tool calls than the cap runs the first twelve and tells the model to make the rest next turn', async () => {
        const tools = Array.from({ length: 14 }, (_, i) => call('lookup', { q: `q${i}` }, `c${i}`));
        const m = make({
            smart: [{ tools }, { text: 'Done [E1].' }],
            config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' },
        });
        const out = await m.loop.run(runArgs(m));
        assert.strictEqual(m.registry.calls.length, 12, 'twelve ran');
        const skipped = m.events.filter((e) => e.step === 'tool_result' && /make the rest in the next turn/.test(String(e.text)));
        assert.strictEqual(skipped.length, 2, 'the other two were refused with the way forward');
        assert.strictEqual(skipped[0].is_error, true);
        await m.loop.close(out.state);
    });

    // Plan 1.7 (12-11): open work keeps the run going. The model keeps a work list; an answer while items are open is
    // reminded (at most twice in a row with nothing closed); a waiting item is the person's turn, not open work.
    const workCall = (items, id) => call('work_list', { items }, id);
    // Every model call carries the whole history: count the reminders in the longest one.
    const nudgesIn = (m) => m.models.chats.reduce((a, c) => (c.messages.length > a.length ? c.messages : a), []).filter((msg) => msg.role === 'user' && /still open on your work list/.test(String(msg.content)));

    await ok('an answer with open work is reminded, and the run goes on until the list is done', async () => {
        const m = make({
            smart: [
                { tools: [workCall([{ text: 'Fix the footer', state: 'open' }, { text: 'Fix the header', state: 'open' }], 'w1')] },
                { tools: [call('lookup', { q: 'footer' }, 'l1')] },
                { text: 'The footer is fixed [E1].' },
                { tools: [workCall([{ text: 'Fix the footer', state: 'done' }, { text: 'Fix the header', state: 'open' }], 'w2'), call('lookup', { q: 'header' }, 'l2')] },
                { tools: [workCall([{ text: 'Fix the footer', state: 'done' }, { text: 'Fix the header', state: 'done' }], 'w3')] },
                { text: 'Both are fixed [E1] [E2].' },
            ],
            config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' },
        });
        const out = await m.loop.run(runArgs(m));
        assert.ok(m.models.chats.some((c) => (c.tools || []).some((t) => t.function.name === 'work_list')), 'the tool is offered');
        const nudges = nudgesIn(m);
        assert.strictEqual(nudges.length, 1, 'one reminder');
        assert.match(nudges[0].content, /^2 items are still open on your work list; the next: Fix the footer\. Keep going/);
        assert.deepStrictEqual(m.registry.calls.map((c) => c.input.q), ['footer', 'header'], 'it went on and did the second');
        assert.match(out.text, /Both are fixed/);
        assert.deepStrictEqual({ open: out.work.open, nudges: out.work.nudges }, { open: 0, nudges: 1 });
        assert.ok(m.events.some((e) => e.step === 'plan' && /Open work:\n✓ Fix the footer\n· Fix the header/.test(String(e.text))), 'the plan shows the list');
    });

    await ok('two reminders with nothing closed end the run with the work still open', async () => {
        const m = make({
            smart: [{ tools: [workCall([{ text: 'Write the report', state: 'open' }], 'w1')] }, { text: 'Here is a start.' }, { text: 'Still a start.' }, { text: 'Only a start.' }, { text: 'never asked' }],
            config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' },
        });
        const out = await m.loop.run(runArgs(m));
        assert.strictEqual(nudgesIn(m).length, 2, 'reminded twice');
        assert.match(out.text, /Only a start/);
        assert.deepStrictEqual({ open: out.work.open, nudges: out.work.nudges }, { open: 1, nudges: 2 });
    });

    await ok('an item waiting on the person is not open work: the question ends the turn', async () => {
        const m = make({
            smart: [{ tools: [workCall([{ text: 'Done part', state: 'done' }, { text: 'Pick a colour', state: 'waiting', why: 'the person picks' }], 'w1')] }, { text: 'Which colour do you want?' }],
            config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' },
        });
        const out = await m.loop.run(runArgs(m));
        assert.strictEqual(nudgesIn(m).length, 0);
        assert.match(out.text, /Which colour/);
        assert.strictEqual(out.work.open, 0);
    });

    await ok('a product turn that names its tools is never offered the work list (its allow-list is not widened)', async () => {
        const m = make({ smart: [{ text: 'Hi.' }], config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' } });
        await m.loop.run(runArgs(m, { allowedTools: ['lookup'] }));
        assert.ok(m.models.chats.every((c) => !(c.tools || []).some((t) => t.function.name === 'work_list')));
    });

    await ok('a run that keeps no list ends at its answer as before, and the list survives a checkpoint', async () => {
        const m = make({ smart: [{ tools: [call('lookup', { q: 'x' }, 'l1')] }, { text: 'Found it [E1].' }], config: { ACTOR_LOOP_SELF_REFLECTIONS: '0' } });
        const out = await m.loop.run(runArgs(m));
        assert.strictEqual(nudgesIn(m).length, 0);
        assert.strictEqual(out.work, null);
        const cs = require('../server/runtime/checkpoint-state');
        const back = cs.restore(cs.snapshot({ task: 't', tier: 'smart', messages: [], work: [{ text: 'A', state: 'open' }], workHeld: { nudges: 1, inARow: 1, lastOpen: 1 } }));
        assert.deepStrictEqual(back.work, [{ text: 'A', state: 'open' }]);
        assert.deepStrictEqual(back.workHeld, { nudges: 1, inARow: 1, lastOpen: 1 });
        assert.deepStrictEqual(back.brain.work, [{ text: 'A', state: 'open' }]);
    });

    if (results.length) { console.log(`\n${results.length} failed`); process.exit(1); }
    console.log('\nall passed');
})();
