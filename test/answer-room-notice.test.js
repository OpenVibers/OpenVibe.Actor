'use strict';
/**
 * Plan 258: when Actor raised a call's token limit (models.js answerRoomFor: the reasoning used the whole allowance with
 * no answer), the task says so in its steps, and says plainly when even the second call gave nothing. The loop emits
 * one `answer_room` step; the task page shows it as a note (a warning when nothing came back); the Run API reads it as
 * a Thought. A call whose limit was not raised says nothing.
 */
const assert = require('assert');
const { createLoop, answerRoomNotice } = require('../server/runtime/loop');
const { lines } = require('../public/js/task-events');
const { stepOf } = require('../server/http/runs-api');
const agentUi = require('../server/agent-ui/actor');
const { createMapper, initial } = require('../server/agent-ui/mapper');
const configLib = require('../server/config');
const { createModels } = require('../server/runtime/models');
const { RATES } = require('../server/agents/catalog');
const { priceUsage } = require('../server/agents/providers');
const { statedRates } = require('./helpers/stated-rates');

const results = [];
const ok = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { results.push(e); console.log(`  ✗ ${name}\n      ${(e.stack || String(e)).split('\n').slice(0, 7).join('\n      ')}`); } };

/**
 * A model whose one smart call returns `smart` (with its answer_room, if any) and whose fast calls plan a quick ask.
 * With `smart.first`, the call is admitted like the real models.chat: the first call's cost goes to `admit`, and the
 * answer carries both calls' cost.
 */
function fakeModels(smart) {
    return {
        // A stated card per tier: the run has a budget, and a capped run sends a call only on a stated price.
        resolve(tier) { return { tier, provider: 'fake', model: 'fake-1', family: 'fake', available: true, rates: statedRates(tier) }; },
        async chat(req) {
            if (req.tier === 'fast') return { message: { role: 'assistant', content: '{"kind":"answer","risk":"low"}' }, text: '{"kind":"answer","risk":"low"}', toolCalls: [], cost_usd: 0, model: 'fake-1', family: 'fake', provider: 'fake' };
            if (smart.first != null) await req.admit({ cost_usd: smart.first, usage: null, raised: 9096 });
            return { message: { role: 'assistant', content: smart.text || '' }, text: smart.text || '', toolCalls: [], cost_usd: smart.cost == null ? 0.002 : smart.cost, model: 'fake-1', family: 'fake', provider: 'fake', ...(smart.answer_room ? { answer_room: smart.answer_room } : {}) };
        },
    };
}

async function run(smart, { emit = null, metered = [] } = {}) {
    const cfg = configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0' });
    const registry = { definitions: () => [], run: async () => ({ text: '{}' }) };
    const loop = createLoop({ config: cfg, models: fakeModels(smart), registry, log: { warn() {}, log() {} } });
    const events = [];
    const out = await loop.run({
        task: 'What is 2 + 2?', requester: 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT', taskId: 'tsk_01JAB2C3D4E5F6G7H8J9K0MNPQ',
        mode: 'balanced', emit: async (e) => { if (emit) await emit(e); events.push(e); }, meter: async (v) => { metered.push(Number(v) || 0); }, budgetLeft: () => 1,
    });
    return { out, events, notices: events.filter((e) => e.step === 'answer_room') };
}

/** A direct provider (gpt-5.1, a reasoning model) whose first call's reasoning eats its allowance; then `second`. */
async function directModels(second) {
    const env = { NODE_ENV: 'test', ACTOR_OPENAI_API_KEY: 'oa', ACTOR_OPENAI_BASE_URL: 'https://openai.test/v1', ACTOR_DEEPSEEK_API_KEY: 'ds', ACTOR_DEEPSEEK_BASE_URL: 'https://deepseek.test' };
    const sent = [];
    const fetchImpl = async (url, opts = {}) => {
        const u = String(url);
        if (u.endsWith('/models')) {
            const ids = u.includes('openai') ? ['gpt-5.1', 'gpt-5-nano'] : ['deepseek-v4-pro'];
            return { ok: true, status: 200, json: async () => ({ data: ids.map((id) => ({ id })) }) };
        }
        const body = JSON.parse(opts.body);
        sent.push(body.max_completion_tokens || body.max_tokens);
        const r = sent.length === 1 ? { text: '', finish: 'length', out: body.max_completion_tokens } : second(body);
        const json = { model: body.model, choices: [{ message: { role: 'assistant', content: r.text }, finish_reason: r.finish }], usage: { prompt_tokens: 1000, completion_tokens: r.out, prompt_cache_hit_tokens: 0 } };
        return { ok: true, status: 200, text: async () => JSON.stringify(json), json: async () => json };
    };
    const models = createModels({ config: configLib.load(env), rates: RATES, fetchImpl, log: { log() {}, warn() {} } });
    await models.warm();
    return { models, sent };
}


/**
 * The real loop on the real models.chat, straight to a stand-in provider: the plan's short calls answer, and each turn
 * call (an allowance of 5,000 or more) gets `turn(n, body, stop)`; `stop()` is the person pressing Stop.
 */
async function loopOnProvider(turn, { emit = null } = {}) {
    const env = { NODE_ENV: 'test', ACTOR_OPENAI_API_KEY: 'oa', ACTOR_OPENAI_BASE_URL: 'https://openai.test/v1', ACTOR_DEEPSEEK_API_KEY: 'ds', ACTOR_DEEPSEEK_BASE_URL: 'https://deepseek.test', ACTOR_LOOP_SELF_REFLECTIONS: '0' };
    const ac = new AbortController();
    const stop = () => { ac.abort(); throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }); };
    let n = 0;
    const fetchImpl = async (url, opts = {}) => {
        const u = String(url);
        if (u.endsWith('/models')) {
            const ids = u.includes('openai') ? ['gpt-5.1', 'gpt-5-nano'] : ['deepseek-v4-pro'];
            return { ok: true, status: 200, json: async () => ({ data: ids.map((id) => ({ id })) }) };
        }
        const body = JSON.parse(opts.body);
        const r = (body.max_completion_tokens || body.max_tokens) >= 5000 ? await turn((n += 1), body, stop) : { text: '{"kind":"answer","risk":"low"}', finish: 'stop', out: 20 };
        if (r.status) return { ok: false, status: r.status, headers: { get: () => null }, text: async () => '{"error":{"message":"upstream broke"}}', json: async () => ({ error: { message: 'upstream broke' } }) };
        const json = { model: body.model, choices: [{ message: { role: 'assistant', content: r.text }, finish_reason: r.finish }], usage: { prompt_tokens: 1000, completion_tokens: r.out, prompt_cache_hit_tokens: 0 } };
        return { ok: true, status: 200, text: async () => JSON.stringify(json), json: async () => json };
    };
    const models = createModels({ config: configLib.load(env), rates: RATES, fetchImpl, log: { log() {}, warn() {} } });
    await models.warm();
    const loop = createLoop({ config: configLib.load(env), models, registry: { definitions: () => [], run: async () => ({ text: '{}' }) }, log: { warn() {}, log() {} } });
    const events = [];
    const metered = [];
    const err = await loop.run({
        task: 'Explain the tides.', requester: 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT', taskId: 'tsk_01JAB2C3D4E5F6G7H8J9K0MNPQ', mode: 'balanced', signal: ac.signal,
        emit: async (e) => { if (emit) await emit(e); events.push(e); }, meter: async (v) => { metered.push(Number(v) || 0); }, budgetLeft: () => 1,
    }).then(() => null, (e) => e);
    // What the first turn call costs: 1,000 in, 6,024 out (its reasoning, no answer).
    const firstUsd = priceUsage(models.resolve('smart').rates, { input: 1000, output: 6024 });
    return { err, events, notices: events.filter((e) => e.step === 'answer_room'), metered, firstUsd };
}
const ATE_TURN = (body) => ({ text: '', finish: 'length', out: body.max_completion_tokens });

(async () => {
    await ok('a raised limit that got an answer is said once on the task, as information', async () => {
        const { out, notices } = await run({ text: 'It is 4.', answer_room: { asked: 5000, raised: 9096, admitted: true, answered: true } });
        assert.strictEqual(notices.length, 1);
        const n = notices[0];
        assert.strictEqual(n.answered, true);
        assert.ok(!n.is_error);
        assert.match(n.text, /all 5,000 tokens/);
        assert.match(n.text, /limit of 9,096 tokens, and the model answered\./);
        assert.match(out.answer || out.text || JSON.stringify(out), /It is 4\./, 'the answer is still delivered');
    });

    await ok('a second call that gave nothing says so plainly, as an error', async () => {
        const { notices } = await run({ text: '', answer_room: { asked: 5000, raised: 9096, admitted: true, answered: false } });
        assert.strictEqual(notices.length, 1);
        assert.strictEqual(notices[0].is_error, true);
        assert.strictEqual(notices[0].answered, false);
        assert.match(notices[0].text, /still gave no answer/);
        assert.match(notices[0].text, /Both calls count in the task's cost\./);
    });

    await ok('a retry the budget could not pay for says why it was not made', async () => {
        const { notices } = await run({ text: '', answer_room: { asked: 5000, raised: 9096, admitted: false, answered: false } });
        assert.strictEqual(notices.length, 1);
        assert.strictEqual(notices[0].is_error, true);
        assert.match(notices[0].text, /did not ask again with 9,096: the task's budget has nothing left/);
    });

    await ok('a call whose limit was not raised says nothing', async () => {
        const { notices } = await run({ text: 'It is 4.' });
        assert.strictEqual(notices.length, 0);
    });

    await ok('a stopped task and a malformed room say nothing', async () => {
        assert.strictEqual(answerRoomNotice({ asked: 5000, raised: 9096, admitted: false, answered: false }, { cancelled: true }), null);
        assert.strictEqual(answerRoomNotice(null), null);
        assert.strictEqual(answerRoomNotice({ asked: 'x', raised: 9096 }), null);
    });

    await ok('the task page shows it as a note: info when answered, a warning when not', async () => {
        const at = '2026-12-22T10:00:00.000Z';
        const answered = answerRoomNotice({ asked: 5000, raised: 9096, admitted: true, answered: true });
        const empty = answerRoomNotice({ asked: 5000, raised: 9096, admitted: true, answered: false });
        const out = lines([{ kind: 'output', at, agent: 'actor', ...answered }, { kind: 'output', at, agent: 'actor', ...empty }], { final: false });
        const notes = out.filter((l) => l.t === 'note');
        assert.deepStrictEqual(notes.map((l) => l.level), ['info', 'warning']);
        assert.strictEqual(notes[1].text, empty.text);
        assert.ok(!out.some((l) => l.t === 'text'), 'the notice is never shown as the agent\'s own words');
    });

    await ok('the Run API reads it as a Thought, not a message', async () => {
        const step = stepOf('tsk_1', 3, { at: '2026-12-22T10:00:00.000Z', ...answerRoomNotice({ asked: 5000, raised: 9096, admitted: true, answered: false }) });
        assert.strictEqual(step.kind, 'think');
        assert.match(step.text, /still gave no answer/);
    });

    await ok('the note gives the limits the provider was really sent (a reasoning model gets 1,024 more to think in)', async () => {
        // gpt-5.1: Actor's 5,000 is sent as 6,024; the raised 9,096 as 10,120. The note says what the model was given.
        for (const [second, answered] of [[() => ({ text: 'The Moon pulls the sea.', finish: 'stop', out: 900 }), true], [(b) => ({ text: '', finish: 'length', out: b.max_completion_tokens }), false]]) {
            const { models, sent } = await directModels(second);
            const r = await models.chat({ tier: 'smart', messages: [{ role: 'user', content: 'Explain the tides.' }], maxTokens: 5000, admit: () => true });
            assert.deepStrictEqual(sent, [6024, 10120]);
            const n = answerRoomNotice(r.answer_room);
            assert.strictEqual(n.answered, answered);
            assert.match(n.text, /all 6,024 tokens it was given/);
            assert.match(n.text, /a limit of 10,120 tokens/);
            assert.ok(!/5,000|9,096/.test(n.text), n.text);
            assert.strictEqual(n.asked, 6024);
            assert.strictEqual(n.raised, 10120);
        }
        // A budget that refuses the second call: the note names the limit it would have had.
        const { models } = await directModels(() => { throw new Error('no second call'); });
        const r = await models.chat({ tier: 'smart', messages: [{ role: 'user', content: 'Explain the tides.' }], maxTokens: 5000, admit: () => false });
        assert.match(answerRoomNotice(r.answer_room).text, /all 6,024 tokens.*did not ask again with 10,120/);
    });

    await ok('a note that cannot be stored does not lose the call\'s cost: both calls are counted first', async () => {
        const metered = [];
        const room = { asked: 5000, raised: 9096, admitted: true, answered: true };
        const err = await run({ text: 'It is 4.', first: 0.001, cost: 0.003, answer_room: room }, {
            metered,
            emit: (e) => { if (e.step === 'answer_room') throw new Error('the event store is down'); },
        }).then(() => null, (e) => e);
        assert.ok(err && /event store is down/.test(err.message), 'the failure still surfaces');
        const total = metered.reduce((a, b) => a + b, 0);
        assert.ok(Math.abs(total - 0.003) < 1e-12, `both calls metered: ${total} of 0.003`);
    });

    await ok('the run stream (ACTOR_AGENT_UI) reads it as a Thought, never as the agent\'s own message', async () => {
        const e = { kind: 'output', at: '2026-12-22T10:00:00.000Z', agent: 'actor', ...answerRoomNotice({ asked: 5000, raised: 9096, admitted: true, answered: false }) };
        const l = agentUi.line(e);
        assert.strictEqual(l.t, 'think');
        assert.strictEqual(l.text, e.text);
        const mapper = createMapper(initial('tsk_01JAB2C3D4E5F6G7H8J9K0MNPQ', 'actor'));
        await mapper.push(l, 1, e.at);
        const types = mapper.events.map((x) => x.event.type);
        assert.ok(!types.some((t) => /^TEXT_MESSAGE/.test(t)), `no assistant message: ${types.join(', ')}`);
        assert.ok(mapper.events.some((x) => x.event.type === 'REASONING_MESSAGE_CONTENT' && x.event.delta === e.text));
    });

    await ok('a raised limit whose second call failed (the provider answered 503) is said, and the first call counts', async () => {
        const { err, notices, metered, firstUsd } = await loopOnProvider((n, body) => (n === 1 ? ATE_TURN(body) : { status: 503 }));
        assert.ok(err, 'the provider\'s failure still ends the run');
        assert.strictEqual(notices.length, 1, 'the raised limit is said once');
        const note = notices[0];
        assert.strictEqual(note.admitted, true);
        assert.strictEqual(note.answered, false);
        assert.strictEqual(note.is_error, true);
        assert.match(note.text, /all 6,024 tokens.*a limit of 10,120 tokens, and that call failed\. The first call counts in the task's cost\./);
        // The first call is counted exactly once, beside the plan's short calls.
        assert.ok(firstUsd > 0.001, `the first call costs something: ${firstUsd}`);
        const turnCost = metered.filter((v) => v > 0.001);
        assert.strictEqual(turnCost.length, 1, `metered: ${metered}`);
        assert.ok(Math.abs(turnCost[0] - firstUsd) < 1e-12, `${turnCost[0]} vs ${firstUsd}`);
    });

    await ok('a task stopped during the second call says nothing about the raised limit', async () => {
        const { err, notices } = await loopOnProvider((n, body, stop) => (n === 1 ? ATE_TURN(body) : stop()));
        assert.ok(err, 'the stop ends the run');
        assert.strictEqual(notices.length, 0);
    });

    await ok('a failed second call\'s note that cannot be stored never hides the call\'s own error', async () => {
        const { err } = await loopOnProvider((n, body) => (n === 1 ? ATE_TURN(body) : { status: 503 }), {
            emit: (e) => { if (e.step === 'answer_room') throw new Error('the event store is down'); },
        });
        assert.ok(err && !/event store is down/.test(err.message), `the provider's error surfaces: ${err && err.message}`);
    });

    await ok('a failed admission, or no room at all, says nothing on the error path', async () => {
        assert.strictEqual(answerRoomNotice({ asked: 5000, raised: 9096, admitted: false, answered: false }, { failed: true }), null);
        assert.strictEqual(answerRoomNotice({ asked: 5000, raised: 9096, admitted: true, answered: false }, { failed: true, cancelled: true }), null);
        assert.strictEqual(answerRoomNotice(undefined, { failed: true }), null);
    });

    if (results.length) { console.log(`\n${results.length} failed`); process.exit(1); }
    console.log('\nall passed');
})();
