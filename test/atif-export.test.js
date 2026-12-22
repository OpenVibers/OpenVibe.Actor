'use strict';
/**
 * Item 90 (Learning and reuse): a completed Actor task's stored event journal exports as an ATIF trajectory
 * for Compare/training handoff. GET /api/v1/tasks/:id/atif is owner-only in the strict sense (the person
 * themselves; project and delegated readers who may read the task are refused); the export maps the
 * seq-ordered actor.task-event@1 journal onto ATIF-v1.0 steps: human answers stay user steps, rejected
 * drafts are preserved, exactly one accepted final closes the trajectory, identified calls correlate
 * across ordinary/interleaved/resumed/error turns, and unidentifiable legacy results never become agent
 * speech. Journaled tool args are redacted at emit time (loop + adapters).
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
        await store.updateTask(t.ctx.s, id, { delegated_via: 'service:chat' });
        for (const body of [
            { at: '2026-12-20T00:00:01.000Z', kind: 'output', step: 'text', text: 'Checking both mail paths.' },
            { at: '2026-12-20T00:00:02.000Z', kind: 'output', step: 'tool_call', call_id: 'c1', tool: 'run_tool', args: { q: 'mx' }, input: 'mx openvibe.network' },
            { at: '2026-12-20T00:00:02.500Z', kind: 'output', step: 'tool_call', call_id: 'c2', tool: 'run_tool', args: { q: 'txt' }, input: 'txt openvibe.network' },
            { at: '2026-12-20T00:00:03.000Z', kind: 'output', step: 'tool_result', call_id: 'c2', tool: 'run_tool', text: 'v=spf1 -all' },
            { at: '2026-12-20T00:00:03.500Z', kind: 'output', step: 'tool_result', call_id: 'c1', tool: 'run_tool', text: 'mailserver.example.com' },
            { at: '2026-12-20T00:00:04.000Z', kind: 'output', step: 'tool_result', tool: 'run_tool', text: 'legacy result with no recorded call' },
            { at: '2026-12-20T00:00:04.750Z', kind: 'output', step: 'answer', text: 'Use the north gate.' },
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
            assert.ok(!('trajectory_id' in traj), 'no v1.7-only trajectory_id: ATIF-v1.0 validators reject it');
            assert.strictEqual(traj.session_id, id);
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
            assert.ok(!traj.steps.some((s) => s.message === 'legacy result with no recorded call'), 'an unidentifiable legacy result stays out of agent speech');
            assert.ok(!traj.steps.some((s) => s.observation && s.observation.results.some((x) => x.content === 'legacy result with no recorded call')), 'the legacy result is not guessed onto a call');
            assert.ok(traj.steps.some((s) => s.source === 'user' && s.message === 'also check DMARC'), 'the human steer is a user step without its You: prefix');
            assert.ok(!traj.steps.some((s) => typeof s.message === 'string' && s.message.startsWith('You:')), 'no human answer wears agent output');
            assert.ok(traj.steps.some((s) => s.source === 'agent' && typeof s.message === 'string' && s.message.includes('Draft:')), 'the superseded draft is preserved as its own agent step');
            assert.ok(traj.steps.some((s) => s.source === 'user' && s.message === 'Use the north gate.'), 'the human answer is preserved as a user step');
            assert.ok(!traj.steps.some((s) => s.source === 'agent' && s.message === 'Use the north gate.'), 'the human answer never becomes agent output');
            const finals = traj.steps.filter((s) => s.message === 'The mail is handled by mailserver.example.com.');
            assert.strictEqual(finals.length, 1, 'the accepted final answer appears exactly once');
            assert.strictEqual(traj.steps[traj.steps.length - 1].message, 'The mail is handled by mailserver.example.com.', 'the trajectory closes on the accepted answer');
            assert.strictEqual(traj.final_metrics.total_steps, traj.steps.length);
            assert.strictEqual(traj.final_metrics.total_cost_usd, 0.0042);
        });
        await check('the export carries the stored safe observation, not the 600-character preview, across legacy, regular, script and resumed calls', async () => {
            const oid = t.ctx.s.newId('tsk');
            await store.insertTask(t.ctx.s, { id: oid, requester: who, task: 'Read the long page', mode: 'balanced',
                budget_task: 0.05, budget_day: 1, created_at: t.ctx.s.iso(), agent: 'openvibe-runtime' });
            const long = 'L'.repeat(1500);
            const preview = `${'L'.repeat(599)}…`;
            for (const body of [
                { kind: 'output', step: 'tool_call', call_id: 'reg', tool: 'read_page', args: { url: 'a' }, input: 'a' },
                { kind: 'output', step: 'tool_result', call_id: 'reg', tool: 'read_page', full_output: long, text: preview },
                { kind: 'output', step: 'tool_call', call_id: 'sec', tool: 'vault_read', args: {}, input: '{}' },
                { kind: 'output', step: 'tool_result', call_id: 'sec', tool: 'vault_read', full_output: '[redacted]', text: 'the shown preview' },
                { kind: 'output', step: 'tool_call', call_id: 'code.1', tool: 'read_page', args: { url: 'b' }, input: 'b' },
                { kind: 'output', step: 'tool_result', call_id: 'code.1', tool: 'read_page', full_output: `${long}B`, text: preview },
                { kind: 'output', step: 'tool_call', call_id: 'code.2', tool: 'vault_read', args: {}, input: '{}' },
                { kind: 'output', step: 'tool_result', call_id: 'code.2', tool: 'vault_read', full_output: '[redacted]', text: 'script preview' },
                { kind: 'output', step: 'tool_call', call_id: 'empty', tool: 'read_page', args: { url: 'c' }, input: 'c' },
                { kind: 'output', step: 'tool_result', call_id: 'empty', tool: 'read_page', full_output: '', text: '' },
                { kind: 'output', step: 'tool_call', call_id: 'old', tool: 'read_page', args: { url: 'd' }, input: 'd' },
                { kind: 'output', step: 'tool_result', call_id: 'old', tool: 'read_page', text: 'legacy shown text' },
                { kind: 'output', step: 'resume', text: 'Picked up after a restart at step 2.' },
                { kind: 'output', step: 'tool_call', call_id: 'reg', tool: 'read_page', args: { url: 'a' }, input: 'a' },
                { kind: 'output', step: 'tool_result', call_id: 'reg', tool: 'read_page', full_output: `${long}R`, text: preview },
                { kind: 'output', step: 'tool_call', call_id: 'sec', tool: 'vault_read', args: {}, input: '{}' },
                { kind: 'output', step: 'tool_result', call_id: 'sec', tool: 'vault_read', full_output: '[redacted]', text: 'resumed preview' },
            ]) await store.appendEvent(t.ctx.s, oid, { at: t.ctx.s.iso(), ...body });
            await store.updateTask(t.ctx.s, oid, { state: 'succeeded', result: { answer: 'Read.' } });
            const r = await t.get(`/api/v1/tasks/${oid}/atif`, { as: ada });
            assert.strictEqual(r.status, 200, r.text);
            const results = new Map();
            for (const s of r.json().steps) for (const x of (s.observation && s.observation.results) || []) results.set(x.source_call_id, x.content);
            assert.strictEqual(results.get('reg'), long, 'a regular result is the whole stored output');
            assert.strictEqual(results.get('sec'), '[redacted]', 'a secret result stays redacted');
            assert.strictEqual(results.get('code.1'), `${long}B`, 'a script call keeps its whole output');
            assert.strictEqual(results.get('code.2'), '[redacted]', 'a script call\'s secret result stays redacted');
            assert.strictEqual(results.get('empty'), '', 'an empty output stays empty');
            assert.strictEqual(results.get('old'), 'legacy shown text', 'a legacy result without a stored observation falls back to its shown text');
            assert.strictEqual(results.get('reg#2'), `${long}R`, 'a resumed call keeps its whole output');
            assert.strictEqual(results.get('sec#2'), '[redacted]', 'a resumed secret result stays redacted');
            assert.ok(![...results.values()].some((c) => /preview/.test(c)), 'no preview text stands in for a stored observation');
            const detailed = await store.eventsDetailed(t.ctx.s, oid, 0);
            assert.ok(!detailed.some((e) => 'full_output' in e), 'other readers of the detailed journal are unchanged');
        });

        await check('the exact cited final closes once, after drafts, human answers, checker and status text', async () => {
            const { buildTrajectory } = require('../server/agents/atif');
            const final = 'The mail is handled by mailserver.example.com [E1].';
            const ev = (seq, body) => ({ seq, at: `2026-12-20T00:00:${String(seq).padStart(2, '0')}.000Z`, kind: 'output', ...body });
            const traj = buildTrajectory({ id: 'tsk_x', task: 'Who handles the mail?', created_at: '2026-12-20T00:00:00.000Z', result: { answer: final } }, [
                ev(1, { step: 'text', text: 'The mail is handled by mailserver.example.com.' }),
                ev(2, { step: 'tool_call', call_id: 'a', tool: 'dns', args: { q: 'mx' } }),
                ev(3, { step: 'tool_result', call_id: 'a', tool: 'dns', full_output: 'mailserver.example.com' }),
                ev(4, { step: 'text', text: 'Draft: maybe mailserver.' }),
                ev(5, { step: 'check', text: 'Check failed by gpt: unsupported claim' }),
                ev(6, { step: 'question', text: 'Which domain?' }),
                ev(7, { step: 'answer', text: 'openvibe.network' }),
                ev(8, { step: 'text', text: 'The mail is handled by mailserver.example.com.' }),
                ev(9, { step: 'check', text: 'Check failed by gpt: cite it' }),
                ev(10, { step: 'text', text: 'The mail is handled by mailserver.example.com [E1].' }),
                ev(11, { step: 'text', text: 'The mail is handled by mailserver.example.com [E1].' }),
                ev(12, { step: 'check', text: 'Checked by gpt: supported' }),
                ev(13, { step: 'plan', text: 'Done.' }),
            ]);
            const msgs = traj.steps.map((s) => `${s.source}:${s.message}`);
            assert.strictEqual(traj.steps[traj.steps.length - 1].message, final, 'the exact cited final is the last step');
            assert.strictEqual(traj.steps[traj.steps.length - 1].source, 'agent');
            const afterWork = traj.steps.slice(traj.steps.findIndex((s) => s.message === 'Check failed by gpt: cite it') + 1);
            assert.strictEqual(afterWork.filter((s) => s.source === 'agent' && /mailserver\.example\.com/.test(s.message)).length, 1, `the final closes once: ${msgs.join(' | ')}`);
            assert.ok(msgs.includes('agent:The mail is handled by mailserver.example.com.'), 'an earlier draft with the same words stays');
            assert.strictEqual(msgs.filter((m) => m === 'agent:The mail is handled by mailserver.example.com.').length, 2, 'the early draft and the draft a failed check rejected both stay');
            assert.ok(msgs.includes('agent:Draft: maybe mailserver.'), 'a rejected draft stays');
            assert.ok(msgs.includes('user:openvibe.network'), 'the human answer stays a user step');
            assert.ok(msgs.includes('system:Checked by gpt: supported'), 'the checker verdict is a system step, never agent speech');
            assert.ok(traj.steps.every((s, i) => s.step_id === i + 1 && !('kind' in s)), 'step ids are sequential and no internal field leaks');

            const absent = buildTrajectory({ id: 'tsk_y', task: 'q', result: { answer: final } }, [ev(1, { step: 'check', text: 'Checked by gpt: supported' })]);
            assert.strictEqual(absent.steps[absent.steps.length - 1].message, final, 'an absent final is appended last, after the checker');
            const repeated = buildTrajectory({ id: 'tsk_z', task: 'q', result: { answer: final } }, [
                ev(1, { step: 'text', text: final }), ev(2, { step: 'text', text: final }), ev(3, { step: 'check', text: 'Checked by gpt: ok' }), ev(4, { step: 'text', text: final }),
            ]);
            assert.deepStrictEqual(repeated.steps.map((s) => s.message), ['q', 'Checked by gpt: ok', final], 'a repeated final closes once');
            const long = `${'word '.repeat(600)}[E2]`;
            const clipped = buildTrajectory({ id: 'tsk_w', task: 'q', result: { answer: long } }, [ev(1, { step: 'text', text: `${long.slice(0, 1999)}…` })]);
            assert.deepStrictEqual(clipped.steps.map((s) => s.message), ['q', long], 'a clipped journal copy folds into the exact final');
        });

        await check('call ids stay unique and results land on their own call: interleaved, refused, interrupted, retried, unidentified', async () => {
            const { buildTrajectory } = require('../server/agents/atif');
            const ev = (seq, body) => ({ seq, kind: 'output', ...body });
            const traj = buildTrajectory({ id: 'tsk_c', task: 'q', result: null }, [
                ev(1, { step: 'tool_call', call_id: 'a', tool: 'x', args: { n: 1 } }),
                ev(2, { step: 'tool_call', call_id: 'b', tool: 'x', args: { n: 2 } }),
                ev(3, { step: 'tool_result', call_id: 'b', text: 'B' }),
                ev(4, { step: 'tool_result', call_id: 'a', text: 'A' }),
                ev(5, { step: 'tool_call', call_id: 'r', tool: 'x', args: {} }),
                ev(6, { step: 'tool_result', call_id: 'r', text: 'refused', is_error: true }),
                ev(7, { step: 'tool_call', call_id: 'i', tool: 'robot', args: { go: 1 } }),
                ev(8, { step: 'resume', text: 'Picked up after a restart at step 3.' }),
                ev(9, { step: 'tool_call', call_id: 'i', tool: 'robot', args: { go: 1 } }),
                ev(10, { step: 'tool_result', call_id: 'i', text: 'moved after the restart' }),
                ev(11, { step: 'tool_call', call_id: 'a', tool: 'x', args: { n: 1 } }),
                ev(12, { step: 'tool_result', call_id: 'a', text: 'A again' }),
                ev(13, { step: 'tool_result', call_id: 'a', text: 'a second answer to one call' }),
                ev(14, { step: 'tool_result', call_id: 'ghost', text: 'no call journaled' }),
                ev(15, { step: 'tool_call', tool: 'web' }),
                ev(16, { step: 'tool_result', tool: 'web', text: 'unidentified' }),
            ]);
            const calls = traj.steps.filter((s) => s.tool_calls);
            const ids = calls.map((s) => s.tool_calls[0].tool_call_id);
            assert.strictEqual(new Set(ids).size, ids.length, `every tool_call_id is unique: ${ids.join(',')}`);
            assert.deepStrictEqual(ids, ['a', 'b', 'r', 'i', 'i#2', 'a#2', 'seq_15']);
            const obs = (id) => { const s = calls.find((c) => c.tool_calls[0].tool_call_id === id); return s.observation ? s.observation.results : undefined; };
            assert.deepStrictEqual(obs('a'), [{ source_call_id: 'a', content: 'A' }], 'interleaved results land by id');
            assert.deepStrictEqual(obs('b'), [{ source_call_id: 'b', content: 'B' }]);
            assert.deepStrictEqual(obs('r'), [{ source_call_id: 'r', content: 'refused' }], 'a refusal is its call\'s observation');
            assert.strictEqual(obs('i'), undefined, 'the interrupted call keeps no result');
            assert.deepStrictEqual(obs('i#2'), [{ source_call_id: 'i#2', content: 'moved after the restart' }], 'the re-journaled call takes its own result');
            assert.deepStrictEqual(obs('a#2'), [{ source_call_id: 'a#2', content: 'A again' }], 'a retried id gets its own result, once');
            assert.strictEqual(obs('seq_15'), undefined, 'an unidentified result is never guessed onto an unidentified call');
            const all = JSON.stringify(traj);
            for (const lost of ['no call journaled', 'unidentified', 'a second answer to one call']) assert.ok(!all.includes(lost), `${lost}: left out`);
        });

        await check('nobody else can export it, and an unknown task is a 404', async () => {
            assert.strictEqual((await t.get(`/api/v1/tasks/${id}/atif`, { as: bo })).status, 404);
            assert.strictEqual((await t.get(`/api/v1/tasks/${t.ctx.s.newId('tsk')}/atif`, { as: ada })).status, 404);
            // A delegated service acting for ada may read her task (load()), but the export is owner-only.
            const { serviceAuth } = require('openvibe-contracts');
            const now = Math.floor(Date.now() / 1000);
            const svc = serviceAuth.signServiceToken({ iss: t.network.url, sub: 'svc:chat', actor_type: 'service', aud: ['openvibe.actor'], cap: ['actor.task.read'],
                iat: now, exp: now + 300, jti: require('crypto').randomUUID() }, t.network.privatePem);
            const headers = { 'X-OV-Subject': ada.subject };
            assert.strictEqual((await t.get(`/api/v1/tasks/${id}`, { bearer: svc, headers })).status, 200, 'delegated reader can read the task itself');
            assert.strictEqual((await t.get(`/api/v1/tasks/${id}/atif`, { bearer: svc, headers })).status, 404, 'delegated reader cannot export it');
        });
        await check('journaled tool args are redacted at emit time (loop + adapters)', async () => {
            const { eventArgs } = require('../server/runtime/loop');
            const { journalArgs } = require('../server/agents/adapters');
            for (const fn of [eventArgs, journalArgs]) {
                const out = fn('run_tool', { q: 'mx', api_key: 'S3CR3T-VALUE', nested: { token: 'S3CR3T-VALUE' } });
                assert.ok(!JSON.stringify(out).includes('S3CR3T-VALUE'), 'credential values stripped before journaling');
                const typed = fn('computer_input', { action: 'type', text: 'S3CR3T-VALUE' });
                assert.ok(!JSON.stringify(typed).includes('S3CR3T-VALUE'), 'typed desk text never journaled verbatim');
            }
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
