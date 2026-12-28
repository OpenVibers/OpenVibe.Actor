'use strict';
/**
 * computer_batch (plan 255) and See it work's stills: one still per computer step. A batch's steps are the computer
 * steps, each with its own result event; the batch's own result is not one more, so it keeps no picture of its own
 * (it would count against the task's MAX_PER_TASK and never show in a replay).
 *   node test/computer-batch-stills.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const looks = require('../server/agents/looks');
const stills = require('../server/tasks/stills');

const SAME = { 'sec-fetch-site': 'same-origin' };
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

(async () => {
    const t = await boot({
        loop: {
            close: async () => {},
            // What the loop emits for a batch of two computer steps: each step's call and result, then the batch's own.
            run: async ({ taskId, emit }) => {
                looks.put(taskId, { format: 'png', width: 1, height: 1, content_b64: PNG });
                await emit({ step: 'tool_call', tool: 'computer_screen', call_id: 'c1.1', args: { question: 'what is open?' }, input: 'what is open?' });
                await emit({ step: 'tool_result', tool: 'computer_screen', call_id: 'c1.1', text: '{"answer":"a page"}' });
                await emit({ step: 'tool_call', tool: 'computer_browser', call_id: 'c1.2', args: { action: 'read' }, input: 'read' });
                await emit({ step: 'tool_result', tool: 'computer_browser', call_id: 'c1.2', text: '{"url":"https://example.com/"}' });
                await emit({ step: 'tool_call', tool: 'computer_batch', call_id: 'c1', args: { steps: [] }, input: 'steps' });
                await emit({ step: 'tool_result', tool: 'computer_batch', call_id: 'c1', text: '{"ran":2,"of":2}' });
                return { text: 'Done.', sources: [], evidence: [], model: 'fake' };
            },
        },
    });
    try {
        const ada = t.network.addUser('ada');
        const made = await t.get('/api/v1/tasks', { as: ada, json: { task: 'Look at the page on my computer' }, headers: SAME });
        assert.strictEqual(made.status, 201, made.text);
        const row = await t.waitFor(made.json().id);

        await check('a batch keeps one still per computer step, and none for the batch itself', async () => {
            const kept = await stills.list(t.ctx.s, row.id);
            assert.deepStrictEqual(kept.map((k) => k.tool), ['computer_screen', 'computer_browser']);
        });
    } finally {
        await t.close();
    }
    done();
})();
