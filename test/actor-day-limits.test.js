'use strict';
// Your Actor's daily limits (plan 250): a person sets what it may spend, how long it may work and how many
// assignments it may start each UTC day, on /you and through PATCH /api/v1/me/actor. The count is off until set.
const assert = require('assert');
const crypto = require('crypto');
const { boot, done } = require('./helpers/boot');
const tasks = require('../server/tasks/store');
const SAME = { 'sec-fetch-site': 'same-origin' };
(async () => {
    let clock = Date.parse(new Date().toISOString().slice(0, 10)) + 12 * 3600000;
    const t = await boot({ now: () => clock, env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex') } });
    const api = (user, path = '', json, method) => t.get('/api/v1/me/actor' + path, { as: user, json, method, headers: SAME });
    const submit = t.ctx.engine.submit;
    t.ctx.engine.submit = () => {};
    try {
        const ann = t.network.addUser('ann');
        const other = t.network.addUser('other');
        const first = (await api(ann)).json();
        assert.equal(first.caps.runs, undefined, 'no count limit until the person sets one');
        assert.equal(first.now.runs_today, 0);

        for (const runs of [-1, 1.5, '2', 501]) {
            const bad = await api(ann, '', { caps: { runs } }, 'PATCH');
            assert.equal(bad.status, 422, `runs ${JSON.stringify(runs)} is refused`);
        }
        const goalWithCount = await api(ann, '/goals', { text: 'x', lane: 'brief_me', budget: { usd: 0.1, minutes: 5, runs: 1 } });
        assert.equal(goalWithCount.status, 422, 'the count is the Actor’s limit, not a goal’s');

        const set = await api(ann, '', { caps: { usd: 0.5, minutes: 30, runs: 1 } }, 'PATCH');
        assert.equal(set.status, 200, set.text);
        assert.deepEqual(set.json().caps, { usd: 0.5, minutes: 30, balance_floor_usd: 0.05, runs: 1 });
        assert.equal((await api(other)).json().caps.runs, undefined, 'one person’s limits are theirs alone');
        const kept = await api(ann, '', { name: 'Ann’s Actor' }, 'PATCH');
        assert.equal(kept.json().caps.runs, 1, 'another change keeps the count');

        const goal = (await api(ann, '/goals', { text: 'Brief me on the news', lane: 'brief_me', every_minutes: 5 })).json();
        assert.equal((await api(ann, '/resume', {})).status, 200);
        const [id] = await t.ctx.day.tick();
        assert.ok(id, 'the first assignment of the day starts');
        assert.equal((await t.ctx.day.run(id)).goal_id, goal.id);
        await tasks.updateTask(t.ctx.s, id, { state: 'succeeded', cost_usd: 0.01 });
        await t.ctx.day.recordSpend(id, 0.01);
        await t.ctx.day.taskState(await tasks.getTask(t.ctx.s, id));

        clock += 10 * 60000;
        assert.deepEqual(await t.ctx.day.tick(), [], 'the goal is due again, but the day’s one assignment is used');
        const now = (await api(ann)).json();
        assert.equal(now.now.runs_today, 1);
        const page = await t.get('/you?fragment=1', { as: ann });
        assert.equal(page.status, 200, page.text);
        assert.match(page.text, /<form id="ay-limits"/);
        assert.match(page.text, /name="runs"[^>]*value="1"/);
        assert.match(page.text, /name="usd"[^>]*value="0\.50"/);
        assert.match(page.text, /1 of 1 assignments/);

        clock += 86400000;
        const [nextDay] = await t.ctx.day.tick();
        assert.ok(nextDay, 'a new UTC day starts a new count');
        await tasks.updateTask(t.ctx.s, nextDay, { state: 'succeeded', cost_usd: 0 });
        await t.ctx.day.taskState(await tasks.getTask(t.ctx.s, nextDay));
        clock += 10 * 60000;
        assert.deepEqual(await t.ctx.day.tick(), []);

        const paused = await api(ann, '/pause', {});
        assert.equal(paused.status, 200);
        const cleared = await api(ann, '', { caps: { runs: null } }, 'PATCH');
        assert.equal(cleared.status, 200, cleared.text);
        assert.equal(cleared.json().caps.runs, undefined, 'null removes the count limit');
        assert.match((await t.get('/you?fragment=1', { as: ann })).text, /name="runs"[^>]*placeholder="No limit" value=""/);
        await api(ann, '/resume', {});
        clock += 10 * 60000;
        assert.equal((await t.ctx.day.tick()).length, 1, 'with no count, money and minutes still allow more work');
        console.log('actor day limits: assignments a day, set, enforced, shown, cleared');
    } finally { t.ctx.engine.submit = submit; await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
