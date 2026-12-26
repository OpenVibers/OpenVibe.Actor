'use strict';
/**
 * Plan 249, "Preserve task evidence when switching models": every model call on a task's receipt says why it ended, so
 * the switches that happen in production carry their reason. Over a stand-in OpenVibe.AI (the production router path)
 * with the real models, loop and receipt:
 *   - the loop's step-up after a failed check: the call whose answer was turned down reads failed_check, the
 *     stronger tier's call after it reads answered, and the step on the page says the check turned the answer down;
 *   - the free allowance spent, the person's own key answering: the allowance call reads unavailable and counts in
 *     no total;
 *   - a refusal, a cancel, an outage, a cut call; notes from before this change list nothing; the list is bounded;
 *   - a failed call at the 500-call cap folds the oldest call like any other, never drops a counted one;
 *   - the mark lands on the call that wrote the answer, not on a later reflection that gave nothing, and the step
 *     names that call's model;
 *   - a task whose last answer the check turns down (no pass left) fails with that call marked on its stored receipt.
 *   node test/call-ends-receipt.test.js
 */
const assert = require('assert');
const { load } = require('../server/config');
const { createModels, endOfCall, endOfFailure, AI_PROVIDER } = require('../server/runtime/models');
const { createLoop } = require('../server/runtime/loop');
const { receiptOf, RECEIPT_CALLS } = require('../server/tasks/engine');

const subject = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const env = { NODE_ENV: 'production', OV_NETWORK_INTERNAL_URL: 'https://network.test', OV_OAUTH_CLIENT_SECRET: 'fixture-secret' };
const SPENT = { error: { code: 'ai.allowance_spent', message: `The free AI allowance for ${subject} is spent.` } };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const answer = (model, content) => ({ model, choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3 } });
const quiet = { warn() {}, log() {}, error() {} };
const ROUTER_PRICE = 0.001;

function stand(reply) {
    const calls = [];
    const fetchImpl = async (url, opts = {}) => {
        const u = String(url);
        if (u.endsWith('/oauth/token')) return json(200, { access_token: 'fixture-token', expires_in: 300 });
        const body = opts.body ? JSON.parse(opts.body) : null;
        calls.push({ url: u, headers: opts.headers || {}, body });
        if (u.includes('/api/v1/allowed-keys/')) return json(200, { subject, providers: ['anthropic'] });
        return reply({ url: u, headers: opts.headers || {}, body });
    };
    const real = createModels({ config: load(env), fetchImpl, log: quiet });
    // A capped run sends a call only on a stated price (Actor #859), and no card here prices OpenVibe.AI's router. This
    // stand-in OpenVibe.AI states one price for the router route, both to the loop's pricing of the next call and to the
    // admission models.chat asks right before it sends; every other route is priced as before.
    const stated = (route) => (route && route.provider === AI_PROVIDER && route.available !== false && route.estimate == null
        ? { ...route, estimate: ROUTER_PRICE, free: false } : route);
    const models = Object.create(real);
    models.estimateCall = async (args) => stated(await real.estimateCall(args));
    models.withAdmission = (admit, fn) => real.withAdmission(typeof admit === 'function' ? (route) => admit(stated(route)) : admit, fn);
    return { calls, models };
}

const results = [];
// process.stdout, not console: test/helpers/boot (the engine check below) captures console for its own runs.
const say = (line) => process.stdout.write(`${line}\n`);
const ok = async (name, fn) => { try { await fn(); say(`  ✓ ${name}`); } catch (e) { results.push(e); say(`  ✗ ${name}\n      ${(e.stack || String(e)).split('\n').slice(0, 8).join('\n      ')}`); } };

(async () => {
    await ok('the step-up after a failed check: the turned-down call reads failed_check, the stronger call answered', async () => {
        // Each tier names its own model on the router, so the receipt shows which model each call really used.
        const { models } = stand(({ body }) => {
            const model = String((body && (body.model || (body.input && body.input.model))) || 'openvibe');
            return json(200, answer(`model-for-${model}`, 'The price is $3 [E1].'));
        });
        const receipt = [];
        const events = [];
        const registry = { definitions: () => [], run: async () => ({ text: '{}' }) };
        // What the tier choice has learned: the smart tier's model does this well, the best tier's not yet, so the run
        // answers on smart (as a "best" task often does), and the step-up has a rung to climb.
        const stats = {
            tools: async () => [],
            forModel: async (model) => (model === 'openvibe/balanced' ? { n: 20, successRate: 1, meanCostUsd: 0 } : { n: 20, successRate: 0, meanCostUsd: 0 }),
        };
        const loop = createLoop({ config: load({ ...env, ACTOR_LOOP_SELF_REFLECTIONS: '0', ACTOR_LOOP_CHECK_REFLECTIONS: '0' }), models, registry, log: quiet, stats });
        await models.withMetering({ taskId: 'tsk_01JZ0000000000000000000AAA', task: 'actor.task', startedAt: Date.now(), seq: 0, receipt }, async () => {
            const out = await loop.run({
                task: 'What does it cost?', requester: `user:${subject}`, taskId: 'tsk_01JZ0000000000000000000AAA', mode: 'best',
                emit: async (e) => events.push(e), meter: async () => {}, budgetLeft: () => 1,
            });
            const before = receipt.length;
            const answeredBy = receipt[before - 1];
            assert.strictEqual(answeredBy.ended, 'answered', 'the answer call ended with its answer');
            assert.deepStrictEqual([answeredBy.tier, answeredBy.model], ['smart', 'model-for-openvibe/balanced'], 'it ran on smart');
            const revised = await loop.escalate(out, [{ claim: 'the price' }]);
            assert.ok(revised, 'the step-up ran');
            assert.strictEqual(answeredBy.ended, 'failed_check', 'the call whose answer the check turned down says so');
            assert.ok(receipt.length > before, 'the stronger tier made its own call');
            assert.deepStrictEqual([receipt[receipt.length - 1].tier, receipt[receipt.length - 1].model], ['best', 'model-for-openvibe/auto'], 'a different model answered');
            assert.strictEqual(receipt[receipt.length - 1].ended, 'answered');
            const step = events.find((e) => e.step === 'escalation');
            assert.ok(step, 'the step-up is on the page');
            assert.match(step.text, new RegExp(`^The check turned down the answer from ${answeredBy.model.replace(/[/.]/g, '\\$&')}\\. Tried a stronger model for this step \\(from smart to best\\)\\.$`));
            // The engine's plain revision pass (no rung left) is the twin path: the stronger answer, turned down too, says so.
            const stronger = receipt[receipt.length - 1];
            assert.strictEqual(await loop.escalate(revised, [{ claim: 'the price' }]), null, 'no second step-up');
            await loop.revise(revised, [{ claim: 'the price' }]);
            assert.strictEqual(stronger.ended, 'failed_check');
            assert.strictEqual(answeredBy.ended, 'failed_check', 'and the first one still does');
            await loop.close(out.state);
        });
        const r = receiptOf(receipt);
        const at = r.calls.findIndex((c) => c.ended === 'failed_check');
        assert.ok(at >= 0, JSON.stringify(r.calls));
        assert.deepStrictEqual(r.calls[at], { tier: 'smart', model: receipt.find((c) => c.ended === 'failed_check').model, rung: 'allowance', ended: 'failed_check' });
        assert.ok(r.calls.slice(at + 1).some((c) => c.tier === 'best' && c.model === 'model-for-openvibe/auto'), 'and the stronger call after it');
        assert.strictEqual(r.calls[r.calls.length - 1].ended, 'answered', 'the last answer stands as answered');
        assert.strictEqual(r.calls.length, receipt.length, 'every call is listed');
    });

    await ok('the free allowance spent, the own key answering: the allowance call reads unavailable and counts in no total', async () => {
        const { models } = stand(({ headers }) => (headers['x-openvibe-credential'] ? json(200, answer('anthropic/claude', 'on your key')) : json(402, SPENT)));
        const receipt = [];
        const r = await models.withMetering({ taskId: 'tsk_x', task: 'actor.task', startedAt: Date.now(), seq: 0, receipt }, () =>
            models.chat({ tier: 'smart', subject, messages: [{ role: 'user', content: 'hi' }] }));
        assert.strictEqual(r.own_key, 'anthropic');
        assert.deepStrictEqual(receipt.map((c) => [c.rung, c.ended, !!c.failed]), [['allowance', 'unavailable', true], ['key', 'answered', false]]);
        const out = receiptOf(receipt);
        assert.deepStrictEqual(Object.keys(out.cost.by), ['key'], 'the failed call paid for nothing');
        assert.strictEqual(out.cost.tokens, 8);
        assert.deepStrictEqual(out.model, { id: 'anthropic/claude', provider: 'anthropic' });
        assert.deepStrictEqual(out.calls.map((c) => [c.rung, c.ended]), [['allowance', 'unavailable'], ['key', 'answered']]);
        // Main's per-model list (#938, read by usage by model): the call that threw took nothing, so it is on no line.
        assert.deepStrictEqual(out.models.map((m) => [m.id, m.rungs, m.calls, m.tokens]), [['anthropic/claude', ['key'], 1, 8]]);
        assert.strictEqual('models_more' in out, false);
    });

    await ok('a call that failed with nothing to fall back on is still on the receipt, with why', async () => {
        const { models } = stand(() => json(503, { error: { message: 'upstream broke' } }));
        const receipt = [];
        await assert.rejects(models.withMetering({ taskId: 'tsk_y', task: 'actor.task', startedAt: Date.now(), seq: 0, receipt }, () =>
            models.chat({ tier: 'smart', subject, messages: [{ role: 'user', content: 'hi' }] })));
        assert.deepStrictEqual(receipt.map((c) => [c.rung, c.tier, c.ended]), [['allowance', 'smart', 'unavailable']]);
        assert.ok(!JSON.stringify(receipt).includes('upstream broke'), 'never the provider\'s words');
        assert.deepStrictEqual(receiptOf(receipt).cost, { usd: 0, tokens: 0, seconds: 0, by: {} });
        assert.strictEqual('models' in receiptOf(receipt), false, 'a model that only failed used nothing');
    });

    await ok('two calls at once: each answer carries its own note, so a mark never lands on the other call', async () => {
        let n = 0;
        const { models } = stand(() => { n += 1; const k = n; return new Promise((res) => setTimeout(() => res(json(200, answer(`m-${k}`, `answer ${k}`))), k === 1 ? 30 : 0)); });
        const receipt = [];
        const { RECEIPT_CALL } = require('../server/runtime/models');
        const [a, b] = await models.withMetering({ taskId: 'tsk_z', task: 'actor.task', startedAt: Date.now(), seq: 0, receipt }, () => Promise.all([
            models.chat({ tier: 'smart', subject, messages: [{ role: 'user', content: 'one' }] }),
            models.chat({ tier: 'fast', subject, messages: [{ role: 'user', content: 'two' }] }),
        ]));
        assert.deepStrictEqual(receipt.map((c) => c.model), ['m-2', 'm-1'], 'the slower call is noted last');
        assert.strictEqual(a[RECEIPT_CALL].model, 'm-1');
        assert.strictEqual(b[RECEIPT_CALL].model, 'm-2');
        assert.strictEqual(JSON.stringify(a).includes('ended'), false, 'the note never rides along in the answer\'s JSON');
    });

    await ok('why a call ended, read from what it gave or how it threw', async () => {
        assert.strictEqual(endOfCall({ toolCalls: [{ id: 'c1' }], text: '' }), 'tool_calls');
        assert.strictEqual(endOfCall({ text: 'Hello' }), 'answered');
        assert.strictEqual(endOfCall({ text: '', finish: 'content_filter' }), 'refused');
        assert.strictEqual(endOfCall({ text: '', message: { refusal: 'I can\'t help with that.' } }), 'refused');
        assert.strictEqual(endOfCall({ text: '', finish: 'length' }), 'cut');
        assert.strictEqual(endOfCall({ text: ' ' }), 'no_answer');
        assert.strictEqual(endOfFailure({ status: 429, code: 'actor.provider.rate_limited' }), 'unavailable');
        assert.strictEqual(endOfFailure({ code: 'actor.provider.unreachable' }), 'unavailable');
        assert.strictEqual(endOfFailure({ status: 402, upstreamCode: 'ai.allowance_spent' }), 'unavailable');
        assert.strictEqual(endOfFailure({ status: 402, upstreamCode: 'ai.run_budget_reached' }), 'error', 'a spent run budget is not an outage');
        assert.strictEqual(endOfFailure({ status: 451 }), 'refused');
        assert.strictEqual(endOfFailure({ status: 500 }, { aborted: true }), 'cancelled', 'a stopped task is a cancel, whatever the upstream said');
        assert.strictEqual(endOfFailure(new Error('bad request')), 'error');
    });

    await ok('notes from before this change list nothing; the list keeps the last calls and counts the rest', async () => {
        const old = receiptOf([{ rung: 'allowance', provider: 'deepseek', model: 'deepseek-chat', tokens: 10, usd: 0, ms: 1000 }]);
        assert.ok(!('calls' in old), 'an older note has no reason to show');
        const many = Array.from({ length: RECEIPT_CALLS + 5 }, (_, i) => ({ rung: 'allowance', model: `m-${i}`, tokens: 1, usd: 0, ms: 0, tier: 'smart', ended: 'tool_calls' }));
        const r = receiptOf(many);
        assert.strictEqual(r.calls.length, RECEIPT_CALLS);
        assert.strictEqual(r.calls_more, 5);
        assert.strictEqual(r.calls[r.calls.length - 1].model, `m-${RECEIPT_CALLS + 4}`, 'the last call, where a step-up lands, is kept');
        assert.strictEqual(r.cost.tokens, RECEIPT_CALLS + 5, 'the totals still count every call');
    });

    await ok('failed-note-at-cap: a failed call after 500 counted ones keeps every counted token on the receipt', async () => {
        // The review's case: 500 calls of one token each, then one that throws. The failed note used to push the
        // oldest counted call off the list (its total read 499); now it goes through the same fold as any call.
        const { MAX_RECEIPT_CALLS, callCount } = require('../server/runtime/receipt-calls');
        let n = 0;
        const { models } = stand(() => {
            n += 1;
            if (n > MAX_RECEIPT_CALLS) return json(503, { error: { message: 'upstream broke' } });
            return json(200, { model: 'm-one', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 0 } });
        });
        const receipt = [];
        await models.withMetering({ taskId: 'tsk_cap', task: 'actor.task', startedAt: Date.now(), seq: 0, receipt }, async () => {
            for (let i = 0; i < MAX_RECEIPT_CALLS; i++) await models.chat({ tier: 'smart', subject, messages: [{ role: 'user', content: 'x' }] });
            await assert.rejects(models.chat({ tier: 'smart', subject, messages: [{ role: 'user', content: 'x' }] }));
        });
        const out = receiptOf(receipt);
        assert.strictEqual(out.cost.tokens, MAX_RECEIPT_CALLS, 'every counted token stays in the total');
        assert.ok(receipt.length <= MAX_RECEIPT_CALLS, `the list stays bounded (${receipt.length})`);
        assert.strictEqual(callCount(receipt), MAX_RECEIPT_CALLS + 1, 'it stands for every call, the failed one too');
        assert.strictEqual(out.cost.by.allowance.tokens, MAX_RECEIPT_CALLS);
        assert.deepStrictEqual(out.calls[out.calls.length - 1], { tier: 'smart', model: out.calls[out.calls.length - 1].model, rung: 'allowance', ended: 'unavailable' }, 'and the failure still says why');
        assert.strictEqual(out.calls.length + out.calls_more, MAX_RECEIPT_CALLS + 1, 'calls_more counts the folded calls too');
    });

    await ok('a failed call folds only with failed calls: folded or not, the totals are the same', async () => {
        const { noteCall } = require('../server/runtime/receipt-calls');
        const make = (i) => (i % 2
            ? { rung: 'allowance', provider: null, model: 'm', tokens: 0, usd: 0, ms: 4000, tier: 'smart', ended: 'unavailable', failed: true }
            : { rung: 'allowance', provider: null, model: 'm', tokens: 3, usd: 0.5, ms: 1000, tier: 'smart', ended: 'answered' });
        const plain = Array.from({ length: 20 }, (_, i) => make(i));
        const folded = [];
        for (let i = 0; i < 20; i++) noteCall(folded, make(i), { max: 6 });
        const a = receiptOf(plain), b = receiptOf(folded);
        assert.deepStrictEqual(b.cost, a.cost, 'a failed call\'s seconds never enter the totals by being folded');
        assert.ok(folded.some((c) => c.folded && c.failed) && folded.some((c) => c.folded && !c.failed), JSON.stringify(folded));
        assert.deepStrictEqual(b.cost, { usd: 5, tokens: 30, seconds: 10, by: { allowance: { tokens: 30, usd: 5, seconds: 10 } } });
        assert.deepStrictEqual(b.model, a.model);
        assert.deepStrictEqual(b.models, a.models, 'the model list reads the same folded or not');
        assert.deepStrictEqual(a.models.map((m) => [m.id, m.calls, m.tokens]), [['m', 10, 30]], 'only the calls that answered count for the model');
        // With the many-models bucket too (past MAX_FOLDED names), a failed call stays apart.
        const wide = [];
        for (let i = 0; i < 20; i++) noteCall(wide, { ...make(i), model: `m-${i}` }, { max: 6, maxFolded: 2 });
        assert.deepStrictEqual(receiptOf(wide).cost, a.cost, JSON.stringify(wide));
    });

    await ok('the mark lands on the call that wrote the answer, not on a later reflection that gave nothing', async () => {
        // The writer's own reflection pass comes back empty, so the draft stands as the answer: the check turns down
        // the draft's words, and the draft's call says so; the empty reflection keeps its own reason.
        const { models } = stand(({ body }) => {
            const reflecting = /Reflect before this is delivered/.test(JSON.stringify(body || {}));
            const model = String((body && (body.model || (body.input && body.input.model))) || 'openvibe');
            return json(200, answer(reflecting ? 'reflector' : `writer-${model}`, reflecting ? '' : 'The price is $3 [E1].'));
        });
        const receipt = [];
        const events = [];
        const stats = {
            tools: async () => [],
            forModel: async (model) => (model === 'openvibe/balanced' ? { n: 20, successRate: 1, meanCostUsd: 0 } : { n: 20, successRate: 0, meanCostUsd: 0 }),
        };
        const loop = createLoop({ config: load({ ...env, ACTOR_LOOP_SELF_REFLECTIONS: '1', ACTOR_LOOP_CHECK_REFLECTIONS: '0' }), models, registry: { definitions: () => [], run: async () => ({ text: '{}' }) }, log: quiet, stats });
        await models.withMetering({ taskId: 'tsk_01JZ0000000000000000000BBB', task: 'actor.task', startedAt: Date.now(), seq: 0, receipt }, async () => {
            const out = await loop.run({
                task: 'What does it cost?', requester: `user:${subject}`, taskId: 'tsk_01JZ0000000000000000000BBB', mode: 'best',
                emit: async (e) => events.push(e), meter: async () => {}, budgetLeft: () => 1,
            });
            assert.strictEqual(out.text, 'The price is $3 [E1].', 'the draft stands as the answer');
            const reflection = receipt[receipt.length - 1];
            assert.deepStrictEqual([reflection.model, reflection.ended], ['reflector', 'no_answer'], 'the run ended on the empty reflection');
            const writer = receipt.filter((c) => c.model === 'writer-openvibe/balanced').pop();
            assert.ok(writer, JSON.stringify(receipt));
            await loop.escalate(out, [{ claim: 'the price' }]);
            assert.strictEqual(writer.ended, 'failed_check', 'the call whose words the check turned down');
            assert.strictEqual(reflection.ended, 'no_answer', 'the empty reflection keeps why it ended');
            const step = events.find((e) => e.step === 'escalation');
            assert.ok(step && step.text.startsWith('The check turned down the answer from writer-openvibe/balanced.'), step && step.text);
            await loop.close(out.state);
        });
    });

    await ok('a task whose last answer the check turns down fails with that call marked on its stored receipt', async () => {
        const { boot } = require('./helpers/boot');
        const t = await boot();
        try {
            const kim = t.network.addUser('kim');
            t.providers.reset();
            t.config.loop.selfReflections = 0;
            t.providers.state.checkOk = false;
            t.providers.state.script = [{ content: 'The price of BTC is **$87,432** right now.' }];
            for (const passes of [0, 2]) {
                // No revision pass at all, and the default two: either way the answer the last check read is refused.
                t.config.loop.checkReflections = passes;
                const id = (await t.get('/api/v1/tasks', { as: kim, json: { task: 'What is the price of BTC right now?' }, headers: { 'sec-fetch-site': 'same-origin' } })).json().id;
                const row = await t.waitFor(id);
                assert.deepStrictEqual([row.state, row.error_code], ['failed', 'actor.check.ungrounded']);
                const calls = (typeof row.receipt === 'string' ? JSON.parse(row.receipt) : row.receipt).calls;
                // Every check here turns its answer down: the call that wrote the answer each check read (the last
                // call before it that was not a tool step) is marked, the last one too.
                const read = calls.map((c, i) => (c.tier === 'check' ? calls.slice(0, i).filter((w) => w.tier !== 'check' && w.ended !== 'tool_calls').pop() : null)).filter(Boolean);
                assert.ok(read.length >= 1 + Math.min(passes, 1), JSON.stringify(calls));
                assert.deepStrictEqual(read.map((c) => c.ended), read.map(() => 'failed_check'), `${passes} passes: ${JSON.stringify(calls)}`);
            }
        } finally { await t.close(); }
    });

    if (results.length) { process.stderr.write(`${results.length} failed\n`); process.exit(1); }
    say('ok');
    process.exit(0);   // the boot's pools and timers would keep the process open
})().catch((err) => { console.error(err); process.exit(1); });
