'use strict';
/**
 * The trace marks a raised token limit (plan 258): a model call whose reasoning used its whole limit with no answer is
 * asked once more with more room (models.chat's answer_room). The model call's span says what came of it (answered,
 * still empty, not asked again, or the second call failed) with the raised limit, and the task page's Trace fold shows
 * it in words, so the trace says what the task's steps say. A span from before this change has no mark.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { createTracer, roomOf } = require('../server/runtime/trace');

const SAME = { 'sec-fetch-site': 'same-origin' };
// The stand-in stopped at its limit with no text: the loop sends 5000 tokens, so 9096 is the raised limit.
const ATE = { content: '', finish: 'length', usage: { input: 1200, output: 6100 } };

async function taskFor(t, user, text) {
    const res = await t.get('/api/v1/tasks', { as: user, json: { task: text }, headers: SAME });
    assert.strictEqual(res.status, 201, res.text);
    return res.json().id;
}

(async () => {
    const t = await boot();
    const kim = t.network.addUser('kim');
    t.config.loop.selfReflections = 0;
    const s = t.ctx.s;
    let emptyTask = null;

    try {
        await check('roomOf: a code only for a raised limit, and the second call\'s outcome', async () => {
            assert.strictEqual(roomOf(null), null);
            assert.strictEqual(roomOf({}), null);
            assert.strictEqual(roomOf({ raised: 'x', admitted: true, answered: true }), null);
            assert.strictEqual(roomOf({ asked: 5000, raised: 9096, admitted: true, answered: true }), 'answered');
            assert.strictEqual(roomOf({ asked: 5000, raised: 9096, admitted: true, answered: false }), 'empty');
            assert.strictEqual(roomOf({ asked: 5000, raised: 9096, admitted: false, answered: false }), 'not_asked');
            assert.strictEqual(roomOf({ asked: 5000, raised: 9096, admitted: true, answered: false }, { failed: true }), 'failed');
            assert.strictEqual(roomOf({ asked: 5000, raised: 9096, admitted: false }, { failed: true }), 'not_asked');
        });

        await check('the second call still gave nothing: the model span is marked empty with the raised limit, and the page says so', async () => {
            t.providers.state.script = [ATE, { ...ATE, usage: { input: 1200, output: 10200 } }];
            const id = emptyTask = await taskFor(t, kim, 'Explain the tides in one line.');
            await t.waitFor(id);
            const spans = await s.db.many("SELECT * FROM actor_spans WHERE task_id = $1 AND kind = 'model' ORDER BY started_at, id", [id]);
            const marked = spans.filter((x) => x.answer_room);
            assert.strictEqual(marked.length, 1, JSON.stringify(spans.map((x) => [x.name, x.answer_room])));
            assert.strictEqual(marked[0].answer_room, 'empty');
            assert.strictEqual(Number(marked[0].room_tokens), 9096);
            assert.strictEqual(marked[0].ok, true, 'the call itself did not fail');

            const api = (await t.get(`/api/v1/tasks/${id}/trace`, { as: kim })).json();
            const wire = api.spans.find((x) => x.id === marked[0].id);
            assert.strictEqual(wire.answer_room, 'empty');
            assert.strictEqual(wire.room_tokens, 9096);
            assert.ok(api.spans.filter((x) => x.id !== marked[0].id).every((x) => x.answer_room === null && x.room_tokens === null));

            const page = await t.get(`/tasks/${id}`, { as: kim });
            assert.strictEqual(page.status, 200);
            assert.match(page.text, /<summary><span>Trace<\/span><span class="muted">\d+ calls?, 1 with no answer<\/span><\/summary>/);
            assert.ok(page.text.includes('<span class="tr-room is-empty">No answer: its thinking used the whole limit, and asked again with 9,096 tokens it still gave nothing.</span>'));
        });

        await check('the second call answered: marked answered, in plain words, and not counted as no answer', async () => {
            t.providers.state.script = [ATE, { content: 'The Moon pulls the sea.' }];
            const id = await taskFor(t, kim, 'Explain the tides, briefly.');
            await t.waitFor(id);
            const marked = await s.db.many('SELECT answer_room, room_tokens FROM actor_spans WHERE task_id = $1 AND answer_room IS NOT NULL', [id]);
            assert.deepStrictEqual(marked.map((x) => [x.answer_room, Number(x.room_tokens)]), [['answered', 9096]]);
            const page = await t.get(`/tasks/${id}`, { as: kim });
            assert.ok(page.text.includes('<span class="tr-room">Its thinking used the whole limit. Asked again with 9,096 tokens, it answered.</span>'));
            assert.ok(!page.text.includes('with no answer</span></summary>'));
        });

        await check('no second call, or a second call that failed: each marked in words; a span from before has no mark', async () => {
            const tracer = createTracer({ store: s, taskId: emptyTask, log: { warn() {} } });
            const later = Date.now() - 1000;
            const ids = [];
            ids.push(await tracer.record({ kind: 'model', name: 'stand-in', startedAt: later, ms: 5, ok: true, answerRoom: { asked: 5000, raised: 9096, admitted: false, answered: false } }));
            ids.push(await tracer.record({ kind: 'check', name: 'stand-in', startedAt: later + 1, ms: 5, ok: false, errorCode: 'actor.model.timeout', answerRoom: { asked: 5000, raised: 9096, admitted: true, answered: false } }));
            ids.push(s.newId('spn'));
            await s.db.query(
                `INSERT INTO actor_spans (id, task_id, kind, name, started_at, ms, cost_usd, ok, step)
                 VALUES ($1, $2, 'model', 'stand-in', $3, 7, 0, true, 1)`,
                [ids[2], emptyTask, new Date(later + 2).toISOString()],
            );
            const rows = await s.db.many('SELECT answer_room FROM actor_spans WHERE id = ANY($1::text[]) ORDER BY started_at', [ids]);
            assert.deepStrictEqual(rows.map((x) => x.answer_room), ['not_asked', 'failed', null]);
            const page = await t.get(`/tasks/${emptyTask}`, { as: kim });
            assert.ok(page.text.includes('<span class="tr-room is-empty">No answer: its thinking used the whole limit, and it was not asked again.</span>'));
            assert.ok(page.text.includes('<span class="tr-room">Its thinking used the whole limit. Asked again with 9,096 tokens, that call failed.</span>'));
            assert.match(page.text, /\d+ calls, 1 failed, 2 with no answer<\/span><\/summary>/);
            assert.strictEqual((page.text.match(/class="tr-room/g) || []).length, 3, 'only the three marked calls');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
