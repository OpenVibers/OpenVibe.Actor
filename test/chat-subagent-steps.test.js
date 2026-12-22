'use strict';
// Plan 126 (visible nested results): a sub-agent's own steps show in the conversation's work fold, one row each in words,
// under its "Sub-agent" row, from the stored event, so they are there after a reload or on another device.
//   node test/chat-subagent-steps.test.js
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const store = require('../server/tasks/store');
const { reportText } = require('../server/runtime/subagent');

const SAME = { 'sec-fetch-site': 'same-origin', accept: 'application/json' };

(async () => {
    const t = await boot();
    const kim = t.network.addUser('kim');
    const s = t.ctx.s;
    try {
        const id = (await t.get('/api/v1/tasks', { as: kim, json: { task: 'Compare the price of A and B' }, headers: SAME })).json().id;
        await t.waitFor(id);
        const text = reportText({
            steps: { list: [{ title: 'Searched the web for B price', ok: true }, { title: 'Read example.com', ok: false }, { title: 'Checked the time', ok: null }], more: 2 },
            evidence: ['E1'], answer: 'B costs 42.',
        });
        await store.appendEvent(s, id, { kind: 'output', step: 'tool_call', tool: 'delegate', call_id: 'd1', input: 'Price of B' });
        await store.appendEvent(s, id, { kind: 'output', step: 'tool_result', tool: 'delegate', text });

        await check('the sub-agent\'s steps are rows of their own under its row, each with how it ended', async () => {
            const page = (await t.get(`/chat/${id}`, { as: kim })).text;
            const rows = (page.match(/<li class="ovt-w-tool [^"]*">[\s\S]*?<\/li>/g) || []).filter((r) => /Sub-agent/.test(r));
            assert.strictEqual(rows.length, 4, rows.join('\n'));
            assert.match(rows[0], /<details>[\s\S]*Price of B[\s\S]*<pre class="ovt-w-out">Sub-agent: 5 steps, 1 finding\.\s+B costs 42\.<\/pre>/, 'its own row keeps the count and the answer, without the list');
            assert.match(rows[1], /is-ok[\s\S]*Searched the web for B price/);
            assert.match(rows[2], /is-bad[\s\S]*Read example\.com/);
            assert.match(rows[3], /is-done[\s\S]*Checked the time/, 'a step with no answer recorded has no mark');
            assert.match(page, /And 2 more steps by the sub-agent/);
            assert.ok(!page.includes('Its steps:'), 'the list markup is never shown as text');
        });

        await check('an older one-line report stays one row', async () => {
            const old = (await t.get('/api/v1/tasks', { as: kim, json: { task: 'And C' }, headers: SAME })).json().id;
            await t.waitFor(old);
            await store.appendEvent(s, old, { kind: 'output', step: 'tool_call', tool: 'delegate', call_id: 'd1', input: 'Price of C' });
            await store.appendEvent(s, old, { kind: 'output', step: 'tool_result', tool: 'delegate', text: 'Sub-agent: 2 steps, 1 finding. C costs 7.' });
            const page = (await t.get(`/chat/${old}`, { as: kim })).text;
            assert.match(page, /Sub-agent: 2 steps, 1 finding\. C costs 7\./);
            assert.ok(!/And \d+ more steps by the sub-agent/.test(page));
        });
    } finally {
        await t.close();
    }
    done();
})();
