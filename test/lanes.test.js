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
        // Pinned independently of lanes.js: any silent edit to a lane's asks or FULL tool list fails here
        // (a missing ordinary read tool must fail too, not just codes/desk reach).
        const WORKLIST = ['calculate', 'convert_time', 'currency_convert', 'geocode', 'market_quote', 'place_info',
            'read_page', 'recall', 'search_openvibe', 'openvibe_updates', 'search_web', 'sports_scores', 'time_in', 'weather_now', 'wikipedia',
            'make_file', 'make_chart', 'remember', 'ask_person', 'wait_for'];
        const DESKLIST = ['computer_desk', 'computer_browser', 'computer_input', 'computer_screen', 'computer_list',
            'computer_read', 'computer_write', 'computer_run', 'muse_run', 'list_my_computers', 'hand_to_person'];
        const PINNED = {
            find_work: { asks: ['applying', 'answering_employers', 'signing_up'], tools: [...WORKLIST, ...DESKLIST] },
            earn_gig: { asks: ['publishing', 'quoting', 'accepting_orders', 'payouts', 'signing_up'], tools: [...WORKLIST, ...DESKLIST] },
            grow_channel: { asks: ['posting', 'signing_up'], tools: [...WORKLIST, ...DESKLIST] },
            brief_me: { asks: [], tools: [...WORKLIST] },
            watch_deals: { asks: ['buying'], tools: [...WORKLIST] },
            build_it: { asks: ['deploying', 'spending_above_cap'], tools: [...WORKLIST, 'codes_task'] },
            inbox_zero: { asks: ['sending'], tools: [...WORKLIST, ...DESKLIST] },
            custom: { asks: ['spending', 'posting', 'applying', 'signing_up', 'messaging'], tools: [...WORKLIST, ...DESKLIST, 'codes_task'] },
        };
        for (const [lane, pin] of Object.entries(PINNED)) {
            assert.deepStrictEqual(LANES[lane].asks_before, pin.asks, `${lane}: pinned asks-before`);
            assert.deepStrictEqual(LANES[lane].tools, pin.tools, `${lane}: pinned full tool list`);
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
        // With the engine held, park the run on its Ask the way the engine does (the run is running and its wait is
        // armed): an Ask is answerable only then, so the person's decision below is a real one.
        const parkOn = async (taskId, asked) => {
            await t.ctx.s.db.query("UPDATE tasks SET state='running' WHERE id=$1", [taskId]);
            await t.ctx.waits.setRemaining(asked.park.wait_id, 60000);
        };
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
                    await parkOn(taskId, ask1);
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
                    await parkOn(taskId, codeAsk);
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
            // Each cap binds independently (the loop above always lands on the $0.05 outer allowance):
            // goal override, Actor daily caps, remaining balance past the floor, and the lane itself
            // once the outer allowances are lifted. Exact reservations, fresh Actor each time.
            const capRun = async (label, prepare) => {
                const user = t.network.addUser('cap-' + label);
                const owner = 'user:' + user.subject;
                await api(user);
                await prepare(user, owner);
                await api(user, '/resume', {});
                assert.equal((await api(user, '/do-now', {})).status, 200, `${label}: do-now starts`);
                const taskId = (await t.ctx.day.now(owner)).active_task;
                assert.ok(taskId, `${label}: run started`);
                const runRow = await t.ctx.day.run(taskId);
                await api(user, '/pause', {});
                return runRow;
            };
            {
                const r = await capRun('goal', async (user) => { await api(user, '/goals', { text: 'Goal-capped', lane: 'custom', budget: { usd: 0.01, minutes: 3 } }); });
                assert.deepStrictEqual([Number(r.reserved_usd), Number(r.reserved_ms)], [0.01, 180000], 'goal budget binds: exact reservation');
            }
            {
                const r = await capRun('actor', async (user) => {
                    assert.equal((await api(user, '', { caps: { usd: 0.02, minutes: 5, balance_floor_usd: 0 } }, 'PATCH')).status, 200);
                    await api(user, '/goals', { text: 'Actor-capped', lane: 'custom' });
                });
                assert.deepStrictEqual([Number(r.reserved_usd), Number(r.reserved_ms)], [0.02, 300000], 'Actor daily caps bind: exact reservation');
            }
            {
                const r = await capRun('floor', async (user) => {
                    assert.equal((await api(user, '', { caps: { usd: 1, minutes: 60, balance_floor_usd: 999.97 } }, 'PATCH')).status, 200);
                    await api(user, '/goals', { text: 'Floor-capped', lane: 'custom' });
                });
                const expectedUsd = Math.min(1, Math.max(0, t.config.allowance.perDayUsd - 999.97), t.config.allowance.perTaskUsd, 0.25);
                assert.strictEqual(Number(r.reserved_usd), expectedUsd, 'remaining balance past the floor binds');
                assert.strictEqual(Number(r.reserved_ms), 600000, 'minutes still bounded by the task clock');
            }
            {
                const saveTask = t.config.allowance.perTaskUsd, saveTimeout = t.config.taskTimeoutMs;
                t.config.allowance.perTaskUsd = 1; t.config.taskTimeoutMs = 3600000;
                try {
                    const r = await capRun('lane', async (user) => { await api(user, '/goals', { text: 'Lane-capped', lane: 'custom' }); });
                    assert.deepStrictEqual([Number(r.reserved_usd), Number(r.reserved_ms)], [0.25, 1200000], 'lane budget binds once outer caps are lifted');
                } finally { t.config.allowance.perTaskUsd = saveTask; t.config.taskTimeoutMs = saveTimeout; }
            }
            console.log('lanes: goal, Actor, balance-floor and lane caps each bind exactly');
            // Use actual accounting rows from a completed lane run, and a separate, unsubmitted task
            // reserving part of the same person's allowance. Pin the resulting values, not the formula.
            const { s: store, day } = t.ctx;
            const saved = { daily: t.config.allowance.perDayUsd, task: t.config.allowance.perTaskUsd, timeout: t.config.taskTimeoutMs };
            t.config.allowance.perDayUsd = 0.5;
            t.config.allowance.perTaskUsd = 0.25;
            t.config.taskTimeoutMs = 20 * 60000;
            try {
                for (const c of [
                    { name: 'daily', caps: { usd: 0.1875, minutes: 8 }, expected: [0.125, 300000] },
                    { name: 'goal', caps: { usd: 0.375, minutes: 18 }, sameGoal: { usd: 0.125, minutes: 8 }, expected: [0.0625, 300000] },
                    { name: 'floor', caps: { usd: 0.5, minutes: 18, balance_floor_usd: 0.25 }, reserve: true, expected: [0.0625, 900000] },
                    { name: 'empty-cash', caps: { usd: 0.5, minutes: 18, balance_floor_usd: 0.3125 }, reserve: true, expected: null },
                    { name: 'empty-time', caps: { usd: 0.5, minutes: 3 }, expected: null },
                ]) {
                    const user = t.network.addUser('used-' + c.name);
                    const owner = 'user:' + user.subject;
                    const set = await api(user, '', { caps: { balance_floor_usd: 0, ...c.caps } }, 'PATCH');
                    assert.equal(set.status, 200, set.text);
                    const goal = async (text, budget) => {
                        const r = await api(user, '/goals', { text, lane: 'custom', ...(budget ? { budget } : {}) });
                        assert.equal(r.status, 201, r.text);
                        return r.json().id;
                    };
                    const priorGoal = await goal('Completed fixture work', c.sameGoal);
                    assert.equal((await api(user, '/resume', {})).status, 200);
                    const started = await api(user, '/do-now', { goal: priorGoal });
                    assert.equal(started.status, 200, started.text);
                    const prior = started.json().active_task;
                    assert.ok(prior, c.name + ': prior run started');
                    const held = await day.run(prior);
                    await tasks.updateTask(store, prior, { state: 'running' });
                    await day.taskState(await tasks.getTask(store, prior));
                    clock += 3 * 60000;
                    await tasks.addSpend(store, owner, 0.0625);
                    await day.recordSpend(prior, 0.0625);
                    await tasks.updateTask(store, prior, { cost_usd: 0.0625 });
                    await day.segmentEnd(prior);
                    assert.deepEqual(await day.usage(held.actor_id, priorGoal), {
                        usd: Number(held.reserved_usd), minutes: Number(held.reserved_ms) / 60000, cost_usd: 0.0625,
                    }, c.name + ': the unfinished run holds only its unused money and time on top of recorded usage');
                    await tasks.updateTask(store, prior, { state: 'succeeded', finished_at: store.iso() });
                    await day.taskState(await tasks.getTask(store, prior));

                    const actor = await day.get(owner);
                    assert.ok((await day.run(prior)).finished_at, c.name + ': prior remainder is released');
                    assert.deepEqual(await day.usage(actor.id, priorGoal), { usd: 0.0625, minutes: 3, cost_usd: 0.0625 });
                    let target = priorGoal;
                    if (!c.sameGoal) {
                        assert.equal((await api(user, '/goals/' + priorGoal, { enabled: false }, 'PATCH')).status, 200);
                        target = await goal('Next fixture work');
                        assert.deepEqual(await day.usage(actor.id, target), { usd: 0, minutes: 0, cost_usd: 0 });
                    }
                    const other = c.reserve ? await tasks.insertTask(store, {
                        id: store.newId('tsk'), requester: owner, task: 'Queued fixture; never submitted', mode: 'balanced',
                        budget_task: 0.125, budget_day: 0.5, created_at: store.iso(),
                    }) : null;
                    const balance = await tasks.spendToday(store, owner);
                    assert.deepEqual([balance.usd, balance.reserved], [0.0625, other ? 0.125 : 0]);
                    try {
                        const next = await api(user, '/do-now', { goal: target });
                        // With no limit left, "Do it now" says so (409) and starts nothing (review of #899, point 4).
                        assert.equal(next.status, c.expected ? 200 : 409, next.text);
                        const active = c.expected ? next.json().active_task : (await day.get(owner)).active_task;
                        if (c.expected) {
                            assert.ok(active && active !== prior, c.name + ': a newly capped run starts');
                            const row = await day.run(active);
                            const task = await tasks.getTask(store, active);
                            assert.equal(row.goal_id, target);
                            assert.deepEqual([Number(row.reserved_usd), Number(row.reserved_ms)], c.expected, c.name + ': exact remaining reservation');
                            assert.deepEqual([Number(task.budget_task), Number(task.timeout_ms)], c.expected, c.name + ': the engine gets the same limits');
                        } else {
                            assert.equal(active, null, c.name + ': no run starts with no remaining limit');
                        }
                    } finally {
                        if (other) await tasks.updateTask(store, other.id, { state: 'cancelled', finished_at: store.iso() });
                        await api(user, '/pause', {});
                    }
                }
            } finally {
                t.config.allowance.perDayUsd = saved.daily;
                t.config.allowance.perTaskUsd = saved.task;
                t.config.taskTimeoutMs = saved.timeout;
            }
            console.log('lanes: completed usage and outstanding allowance trim exact reservations; exhausted limits start nothing');
        } finally { t.ctx.engine.submit = submit; }
        // The real dispatcher sees scripted offers and local approval rows, but all effect callbacks
        // below record in-memory inputs only. No downstream Codes task, file write, or computer is contacted.
        {
            const until = async (fn) => { for (let i = 0; i < 400; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 25)); } throw new Error('timed out waiting'); };
            const deskTool = t.ctx.registry.get('computer_write');
            const deskCalls = [];
            deskTool.available = () => true;
            deskTool.run = async (input) => { deskCalls.push(input); return { text: 'Wrote it.' }; };
            const codeTool = t.ctx.registry.get('codes_task');
            const codeCalls = [];
            codeTool.available = () => true;
            codeTool.run = async (input) => { codeCalls.push(input); return { text: 'Recorded inert Codes input.' }; };
            const callFor = (name, args) => (id = 'c1', input = args) => ({ content: 'Working.', tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(input) } }] });
            const freshUser = async (label, computer) => {
                const user = t.network.addUser(label);
                const owner = 'user:' + user.subject;
                await api(user);
                if (computer) assert.equal((await api(user, '', { computer }, 'PATCH')).status, 200, `${label}: computer saves`);
                await api(user, '/goals', { text: `Real ${label}`, lane: 'custom' });
                await api(user, '/resume', {});
                return { user, owner };
            };
            const startReal = async (label, owner, script) => {
                t.providers.reset();
                t.providers.state.smart = 'answer';
                t.providers.state.script = script;
                const started = await t.ctx.day.tick();
                const taskId = (await t.ctx.day.get(owner)).active_task;
                assert.ok(started.includes(taskId), label + ': the fixture Actor starts its own run');
                return taskId;
            };
            const park = async (label, owner, taskId) => {
                const approval = await until(async () => {
                    const waiting = (await t.ctx.day.asks(owner))[0];
                    if (waiting) return waiting;
                    const task = await tasks.getTask(t.ctx.s, taskId);
                    assert.ok(!['succeeded', 'failed', 'cancelled'].includes(task.state), label + ': ended in ' + task.state + ' before asking');
                    return null;
                });
                const row = await t.ctx.s.db.maybe('SELECT * FROM actor_day_asks WHERE id=$1', [approval.id]);
                assert.equal(row.task_id, taskId, label + ': this run owns the receipt');
                await until(async () => (await t.ctx.waits.get(row.wait_id)).remaining_ms != null);
                assert.equal(approval.kind, 'approve_action', label + ': parks for approval');
                return approval;
            };
            const askRow = (id) => t.ctx.s.db.maybe('SELECT * FROM actor_day_asks WHERE id=$1', [id]);

            async function assertOneApproval({ label, user, owner, taskId, call, args, calls, before, changed }) {
                const approved = await park(label, owner, taskId);
                assert.deepEqual(calls, before, label + ': no effect before approval');

                // The approval runs the exact parked call once, in its own place (item 89: the resumed model never
                // gets the protected arguments back to re-send); the model then offers one ordinary argument changed.
                t.providers.state.script = [call('different-offer', changed)];
                assert.equal((await api(user, '/asks/' + approved.id + '/answer', {})).status, 200);
                const different = await park(label + ' different', owner, taskId);
                assert.notEqual(different.id, approved.id, label + ': changed args require their own approval');
                assert.ok((await askRow(approved.id)).used_at, label + ': the approval was spent on the exact parked call');
                assert.deepEqual(calls, [...before, args], label + ': changed args did not invoke the callback');

                // Declining the changed offer leaves the spent approval as it was. Re-offering the exact
                // approved action twice cannot invoke the inert callback again, under distinct call ids.
                t.providers.state.script = [call('approved-offer'), call('repeat-offer'), { content: 'The fixture is finished.' }];
                assert.equal((await api(user, '/asks/' + different.id + '/decline', {})).status, 200);
                assert.equal((await t.waitFor(taskId)).state, 'succeeded');
                assert.deepEqual(calls, [...before, args], label + ': only the original, exact args ran once');
                assert.ok((await askRow(approved.id)).used_at, label + ': approval was consumed');
                const declined = await askRow(different.id);
                assert.equal(declined.answered.decision, 'decline', label + ': changed args were declined');
                assert.equal(declined.used_at, null, label + ': the declined receipt remained unused');
                const events = await tasks.eventsDetailed(t.ctx.s, taskId);
                // The approval was spent in place, so the first re-offer is the one that reaches dispatch and is
                // refused as spent (the third identical offer the loop stops before the guard). A day run's step
                // events carry a fixed line (item 89); the refusal's reason is what the model reads back.
                assert.ok(events.some((ev) => ev.step === 'tool_result' && ev.call_id === 'approved-offer' && ev.is_error),
                    label + ': the re-offer reached dispatch and was refused');
                const toolReplies = t.providers.requests.flatMap(({ body }) => (body && body.messages) || [])
                    .filter((m) => m.role === 'tool' && m.tool_call_id === 'approved-offer').map((m) => String(m.content));
                assert.ok(toolReplies.length && toolReplies.every((c) => /approval has already been used/i.test(c)),
                    label + ': the re-offer was refused as spent');
                await api(user, '/pause', {});
            }

            {
                const { user, owner } = await freshUser('real-code-approve');
                const args = { instruction: 'Record the first fixture input', repo: 'https://github.com/example/thing' };
                const call = callFor('codes_task', args);
                const before = codeCalls.slice();
                const taskId = await startReal('codes approve', owner, [call('codes-first')]);
                await assertOneApproval({ label: 'codes approve', user, owner, taskId, call, args, calls: codeCalls, before,
                    changed: { ...args, instruction: 'Record a different fixture input' } });
            }

            // codes_task decline through dispatch: nothing acts, the decline is recorded.
            {
                const { user, owner } = await freshUser('real-code-decline');
                const args = { instruction: 'Make it', repo: 'https://github.com/example/thing' };
                const call = callFor('codes_task', args);
                const taskId = await startReal('codes decline', owner, [call()]);
                const approval = await park('codes decline', owner, taskId);
                assert.equal(codeCalls.length, 1, 'codes decline: nothing acted before the answer');
                t.providers.state.script = [call()];
                assert.equal((await api(user, '/asks/' + approval.id + '/decline', {})).status, 200);
                assert.equal((await t.waitFor(taskId)).state, 'succeeded');
                assert.equal(codeCalls.length, 1, 'codes decline: the declined action never ran');
                assert.strictEqual((await askRow(approval.id)).answered.decision, 'decline');
                await api(user, '/pause', {});
            }
            // Desk write with no computer selected: refused in dispatch, no park, no effect.
            {
                const { user, owner } = await freshUser('real-desk-none');
                const args = { machine: 'any', path: 'notes/a.txt', text: 'hi' };
                const taskId = await startReal('desk none', owner, [callFor('computer_write', args)()]);
                assert.equal((await t.waitFor(taskId)).state, 'succeeded');
                assert.deepStrictEqual(deskCalls, [], 'desk none: no desk effect without a selected computer');
                assert.deepStrictEqual(await t.ctx.day.asks(owner), [], 'desk none: no approval was asked');
                await api(user, '/pause', {});
            }
            // Desk write on the OpenVibe computer: parks, exact args run once, replay refused.
            {
                const { user, owner } = await freshUser('real-desk-openvibe', { kind: 'openvibe' });
                const args = { machine: 'any', path: 'notes/hello.txt', text: 'hello desk' };
                const call = callFor('computer_write', args);
                const before = deskCalls.slice();
                const taskId = await startReal('desk openvibe', owner, [call()]);
                await assertOneApproval({ label: 'desk openvibe', user, owner, taskId, call, args, calls: deskCalls, before,
                    changed: { ...args, text: 'different inert note' } });
            }
            // Desk write decline on the OpenVibe computer: nothing acts.
            {
                const { user, owner } = await freshUser('real-desk-decline', { kind: 'openvibe' });
                const args = { machine: 'any', path: 'notes/nope.txt', text: 'never' };
                const call = callFor('computer_write', args);
                const taskId = await startReal('desk decline', owner, [call()]);
                const approval = await park('desk decline', owner, taskId);
                t.providers.state.script = [call()];
                assert.equal((await api(user, '/asks/' + approval.id + '/decline', {})).status, 200);
                assert.equal((await t.waitFor(taskId)).state, 'succeeded');
                assert.deepStrictEqual(deskCalls, [{ machine: 'any', path: 'notes/hello.txt', text: 'hello desk' }], 'desk decline: the declined write never ran');
                assert.strictEqual((await askRow(approval.id)).answered.decision, 'decline');
                await api(user, '/pause', {});
            }
            // Prove the Link machine binding separately: a first denied offer should not affect
            // whether the model is allowed to offer another tool while testing the approval itself.
            {
                const machineId = 'dev_' + 'C'.repeat(26);
                const { user, owner } = await freshUser('real-desk-link-none', { kind: 'link', machine_id: machineId });
                const before = deskCalls.slice();
                const wrong = { machine: 'any', path: 'notes/link.txt', text: 'inert wrong-machine fixture' };
                const taskId = await startReal('desk link selection', owner, [
                    callFor('computer_write', wrong)('wrong-machine'),
                    { content: 'The fixture is finished.' },
                ]);
                assert.equal((await t.waitFor(taskId)).state, 'succeeded');
                assert.deepEqual(deskCalls, before, 'desk link: no callback on a nonselected machine');
                assert.deepEqual(await t.ctx.day.asks(owner), [], 'desk link: no approval on a nonselected machine');
                const events = await tasks.eventsDetailed(t.ctx.s, taskId);
                // The step event carries a fixed line (item 89); the guard's reason is what the model reads back.
                assert.ok(events.some((ev) => ev.step === 'tool_result' && ev.call_id === 'wrong-machine' && ev.is_error));
                const replies = t.providers.requests.flatMap(({ body }) => (body && body.messages) || [])
                    .filter((m) => m.role === 'tool' && m.tool_call_id === 'wrong-machine').map((m) => String(m.content));
                assert.ok(replies.length && replies.every((c) => /use only the Link computer/i.test(c)), 'desk link: refused for the nonselected machine');
                await api(user, '/pause', {});
            }
            {
                const machineId = 'dev_' + 'C'.repeat(26);
                const { user, owner } = await freshUser('real-desk-link', { kind: 'link', machine_id: machineId });
                const args = { machine: machineId, path: 'notes/link.txt', text: 'inert selected-machine fixture' };
                const call = callFor('computer_write', args);
                const before = deskCalls.slice();
                const taskId = await startReal('desk link', owner, [call('selected-machine')]);
                await assertOneApproval({ label: 'desk link', user, owner, taskId, call, args, calls: deskCalls, before,
                    changed: { ...args, text: 'different inert note' } });
            }
            console.log('lanes: one-use exact approval through inert Codes, OpenVibe and Link dispatch');
        }
        console.log('lanes: schedule, reservation, tools, asks and approval per lane');
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
