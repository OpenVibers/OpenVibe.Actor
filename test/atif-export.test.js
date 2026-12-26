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
            { at: '2026-12-20T00:00:04.500Z', kind: 'output', step: 'text', text: 'You: also check DMARC', trajectory: { role: 'steer', text: 'also check DMARC' } },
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
            assert.ok(!traj.steps.some((s) => s.message === 'You: also check DMARC'), 'no proven human steer wears agent output');
            assert.ok(!(await store.eventsAfter(t.ctx.s, id)).some((e) => 'trajectory' in e), 'private speech provenance is not added to the ordinary event feed');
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

        await check('legacy near-matches, rejected drafts, reported human steers and model quotes have distinct provenance', async () => {
            const { buildTrajectory } = require('../server/agents/atif');
            const prefix = 'An ordinary complete sentence in the working draft. '.repeat(6).trim();
            const final = `${prefix} One more supported detail [E2].`;
            const r = buildTrajectory({ id: 'tsk_provenance', task: 'Inspect the fixture.', result: { answer: final } }, [
                { step: 'text', text: 'You: an agent is quoting a line in a file.' },
                { step: 'text', text: 'You: short preview', trajectory: { role: 'steer', text: 'The complete owner steer.' } },
                { step: 'check', text: 'Check failed: insufficient evidence', is_error: true },
                { step: 'text', text: final, is_error: true },
                { step: 'handoff', text: 'Another agent checks the same fixture.' },
                { step: 'text', text: prefix },
                { step: 'text', text: `${prefix}…` },
                { step: 'text', text: final.replace('[E2]', '[E1]') },
                { step: 'text', text: final, trajectory: { role: 'draft' } },
                { step: 'text', text: final }, { step: 'text', text: final },
                { step: 'check', text: 'Checked: the evidence now supports it' },
                { step: 'plan', text: 'Work complete.' },
            ]);
            assert.deepStrictEqual(r.steps.map(({ source, message }) => [source, message]), [
                ['user', 'Inspect the fixture.'],
                ['agent', 'You: an agent is quoting a line in a file.'],
                ['user', 'The complete owner steer.'],
                ['system', 'Check failed: insufficient evidence'],
                ['agent', final],
                ['agent', 'Another agent checks the same fixture.'],
                ['agent', prefix], ['agent', `${prefix}…`], ['agent', final.replace('[E2]', '[E1]')], ['agent', final],
                ['system', 'Checked: the evidence now supports it'], ['agent', 'Work complete.'], ['agent', final],
            ]);
        });

        await check('real fallback and hosted adapters write safe observations into the owner export', async () => {
            const { createAdapters } = require('../server/agents/adapters');
            const long = 'A line of public synthetic fixture data. '.repeat(42) + 'End of safe observation.';
            const privateFixtureText = 'whole-result content kept out of storage';
            const shapedFixtureText = 'credential-shaped field is kept out';
            const config = { providers: {
                openai: { apiKey: 'inert-fixture', baseUrl: 'http://fixture.invalid/v1', model: 'fixture' },
                deepseek: { apiKey: 'inert-fixture', baseUrl: 'http://fixture.invalid/v1', model: 'fixture' },
                local: {},
            } };
            const call = (id, name) => ({ id, type: 'function', function: { name, arguments: '{"query":"inert sample"}' } });
            let turns = 0;
            const dispatched = [];
            const { run } = createAdapters({
                config, rates: {},
                fetchImpl: async (url) => {
                    const u = new URL(url);
                    assert.strictEqual(u.hostname, 'fixture.invalid', 'never leaves the fixture');
                    if (u.pathname.endsWith('/responses')) return Response.json({ status: 'completed', output: [
                        { type: 'web_search_call', id: 'ws_public_fixture', status: 'completed', action: { type: 'search', query: 'public example' } },
                        { type: 'web_search_call', id: 'ws_public_fixture', status: 'completed', action: { type: 'open_page', url: 'https://example.org/second' } },
                        { type: 'web_search_call', status: 'failed', action: { type: 'search', query: 'fixture refusal' } },
                        { type: 'message', content: [{ text: 'The public answer.', annotations: [
                            { type: 'url_citation', url: 'https://example.org/reference', title: 'Synthetic source' },
                        ] }] },
                    ] });
                    assert.ok(u.pathname.endsWith('/chat/completions'));
                    const message = turns++ === 0 ? { role: 'assistant', content: 'You: a quotation, not a human steer.',
                        tool_calls: [call('regular', 'public_probe'), call('masked', 'protected_probe'), call('shaped', 'shaped_probe')] }
                        : { role: 'assistant', content: 'The fallback answer.' };
                    return Response.json({ choices: [{ message }] });
                },
                tools: { definitions: async () => [], call: async (name) => {
                    dispatched.push(name);
                    if (name === 'public_probe') return long;
                    if (name === 'protected_probe') return JSON.stringify({ sensitive: true, content: privateFixtureText });
                    return JSON.stringify({ transcript: long, nested: { password: shapedFixtureText } });
                } },
                codes: { adapter() { throw new Error('there is no real destination'); } },
            });
            const withAdapter = async (agent) => {
                const task = t.ctx.s.newId('tsk');
                await store.insertTask(t.ctx.s, { id: task, requester: who, task: 'Inspect a public fixture.', mode: 'balanced',
                    budget_task: 0.05, budget_day: 1, created_at: t.ctx.s.iso(), agent });
                const out = await run[agent]({ task: 'Inspect a public fixture.', taskId: task,
                    emit: (e) => store.appendEvent(t.ctx.s, task, { kind: 'output', at: t.ctx.s.iso(), ...e }),
                    meter: async () => {}, budgetLeft: () => 1 });
                await store.updateTask(t.ctx.s, task, { state: 'succeeded', result: { answer: out.text }, finished_at: t.ctx.s.iso() });
                const getAtif = () => t.get(`/api/v1/tasks/${task}/atif`, { as: ada });
                const res = await getAtif();
                assert.strictEqual(res.status, 200, res.text);
                assert.strictEqual(res.headers.get('cache-control'), 'no-store');
                const results = new Map(res.json().steps.filter((e) => e.tool_calls).map((e) => [e.tool_calls[0].tool_call_id, e.observation?.results[0].content]));
                const journal = await store.eventsDetailed(t.ctx.s, task, 0, { observations: true });
                const raw = await store.eventsAfter(t.ctx.s, task);
                assert.ok(raw.every((e) => !('full_output' in e) && !('trajectory' in e) && !('call_id' in e)));
                return { res, results, journal, raw, getAtif };
            };

            const fallback = await withAdapter('openvibe-runtime');
            assert.deepStrictEqual(dispatched, ['public_probe', 'protected_probe', 'shaped_probe']);
            assert.strictEqual(fallback.results.get('regular'), long);
            assert.strictEqual(fallback.results.get('masked'), '[redacted]');
            assert.strictEqual(fallback.raw.find((e) => e.tool === 'protected_probe' && e.step === 'tool_result').text, '[redacted]');
            assert.deepStrictEqual(JSON.parse(fallback.results.get('shaped')), { transcript: long, nested: { password: '[redacted]' } });
            for (const absent of [privateFixtureText, shapedFixtureText]) {
                assert.ok(!fallback.res.text.includes(absent) && !JSON.stringify(fallback.journal).includes(absent), 'the secret was absent before export too');
            }
            assert.ok(fallback.res.json().steps.some((e) => e.source === 'agent' && e.message === 'You: a quotation, not a human steer.'));

            const hosted = await withAdapter('openai-agent');
            const ids = [...hosted.results.keys()];
            assert.strictEqual(ids.length, 3);
            assert.strictEqual(new Set(ids).size, 3);
            assert.ok(ids[0].includes('ws_public_fixture') && ids[1].includes('ws_public_fixture'));
            assert.deepStrictEqual(hosted.journal.filter((e) => e.step === 'tool_call').map((e) => e.call_id), ids);
            assert.deepStrictEqual(hosted.journal.filter((e) => e.step === 'tool_result').map((e) => e.call_id), ids);
            assert.match(hosted.results.get(ids[0]), /public example/);
            assert.match(hosted.results.get(ids[1]), /second/);
            assert.match(hosted.results.get(ids[0]), /The answer cites.*https:\/\/example.org\/reference/s);
            assert.match(hosted.results.get(ids[2]), /did not complete/);
            assert.strictEqual(hosted.journal.find((e) => e.call_id === ids[2] && e.step === 'tool_result').is_error, true);
            assert.deepStrictEqual((await hosted.getAtif()).json(), hosted.res.json(), 'both real exports retain the same stored call IDs');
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
                ev(15, { step: 'tool_call', tool: 'web', input: ['malformed recorded args'] }),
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
            assert.deepStrictEqual(calls.at(-1).tool_calls[0].arguments, {}, 'malformed legacy arrays never become ATIF arguments');
            const all = JSON.stringify(traj);
            for (const lost of ['no call journaled', 'unidentified', 'a second answer to one call']) assert.ok(!all.includes(lost), `${lost}: left out`);
        });

        await check('a Codes coding task and a Decisions task export every start, session step and result, paired by stored call ids', async () => {
            const { createCodes } = require('../server/agents/codes');
            const { createEngines } = require('../server/engines');
            const CT = 'tsk_01M4XENCR31NXDJQYDCCW2J9R9';
            const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
            const codesTask = (state) => ({ id: CT, state, repo: 'https://github.com/octocat/Hello-World', url: `https://openvibe.codes/run/tasks/${CT}`,
                ...(state === 'succeeded' ? { result: { ok: true, agents: ['deepseek'], summary: 'Appended the line.', files: [], patch: '', duration_ms: 1 } } : {}) });
            const fetchImpl = async (url, init = {}) => {
                const u = new URL(url);
                if (u.pathname === '/api/v1/tasks' && init.method === 'POST') return reply(201, { task: codesTask('succeeded'), created: true });
                if (u.pathname === `/api/v1/tasks/${CT}`) return reply(200, codesTask('succeeded'));
                if (u.pathname === `/run/tasks/${CT}/session.json`) return reply(200, { task_id: CT, source: 'session', after: 0, next_after: 4, has_more: false, complete: true, lines: [
                    { seq: 1, kind: 'step', body: { t: 'step', text: 'Reading README' } },
                    { seq: 2, kind: 'tool', body: { t: 'tool', id: 'tool-1', name: 'Read', input: { file_path: 'README' } } },
                    { seq: 3, kind: 'tool_result', body: { t: 'tool_result', id: 'tool-1', ok: true, output: 'README contents' } },
                    { seq: 4, kind: 'done', body: { t: 'done', ok: true, text: 'Finished the README edit.' } },
                ] });
                return reply(404, {});
            };
            const codes = createCodes({ config: { networkInternalUrl: 'http://network.test', oauth: { clientId: 'actor', clientSecret: 's' }, taskTimeoutMs: 180_000, codesSessionBridge: true,
                services: { codesUrl: 'http://codes.test', codesPublicUrl: 'https://openvibe.codes' } }, fetchImpl, tokens: { authHeaders: async () => ({ Authorization: 'Bearer t' }) }, sleep: async () => {}, pollMs: 0 });
            const models = {
                chat: async () => ({ text: JSON.stringify({ type: 'choice', question: 'Which framework?', options: ['Flutter', 'Kotlin'], input: '' }), cost_usd: 0 }),
                decide: async () => ({ answers: { q: { type: 'choice', choice: 'Flutter', probabilities: { Flutter: 0.7, Kotlin: 0.3 } } }, calibrated: true, receipt: { provider: 'gemini', model: 'g1', cost_usd: 0 } }),
            };
            const engines = createEngines({ models });
            const cid = t.ctx.s.newId('tsk'), did = t.ctx.s.newId('tsk');
            for (const [tid, text] of [[cid, 'Fix the README in https://github.com/octocat/Hello-World'], [did, 'Flutter or Kotlin?']]) {
                await store.insertTask(t.ctx.s, { id: tid, requester: who, task: text, mode: 'balanced', budget_task: 0.05, budget_day: 1, created_at: t.ctx.s.iso(), agent: 'x' });
            }
            const emitTo = (tid) => async (e) => { await store.appendEvent(t.ctx.s, tid, { at: t.ctx.s.iso(), kind: 'output', ...e }); };
            const codesOut = await codes.adapter({ task: 'Fix the README in https://github.com/octocat/Hello-World', requester: who, taskId: cid, emit: emitTo(cid) });
            await store.updateTask(t.ctx.s, cid, { state: 'succeeded', result: { answer: codesOut.text } });
            const decOut = await engines.decisions({ task: 'Flutter or Kotlin?', subject: ada.subject, signal: null, meter: async () => {}, budgetLeft: () => 1, emit: emitTo(did) });
            await store.updateTask(t.ctx.s, did, { state: 'succeeded', result: { answer: decOut.text } });

            const exported = async (tid) => { const r = await t.get(`/api/v1/tasks/${tid}/atif`, { as: ada }); assert.strictEqual(r.status, 200, r.text); return r.json(); };
            const pairs = (traj) => traj.steps.filter((s) => s.tool_calls).map((s) => ({ name: s.tool_calls[0].function_name, id: s.tool_calls[0].tool_call_id, results: s.observation ? s.observation.results : undefined }));
            const c = await exported(cid);
            const cp = pairs(c);
            const start = cp.find((p) => p.name === 'codes.task.start');
            assert.ok(start && start.results && start.results.length === 1 && start.results[0].source_call_id === start.id, 'the start result is paired with its call');
            assert.match(start.results[0].content, /openvibe\.codes\/run\/tasks/);
            const tool = cp.find((p) => p.name === 'codes.session.tool');
            assert.strictEqual(tool.id, 'tool-1', 'the session call id is the Codes body id');
            assert.strictEqual(tool.results.length, 1, 'the session result pairs with its call');
            assert.match(tool.results[0].content, /README contents/);
            assert.ok(c.steps.some((s) => s.source === 'agent' && s.message === 'Reading README'), 'session narration is kept as an agent step');
            assert.ok(c.steps.some((s) => s.source === 'agent' && s.message === 'Finished the README edit.'), 'the session end is kept');
            const dp = pairs(await exported(did)).find((p) => p.name === 'decisions');
            assert.ok(dp && dp.results && dp.results.length === 1 && dp.results[0].source_call_id === dp.id, 'the decisions result is paired with its call');
            assert.match(dp.results[0].content, /gemini g1/);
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
