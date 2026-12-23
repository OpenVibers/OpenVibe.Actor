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
        assert.deepEqual(now.now.limit_stop, { limit: 'usd', cap: 1, to: 2, used: 1 });
        assert.match(now.now.current_step, /today’s money limit/);
        const page = await t.get('/you', { as: bea });
        assert.equal(page.status, 200);
        assert.match(page.text, /data-limit-ask="usd"/);
        assert.match(page.text, /Today’s money limit stopped your Actor\./);
        assert.match(page.text, /Raise to \$2\.00 for today/);
        assert.match(page.text, /data-state="waiting"/);
        assert.equal((await api(other)).json().now.limit_stop, null, 'one person’s limit is not another’s');
        assert.equal((await api(other, '/limits/today', { limit: 'usd', decision: 'raise', to: 2 })).status, 409, 'nobody else raises it');

        // The person agrees to the amount on the button, and only that one limit.
        assert.equal((await api(bea, '/limits/today', { limit: 'usd', decision: 'raise', to: 1000 })).status, 409);
        assert.equal((await api(bea, '/limits/today', { limit: 'minutes', decision: 'raise', to: 120 })).status, 409);
        for (const bad of [{}, { limit: 'runs', decision: 'raise', to: 2 }, { limit: 'usd', decision: 'raise' }, { limit: 'usd', decision: 'yes' }, { limit: 'usd', decision: 'raise', to: 2, extra: 1 }]) {
            assert.equal((await api(bea, '/limits/today', bad)).status, 422, JSON.stringify(bad));
        }
        const raised = await api(bea, '/limits/today', { limit: 'usd', decision: 'raise', to: 2 });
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
        assert.deepEqual(now.now.limit_stop, { limit: 'minutes', cap: 60, to: 120, used: 60 });
        assert.match((await t.get('/you', { as: bea })).text, /Raise to 120 min for today/);
        assert.equal((await api(bea, '/limits/today', { limit: 'minutes', decision: 'not_now' })).status, 200);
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
    } finally { await t.close(); }
})().then(() => done()).catch((err) => { process.stderr.write((err.stack || String(err)) + '\n'); process.exit(1); });
