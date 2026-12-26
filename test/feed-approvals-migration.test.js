'use strict';
/**
 * Migration 0103 (plan new 124): actor_feed_approvals is keyed by owner, agent and record. A work-fabric observe
 * record's id is numbered per agent, so a person's two agents both hold observe_1; keyed by owner and record alone,
 * approving one answered the other as already approved.
 *
 * A database with the migrations numbered below 0103 (and only those), with an approval written before it, then 0103
 * on top: the row is kept as it was, a second agent's request with the same record id gets its own approval, and the
 * same agent's request still has one.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDb } = require('openvibe-sdk/db');
const { check, done } = require('./helpers/boot');
const { MIGRATIONS } = require('../server/db');

const MINE = '0103';
const owner = 'user:usr_01JZ0000000000000000000AAA';

(async () => {
    const migrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'actor-migrations-0103-'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'actor-pglite-0103-'));
    let db = null;
    try {
        // The migrations numbered below 0103, as a release before it has them.
        for (const f of fs.readdirSync(MIGRATIONS).filter((x) => x.endsWith('.sql') && x < MINE).sort()) {
            fs.copyFileSync(path.join(MIGRATIONS, f), path.join(migrationsDir, f));
        }
        db = createDb({ pglite: dataDir, service: 'actor-test', log: { log() {}, warn() {} } });
        const first = await db.migrate({ dir: migrationsDir });
        assert.ok(first.applied.some((m) => m.id === '0102') && !first.applied.some((m) => m.id === MINE));

        const now = new Date().toISOString();
        const agents = ['agt_01JZ0000000000000000000AAA', 'agt_01JZ0000000000000000000BBB'];
        for (const id of agents) {
            await db.query(`INSERT INTO actor_agents (id, owner, name, instructions, mode, budget_per_run_usd, daily_runs_max, schedule, status, created_at, updated_at)
                VALUES ($1, $2, 'Agent', 'Help.', 'balanced', 0.01, 1, 'off', 'active', $3, $3)`, [id, owner, now]);
        }
        const tasks = JSON.stringify([{ repo: 'https://github.com/ada/site', task_id: 'tsk_01JZ0000000000000000000AAA' }]);
        await db.query('INSERT INTO actor_feed_approvals (owner, observe_id, agent_id, task_id, approved_at, tasks) VALUES ($1, $2, $3, $4, $5, $6::jsonb)',
            [owner, 'observe_1', agents[0], 'tsk_01JZ0000000000000000000AAA', now, tasks]);
        const before = await db.maybe(`INSERT INTO actor_feed_approvals (owner, observe_id, agent_id, approved_at) VALUES ($1, $2, $3, $4)
            ON CONFLICT (owner, observe_id) DO NOTHING RETURNING observe_id`, [owner, 'observe_1', agents[1], now]);
        assert.strictEqual(before, null, 'before 0103 the second agent\'s observe_1 is taken for the first one\'s');

        // 0103 on top, alone.
        const mine = fs.readdirSync(MIGRATIONS).find((x) => x.startsWith(`${MINE}_`) && x.endsWith('.sql'));
        fs.copyFileSync(path.join(MIGRATIONS, mine), path.join(migrationsDir, mine));
        const second = await db.migrate({ dir: migrationsDir });
        assert.deepStrictEqual(second.applied.map((m) => m.id), [MINE]);

        await check('an approval written before 0103 is kept as it was', async () => {
            const row = await db.maybe('SELECT agent_id, task_id, tasks FROM actor_feed_approvals WHERE owner = $1 AND observe_id = $2', [owner, 'observe_1']);
            assert.strictEqual(row.agent_id, agents[0]);
            assert.strictEqual(row.task_id, 'tsk_01JZ0000000000000000000AAA');
            assert.deepStrictEqual(typeof row.tasks === 'string' ? JSON.parse(row.tasks) : row.tasks, JSON.parse(tasks));
        });

        await check('another agent\'s request with the same record id gets its own approval; the same one still has one', async () => {
            const claim = (agentId) => db.maybe(`INSERT INTO actor_feed_approvals (owner, agent_id, observe_id, approved_at) VALUES ($1, $2, $3, $4)
                ON CONFLICT (owner, agent_id, observe_id) DO NOTHING RETURNING agent_id`, [owner, agentId, 'observe_1', now]);
            assert.deepStrictEqual(await claim(agents[1]), { agent_id: agents[1] });
            assert.strictEqual(await claim(agents[0]), null, 'one approval per agent and record');
            assert.strictEqual(Number(await db.value('SELECT count(*) FROM actor_feed_approvals WHERE owner = $1', [owner])), 2);
        });
    } finally {
        if (db) await db.close();
        fs.rmSync(migrationsDir, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
