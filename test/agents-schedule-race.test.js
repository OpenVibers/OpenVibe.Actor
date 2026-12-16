'use strict';
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const personal = require('../server/agents/personal');

(async () => {
    await check('a tick that re-reads a slot another tick claimed does not spend the next one early', async () => {
        let now = Date.parse('2026-10-11T12:30:00.000Z');
        const t = await boot({ now: () => now, adapters: { run: {}, checkers: {} } });
        try {
            const u = t.network.addUser('race');
            const owner = `user:${u.subject}`;
            const agent = (await personal.create(t.ctx.s, t.config, owner, {
                name: 'Race', instructions: 'Tell me the date.', mode: 'private', budget_per_run_usd: 0.01,
                daily_runs_max: 3, schedule: 'hourly', status: 'active',
            })).row;
            now += 3_600_000;
            const submitted = [];
            const fake = { ...t.ctx, engine: { submit(id) { submitted.push(id); } } };
            let dueCalls = 0;
            let releaseStale;
            let claimed;
            const staleGate = new Promise((r) => { releaseStale = r; });
            const firstClaim = new Promise((r) => { claimed = r; });
            const many = t.ctx.s.db.many.bind(t.ctx.s.db);
            const maybe = t.ctx.s.db.maybe.bind(t.ctx.s.db);
            t.ctx.s.db.many = async (sql, params) => {
                const out = await many(sql, params);
                if (/FROM actor_agents WHERE status = 'active' AND schedule != 'off' AND next_run_at <=/.test(sql) && ++dueCalls === 1) await staleGate;
                return out;
            };
            t.ctx.s.db.maybe = async (sql, params) => {
                const out = await maybe(sql, params);
                if (/UPDATE actor_agents SET next_run_at = \$1/.test(sql) && out) claimed();
                return out;
            };
            const first = personal.tick(fake);
            await new Promise((r) => setImmediate(r));
            const second = personal.tick(fake);
            await firstClaim;
            releaseStale();
            await Promise.all([first, second]);
            assert.strictEqual(submitted.length, 1);
            assert.strictEqual((await personal.get(t.ctx.s, owner, agent.id)).next_run_at, '2026-10-11T14:30:00.000Z');
        } finally { await t.close(); }
    });
    done();
})();
