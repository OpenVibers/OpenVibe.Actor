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
            { at: '2026-12-20T00:00:01.000Z', kind: 'output', step: 'text', text: 'Checking both mail paths.' },
            { at: '2026-12-20T00:00:02.000Z', kind: 'output', step: 'tool_call', call_id: 'c1', tool: 'run_tool', args: { q: 'mx' }, input: 'mx openvibe.network' },
            { at: '2026-12-20T00:00:02.500Z', kind: 'output', step: 'tool_call', call_id: 'c2', tool: 'run_tool', args: { q: 'txt' }, input: 'txt openvibe.network' },
            { at: '2026-12-20T00:00:03.000Z', kind: 'output', step: 'tool_result', call_id: 'c2', tool: 'run_tool', text: 'v=spf1 -all' },
            { at: '2026-12-20T00:00:03.500Z', kind: 'output', step: 'tool_result', call_id: 'c1', tool: 'run_tool', text: 'mailserver.example.com' },
            { at: '2026-12-20T00:00:04.000Z', kind: 'output', step: 'tool_result', tool: 'run_tool', text: 'legacy result with no recorded call' },
            { at: '2026-12-20T00:00:04.500Z', kind: 'output', step: 'text', text: 'You: also check DMARC' },
            { at: '2026-12-20T00:00:05.000Z', kind: 'output', step: 'text', text: 'Draft: the mail is handled by mailserver (unverified).' },
            { at: '2026-12-20T00:00:06.000Z', kind: 'output', step: 'text', text: 'The mail is handled by mailserver.example.com.' },
        ]) await store.appendEvent(t.ctx.s, id, body);
        await store.updateTask(t.ctx.s, id, { state: 'succeeded', cost_usd: 0.0042, result: { answer: 'The mail is handled by mailserver.example.com.' } });

        await check('the owner exports the task trajectory as ATIF', async () => {
            const r = await t.get(`/api/v1/tasks/${id}/atif`, { as: ada });
            assert.strictEqual(r.status, 200, r.text);
            const traj = r.json();
            assert.strictEqual(traj.schema_version, 'ATIF-v1.0');
            assert.strictEqual(traj.trajectory_id, id);
            assert.strictEqual(traj.agent.name, 'openvibe-runtime');
            assert.ok(typeof traj.agent.version === 'string' && traj.agent.version.length > 0, 'agent version is present');
            assert.ok(!('model' in traj.agent), 'no incompatible model field');
            assert.strictEqual(traj.steps[0].source, 'user');
            assert.strictEqual(traj.steps[0].message, 'Check the mail records for openvibe.network');
            for (const s of traj.steps) assert.ok(typeof s.message === 'string', `step ${s.step_id} carries a message`);
            const byCall = new Map();
            for (const s of traj.steps) for (const tc of s.tool_calls || []) byCall.set(tc.tool_call_id, { step: s, tc });
            const c1 = byCall.get('c1');
            assert.ok(c1, 'call c1 is a step');
            assert.deepStrictEqual(c1.tc.arguments, { q: 'mx' }, 'arguments are the recorded object');
            assert.deepStrictEqual(c1.step.observation.results, [{ source_call_id: 'c1', content: 'mailserver.example.com' }], 'out-of-order results attach by call id');
            const c2 = byCall.get('c2');
            assert.deepStrictEqual(c2.tc.arguments, { q: 'txt' });
            assert.deepStrictEqual(c2.step.observation.results, [{ source_call_id: 'c2', content: 'v=spf1 -all' }], 'the earlier parallel result lands on its own call');
            assert.ok(!traj.steps.some((s) => s.observation && s.observation.results.some((x) => 'error' in x || !x.source_call_id)), 'observation results carry only source_call_id and content');
            assert.ok(traj.steps.some((s) => s.source === 'agent' && s.message === 'legacy result with no recorded call'), 'an unmatched legacy result stays a plain agent message');
            assert.ok(!traj.steps.some((s) => s.observation && s.observation.results.some((x) => x.content === 'legacy result with no recorded call')), 'the legacy result is not guessed onto a call');
            assert.ok(traj.steps.some((s) => s.source === 'user' && s.message === 'also check DMARC'), 'the human steer is a user step without its You: prefix');
            assert.ok(!traj.steps.some((s) => typeof s.message === 'string' && s.message.startsWith('You:')), 'no human answer wears agent output');
            assert.ok(!traj.steps.some((s) => typeof s.message === 'string' && s.message.includes('Draft:')), 'the superseded draft is not agent output');
            const finals = traj.steps.filter((s) => s.message === 'The mail is handled by mailserver.example.com.');
            assert.strictEqual(finals.length, 1, 'the accepted final answer appears exactly once');
            assert.strictEqual(traj.steps[traj.steps.length - 1].message, 'The mail is handled by mailserver.example.com.', 'the trajectory closes on the accepted answer');
            assert.strictEqual(traj.final_metrics.total_steps, traj.steps.length);
            assert.strictEqual(traj.final_metrics.total_cost_usd, 0.0042);
        });
        await check('nobody else can export it, and an unknown task is a 404', async () => {
            assert.strictEqual((await t.get(`/api/v1/tasks/${id}/atif`, { as: bo })).status, 404);
            assert.strictEqual((await t.get(`/api/v1/tasks/${t.ctx.s.newId('tsk')}/atif`, { as: ada })).status, 404);
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
