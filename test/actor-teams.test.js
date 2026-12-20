'use strict';
/**
 * Team enrollment (A10 slice 1): a person creates a team and enrolls others by account
 * subject; only the owner lists members or changes them, and another person's team
 * answers exactly like a missing one. Enrollment grants no day-data access yet.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, done } = require('./helpers/boot');
const SAME = { 'sec-fetch-site': 'same-origin' };
(async () => {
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

        res = await api(bea, `/teams/${team.id}/members?subject=${encodeURIComponent(subject)}`, undefined, 'DELETE');
        assert.equal(res.status, 200);
        assert.equal(res.json().items.length, 0, 'member removed');

        console.log('actor teams: enrollment holds, owner-scoped');
    } finally { await t.close(); }
    done();
})().catch((err) => { process.stdout.write(`TEAMS FAIL: ${err && err.stack || err}\n`); process.exit(1); });
