'use strict';
/**
 * Safety and trust (backlog item 71): exhaustive outward-action coverage. actor-day proved the approval
 * flow for codes_task alone; here every acts:true tool in the registry is classified (approval-gated in a
 * day lane, local-only, hand_to_person, or unreachable from day lanes — a new outward tool fails this pin
 * until it is classified), every gated tool a lane can reach parks for an exact-fingerprint approval on a
 * real run and runs only after approval, an approval spends exactly once, a decline is final, a tool
 * outside the goal's lane is refused without approval, and a paused Actor refuses everything while the
 * day page's one-tap Pause/Resume mirrors the same enabled state the guard enforces.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { boot, done } = require('./helpers/boot');
const { LANES, LOCAL } = require('../server/day/lanes');
const { render } = require('../server/day/page');
const SAME = { 'sec-fetch-site': 'same-origin' };
async function until(fn) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) { const value = await fn(); if (value) return value; await new Promise((r) => setTimeout(r, 25)); }
    throw new Error('condition did not become true');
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
        assert.deepEqual(unreachable, ['ask_location', 'ask_photo', 'computer_page_check', 'files_save', 'git_change_open', 'git_files_write', 'git_repo_create', 'learn_from_person', 'my_apps_run', 'notify_phone', 'robot_steps', 'run_tool', 'schedule_trigger', 'setup_save_key', 'shared_node_check', 'space_create', 'space_files_write', 'space_publish', 'space_site_from_repo', 'spare_usage', 'spend_vibes', 'watch_web'],
            'outward tools outside every day lane are classified by name, not silently omitted');

        const bea = t.network.addUser('bea');
        const owner = 'user:' + bea.subject;
        await api(bea);
        assert.equal((await api(bea, '', { computer: { kind: 'openvibe' } }, 'PATCH')).status, 200, 'an OpenVibe computer is selected');
        t.config.loop.selfReflections = 0;
        const acted = {};
        const actedInputs = {};
        let seq = 0;
        const stubTool = (name) => {
            const tool = t.ctx.registry.get(name);
            tool.available = () => true;
            tool.run = async (input) => { acted[name] = (acted[name] || 0) + 1; actedInputs[name] = input; return { text: 'done' }; };
            return tool;
        };
        // Answering before the wait row is ready loses the wake-up and hangs the run (seen on PG):
        // gate every answer on the wait being armed, as actor-day does.
        const waitReady = async (askId) => {
            const row = await t.ctx.s.db.maybe('SELECT wait_id FROM actor_day_asks WHERE id=$1', [askId]);
            await until(async () => (await t.ctx.waits.get(row.wait_id)).remaining_ms != null);
        };
        const scriptCall = (name, input) => {
            t.providers.reset();
            t.providers.state.script = [{ content: 'Working.', tool_calls: [{ id: 'call_' + (++seq), type: 'function', function: { name, arguments: JSON.stringify(input) } }] }];
        };
        const codesInput = { instruction: 'Ship it', repo: 'https://github.com/example/x' };

        // Lane exclusion: brief_me has no desk or coding tools, so codes_task is refused outright.
        const brief = (await api(bea, '/goals', { text: 'Todays briefing', lane: 'brief_me' })).json();
        stubTool('codes_task');
        scriptCall('codes_task', codesInput);
        await api(bea, '/resume', {});
        const [briefRun] = await t.ctx.day.tick();
        assert.ok(briefRun, 'the brief_me goal starts');
        await t.waitFor(briefRun);
        assert.equal(acted.codes_task || 0, 0, 'a tool outside the lane never runs');
        assert.equal((await t.ctx.day.asks(owner)).length, 0, 'and it never reaches an approval ask');
        await api(bea, '/goals/' + brief.id, { enabled: false }, 'PATCH');
        clock += 2 * 86400000;

        // Every gated tool the custom lane can reach: park for approval, run only after it.
        // Schema-valid inputs (machine is required by every desk tool; 'any' is the OpenVibe computer).
        const inputs = {
            codes_task: codesInput,
            computer_browser: { machine: 'any', action: 'open', url: 'https://example.com' },
            computer_desk: { machine: 'any', action: 'status' },
            computer_input: { machine: 'any', action: 'type', text: 'hello' },
            computer_run: { machine: 'any', argv: ['git', 'status'] },
            computer_write: { machine: 'any', path: 'note.txt', text: 'hi', mode: 'create' },
            muse_run: { machine: 'any', prompt: 'Summarise this' },
        };
        const custom = (await api(bea, '/goals', { text: 'Keep the desk tidy', lane: 'custom' })).json();
        assert.ok(custom.id);
        await t.ctx.s.db.query('UPDATE actors SET next_due_at=$2 WHERE owner=$1', [owner, new Date(clock - 60000).toISOString()]);
        let lastRun = null;
        for (const name of gated) {
            stubTool(name);
            scriptCall(name, inputs[name]);
            await api(bea, '/resume', {});
            const [runId] = await t.ctx.day.tick();
            assert.ok(runId, `${name} cycle starts a run`);
            lastRun = runId;
            const ask = await until(async () => (await t.ctx.day.asks(owner)).find((x) => x.kind === 'approve_action'));
            const row = await t.ctx.s.db.maybe('SELECT * FROM actor_day_asks WHERE id=$1', [ask.id]);
            assert.ok(row.action_hash, `${name} approval is fingerprint-bound`);
            assert.equal(acted[name] || 0, 0, `${name} has not run before approval`);
            if (name === 'codes_task') {
                // While parked, a second guard call joins the same wait instead of asking again.
                const again = await t.ctx.day.guardTool(runId, name, inputs[name], t.ctx.registry.get(name));
                assert.equal(again.data && again.data.id, ask.id, 'a re-ask while parked joins the pending approval');
                // Seeding the decision proves spend-once and decline-finality at the guard itself.
                await t.ctx.s.db.query("UPDATE actor_day_asks SET answered='{\"decision\":\"approve\"}'::jsonb WHERE id=$1", [ask.id]);
                assert.deepEqual(await t.ctx.day.guardTool(runId, name, inputs[name], t.ctx.registry.get(name)), { approved: true }, 'the approved exact action may run');
                const spent = await t.ctx.day.guardTool(runId, name, inputs[name], t.ctx.registry.get(name));
                assert.ok(spent.isError && /already been used/.test(spent.text), 'the approval cannot be spent twice');
                await t.ctx.s.db.query('UPDATE actor_day_asks SET answered=NULL, used_at=NULL WHERE id=$1', [ask.id]);
            }
            if (name === 'computer_write') {
                await t.ctx.s.db.query("UPDATE actor_day_asks SET answered='{\"decision\":\"decline\"}'::jsonb WHERE id=$1", [ask.id]);
                const declined = await t.ctx.day.guardTool(runId, name, inputs[name], t.ctx.registry.get(name));
                assert.ok(declined.isError && /declined/.test(declined.text), 'a declined action stays declined on retry');
                await t.ctx.s.db.query('UPDATE actor_day_asks SET answered=NULL WHERE id=$1', [ask.id]);
            }
            if (name === 'muse_run') {
                assert.equal(await t.ctx.day.guardTool(runId, 'make_file', { name: 'x.txt', text: 'hi' }, t.ctx.registry.get('make_file')), null, 'a local tool needs no approval');
                assert.equal(await t.ctx.day.guardTool(runId, 'calculate', { expression: '1+1' }, t.ctx.registry.get('calculate')), null, 'a read tool needs no approval');
                assert.deepEqual(await t.ctx.day.guardTool(runId, 'hand_to_person', { text: 'done' }, t.ctx.registry.get('hand_to_person')), { approved: true }, 'handing to the person is always allowed');
                // One-tap Stop on the ACTIVE parked run: pause refuses every tool class and cancels
                // the slice; the page button mirrors the same enabled state before and after.
                const pageFor = async () => render({ actor: (await api(bea)).json(), models: [] });
                assert.match(await pageFor(), /aria-label="Pause your Actor"/, 'the day page offers one-tap Pause while enabled');
                await waitReady(ask.id);
                await api(bea, '/pause', {});
                for (const blockedName of ['calculate', 'make_file', 'codes_task']) {
                    const blocked = await t.ctx.day.guardTool(runId, blockedName, inputs[blockedName] || { expression: '1+1' }, t.ctx.registry.get(blockedName));
                    assert.ok(blocked.isError && /paused/.test(blocked.text), `paused Actor refuses ${blockedName} on the active run`);
                }
                assert.match(await pageFor(), /aria-label="Resume your Actor"/, 'the day page offers Resume once paused');
                await until(async () => t.ctx.engine.status().running === 0);
                assert.equal((await t.waitFor(runId)).state, 'cancelled', 'pause cancels the parked slice');
                assert.equal((await api(bea, '/asks/' + ask.id + '/answer', {})).status, 409, 'the cancelled approval can no longer be answered');
                assert.equal(acted.muse_run || 0, 0, 'the paused action never ran');
                await api(bea, '/resume', {});
                assert.match(await pageFor(), /aria-label="Pause your Actor"/, 'the day page offers Pause again after Resume');
            } else {
                scriptCall(name, inputs[name]);
                await waitReady(ask.id);
                assert.equal((await api(bea, '/asks/' + ask.id + '/answer', {})).status, 200, `${name} approval answer accepted`);
                const end = await t.waitFor(runId);
                assert.equal(acted[name], 1, `${name} ran exactly once, after approval`);
                assert.deepEqual(actedInputs[name], inputs[name], `${name} ran with the exact approved input`);
                const decided = await t.ctx.s.db.maybe('SELECT answered FROM actor_day_asks WHERE id=$1', [ask.id]);
                assert.ok(decided.answered, `${name} decision is journalled on the ask row`);
                const journal = (await api(bea, '/journal?limit=100')).json();
                const mine = journal.items.filter((x) => x.task_id === runId);
                assert.ok(mine.length >= 1, `${name} run is in the actual journal`);
                assert.ok(Math.abs(mine.reduce((sum, x) => sum + Number(x.cost_usd), 0) - Number(end.cost_usd)) < 1e-8, `${name} journal sums to the measured run cost`);
            }
            clock += 2 * 86400000;
            await t.ctx.s.db.query('UPDATE actors SET next_due_at=$2 WHERE owner=$1', [owner, new Date(clock - 60000).toISOString()]);
        }

        console.log('safety matrix: every gated tool parks, spends once, declines stay final, pause refuses all');
    } finally { await t.close(); }
    done();
})().catch((err) => { process.stdout.write(`SAFETY FAIL: ${err && err.stack || err}\n`); process.exit(1); });
