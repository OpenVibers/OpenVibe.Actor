'use strict';
/**
 * Item 90 (Learning and reuse): a completed Actor task's stored event journal exports as an ATIF trajectory
 * for Compare/training handoff. GET /api/v1/tasks/:id/atif is owner-only (the same load() gate as the task
 * read); the export maps the seq-ordered actor.task-event@1 journal onto ATIF steps.
 *
 *   node test/atif-export.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const store = require('../server/tasks/store');

(async () => {
    const t = await boot();
    const ada = t.network.addUser('ada');
    const bo = t.network.addUser('bo');
    const who = 'user:' + ada.subject;
    try {
        const id = t.ctx.s.newId('tsk');
        await store.insertTask(t.ctx.s, { id, requester: who, task: 'Check the mail records for openvibe.network', mode: 'balanced',
            budget_task: 0.05, budget_day: 1, created_at: t.ctx.s.iso(), agent: 'openvibe-runtime' });
        for (const body of [
            { at: '2026-12-20T00:00:01.000Z', kind: 'output', step: 'text', text: 'Checking the mail records.' },
            { at: '2026-12-20T00:00:02.000Z', kind: 'output', step: 'tool_call', tool: 'run_tool', input: 'mx openvibe.network' },
            { at: '2026-12-20T00:00:03.000Z', kind: 'output', step: 'tool_result', tool: 'run_tool', text: 'mailserver.example.com' },
            { at: '2026-12-20T00:00:04.000Z', kind: 'output', step: 'text', text: 'The mail is handled by mailserver.example.com.' },
        ]) await store.appendEvent(t.ctx.s, id, body);
        await store.updateTask(t.ctx.s, id, { state: 'succeeded', cost_usd: 0.0042 });

        await check('the owner exports the task trajectory as ATIF', async () => {
            const r = await t.get(`/api/v1/tasks/${id}/atif`, { as: ada });
            assert.strictEqual(r.status, 200, r.text);
            const traj = r.json();
            assert.strictEqual(traj.schema_version, 'ATIF-v1.0');
            assert.strictEqual(traj.trajectory_id, id);
            assert.strictEqual(traj.agent.name, 'openvibe-runtime');
            assert.strictEqual(traj.steps[0].source, 'user');
            assert.strictEqual(traj.steps[0].message, 'Check the mail records for openvibe.network');
            const call = traj.steps.find((s) => s.tool_calls);
            assert.ok(call, 'the tool call is a step');
            assert.strictEqual(call.tool_calls[0].function_name, 'run_tool');
            assert.strictEqual(call.tool_calls[0].arguments, 'mx openvibe.network');
            assert.strictEqual(call.timestamp, '2026-12-20T00:00:02.000Z');
            assert.strictEqual(call.observation.results[0].content, 'mailserver.example.com', 'the tool result rides as the call observation');
            assert.strictEqual(traj.final_metrics.total_steps, traj.steps.length);
            assert.strictEqual(traj.final_metrics.total_cost_usd, 0.0042);
            assert.ok(traj.steps.some((s) => s.source === 'agent' && s.message === 'The mail is handled by mailserver.example.com.'), 'final text is an agent step');
        });
        await check('nobody else can export it, and an unknown task is a 404', async () => {
            assert.strictEqual((await t.get(`/api/v1/tasks/${id}/atif`, { as: bo })).status, 404);
            assert.strictEqual((await t.get(`/api/v1/tasks/${t.ctx.s.newId('tsk')}/atif`, { as: ada })).status, 404);
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
