'use strict';
/**
 * The Feed Source's review window (14 days) holds in an account export too: the export trims a held Feed request past
 * its window in both copies before it reads them, even with the fabric switch off and before any tick, as it does for
 * reads past 30 days (fabric-export-retention.test.js). A request still inside its window is exported as it is.
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { createTestDb } = require('openvibe-sdk/testing');
const { createFabric } = require('../server/fabric/service');
const accountData = require('../server/identity/account-data');

const alice = 'usr_01JZ0000000000000000000AAA', owner = `user:${alice}`;
const agent = 'agt_01JZ0000000000000000000AAA';
const DAY = 86400000;
const card = (id, at) => ({ id: `f:community:post:${id}`, kind: 'post', url: `https://openvibe.community/p/${id}`, title: `Words of ${id}`,
    text: `Please build ${id}.`, at, site: 'community', site_name: 'Community', actor: { name: 'A', avatar: null }, subject: alice, media: null, counts: {} });

test('fabric-feed::export: an account export never carries a Feed request past its review window, with no tick and the switch off', async () => {
    const fixture = await createTestDb({ migrations: path.join(__dirname, '..', 'migrations'), service: 'actor', store: process.env.ACTOR_TEST_STORE || 'pglite', max: 2 });
    try {
        const { db } = fixture;
        let clock = Date.now() - 15 * DAY;
        const fabric = createFabric({ s: { db, now: () => clock, iso: () => new Date(clock).toISOString() }, enabled: true });
        await db.query("INSERT INTO actor_agents (id, owner, name, instructions, mode, budget_per_run_usd, daily_runs_max, schedule, status, created_at, updated_at) VALUES ($1,$2,'Fixture','Build requested features','balanced',1,1,'off','active',$3,$3)",
            [agent, owner, new Date(clock).toISOString()]);
        await fabric.command(owner, agent, 'configure', {
            sources: { feed: { kind: 'feed', enabled: true, self: 'agent', scopes: ['feed:community'], receive_all: ['feed:community'] } },
            policy: { mode: 'observe', rules: [{ id: 'fix', enabled: true, instruction: 'Build requested features', mode: 'observe' }],
                sources: { feed: { allowed: [alice], bots: [], admission: {} } }, budget: { usd: 1, tokens: 10, wall_minutes: 1 } } });
        // One request held 15 days ago (past its window), one held 2 days ago (inside it); then no tick runs.
        clock += 120_000;
        assert.deepEqual((await fabric.onFeedItems([card('aged', new Date(clock - 60_000).toISOString())])).map(r => r.status), ['stored']);
        await fabric.tick();
        clock = Date.now() - 2 * DAY;
        assert.deepEqual((await fabric.onFeedItems([card('fresh', new Date(clock - 60_000).toISOString())])).map(r => r.status), ['stored']);
        await fabric.tick();
        const stored = JSON.stringify((await db.many('SELECT record FROM actor_fabric_observe WHERE agent_id = $1', [agent])).map(r => r.record));
        assert(stored.includes('openvibe.community/p/aged') && stored.includes('openvibe.community/p/fresh'), 'both requests wait for review');

        // The exporter does not depend on the fabric switch or its tick.
        const part = await accountData.create({ db }).exportPart(alice);
        const file = (name) => JSON.stringify(part.files.find(f => f.name === name)?.content || null);
        const all = JSON.stringify(part.files);
        assert(!all.includes('Words of aged') && !all.includes('Please build aged'), 'no words of the expired post are exported');
        assert(!all.includes('openvibe.community/p/aged') && !all.includes('f:community:post:aged'), 'no link or card id of the expired post is exported');
        assert(file('work-fabric.json').includes('Please build fresh'), 'a request inside its window is exported');
        assert(file('work-fabric-observe.json').includes('openvibe.community/p/fresh'), 'its observe row keeps its link');
        const observe = part.files.find(f => f.name === 'work-fabric-observe.json').content;
        const expired = observe.filter(r => r.record.review?.removed === 'expired');
        assert.equal(expired.length, 1, 'the expired request leaves its minimal audit row');
        assert.equal(expired[0].thread, null); assert.deepEqual(expired[0].record.trigger_ids, []);
        // Both stored copies were trimmed, not only the files.
        const state = (await db.one('SELECT state FROM actor_work_fabric WHERE agent_id = $1', [agent])).state;
        assert(!JSON.stringify(state).includes('aged'), 'the aggregate no longer holds the expired post');
        assert.equal(Object.keys(state.review_only).length, 1);
        const rows = JSON.stringify((await db.many('SELECT record FROM actor_fabric_observe WHERE agent_id = $1', [agent])).map(r => r.record));
        assert(!rows.includes('openvibe.community/p/aged'));
        assert.equal(part.files.filter(f => f.name === 'work-fabric-observe.json').length, 1, 'the observe rows are exported once');
    } finally { await fixture.close(); }
});

test('fabric-feed::export: observe rows cut at the export row limit are named in the part truncated list', async () => {
    const fixture = await createTestDb({ migrations: path.join(__dirname, '..', 'migrations'), service: 'actor', store: process.env.ACTOR_TEST_STORE || 'pglite', max: 2 });
    try {
        const { db } = fixture;
        const at = (days) => new Date(Date.now() - days * DAY).toISOString();
        await db.query("INSERT INTO actor_agents (id, owner, name, instructions, mode, budget_per_run_usd, daily_runs_max, schedule, status, created_at, updated_at) VALUES ($1,$2,'Fixture','Build requested features','balanced',1,1,'off','active',$3,$3)",
            [agent, owner, at(4)]);
        for (const [i, days] of [[1, 3], [2, 2], [3, 1]]) {
            await db.query('INSERT INTO actor_fabric_observe (id, agent_id, owner, seq, record, created_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
                ['obs_' + i, agent, owner, i, JSON.stringify({ would: 'run', trigger_ids: ['t_' + i] }), at(days)]);
        }
        const { createAccountData } = require('openvibe-sdk/account-data');
        const exporter = (rowLimit) => createAccountData({ db, service: 'actor', tables: accountData.TABLES, extraExport: accountData.exportExtra, rowLimit, log: { warn() {}, error() {}, info() {} } });
        const cut = await exporter(2).exportPart(alice);
        assert.deepEqual(cut.files.find(f => f.name === 'work-fabric-observe.json').content.map(r => r.id), ['obs_3', 'obs_2'], 'the newest rows, up to the limit');
        assert.ok(cut.truncated.includes('work-fabric-observe.json'), 'the cut observe file is named as cut');
        assert.ok(!cut.files.some(f => f.name === 'work-fabric-export-limits.json'), 'no side file instead of the marker');
        const whole = await exporter(3).exportPart(alice);
        assert.equal(whole.files.find(f => f.name === 'work-fabric-observe.json').content.length, 3);
        assert.ok(!whole.truncated.includes('work-fabric-observe.json'), 'exactly the limit is complete');
    } finally { await fixture.close(); }
});
