'use strict';
/**
 * Backlog item 71, Actor Day: all gated tools park before inert dispatch; only the exact approved
 * action can spend an approval, once. Decline is final, lane exclusions still apply, and the Day
 * page's one-tap Pause/Resume mirrors the guard. Decision history in the Day journal remains open:
 * the owner can read decisions through /asks, while /journal records the prompt, progress and costs.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { boot, done } = require('./helpers/boot');
const { LANES, LOCAL } = require('../server/day/lanes');
const { render } = require('../server/day/page');
const actions = require('../server/agents/actions');
const SAME = { 'sec-fetch-site': 'same-origin' };
async function until(fn, what) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) { const value = await fn(); if (value) return value; await new Promise((r) => setTimeout(r, 25)); }
    throw new Error('Timed out waiting for ' + what);
}
(async () => {
    let clock = Date.now();
    const t = await boot({ now: () => clock, env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex') },
        notifier: { needsYou: async () => {}, taskEnded: async () => {} } });
    const api = (user, path = '', json, method) => t.get('/api/v1/me/actor' + path, { as: user, json, method, headers: SAME });
    try {
        // The registry pin: classify every tool module by its own acts flag.
        const regDir = path.join(__dirname, '..', 'server', 'runtime', 'tools');
        const registry = new Map();
        for (const f of fs.readdirSync(regDir).filter((x) => x.endsWith('.js') && !x.startsWith('_')).sort()) {
            const m = require(path.join(regDir, f));
            const d = (m && (m.default || m.tool || m)) || {};
            if (d.name) registry.set(d.name, d);
        }
        const laneTools = new Set(Object.values(LANES).flatMap((l) => l.tools));
        for (const name of laneTools) assert.ok(registry.has(name), `lane tool ${name} exists in the registry`);
        const gated = [...registry.entries()].filter(([, d]) => d.acts === true && laneTools.has(d.name) && !LOCAL.has(d.name) && d.name !== 'hand_to_person').map(([n]) => n).sort();
        assert.deepEqual(gated, ['codes_task', 'computer_browser', 'computer_desk', 'computer_input', 'computer_run', 'computer_write', 'muse_run'],
            'the approval-gated day-lane tools are exactly the classified set');
        const unreachable = [...registry.entries()].filter(([, d]) => d.acts === true && !laneTools.has(d.name)).map(([n]) => n).sort();
        assert.deepEqual(unreachable, ['ask_location', 'ask_photo', 'computer_copy_file', 'computer_page_check', 'files_save', 'git_change_open', 'git_files_write', 'git_repo_create', 'learn_from_person', 'my_apps_run', 'notify_phone', 'robot_steps', 'run_tool', 'schedule_trigger', 'setup_save_key', 'shared_node_check', 'space_create', 'space_files_write', 'space_publish', 'space_site_from_repo', 'spare_usage', 'spend_vibes', 'watch_web'],
            'outward tools outside every day lane are classified by name, not silently omitted');

        const bea = t.network.addUser('bea');
        const owner = 'user:' + bea.subject;
        await api(bea);
        assert.equal((await api(bea, '', { computer: { kind: 'openvibe' } }, 'PATCH')).status, 200, 'an OpenVibe computer is selected');
        t.config.loop.selfReflections = 0;
        // Pin the tier bandit to its worst case for this proof. A turn that only fails (a declined
        // action refused) is a stalled step; on 'smart', the top tier a balanced task may use, the
        // escalation can only withhold the failing tool for the next turn. Left to Math.random, that
        // happened on some tools in some lanes and hid the changed action's own ask.
        for (const kind of ['answer', 'file', 'action', 'other']) {
            for (const [tier, successes, failures] of [['smart', 200, 0], ['fast', 0, 200]]) {
                await t.ctx.s.db.query(`INSERT INTO actor_brain_outcomes (id,task_kind,tier,step_kind,tool,successes,failures,updated_at)
                    VALUES ($1,$2,$3,'work','',$4,$5,$6)`, [t.ctx.s.newId('boc'), kind, tier, successes, failures, t.ctx.s.iso()]);
            }
        }
        const dispatched = [];
        // Exercise the actual runtime schema, lane/approval guards, checkpoints and HTTP routes.
        // Substitute only availability and the outward effect, so no provider or machine is used.
        for (const name of gated) {
            const tool = t.ctx.registry.get(name);
            tool.available = () => true;
            tool.run = async (input) => { dispatched.push({ name, input }); return { text: 'Inert dispatch complete.' }; };
        }
        let seq = 0;
        function call(name, input) {
            return { content: 'Working.', tool_calls: [{ id: 'call_' + (++seq), type: 'function',
                function: { name, arguments: JSON.stringify(input) } }] };
        }
        const finish = { content: 'Finished this fixture.' };
        const read = async (path, json, method, status = 200) => {
            const res = await api(bea, path, json, method);
            assert.equal(res.status, status, `${path}: ${res.text}`);
            return res.json();
        };
        const nextDay = () => { clock += 2 * 86400000; };
        const start = async (goal, script) => {
            await until(async () => !(await t.ctx.day.get(owner)).active_task, 'the previous run to settle');
            t.providers.reset();
            t.providers.state.script = script;
            await read('/resume', {});
            const runs = await t.ctx.day.tick();
            assert.equal(runs.length, 1, 'exactly one due goal starts');
            assert.equal((await t.ctx.day.run(runs[0])).goal_id, goal.id);
            return runs[0];
        };
        const pending = () => read('/asks');
        const askFor = (goal, label, previousId) => until(async () => (await pending()).find(
            (q) => q.kind === 'approve_action' && q.goal === goal.id && q.id !== previousId), `the owner’s approval prompt for ${label}`);
        // On PostgreSQL the ask can be visible before the worker finishes parking.
        const waitReady = async (id, runId) => {
            const row = await t.ctx.s.db.maybe('SELECT task_id,wait_id,action_hash FROM actor_day_asks WHERE id=$1', [id]);
            assert.equal(row.task_id, runId, 'approval belongs to this run');
            assert.ok(row.action_hash, 'approval has an action fingerprint');
            await until(async () => (await t.ctx.waits.get(row.wait_id)).remaining_ms != null, 'the wait to be armed');
            return row.action_hash;
        };
        const decide = (ask, decision) => read(`/asks/${ask.id}/${decision === 'decline' ? 'decline' : 'answer'}`, {});
        // Item 89: what the owner, the journal and a resumed model see of an action is its fixed label and safe counts
        // (actions.dayAction), never its arguments; the approval itself stays bound to the exact input by its hash.
        // (Argument values of four or more characters: a shorter one, like 'hi', is found inside ordinary words.)
        const ARG_KEYS = new Set(['machine', 'action', 'kind', 'mode']);
        const leaves = (v) => Array.isArray(v) ? v.flatMap(leaves) : v && typeof v === 'object'
            ? Object.entries(v).filter(([k]) => !ARG_KEYS.has(k)).flatMap(([, x]) => leaves(x)) : typeof v === 'string' && v.length >= 4 ? [v] : [];
        const assertEvidence = (ask, name, input) => {
            assert.deepEqual(ask.evidence, actions.dayAction(name, input), `${name}: the owner sees which action, as safe metadata`);
            for (const value of leaves(input)) assert.ok(!JSON.stringify(ask).includes(value), `${name}: the Ask carries no argument (${value})`);
        };
        const assertDecision = (view, ask, decision) => {
            assert.ok(view, 'the owner’s ask history contains this ask');
            assert.equal(view.id, ask.id);
            assert.equal(view.answered.decision, decision === 'approve' ? 'answer' : 'decline');
            assert.ok(view.answered.at, 'the owner sees when the decision was made');
        };

        // For each tool, use an acting payload and a second valid payload differing in one field.
        // Desk status is not enough: the approval below must cover a Desk Start request.
        const inputs = {
            codes_task: [{ instruction: 'Write a fixture', repo: 'https://github.com/example/x' }, { instruction: 'Write another fixture' }],
            computer_browser: [{ machine: 'any', action: 'open', url: 'https://example.com/one' }, { url: 'https://example.com/two' }],
            computer_desk: [{ machine: 'any', action: 'start', kind: 'browser' }, { kind: 'desktop' }],
            computer_input: [{ machine: 'any', action: 'type', text: 'hello' }, { text: 'goodbye' }],
            computer_run: [{ machine: 'any', argv: ['git', 'status'] }, { argv: ['git', 'diff'] }],
            computer_write: [{ machine: 'any', path: 'note.txt', text: 'hi', mode: 'create' }, { path: 'other-note.txt' }],
            muse_run: [{ machine: 'any', prompt: 'Summarise this' }, { prompt: 'Summarise something else' }],
        };
        assert.deepEqual(Object.keys(inputs).sort(), gated, 'every gated tool has a decision fixture');
        const brief = await read('/goals', { text: 'Today’s briefing', lane: 'brief_me' }, undefined, 201);
        const briefRun = await start(brief, [call('codes_task', inputs.codes_task[0]), finish]);
        assert.equal((await t.waitFor(briefRun)).state, 'succeeded');
        assert.deepEqual(dispatched, [], 'a tool outside the lane never runs');
        assert.deepEqual(await pending(), [], 'and it never reaches an approval ask');
        await until(async () => !(await t.ctx.day.get(owner)).active_task, 'the brief goal to settle');
        await read('/goals/' + brief.id, { enabled: false }, 'PATCH');
        const custom = await read('/goals', { text: 'Keep the desk tidy', lane: 'custom' }, undefined, 201);

        for (const name of gated) {
            const [input, changes] = inputs[name];
            const changed = { ...input, ...changes };
            for (const decision of ['approve', 'decline']) {
                const label = `${name}/${decision}`;
                nextDay(); // Each owner decision starts a fresh slice and its own daily budget.
                dispatched.length = 0;
                const runId = await start(custom, [call(name, input)]);
                const ask = await askFor(custom, label);
                const hash = await waitReady(ask.id, runId);
                assert.deepEqual(ask.options, ['Approve', 'Decline']);
                assertEvidence(ask, name, input);
                assert.deepEqual(dispatched, [], `${name}: nothing dispatches before a decision`);
                const again = await t.ctx.day.guardTool(runId, name, input, t.ctx.registry.get(name));
                assert.equal(again.data && again.data.id, ask.id, 'the same pending action joins the same ask');

                // Approve: the resumed run spends the approval on the exact parked action in its own place (item 89:
                // the model never gets the protected arguments back to re-send), then the model asks anew for the
                // changed one. Decline: the parked action is answered as declined and the model goes to the changed
                // one. Repeating the spent or declined action first would make a turn that only fails, and the stall
                // escalation may then withhold the tool for the changed call; its refusal is proven by the exact
                // guard retry below.
                t.providers.state.script = [call(name, changed)];
                assertDecision(await decide(ask, decision), ask, decision);
                const changedAsk = await askFor(custom, label + ' changed input', ask.id);
                assert.notEqual(await waitReady(changedAsk.id, runId), hash);
                assertEvidence(changedAsk, name, changed);
                const expected = decision === 'approve' ? [{ name, input }] : [];
                assert.deepEqual(dispatched, expected, `${name}: ${decision} permits only the intended one-shot dispatch`);
                // The loop suppresses a third identical call before the guard. Retry the exact guard
                // while the new action is parked, so the actual owner decision controls the result.
                const retry = await t.ctx.day.guardTool(runId, name, input, t.ctx.registry.get(name));
                assert.equal(retry.isError, true, `${label}: the exact action cannot dispatch again`);
                assert.match(retry.text, decision === 'approve' ? /already been used/ : /declined/, label);

                t.providers.state.script = [call(name, changed), finish];
                assertDecision(await decide(changedAsk, 'decline'), changedAsk, 'decline');
                const end = await t.waitFor(runId);
                assert.equal(end.state, 'succeeded', end.error_detail);
                assert.deepEqual(dispatched, expected, 'the different action did not spend the first approval');
                assertDecision(await decide(ask, decision === 'approve' ? 'decline' : 'approve'), ask, decision);
                assert.deepEqual(await pending(), [], 'the resolved asks leave the pending UI');
                const history = await read('/asks?all=true');
                assertDecision(history.find((q) => q.id === ask.id), ask, decision);
                assertDecision(history.find((q) => q.id === changedAsk.id), changedAsk, 'decline');

                // Check the real progress and cost journal without claiming it displays decisions.
                const journal = await read('/journal?limit=100');
                const mine = journal.items.filter((x) => x.task_id === runId);
                assert.ok(mine.some((x) => x.text === 'An action is waiting for your approval.'), `${name}: its prompt appears in the journal`);
                for (const value of leaves(input)) assert.ok(!JSON.stringify(mine).includes(value), `${name}: the journal carries no argument (${value})`);
                assert.ok(Math.abs(mine.reduce((sum, x) => sum + Number(x.cost_usd), 0) - Number(end.cost_usd)) < 1e-8,
                    `${name}: journal sums to the measured run cost`);
            }
        }

        // Separate live run: Stop still cancels an active parked slice and Pause/Resume reads the same guard state.
        nextDay();
        dispatched.length = 0;
        const muse = inputs.muse_run[0];
        const runId = await start(custom, [call('muse_run', muse)]);
        const ask = await askFor(custom, 'active Stop');
        await waitReady(ask.id, runId);
        assert.equal(await t.ctx.day.guardTool(runId, 'make_file', { name: 'x.txt', text: 'hi' }, t.ctx.registry.get('make_file')), null, 'a local tool needs no approval');
        assert.equal(await t.ctx.day.guardTool(runId, 'calculate', { expression: '1+1' }, t.ctx.registry.get('calculate')), null, 'a read tool needs no approval');
        assert.deepEqual(await t.ctx.day.guardTool(runId, 'hand_to_person', { text: 'done' }, t.ctx.registry.get('hand_to_person')), { approved: true }, 'handing to the person is always allowed');
        const pageFor = async () => render({ actor: await read(''), models: [] });
        assert.match(await pageFor(), /aria-label="Pause your Actor"/, 'the page offers one-tap Pause while enabled');
        await read('/pause', {});
        for (const [name, input] of Object.entries({
            calculate: { expression: '1+1' }, make_file: { name: 'x.txt', text: 'hi' }, muse_run: muse,
        })) {
            const blocked = await t.ctx.day.guardTool(runId, name, input, t.ctx.registry.get(name));
            assert.ok(blocked.isError && /paused/.test(blocked.text), `paused Actor refuses ${name} on the active run`);
        }
        assert.match(await pageFor(), /aria-label="Resume your Actor"/, 'the page offers Resume once paused');
        assert.equal((await t.waitFor(runId)).state, 'cancelled', 'pause cancels the parked slice');
        await until(async () => t.ctx.engine.status().running === 0, 'the cancelled worker to settle');
        assert.equal((await api(bea, '/asks/' + ask.id + '/answer', {})).status, 409, 'the cancelled approval can no longer be answered');
        assert.deepEqual(dispatched, [], 'the paused action never runs');
        await read('/resume', {});
        assert.match(await pageFor(), /aria-label="Pause your Actor"/, 'the page offers Pause again after Resume');

        process.stdout.write('safety matrix: 7 tools × owner approve/decline, changed inputs, replay and one-tap Stop passed\n');
    } finally { await t.close(); }
    done();
})().catch((err) => { process.stdout.write(`SAFETY FAIL: ${err && err.stack || err}\n`); process.exit(1); });
