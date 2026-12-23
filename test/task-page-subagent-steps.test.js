'use strict';
// Plan 126 (visible nested results): a sub-agent's own steps show on the owner's task page (/tasks/:id, stored and in
// the live run stream) and in the shared Run API view (for Shared's run view), under the delegate that did the work.
// A shared reader, the public event body and the task API stream never get them.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const store = require('../server/tasks/store');

const SAME = { 'sec-fetch-site': 'same-origin', accept: 'application/json' };
const SUB = {
    list: [
        { title: 'Read example.com', full: 'Read example.com — in full: https://example.com/pricing', ok: false },
        { title: 'Searched the web for B price', full: 'Searched the web for B price', ok: true },
        { title: 'Checked the time', ok: null },
    ],
    more: 2,
};

(async () => {
    const t = await boot({ env: { ACTOR_AGENT_UI: '1' } });
    try {
        const kim = t.network.addUser('kim');
        const bo = t.network.addUser('bo');
        const s = t.ctx.s;
        const created = await t.get('/api/v1/tasks', { as: kim, json: { task: 'Compare A and B' }, headers: SAME });
        assert.strictEqual(created.status, 201, created.text);
        const id = created.json().id;
        await t.waitFor(id);
        await store.appendEvent(s, id, { kind: 'output', step: 'tool_call', tool: 'delegate', call_id: 'd1', input: 'Price of B' });
        await store.appendEvent(s, id, { kind: 'output', step: 'tool_result', tool: 'delegate', call_id: 'd1', text: 'Sub-agent: 5 steps, 1 finding. B costs 42.', sub_steps: SUB });

        await check('the owner task page renders the sub-agent rows and carries the private sub_steps to the session', async () => {
            const r = await t.get(`/tasks/${id}?view=details`, { as: kim });
            assert.strictEqual(r.status, 200, r.text);
            assert.match(r.text, /Sub-agent<[\s\S]*?Read example\.com/);
            assert.ok(r.text.includes('Failed.') && r.text.includes('Read example.com — in full: https://example.com/pricing'), 'failed step says how it ended and opens to its full description');
            assert.ok(r.text.includes('Done.') && r.text.includes('Searched the web for B price'));
            assert.ok(r.text.includes('No result was recorded for this step.') && r.text.includes('Checked the time'));
            assert.ok(r.text.includes('And 2 more steps by the sub-agent'));
            const raw = (r.text.match(/<script type="application\/json" id="task-events">([\s\S]*?)<\/script>/) || [])[1];
            const events = JSON.parse(raw.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
            const result = events.find((e) => e.step === 'tool_result' && e.tool === 'delegate');
            assert.ok(result && result.sub_steps && result.sub_steps.list.length === 3, 'owner JSON carries sub_steps for task-events.js');
            assert.strictEqual(result.call_id, 'd1', 'owner JSON carries call_id so repeated delegate calls do not fold');
        });

        await check('a shared reader, the public task stream and chat never get a sub-agent step', async () => {
            const first = await t.get(`/api/v1/run/${encodeURIComponent(id)}/share`, { as: kim, headers: { 'x-requested-with': 'ov-share', 'sec-fetch-site': 'same-origin' } });
            assert.strictEqual(first.status, 200, first.text);
            const saved = await t.get(`/api/v1/run/${encodeURIComponent(id)}/share`, { as: kim, method: 'PUT', headers: { 'x-requested-with': 'ov-share', 'sec-fetch-site': 'same-origin', 'if-match': first.headers.get('etag') }, json: { audience: 'link' } });
            assert.strictEqual(saved.status, 200, saved.text);
            for (const [path, opts] of [[`/tasks/${id}?view=details`, { as: bo }], [`/chat/${id}`, { as: bo }], [`/tasks/${id}?view=details`, { as: bo }]]) {
                const r = await t.get(path, opts);
                assert.strictEqual(r.status, 200, `${path} ${r.text.slice(0, 200)}`);
                assert.ok(!r.text.includes('Read example.com') && !r.text.includes('No result was recorded for this step.') && !r.text.includes('Checked the time'), `${path} leaks no sub-step to a shared reader`);
                assert.ok(!/"sub_steps"/.test(r.text), `${path} carries no structured sub_steps`);
            }
            const publicBody = (await store.eventsAfter(s, id, 0)).find((e) => e.tool === 'delegate' && e.step === 'tool_result');
            assert.strictEqual(publicBody.sub_steps, undefined);
            assert.strictEqual(publicBody.call_id, undefined);
        });

        await check('the owner Run API steps carry sub_steps in the delegate result; a shared reader gets no run read', async () => {
            const r = await t.get(`/api/v1/runs/${id}/steps`, { as: kim });
            assert.strictEqual(r.status, 200, r.text);
            const body = r.json();
            const result = body.steps.find((x) => x.kind === 'tool' && x.result && typeof x.result === 'object' && x.result.sub_steps);
            assert.ok(result, JSON.stringify(body.steps));
            assert.strictEqual(result.title, 'Sub-agent');
            assert.strictEqual(result.result.sub_steps.list[0].title, 'Read example.com');
            assert.strictEqual(result.result.sub_steps.list[0].ok, false);
            assert.strictEqual(body.steps.find((x) => x.kind === 'tool' && x.tool_call && x.tool_call.name === 'delegate').title, 'Sub-agent');
            assert.strictEqual((await t.get(`/api/v1/runs/${id}/steps`, { as: bo })).status, 404);
        });

        await check('the live AG-UI projection keeps the sub-agent steps on the delegate result; another person gets 404', async () => {
            const { createMapper, initial } = require('../server/agent-ui/mapper');
            const { clean } = require('../server/agent-ui/redact');
            const { line } = require('../server/agent-ui/actor');
            const mapped = line({ seq: 2, kind: 'output', step: 'tool_result', tool: 'delegate', call_id: 'd1', text: 'Sub-agent: 3 steps, 1 finding. B costs 42.', sub_steps: SUB });
            assert.strictEqual(mapped.id, 'd1'); assert.deepStrictEqual(mapped.sub_steps, SUB);
            const state = initial('run-sub', 'actor', '2026-12-22T10:00:00.000Z');
            const m = createMapper(state, { clean });
            await m.push({ t: 'tool', id: 'd1', name: 'delegate', input: 'Price of B' }, 1);
            await m.push(mapped, 2);
            const result = m.events.find((e) => e.event.type === 'TOOL_CALL_RESULT').event;
            assert.deepStrictEqual(result.metadata.ov.sub_steps, SUB, 'the AG-UI projection carries the structured steps for the owner page');
            assert.strictEqual((await t.get(`/api/v1/runs/${id}/events`, { as: bo })).status, 404);
        });
    } finally {
        await t.close();
    }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
