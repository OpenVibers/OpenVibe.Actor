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
const configLib = require('../server/config');

const results = [];
const ok = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { results.push(e); console.log(`  ✗ ${name}\n      ${(e.stack || String(e)).split('\n').slice(0, 7).join('\n      ')}`); } };

/** A model whose one smart call returns `smart` (with its answer_room, if any) and whose fast calls plan a quick ask. */
function fakeModels(smart) {
    return {
        resolve(tier) { return { tier, provider: 'fake', model: 'fake-1', family: 'fake', available: true }; },
        async chat(req) {
            if (req.tier === 'fast') return { message: { role: 'assistant', content: '{"kind":"answer","risk":"low"}' }, text: '{"kind":"answer","risk":"low"}', toolCalls: [], cost_usd: 0, model: 'fake-1', family: 'fake', provider: 'fake' };
            return { message: { role: 'assistant', content: smart.text || '' }, text: smart.text || '', toolCalls: [], cost_usd: 0.002, model: 'fake-1', family: 'fake', provider: 'fake', ...(smart.answer_room ? { answer_room: smart.answer_room } : {}) };
        },
    };
}

async function run(smart) {
    const cfg = configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0' });
    const registry = { definitions: () => [], run: async () => ({ text: '{}' }) };
    const loop = createLoop({ config: cfg, models: fakeModels(smart), registry, log: { warn() {}, log() {} } });
    const events = [];
    const out = await loop.run({
        task: 'What is 2 + 2?', requester: 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT', taskId: 'tsk_01JAB2C3D4E5F6G7H8J9K0MNPQ',
        mode: 'balanced', emit: async (e) => events.push(e), meter: async () => {}, budgetLeft: () => 1,
    });
    return { out, events, notices: events.filter((e) => e.step === 'answer_room') };
}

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

    if (results.length) { console.log(`\n${results.length} failed`); process.exit(1); }
    console.log('\nall passed');
})();
