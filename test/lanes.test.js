'use strict';
// A6 (Actor v3): each named lane and its limits, end to end. For every lane in
// server/day/lanes.js: the goal saves with the lane's own budget and asks-before (or the
// person's override), an invalid lane/schedule/budget is refused, the schedule window
// gates the start, the reserved money/minutes come from the lane budget, and guardTool
// enforces the lane's tools (a read and this run's own writes pass, an outside tool is
// refused, desk tools need the selected computer, an acting tool needs the person's
// exact approval and a decline is final). No other person's goal can be read or changed.
const assert = require('assert');
const crypto = require('crypto');
const { boot, done } = require('./helpers/boot');
const { LANES, LOCAL, DESK } = require('../server/day/lanes');
const { createRegistry } = require('../server/runtime/tools');
const tasks = require('../server/tasks/store');
const SAME = { 'sec-fetch-site': 'same-origin' };
const ACT = { acts: true, description: 'Do the thing with it. More detail here.' };
const READ = { acts: false, description: 'Read only.' };
(async () => {
    let clock = Date.parse('2026-12-20T10:00:00Z');
    const dow = new Date(clock).getUTCDay();
    const t = await boot({ now: () => clock, env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex'), ACTOR_A4_MODEL_SWITCH: '0' } });
    const api = (user, path = '', json, method) => t.get('/api/v1/me/actor' + path, { as: user, json, method, headers: SAME });
    try {
        // The registry behind the lane lists: every named tool exists, and the acting set
        // of each lane is only this run's local writes, desk tools and (where the lane says) codes_task.
        const registry = createRegistry({ strict: true, log: { warn() {}, log() {} } });
        assert.deepStrictEqual(registry.errors, [], 'every tool module loads');
        for (const [lane, def] of Object.entries(LANES)) {
            for (const name of def.tools) assert.ok(registry.has(name), `${lane}: tool ${name} exists`);
            const acting = def.tools.filter((n) => registry.get(n).acts === true);
            const wide = acting.filter((n) => !LOCAL.has(n) && !DESK.includes(n) && n !== 'codes_task');
            assert.deepStrictEqual(wide, [], `${lane}: acting tools outside local/desk/codes: ${wide.join(', ')}`);
            if (lane === 'brief_me' || lane === 'watch_deals') {
                assert.deepStrictEqual(acting.filter((n) => !LOCAL.has(n)), [], `${lane}: no approval-gated tool (read + local writes only)`);
                assert.deepStrictEqual(def.tools.filter((n) => DESK.includes(n)), [], `${lane}: no desk tool`);
            }
            const deskInLane = def.tools.filter((n) => DESK.includes(n));
            assert.ok(deskInLane.length === 0 || deskInLane.length === DESK.length, `${lane}: desk tools come as the whole desk set or not at all`);
        }
        assert.equal(Object.keys(LANES).length, 8, 'eight named lanes');
        // Pinned independently of lanes.js: any silent edit to a lane's asks or tool reach fails here.
        const PINNED = {
            find_work: { asks: ['applying', 'answering_employers', 'signing_up'], codes: false, desk: true },
            earn_gig: { asks: ['publishing', 'quoting', 'accepting_orders', 'payouts', 'signing_up'], codes: false, desk: true },
            grow_channel: { asks: ['posting', 'signing_up'], codes: false, desk: true },
            brief_me: { asks: [], codes: false, desk: false },
            watch_deals: { asks: ['buying'], codes: false, desk: false },
            build_it: { asks: ['deploying', 'spending_above_cap'], codes: true, desk: false },
            inbox_zero: { asks: ['sending'], codes: false, desk: true },
            custom: { asks: ['spending', 'posting', 'applying', 'signing_up', 'messaging'], codes: true, desk: true },
        };
        for (const [lane, pin] of Object.entries(PINNED)) {
            assert.deepStrictEqual(LANES[lane].asks_before, pin.asks, `${lane}: pinned asks-before`);
            assert.equal(LANES[lane].tools.includes('codes_task'), pin.codes, `${lane}: pinned codes reach`);
            assert.equal(LANES[lane].tools.includes('computer_read'), pin.desk, `${lane}: pinned desk reach`);
        }
        console.log('lanes: registry tools exist; acting sets per lane');

        const matrix = t.network.addUser('matrix');
        const matrixOwner = 'user:' + matrix.subject;
        await api(matrix);
        // Defaults: each lane saves with its own budget (pinned literally, not read back from LANES), asks-before and daily schedule.
        const BUDGETS = { find_work: { usd: 0.25, minutes: 20 }, earn_gig: { usd: 0.25, minutes: 20 },
            grow_channel: { usd: 0.25, minutes: 20 }, brief_me: { usd: 0.25, minutes: 10 },
            watch_deals: { usd: 0.25, minutes: 10 }, build_it: { usd: 0.25, minutes: 20 },
            inbox_zero: { usd: 0.25, minutes: 20 }, custom: { usd: 0.25, minutes: 20 } };
        for (const [lane, def] of Object.entries(LANES)) {
            const saved = await api(matrix, '/goals', { text: `Goal for ${lane}`, lane });
            assert.equal(saved.status, 201, `${lane}: ${saved.text}`);
            const g = saved.json();
            assert.equal(g.lane, lane);
            assert.deepEqual(g.budget, BUDGETS[lane], `${lane}: budget defaults`);
            assert.deepEqual(g.asks_before, PINNED[lane].asks, `${lane}: asks-before defaults`);
            assert.equal(g.every_minutes, 1440, `${lane}: daily`);
            assert.equal(g.enabled, true);
            await t.ctx.day.removeGoal(matrixOwner, g.id);
        }
        // Overrides win; a lane change re-defaults asks-before, a same-lane edit keeps them.
        const custom = (await api(matrix, '/goals', { text: 'Mine', lane: 'brief_me', budget: { usd: 0.1, minutes: 5 }, asks_before: ['sending'] })).json();
        assert.deepEqual(custom.budget, { usd: 0.1, minutes: 5 });
        assert.deepEqual(custom.asks_before, ['sending']);
        const kept = (await api(matrix, '/goals/' + custom.id, { text: 'Mine, edited' }, 'PATCH')).json();
        assert.deepEqual(kept.asks_before, ['sending'], 'same-lane edit keeps asks-before');
        const switched = (await api(matrix, '/goals/' + custom.id, { lane: 'watch_deals' }, 'PATCH')).json();
        assert.deepEqual(switched.asks_before, PINNED.watch_deals.asks, 'lane change re-defaults asks-before');
        await t.ctx.day.removeGoal(matrixOwner, custom.id);
        // Refusals: unknown lane, broken schedules, too-frequent, oversized budget, long asks list.
        for (const [why, body] of [
            ['unknown lane', { text: 'x', lane: 'nope' }],
            ['empty days', { text: 'x', lane: 'brief_me', schedule: { days: [], start: 9, end: 18, zone: 'UTC' } }],
            ['start after end', { text: 'x', lane: 'brief_me', schedule: { days: [dow], start: 18, end: 9, zone: 'UTC' } }],
            ['bad zone', { text: 'x', lane: 'brief_me', schedule: { days: [dow], start: 9, end: 18, zone: 'Nowhere/Special' } }],
            ['too frequent', { text: 'x', lane: 'brief_me', every_minutes: 4 }],
            ['budget too large', { text: 'x', lane: 'brief_me', budget: { usd: 2000, minutes: 5 } }],
            ['asks list too long', { text: 'x', lane: 'brief_me', asks_before: Array.from({ length: 21 }, (_, i) => 'thing ' + i) }],
        ]) {
            const r = await api(matrix, '/goals', body);
            assert.equal(r.status, 422, `${why}: ${r.text}`);
        }
        console.log('lanes: defaults, overrides and refusals');

        // Per lane, end to end: closed schedule starts nothing, open window starts the run,
        // the reservation comes from the lane budget, and guardTool holds the lane's limits.
        const submit = t.ctx.engine.submit;
        t.ctx.engine.submit = () => {};
        const outsideFor = (lane) => !LANES[lane].tools.includes('computer_read') ? 'computer_read'
            : !LANES[lane].tools.includes('codes_task') ? 'codes_task' : 'email_send';
        try {
            for (const lane of Object.keys(LANES)) {
                const user = t.network.addUser('lane-' + lane);
                const owner = 'user:' + user.subject;
                await api(user);
                const closed = { days: [dow], start: 20, end: 22, zone: 'UTC' };
                const goal = (await api(user, '/goals', { text: `Work on ${lane}`, lane, schedule: closed })).json();
                await api(user, '/resume', {});
                assert.deepEqual(await t.ctx.day.tick(), [], `${lane}: a closed schedule window starts nothing`);
                clock += 61000;   // the closed tick pushed the Actor's own due time a minute out; step past it (still 10:00 hour)
                const openWin = { days: [dow], start: 9, end: 18, zone: 'UTC' };
                await api(user, '/goals/' + goal.id, { schedule: openWin }, 'PATCH');
                const started = await t.ctx.day.tick();
                assert.equal(started.length, 1, `${lane}: an open window starts the goal`);
                let taskId = started[0];
                const runRow = await t.ctx.day.run(taskId);
                assert.equal(runRow.lane, lane);
                assert.deepEqual(runRow.asks_before, LANES[lane].asks_before, `${lane}: run carries the lane asks-before`);
                // Exact reservation arithmetic for a fresh Actor (nothing used or spent today): money is
                // the least of the daily caps, the day allowance past the balance floor, the per-task
                // allowance and the lane budget; minutes the least of caps, lane budget and the task clock.
                const caps = typeof runRow.caps === 'string' ? JSON.parse(runRow.caps) : runRow.caps;
                const expectedUsd = Math.min(caps.usd, Math.max(0, t.config.allowance.perDayUsd - caps.balance_floor_usd), t.config.allowance.perTaskUsd, BUDGETS[lane].usd);
                assert.equal(Number(runRow.reserved_usd), expectedUsd, `${lane}: money reservation is the exact cap arithmetic`);
                const expectedMs = Math.floor(Math.min(caps.minutes, BUDGETS[lane].minutes, t.config.taskTimeoutMs / 60000) * 60000);
                assert.equal(Number(runRow.reserved_ms), expectedMs, `${lane}: minutes reservation is the exact cap arithmetic`);
                const task = await tasks.getTask(t.ctx.s, taskId);
                assert.match(task.task, new RegExp(`Lane: ${lane}\\. Ask before: `), `${lane}: the run prompt names the lane and its asks`);
                // Reads and this run's own writes pass without an approval, in every lane.
                assert.equal(await t.ctx.day.guardTool(taskId, 'calculate', {}, READ), null, `${lane}: a read passes`);
                assert.equal(await t.ctx.day.guardTool(taskId, 'make_file', { path: 'x.md' }, ACT), null, `${lane}: a local write passes`);
                // A tool outside the lane is refused by name.
                const outside = await t.ctx.day.guardTool(taskId, outsideFor(lane), {}, READ);
                assert.match(outside.text, /outside this goal/, `${lane}: ${outsideFor(lane)} is outside the lane`);
                // Desk tools need the selected computer (none, until the person chooses one).
                if (LANES[lane].tools.includes('computer_read')) {
                    const desk = await t.ctx.day.guardTool(taskId, 'computer_read', { machine: 'any' }, READ);
                    assert.match(desk.text, /No computer is selected/, `${lane}: desk tool waits for a selected computer`);
                }
                // Another person cannot touch this goal.
                assert.equal((await api(matrix, '/goals/' + goal.id, { text: 'stolen' }, 'PATCH')).status, 404, `${lane}: another person gets 404`);
                assert.deepEqual((await t.ctx.day.goals(matrixOwner)).filter((g) => g.id === goal.id), [], `${lane}: another person's goals hide it`);
                const httpGoals = await api(user, '/goals');
                assert.equal(httpGoals.status, 200, `${lane}: goal list loads`);
                assert.deepEqual(httpGoals.json().map((g) => g.id), [goal.id], `${lane}: the HTTP list is only the owner's`);
                assert.deepEqual((await api(matrix, '/goals')).json().filter((g) => g.id === goal.id), [], `${lane}: the HTTP list hides another person's goal`);
                // The approval gate: build_it acts through codes_task; desk lanes through a desk write
                // once an OpenVibe computer is selected. brief_me/watch_deals have no such tool by design.
                const gated = lane === 'build_it' ? ['codes_task', {}]
                    : DESK.includes('computer_write') && LANES[lane].tools.includes('computer_write') ? ['computer_write', { machine: 'any' }] : null;
                if (gated) {
                    if (gated[0] === 'computer_write') {
                        await api(user, '/pause', {});
                        assert.equal((await api(user, '', { computer: { kind: 'openvibe' } }, 'PATCH')).status, 200);
                        await api(user, '/resume', {});
                        assert.equal((await api(user, '/do-now', {})).status, 200);
                        taskId = (await t.ctx.day.now(owner)).active_task;   // do-now starts the run itself
                        assert.ok(taskId, `${lane}: the goal runs again on its computer`);
                    }
                    const [toolName, input] = gated;
                    const ask1 = await t.ctx.day.guardTool(taskId, toolName, input, ACT);
                    assert.equal(ask1.data.kind, 'approve_action', `${lane}: ${toolName} asks first`);
                    const ask2 = await t.ctx.day.guardTool(taskId, toolName, input, ACT);
                    assert.equal(ask2.data.id, ask1.data.id, `${lane}: the same pending ask is reused`);
                    await t.ctx.day.answer(owner, ask1.data.id, {}, true);
                    const refused = await t.ctx.day.guardTool(taskId, toolName, input, ACT);
                    assert.match(refused.text, /declined this action/, `${lane}: a decline is final`);
                }
                // The custom lane also reaches codes_task: its approval lets the exact action run once.
                if (lane === 'custom') {
                    // A fresh run for the codes gate: the declined desk ask's wait still holds this task.
                    await api(user, '/pause', {});
                    await api(user, '/resume', {});
                    assert.equal((await api(user, '/do-now', {})).status, 200);
                    taskId = (await t.ctx.day.now(owner)).active_task;
                    assert.ok(taskId, 'custom: the goal runs again for the codes gate');
                    const codeAsk = await t.ctx.day.guardTool(taskId, 'codes_task', {}, ACT);
                    assert.equal(codeAsk.data.kind, 'approve_action', 'custom: codes_task asks first');
                    await t.ctx.day.answer(owner, codeAsk.data.id, {}, false);
                    assert.deepStrictEqual(await t.ctx.day.guardTool(taskId, 'codes_task', {}, ACT), { approved: true }, 'custom: approval lets the exact codes action run once');
                    const spent = await t.ctx.day.guardTool(taskId, 'codes_task', {}, ACT);
                    assert.match(spent.text, /already been used/, 'custom: a spent approval cannot run the action again');
                }
                await api(user, '/pause', {});
                console.log(`lanes: ${lane} end to end`);
            }
            // A Link-selected desk: desk tools run only against the selected machine, by its exact id.
            {
                const user = t.network.addUser('lane-link');
                const owner = 'user:' + user.subject;
                await api(user);
                const machineId = 'dev_' + 'A'.repeat(26);
                const picked = await api(user, '', { computer: { kind: 'link', machine_id: machineId } }, 'PATCH');
                assert.equal(picked.status, 200, `link computer saves: ${picked.text}`);
                await api(user, '/goals', { text: 'Desk work', lane: 'custom' });
                await api(user, '/resume', {});
                assert.equal((await api(user, '/do-now', {})).status, 200);
                const linkTaskId = (await t.ctx.day.now(owner)).active_task;
                assert.ok(linkTaskId, 'link lane: the goal runs');
                const anyMachine = await t.ctx.day.guardTool(linkTaskId, 'computer_write', { machine: 'any' }, ACT);
                assert.match(anyMachine.text, /Link computer your person selected/, 'link lane: “any” is refused');
                const otherMachine = await t.ctx.day.guardTool(linkTaskId, 'computer_read', { machine: 'dev_' + 'B'.repeat(26) }, READ);
                assert.match(otherMachine.text, /Link computer your person selected/, 'link lane: a read for another machine is refused');
                assert.equal(await t.ctx.day.guardTool(linkTaskId, 'computer_read', { machine: machineId }, READ), null, 'link lane: a read on the selected machine passes');
                const deskAsk = await t.ctx.day.guardTool(linkTaskId, 'computer_write', { machine: machineId }, ACT);
                assert.equal(deskAsk.data.kind, 'approve_action', 'link lane: a write on the selected machine asks first');
                await api(user, '/pause', {});
                console.log('lanes: Link-selected desk exact machine');
            }
        } finally { t.ctx.engine.submit = submit; }
        // One real engine run on the custom lane: the model asks to run codes_task, the run parks
        // before anything acts, the person approves over HTTP, and the exact action runs once.
        {
            const until = async (fn) => { for (let i = 0; i < 400; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 25)); } throw new Error('timed out waiting'); };
            const user = t.network.addUser('lane-real');
            const owner = 'user:' + user.subject;
            await api(user);
            const tool = t.ctx.registry.get('codes_task');
            let acted = 0;
            tool.available = () => true;
            tool.run = async () => { acted++; return { text: 'Made the thing.' }; };
            const args = { instruction: 'Make the thing', repo: 'https://github.com/example/thing' };
            const call = () => ({ content: 'I will make the thing.', tool_calls: [{ id: 'code_1', type: 'function', function: { name: 'codes_task', arguments: JSON.stringify(args) } }] });
            await api(user, '/goals', { text: 'Build the thing', lane: 'custom' });
            await api(user, '/resume', {});
            t.providers.reset(); t.providers.state.script = [call()];
            const [realId] = await t.ctx.day.tick();
            assert.ok(realId, 'real run: the custom goal starts');
            const approval = await until(async () => (await t.ctx.day.asks(owner))[0]);
            const approvalRow = await t.ctx.s.db.maybe('SELECT * FROM actor_day_asks WHERE id=$1', [approval.id]);
            await until(async () => (await t.ctx.waits.get(approvalRow.wait_id)).remaining_ms != null);
            assert.equal(approval.kind, 'approve_action');
            assert.equal(acted, 0, 'real run: nothing acted before approval');
            t.providers.state.script = [call()];
            assert.equal((await api(user, '/asks/' + approval.id + '/answer', {})).status, 200);
            assert.equal((await t.waitFor(realId)).state, 'succeeded', 'real run: the approved run finishes');
            assert.equal(acted, 1, 'real run: the approved exact action ran once');
            const usedRow = await t.ctx.s.db.maybe('SELECT used_at FROM actor_day_asks WHERE id=$1', [approval.id]);
            assert.ok(usedRow.used_at, 'real run: the approval is spent');
            await api(user, '/pause', {});
            console.log('lanes: real custom run parks, approval resumes, action runs once');
        }
        console.log('lanes: schedule, reservation, tools, asks and approval per lane');
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
