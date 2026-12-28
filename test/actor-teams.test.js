'use strict';
/**
 * Team enrollment (A10 slice 1): a person creates a team and enrolls others by account
 * subject; only the owner lists members or changes them, and another person's team
 * answers exactly like a missing one. Enrollment grants no day-data access yet.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDb } = require('openvibe-sdk/db');
const { boot, check, done } = require('./helpers/boot');
const { MIGRATIONS } = require('../server/db');
const accountData = require('../server/identity/account-data');
const SAME = { 'sec-fetch-site': 'same-origin' };
(async () => {
    await check('the teams migration (0110) upgrades a database at every migration numbered below it', async () => {
        const MINE = '0110';
        const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
        const numbers = files.map((f) => f.slice(0, 4));
        assert.deepStrictEqual(numbers.filter((n, i) => numbers.indexOf(n) !== i), [], 'no two migrations share a number');
        const teams = files.filter((f) => /_actor_day_teams\.sql$/.test(f));
        assert.deepStrictEqual(teams, [`${MINE}_actor_day_teams.sql`], 'one teams migration, numbered 0110');
        // A database as the release before it has it: the migrations numbered below 0110, and only those (a migration
        // added after this one is not part of that schema), then this one on top.
        const before = fs.mkdtempSync(path.join(os.tmpdir(), 'actor-migrations-teams-'));
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'actor-pglite-teams-'));
        for (const f of files.filter((x) => x < MINE)) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(before, f));
        const db = createDb({ pglite: dataDir, service: 'actor-test', log: { log() {}, warn() {} } });
        try {
            await db.migrate({ dir: before });
            assert.ok(!(await db.value("SELECT to_regclass('actor_day_team_members') IS NOT NULL")), 'no members table before it');
            fs.copyFileSync(path.join(MIGRATIONS, teams[0]), path.join(before, teams[0]));
            const upgrade = await db.migrate({ dir: before });
            assert.deepStrictEqual(upgrade.applied.map((m) => m.id), [MINE], 'the upgrade applies the teams migration alone');
            assert.ok(await db.value("SELECT to_regclass('actor_day_team_members') IS NOT NULL"), 'the members table exists after the upgrade');
        } finally {
            await db.close();
            fs.rmSync(before, { recursive: true, force: true });
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    });

    const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex') },
        notifier: { needsYou: async () => {}, taskEnded: async () => {} } });
    const api = (user, path = '', json, method) => t.get('/api/v1/me/actor' + path, { as: user, json, method, headers: SAME });
    try {
        const bea = t.network.addUser('bea');
        const other = t.network.addUser('other');
        await api(bea);

        const created = await api(bea, '/teams', { name: 'Night crew' }, 'POST');
        assert.equal(created.status, 201, 'team created');
        const team = created.json().team;
        assert.ok(team.id && team.name === 'Night crew' && team.members === 0);

        const subject = `user:${other.subject}`;
        let res = await api(bea, `/teams/${team.id}/members`, { subject }, 'POST');
        assert.equal(res.status, 200);
        assert.deepEqual(res.json().items.map((x) => x.subject), [subject], 'member enrolled');

        // Idempotent re-add and self-enroll refusal.
        res = await api(bea, `/teams/${team.id}/members`, { subject }, 'POST');
        assert.equal(res.json().items.length, 1, 're-adding does not duplicate');
        res = await api(bea, `/teams/${team.id}/members`, { subject: `user:${bea.subject}` }, 'POST');
        assert.equal(res.status, 422, 'owner cannot enroll themselves');

        res = await api(bea, '/teams');
        assert.equal(res.json().items.length, 1);
        assert.equal(Number(res.json().items[0].members), 1, 'list carries the member count');

        // Another person: the team does not exist for them.
        res = await api(other, `/teams/${team.id}/members`);
        assert.equal(res.status, 404, 'non-owner member list is a 404');
        res = await api(other, '/teams');
        assert.equal(res.json().items.length, 0, 'non-owner owns no teams here');
        res = await api(bea, `/teams/${team.id}/members`, { subject: 'nonsense' }, 'POST');
        assert.equal(res.status, 422, 'bad subject refused');
        await check('enrollment takes the canonical account id only, never a handle', async () => {
            for (const bad of ['user:other', `user:${other.username}`, 'user:usr_short', `user:${other.subject.toLowerCase()}`, other.subject, `user:${other.subject} `]) {
                const r = await api(bea, `/teams/${team.id}/members`, { subject: bad }, 'POST');
                assert.equal(r.status, 422, `${JSON.stringify(bad)} refused`);
            }
            const r = await api(bea, `/teams/${team.id}/members`);
            assert.deepEqual(r.json().items.map((x) => x.subject), [subject], 'nothing but the canonical member was enrolled');
        });

        res = await api(bea, `/teams/${team.id}/members?subject=${encodeURIComponent(subject)}`, undefined, 'DELETE');
        assert.equal(res.status, 200);
        assert.equal(res.json().items.length, 0, 'member removed');

        await check('export and erasure cover a team owner, a member, both roles, and leave unrelated teams alone', async () => {
            // ann owns A (members ben, cal); ben owns B (member ann: ann has both roles); cal owns C (member dee),
            // a team ann has nothing to do with.
            const [ann, ben, cal, dee] = ['ann', 'ben', 'cal', 'dee'].map((n) => t.network.addUser(n));
            for (const u of [ann, ben, cal, dee]) await api(u);
            const make = async (u, name, members) => {
                const id = (await api(u, '/teams', { name }, 'POST')).json().team.id;
                for (const m of members) assert.equal((await api(u, `/teams/${id}/members`, { subject: `user:${m.subject}` }, 'POST')).status, 200);
                return id;
            };
            const A = await make(ann, 'A', [ben, cal]);
            const B = await make(ben, 'B', [ann]);
            const C = await make(cal, 'C', [dee]);
            const handle = accountData.create({ db: t.ctx.s.db, log: { log() {}, warn() {}, error() {} } });
            const file = (part, name) => (part.files.find((f) => f.name === name) || { content: [] }).content;
            const pairs = (rows) => rows.map((r) => `${r.team_id} ${r.subject}`).sort();

            const annPart = await handle.exportPart(ann.subject);
            assert.deepEqual(file(annPart, 'day-teams.json').map((r) => r.id), [A], 'the owner exports their own team only');
            assert.deepEqual(pairs(file(annPart, 'day-team-rosters.json')), [`${A} user:${ben.subject}`, `${A} user:${cal.subject}`].sort(), 'the owner exports the roster they enrolled');
            assert.deepEqual(pairs(file(annPart, 'day-team-members.json')), [`${B} user:${ann.subject}`], 'and their own membership elsewhere');
            const deePart = await handle.exportPart(dee.subject);
            assert.deepEqual(pairs(file(deePart, 'day-team-members.json')), [`${C} user:${dee.subject}`], 'a member exports their membership');
            assert.deepEqual(file(deePart, 'day-team-rosters.json'), [], 'a member who owns nothing has no roster');
            assert.deepEqual(file(deePart, 'day-teams.json'), []);
            assert.ok(file(annPart, 'day-team-members.json').every((r) => !('team_owner' in r)), 'a membership row does not carry the owner');

            const annGone = await handle.erase([ann.subject]);
            assert.strictEqual(annGone.erased.actor_day_teams, 1, 'the owner\'s team is counted');
            assert.strictEqual(annGone.erased.actor_day_team_members, 3, 'both roster rows and their own membership are counted');
            const rows = await t.ctx.s.db.many('SELECT team_id, subject FROM actor_day_team_members ORDER BY team_id, subject');
            assert.deepEqual(pairs(rows), [`${C} user:${dee.subject}`], 'only the unrelated team\'s roster stays');
            const teamsLeft = (await t.ctx.s.db.many('SELECT id FROM actor_day_teams WHERE id = ANY($1::text[])', [[A, B, C]])).map((r) => r.id).sort();
            assert.deepEqual(teamsLeft, [B, C].sort(), 'other people\'s teams stay');

            const deeGone = await handle.erase([dee.subject]);
            assert.strictEqual(deeGone.erased.actor_day_team_members, 1, 'a member\'s erasure counts their membership');
            assert.ok(!deeGone.erased.actor_day_teams, 'and no team');
            assert.ok(await t.ctx.s.db.value('SELECT count(*)::int FROM actor_day_teams WHERE id = $1', [C]), 'the team they were in stays');
        });

        console.log('actor teams: enrollment holds, owner-scoped');
    } finally { await t.close(); }
    done();
})().catch((err) => { process.stdout.write(`TEAMS FAIL: ${err && err.stack || err}\n`); process.exit(1); });
