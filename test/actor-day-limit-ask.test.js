'use strict';
// Plan item 250: when today's own money or minutes limit stops the personal Actor, /you asks whether to raise that one
// limit for today. The raise holds for today only, never changes the saved limit, and is exactly the amount shown.
const assert = require('assert');
const crypto = require('crypto');
const { boot, done } = require('./helpers/boot');
const SAME = { 'sec-fetch-site': 'same-origin' };
(async () => {
    let clock = Date.parse('2026-12-22T12:00:00Z');
    const t = await boot({ now: () => clock, env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex') } });
    const api = (user, path = '', json, method) => t.get('/api/v1/me/actor' + path, { as: user, json, method, headers: SAME });
    const day = () => new Date(clock).toISOString().slice(0, 10);
    // An answer names the UTC day of the Ask it answers and the Actor it was shown for, as the button on /you does.
    const answer = async (user, body) => api(user, '/limits/today', { day: day(), actor: (await api(user)).json().id, ...body });
    const use = (a, g, usd, ms) => t.ctx.s.db.query(`INSERT INTO actor_day_usage (actor_id,goal_id,owner,day,usd,active_ms) VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT (goal_id,day) DO UPDATE SET usd=actor_day_usage.usd+EXCLUDED.usd,active_ms=actor_day_usage.active_ms+EXCLUDED.active_ms`, [a.id, g.id, a.owner, day(), usd, ms]);
    try {
        const bea = t.network.addUser('bea');
        const other = t.network.addUser('other');
        const a = (await api(bea)).json();
        assert.equal((await api(bea, '', { caps: { usd: 1, minutes: 60, balance_floor_usd: 0 } }, 'PATCH')).status, 200);
        const goal = (await api(bea, '/goals', { text: 'Brief me on the news', lane: 'brief_me', budget: { usd: 5, minutes: 300 } })).json();
        assert.equal((await api(bea, '/resume', {})).status, 200);
        assert.equal((await api(bea)).json().now.limit_stop, null, 'nothing stops it yet');

        // Today's money limit is used up: nothing starts, and the Ask names the money limit and its one raise.
        await use(a, goal, 1, 0);
        assert.deepEqual(await t.ctx.day.tick(), [], 'the money limit stops the day');
        let now = (await api(bea)).json();
        assert.deepEqual(now.now.limit_stop, { limit: 'usd', cap: 1, to: 2, day: '2026-12-22', used: 1 });
        assert.match(now.now.current_step, /today’s money limit/);
        const page = await t.get('/you', { as: bea });
        assert.equal(page.status, 200);
        assert.match(page.text, /data-limit-ask="usd"/);
        assert.match(page.text, /Today’s money limit stopped your Actor\./);
        assert.match(page.text, /Raise to \$2\.00 for today/);
        assert.match(page.text, /data-limit="usd" data-limit-day="2026-12-22" data-limit-to="2"/, 'the button carries the day it was shown for');
        assert.match(page.text, /data-state="waiting"/);
        assert.equal((await api(other)).json().now.limit_stop, null, 'one person’s limit is not another’s');
        assert.equal((await answer(other, { limit: 'usd', decision: 'raise', to: 2 })).status, 409, 'nobody else raises it');

        // The person agrees to the amount on the button, and only that one limit.
        assert.equal((await answer(bea, { limit: 'usd', decision: 'raise', to: 1000 })).status, 409);
        assert.equal((await answer(bea, { limit: 'minutes', decision: 'raise', to: 120 })).status, 409);
        for (const bad of [{}, { limit: 'runs', decision: 'raise', to: 2 }, { limit: 'usd', decision: 'raise' }, { limit: 'usd', decision: 'yes' }, { limit: 'usd', decision: 'raise', to: 2, extra: 1 }]) {
            assert.equal((await answer(bea, bad)).status, 422, JSON.stringify(bad));
        }
        // An answer that does not say which day's Ask it answers is refused.
        assert.equal((await api(bea, '/limits/today', { actor: a.id, limit: 'usd', decision: 'raise', to: 2 })).status, 422, 'an answer names its day');
        assert.equal((await answer(bea, { limit: 'usd', decision: 'raise', to: 2, day: 'today' })).status, 422);
        const raised = await answer(bea, { limit: 'usd', decision: 'raise', to: 2 });
        assert.equal(raised.status, 200, raised.text);
        now = raised.json();
        assert.equal(now.now.caps_today.usd, 2);
        assert.equal(now.caps.usd, 1, 'the saved limit stays the same');
        assert.ok(now.active_task, 'the raise starts the due goal at once');
        const run = await t.ctx.s.db.maybe('SELECT reserved_usd FROM actor_day_runs WHERE task_id=$1', [now.active_task]);
        assert.ok(Number(run.reserved_usd) <= 1 + 1e-9, 'it may spend only the raise');
        await t.waitFor(now.active_task);
        await t.ctx.day.tick();
        assert.match((await t.get('/you', { as: bea })).text, /of \$2\.00/, 'the bar shows today’s limit');
        // Review the day (main's #892) names the limit the day was held to: today's raise, not the saved $1.
        const reviewed = (await api(bea, '/review')).json();
        assert.equal(reviewed.money.cap_usd, 2, 'the day’s review shows today’s raised limit');
        assert.equal(reviewed.minutes.cap, 60, 'and leaves the limit that was not raised');
        assert.match((await t.get('/you', { as: bea })).text, /Limit \$2\.00 and 60 min a day/, 'the review card says so too');

        // A saved limit written by a release that never clears today's raise (the previous release's PATCH) ends it too:
        // the person set $0, so nothing more is spent today, whatever was raised before.
        await api(bea, '/pause', {});
        await t.ctx.s.db.query('UPDATE actors SET caps=$2::jsonb WHERE id=$1', [a.id, JSON.stringify({ usd: 0, minutes: 60, balance_floor_usd: 0 })]);
        await api(bea, '/resume', {});
        await api(bea, '/goals/' + goal.id, { next_due_at: new Date(clock).toISOString() }, 'PATCH');
        assert.equal((await api(bea)).json().now.caps_today.usd, 0, 'a lower saved limit holds over an earlier raise');
        assert.deepEqual(await t.ctx.day.tick(), [], 'nothing starts above the saved limit');

        // A change to the saved limits ends today's raise at once.
        await api(bea, '/pause', {});
        await api(bea, '', { caps: { usd: 1, minutes: 60, balance_floor_usd: 0 } }, 'PATCH');
        assert.equal((await t.ctx.s.db.maybe('SELECT limit_today FROM actors WHERE id=$1', [a.id])).limit_today, null);

        // The next day starts fresh. The minutes limit stops it; "Not now" keeps it stopped and quiet for today.
        clock += 86400000;
        await api(bea, '/resume', {});
        await api(bea, '/goals/' + goal.id, { next_due_at: new Date(clock).toISOString() }, 'PATCH');
        await use(a, goal, 0, 60 * 60000);
        now = (await api(bea)).json();
        assert.equal(now.now.caps_today.usd, 1);
        assert.deepEqual(now.now.limit_stop, { limit: 'minutes', cap: 60, to: 120, day: '2026-12-23', used: 60 });
        assert.match((await t.get('/you', { as: bea })).text, /Raise to 120 min for today/);
        assert.equal((await answer(bea, { limit: 'minutes', decision: 'not_now' })).status, 200);
        assert.equal((await api(bea)).json().now.limit_stop, null, 'not now is quiet for the rest of today');
        assert.doesNotMatch((await t.get('/you', { as: bea })).text, /data-limit-ask/);
        assert.deepEqual(await t.ctx.day.tick(), [], 'not now raises nothing');

        // No Ask when raising would not start anything: here, no goal is on.
        clock += 86400000;
        await use(a, goal, 1, 0);
        assert.equal((await api(bea)).json().now.limit_stop.limit, 'usd');
        await api(bea, '/goals/' + goal.id, { enabled: false }, 'PATCH');
        assert.equal((await api(bea)).json().now.limit_stop, null);
        // Nor when the person chose a limit of nothing.
        await api(bea, '/goals/' + goal.id, { enabled: true }, 'PATCH');
        await api(bea, '/pause', {});
        await api(bea, '', { caps: { usd: 0, minutes: 60, balance_floor_usd: 0 } }, 'PATCH');
        await api(bea, '/resume', {});
        assert.equal((await api(bea)).json().now.limit_stop, null);

        // A person stopped by today's money limit, with a goal due, as /you shows it.
        const stopped = async (name, usd = 1, ms = 0) => {
            const user = t.network.addUser(name);
            const actor = (await api(user)).json();
            await api(user, '', { caps: { usd: 1, minutes: 60, balance_floor_usd: 0 } }, 'PATCH');
            const g = (await api(user, '/goals', { text: 'Brief me on the news', lane: 'brief_me', budget: { usd: 5, minutes: 300 } })).json();
            await api(user, '/resume', {});
            await use(actor, g, usd, ms);
            return { user, actor, goal: g };
        };
        const limitToday = async (actor) => (await t.ctx.s.db.maybe('SELECT limit_today FROM actors WHERE id=$1', [actor.id])).limit_today;

        // Review 1: an answer holds only for the day it was shown. Yesterday's "$1 → $2" never raises today's limit,
        // even once today's Ask offers the same amounts again.
        const dan = await stopped('dan');
        const shownOn = day();
        assert.equal((await answer(dan.user, { limit: 'usd', decision: 'raise', to: 2 })).status, 200);
        const danTask = (await api(dan.user)).json().active_task;
        assert.ok(danTask);
        await t.waitFor(danTask);
        await t.ctx.day.tick();
        clock += 86400000;
        await api(dan.user, '/goals/' + dan.goal.id, { next_due_at: new Date(clock).toISOString() }, 'PATCH');
        await use(dan.actor, dan.goal, 1, 0);
        assert.deepEqual((await api(dan.user)).json().now.limit_stop, { limit: 'usd', cap: 1, to: 2, day: day(), used: 1 }, 'today asks again, for today');
        const late = await api(dan.user, '/limits/today', { actor: dan.actor.id, limit: 'usd', decision: 'raise', to: 2, day: shownOn });
        assert.equal(late.status, 409, 'yesterday’s answer does not raise today’s limit');
        assert.equal((await api(dan.user, '/limits/today', { actor: dan.actor.id, limit: 'usd', decision: 'raise', to: 2 })).status, 422, 'nor does an answer without its day');
        assert.equal((await api(dan.user, '/limits/today', { actor: dan.actor.id, limit: 'usd', decision: 'not_now', day: shownOn })).status, 409);
        let danNow = (await api(dan.user)).json();
        assert.equal(danNow.now.caps_today.usd, 1);
        assert.equal(danNow.active_task, null);
        assert.equal((await limitToday(dan.actor)).day, shownOn, 'nothing was written for today');
        assert.match((await t.get('/you', { as: dan.user })).text, new RegExp('data-limit-day="' + day() + '"'));
        assert.equal((await answer(dan.user, { limit: 'usd', decision: 'raise', to: 2 })).status, 200, 'today’s own answer raises it');

        // Review 2: money and minutes both used up. Raising the money alone starts nothing, so it is not offered, and an
        // answer that asks for it anyway changes nothing.
        const eve = await stopped('eve', 1, 60 * 60000);
        assert.equal((await api(eve.user)).json().now.limit_stop, null, 'no $2 offer that would leave no minutes');
        assert.doesNotMatch((await t.get('/you', { as: eve.user })).text, /data-limit-ask/);
        assert.equal((await answer(eve.user, { limit: 'usd', decision: 'raise', to: 2 })).status, 409);
        assert.equal((await answer(eve.user, { limit: 'minutes', decision: 'raise', to: 120 })).status, 409);
        assert.equal(await limitToday(eve.actor), null);
        assert.equal((await api(eve.user)).json().now.caps_today.usd, 1);

        // Review 3: the day's task count is used up. Task creation would refuse the run, so there is no Ask and no raise.
        const fay = await stopped('fay');
        assert.equal((await api(fay.user)).json().now.limit_stop.limit, 'usd', 'the Ask shows while a run could start');
        await t.ctx.s.db.query(`INSERT INTO spend_daily (requester,day,usd,tasks) VALUES ($1,$2,0,$3)
            ON CONFLICT (requester,day) DO UPDATE SET tasks=EXCLUDED.tasks`, [fay.actor.owner, day(), t.config.allowance.tasksPerDay]);
        assert.equal((await api(fay.user)).json().now.limit_stop, null, 'no Ask once the day’s tasks are used up');
        assert.equal((await answer(fay.user, { limit: 'usd', decision: 'raise', to: 2 })).status, 409);
        assert.equal(await limitToday(fay.actor), null, 'the raise is not kept');

        // Review 3: the operator's ceiling over everyone. When it fills between the Ask and the answer (here, the preview
        // reads it before another task's spend lands), task creation refuses the run and the raise is undone with it.
        const gus = await stopped('gus');
        assert.equal((await api(gus.user)).json().now.limit_stop.limit, 'usd');
        await t.ctx.s.db.query(`INSERT INTO spend_daily (requester,day,usd,tasks) VALUES ('*',$1,$2,0)
            ON CONFLICT (requester,day) DO UPDATE SET usd=EXCLUDED.usd`, [day(), t.config.spendCapUsdPerDay]);
        const store = require('../server/tasks/store');
        const spendToday = store.spendToday;
        store.spendToday = async (s, who) => who === '*' ? { usd: 0, tasks: 0, reserved: 0 } : spendToday(s, who);
        let refused;
        try { refused = await answer(gus.user, { limit: 'usd', decision: 'raise', to: 2 }); } finally { store.spendToday = spendToday; }
        assert.equal(refused.status, 409, 'no success without a run');
        const gusNow = (await api(gus.user)).json();
        assert.equal(gusNow.active_task, null);
        assert.equal(gusNow.now.caps_today.usd, 1, 'the limit stays as it was');
        assert.equal(await limitToday(gus.actor), null);
        assert.equal(gusNow.now.limit_stop, null, 'and with the ceiling reached, the Ask is gone');

        // An answer is bound to the Actor whose Ask was shown. Yan's /you is open in a tab that has not refreshed; the
        // browser has since switched to Zoe, whose money limit stopped at the same amounts. Yan's button raises nothing of Zoe's.
        await t.ctx.s.db.query("UPDATE spend_daily SET usd=0 WHERE requester='*' AND day=$1", [day()]);
        const yan = await stopped('yan');
        const zoe = await stopped('zoe');
        const yanPage = (await t.get('/you', { as: yan.user })).text;
        const attrs = Object.fromEntries([...yanPage.match(/<button[^>]*data-limit="usd"[^>]*data-limit-to="[^"]*"[^>]*>/)[0]
            .matchAll(/data-limit(-[a-z]+)?="([^"]*)"/g)].map((m) => [m[1] || '', m[2]]));
        assert.equal(attrs['-actor'], yan.actor.id, 'the button names the Actor it was shown for');
        assert.match(require('fs').readFileSync(require('path').join(__dirname, '../public/js/you.js'), 'utf8'), /actor: b\.dataset\.limitActor/, '/you sends it');
        const shown = { limit: attrs[''], day: attrs['-day'], decision: 'raise', to: Number(attrs['-to']), ...(attrs['-actor'] ? { actor: attrs['-actor'] } : {}) };
        const switched = await api(zoe.user, '/limits/today', shown);
        assert.equal(switched.status, 409, 'another account’s Ask raises nothing here');
        assert.equal(await limitToday(zoe.actor), null);
        assert.equal((await api(zoe.user)).json().active_task, null, 'and starts no run');
        assert.equal((await api(zoe.user, '/limits/today', { limit: 'usd', decision: 'raise', to: 2, day: day() })).status, 422, 'an answer names its Actor');
        assert.equal((await answer(zoe.user, { limit: 'usd', decision: 'raise', to: 2 })).status, 200, 'Zoe’s own answer raises hers');

        // Main's daily limits (#899) meet the limit Ask. A day's count of assignments (caps.runs) that is used up stops it
        // too: raising the money alone starts nothing, so there is no Ask and no raise.
        const hal = await stopped('hal');
        assert.equal((await api(hal.user, '', { caps: { runs: 0 } }, 'PATCH')).status, 200);
        assert.equal((await api(hal.user)).json().now.limit_stop, null, 'no money Ask while the day’s assignments are used');
        assert.equal((await answer(hal.user, { limit: 'usd', decision: 'raise', to: 2 })).status, 409);
        assert.equal(await limitToday(hal.actor), null);
        assert.equal((await api(hal.user, '', { caps: { runs: null } }, 'PATCH')).status, 200);
        assert.equal((await api(hal.user)).json().now.limit_stop.limit, 'usd', 'with no count, the money Ask is back');

        // After a raise, the Daily limits line reads today's limit, the form keeps the saved one, and a refused "Do it now"
        // names the limit that holds today ($2.00), not the saved $1.00.
        const ivy = await stopped('ivy');
        const ivyRaised = await answer(ivy.user, { limit: 'usd', decision: 'raise', to: 2 });
        assert.equal(ivyRaised.status, 200, ivyRaised.text);
        await t.waitFor(ivyRaised.json().active_task);
        await t.ctx.day.tick();
        const ivyPage = (await t.get('/you', { as: ivy.user })).text;
        assert.match(ivyPage, /<div id="ay-limits-status"><p class="ay-muted">Today: \$[0-9.]+ of \$2\.00 · /, 'the limits line reads today’s limit');
        assert.match(ivyPage, /Raised for today only\./);
        assert.match(ivyPage, /name="usd"[^>]*value="1"/, 'the form keeps the saved limit');
        await use(ivy.actor, ivy.goal, 1, 0);
        const ivyNow = await api(ivy.user, '/do-now', { goal: ivy.goal.id });
        assert.equal(ivyNow.status, 409, ivyNow.text);
        assert.equal(ivyNow.json().code, 'actor.day.limit_reached');
        assert.match(ivyNow.json().detail, /Today’s money limit is reached \(\$2\.00\)/, 'Do it now names today’s raised limit');

        // The task layer's own gates are read by the Ask only: "Do it now" still says task creation's reason (main's rule).
        const jon = t.network.addUser('jon');
        const jonActor = (await api(jon)).json();
        await api(jon, '', { caps: { usd: 1, minutes: 60, balance_floor_usd: 0 } }, 'PATCH');
        const jonGoal = (await api(jon, '/goals', { text: 'Brief me on the news', lane: 'brief_me', budget: { usd: 5, minutes: 300 } })).json();
        await api(jon, '/resume', {});
        await t.ctx.s.db.query(`INSERT INTO spend_daily (requester,day,usd,tasks) VALUES ($1,$2,0,$3)
            ON CONFLICT (requester,day) DO UPDATE SET tasks=EXCLUDED.tasks`, [jonActor.owner, day(), t.config.allowance.tasksPerDay]);
        const jonNow = await api(jon, '/do-now', { goal: jonGoal.id });
        assert.equal(jonNow.status, 409, jonNow.text);
        assert.match(jonNow.json().detail, /The free tier runs \d+ tasks a day/, 'Do it now says why task creation refused it');
    } finally { await t.close(); }
})().then(() => done()).catch((err) => { process.stderr.write((err.stack || String(err)) + '\n'); process.exit(1); });
