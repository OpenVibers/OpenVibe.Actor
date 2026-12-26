'use strict';
// Approved routines (plan item 310): every version of a routine the person's Link replays is kept, an earlier version
// that worked stays, and after a not_found or ambiguous stop the person is offered a repair of that one step, which
// waits for their approval. Nothing is repaired or approved on its own, and a service may not approve or repair.
const assert = require('assert');
const crypto = require('crypto');
const { serviceAuth } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/boot');
const personal = require('../server/agents/personal');
const routines = require('../server/teach/routines');

const SAME = { 'sec-fetch-site': 'same-origin' };
const ROUTINE = {
    name: 'Post a note', version: 1, origin: 'https://notes.example', inputs: ['note'],
    steps: [
        { id: 'box', do: 'fill', input: 'note', match: [['textarea[name=note]']] },
        { id: 'save', do: 'click', match: [['button.save', '[data-role=save]']], expect: { text: 'Saved ✓' }, confirm: true },
    ],
};
// sha256 of the Link's canonical form (json.dumps sort_keys, no spaces, ensure_ascii False) of ROUTINE.
const LINK_DIGEST = '7899d50a46aee08f637b90e9c4c85df3433185aefbb36518bea73f8e48d653cc';

(async () => {
    const t = await boot({});
    const s = t.ctx.s;
    const kim = t.network.addUser('kim-routines');
    const lee = t.network.addUser('lee-routines');
    const agent = (await personal.create(s, t.config, `user:${kim.subject}`, { name: 'Notes', instructions: 'Keep my notes.', mode: 'balanced', budget_per_run_usd: 0.05, daily_runs_max: 20, schedule: 'off', status: 'active' })).row;
    const base = `/api/v1/me/agents/${agent.id}/routines`;
    const v = (n) => `${base}/${encodeURIComponent(ROUTINE.name)}/${n}`;
    const post = (path, json, as = kim) => t.get(path, { as, method: 'POST', json, headers: SAME });
    try {
        await check('a version is kept as proposed, with the Link\'s own revision digest; another document under its number is refused', async () => {
            assert.strictEqual(routines.digestOf(ROUTINE), LINK_DIGEST);
            const r = await post(base, { routine: ROUTINE });
            assert.strictEqual(r.status, 201, r.text);
            assert.strictEqual(r.json().state, 'proposed');
            assert.strictEqual(r.json().digest, LINK_DIGEST);
            assert.strictEqual((await post(base, { routine: ROUTINE })).status, 200, 'the same version again is the same row');
            const changed = await post(base, { routine: { ...ROUTINE, steps: [ROUTINE.steps[0], { ...ROUTINE.steps[1], match: [['button']] }] } });
            assert.strictEqual(changed.status, 409);
            assert.strictEqual(changed.json().code, 'actor.routine.conflict');
            const bad = await post(base, { routine: { ...ROUTINE, steps: [{ id: 'save', do: 'click', match: [['button']] }] } });
            assert.strictEqual(bad.status, 422, 'a click with no expect');
            assert.strictEqual((await t.get(`${base}/x`, { as: lee })).status, 404, 'not lee\'s agent');
        });

        await check('a receipt for a version not yet approved is refused; a service may not approve it', async () => {
            assert.strictEqual((await post(`${v(1)}/receipt`, { state: 'done' })).status, 409);
            const now = Math.floor(Date.now() / 1000);
            const bearer = serviceAuth.signServiceToken({ iss: t.network.url, sub: 'svc:watch', actor_type: 'service', aud: ['openvibe.actor'], cap: ['actor.agent.manage'], iat: now, exp: now + 300, jti: crypto.randomUUID() }, t.network.privatePem);
            const bySvc = await t.get(`${v(1)}/approve`, { bearer, method: 'POST', json: {}, headers: { 'x-ov-subject': kim.subject } });
            assert.strictEqual(bySvc.status, 404, bySvc.text);
            const ok = await post(`${v(1)}/approve`, {});
            assert.strictEqual(ok.status, 200, ok.text);
            assert.strictEqual(ok.json().state, 'approved');
        });

        await check('a run that worked marks the version; a not_found stop offers a repair of that step and changes nothing', async () => {
            const worked = await post(`${v(1)}/receipt`, { state: 'done', steps: [{ id: 'box', do: 'fill', tries: 1, outcome: 'sent', chars: 9 }] });
            assert.strictEqual(worked.status, 200, worked.text);
            assert.strictEqual(worked.json().version.worked, true);
            assert.strictEqual(worked.json().repair, null);
            const held = await post(`${v(1)}/receipt`, { state: 'held', hold: 'not_found', at: 'save', tries: 1, counts: [0], note: 'my secret text' });
            assert.strictEqual(held.status, 200, held.text);
            const offer = held.json().repair;
            assert.deepStrictEqual({ step: offer.step, hold: offer.hold, match: offer.match, earlier: offer.earlier }, { step: 'save', hold: 'not_found', match: ROUTINE.steps[1].match, earlier: null });
            assert.ok(!JSON.stringify(held.json().version.last_hold).includes('secret'), 'only the hold, step, counts and tries are kept');
            const list = (await t.get(`${base}/${encodeURIComponent(ROUTINE.name)}`, { as: kim })).json();
            assert.strictEqual(list.versions.length, 1, 'a stop never makes a version on its own');
            assert.strictEqual(list.current, 1);
            assert.strictEqual(list.repair.step, 'save');
            const other = await post(`${v(1)}/repair`, { step: 'box', match: [['textarea']] });
            assert.strictEqual(other.status, 409, 'only the step that stopped');
        });

        let repaired;
        await check('the person\'s repair is the next version with only that step\'s match changed, waiting for approval', async () => {
            const r = await post(`${v(1)}/repair`, { step: 'save', match: [['form#note button[type=submit]']] });
            assert.strictEqual(r.status, 201, r.text);
            repaired = r.json().version;
            assert.strictEqual(repaired.version, 2);
            assert.strictEqual(repaired.state, 'proposed');
            assert.strictEqual(repaired.repair_of, 1);
            assert.deepStrictEqual(r.json().change, { step: 'save', before: ROUTINE.steps[1].match, after: [['form#note button[type=submit]']] });
            const { match: _a, ...was } = ROUTINE.steps[1];
            const { match: _b, ...now } = repaired.routine.steps[1];
            assert.deepStrictEqual(now, was, 'id, action, expect and confirm are the same');
            assert.deepStrictEqual(repaired.routine.steps[0], ROUTINE.steps[0]);
            const again = await post(`${v(1)}/repair`, { step: 'save', match: [['form#note button[type=submit]']] });
            assert.strictEqual(again.status, 200, again.text);
            assert.strictEqual(again.json().version.version, 2, 'the same repair again (a retry after a timeout) is the version it made');
            assert.strictEqual((await t.get(`${base}/${encodeURIComponent(ROUTINE.name)}`, { as: kim })).json().versions.length, 2, 'not one more');
            assert.strictEqual((await post(`${v(2)}/receipt`, { state: 'done' })).status, 409, 'a proposed repair does not run');
            const list = (await t.get(`${base}/${encodeURIComponent(ROUTINE.name)}`, { as: kim })).json();
            assert.strictEqual(list.current, 1, 'the approved version stays current until the person approves the repair');
        });

        await check('approved, the repair is current; the earlier version that worked is kept and offered back after an ambiguous stop', async () => {
            assert.strictEqual((await post(`${v(2)}/approve`, {})).status, 200);
            const held = await post(`${v(2)}/receipt`, { state: 'held', hold: 'ambiguous', at: 'save', counts: [2] });
            assert.strictEqual(held.status, 200, held.text);
            assert.deepStrictEqual(held.json().repair.earlier, { version: 1, match: ROUTINE.steps[1].match });
            const list = (await t.get(`${base}/${encodeURIComponent(ROUTINE.name)}`, { as: kim })).json();
            assert.strictEqual(list.current, 2);
            assert.deepStrictEqual(list.versions.map((x) => [x.version, x.state, x.worked]), [[2, 'approved', false], [1, 'approved', true]]);
            assert.strictEqual(list.versions[1].digest, LINK_DIGEST, 'the version that worked is unchanged');
            const unread = await post(`${v(2)}/receipt`, { state: 'held', hold: 'not_found', at: 'save', counts: [-1] });
            assert.deepStrictEqual(unread.json().repair.counts, [-1], 'the Link\'s -1 (a selector the page could not read) is kept');
            const confirm = await post(`${v(2)}/receipt`, { state: 'held', hold: 'confirm', at: 'save' });
            assert.strictEqual(confirm.json().repair, null, 'a hold that is not a missing or doubled element offers no repair');
        });

        await check('a version number past what a version can be is no such version, not a server error', async () => {
            assert.strictEqual((await post(`${v(3000000000)}/approve`, {})).status, 404);
            assert.strictEqual((await post(`${v(3000000000)}/repair`, { step: 'save', match: [['button']] })).status, 404);
            assert.strictEqual((await post(`${v('2abc')}/approve`, {})).status, 404, 'a number with more after it is not version 2');
            assert.strictEqual((await routines.approve(s, { owner: `user:${kim.subject}`, agentId: agent.id, name: ROUTINE.name, version: 3000000000 })).status, 404);
        });

        await check('a version kept by a request beside this one (between its read and its insert) is judged, not a server error', async () => {
            const owner = `user:${kim.subject}`;
            // The read that runs before the other request's insert: it sees no version, and the insert then meets it.
            const beside = (patch) => ({ ...s, db: new Proxy(s.db, { get: (db, k) => (patch[k] || (typeof db[k] === 'function' ? db[k].bind(db) : db[k])) }) });
            let first = true;
            const unseen = beside({ maybe: async (sql, args) => (first && /version = \$4/.test(sql) ? ((first = false), null) : s.db.maybe(sql, args)) });
            const same = await routines.record(unseen, { owner, agentId: agent.id, routine: ROUTINE });
            assert.strictEqual(same.created, false);
            assert.strictEqual(same.row.digest, LINK_DIGEST);
            first = true;
            const other = await routines.record(unseen, { owner, agentId: agent.id, routine: { ...ROUTINE, steps: [ROUTINE.steps[0], { ...ROUTINE.steps[1], match: [['button']] }] } });
            assert.strictEqual(other.status, 409);
            // Two repairs of version 2 (the one in use, stopped at save) at once: both read 1 as the newest; the one that
            // comes second meets version 2's number and is refused, not a 500.
            assert.strictEqual((await post(`${v(2)}/receipt`, { state: 'held', hold: 'not_found', at: 'save', counts: [0] })).status, 200);
            const staleTop = beside({ value: async () => 1 });
            const raced = await routines.repair(staleTop, { owner, agentId: agent.id, name: ROUTINE.name, version: 2, step: 'save', match: [['#other-save']] });
            assert.strictEqual(raced.status, 409, JSON.stringify(raced));
            assert.match(raced.error, /Another version of this routine was just kept/, 'refused by the race, not by an earlier rule');
            const list = (await t.get(`${base}/${encodeURIComponent(ROUTINE.name)}`, { as: kim })).json();
            assert.deepStrictEqual(list.versions.map((x) => x.version), [2, 1], 'nothing was lost or doubled');
        });

        await check('the person\'s repair retried after a late done receipt cleared the stop is the version it made, not a 409', async () => {
            // Version 1 stopped at save and kim's repair made version 2 (above). An older run's done arrives late and
            // clears the stop; kim's retry of the same repair (its answer was lost) must still find version 2.
            assert.strictEqual((await post(`${v(1)}/receipt`, { state: 'done' })).status, 200);
            const retry = await post(`${v(1)}/repair`, { step: 'save', match: [['form#note button[type=submit]']] });
            assert.strictEqual(retry.status, 200, retry.text);
            assert.strictEqual(retry.json().version.version, 2);
            assert.deepStrictEqual(retry.json().change, { step: 'save', before: ROUTINE.steps[1].match, after: [['form#note button[type=submit]']] });
            const fresh = await post(`${v(1)}/repair`, { step: 'save', match: [['#a-new-one']] });
            assert.strictEqual(fresh.status, 409, 'a new repair still needs a stop to repair');
            assert.strictEqual((await t.get(`${base}/${encodeURIComponent(ROUTINE.name)}`, { as: kim })).json().versions.length, 2);
        });

        await check('a version a later approved one replaced offers no repair and is not repaired: that would bring back its steps', async () => {
            // Version 2 is in use; a late run of version 1 stops at save. Repairing version 1 now would make version 3 from
            // version 1's steps, and approving it would quietly undo version 2.
            const late = await post(`${v(1)}/receipt`, { state: 'held', hold: 'not_found', at: 'save', counts: [0] });
            assert.strictEqual(late.status, 200, late.text);
            assert.strictEqual(late.json().repair, null, 'no repair on offer for a version no longer in use');
            const stale = await post(`${v(1)}/repair`, { step: 'save', match: [['#from-a-stale-client']] });
            assert.strictEqual(stale.status, 409, stale.text);
            assert.strictEqual(stale.json().code, 'actor.routine.conflict');
            assert.match(stale.json().detail, /Version 2 is the one in use now/);
            assert.deepStrictEqual((await t.get(`${base}/${encodeURIComponent(ROUTINE.name)}`, { as: kim })).json().versions.map((x) => x.version), [2, 1], 'nothing kept');
            const retry = await post(`${v(1)}/repair`, { step: 'save', match: [['form#note button[type=submit]']] });
            assert.strictEqual(retry.status, 200, 'the retry of the repair that made version 2 is still that version');
            assert.strictEqual(retry.json().version.version, 2);
        });

        await check('a routine named "." or ".." is refused: its address would lose that segment, so it could never be approved', async () => {
            for (const name of ['.', '..']) {
                const r = await post(base, { routine: { ...ROUTINE, name } });
                assert.strictEqual(r.status, 422, `${name}: ${r.text}`);
                assert.strictEqual(r.json().code, 'actor.routine.invalid');
            }
            assert.strictEqual((await post(base, { routine: { ...ROUTINE, name: '...' } })).status, 201, 'three dots are a plain segment');
        });

        await check('a step or routine with a field Actor does not read (a typed value, a password) is refused, never stored', async () => {
            const owner = `user:${kim.subject}`;
            const name = 'Sign in';
            const fill = { id: 'pw', do: 'fill', input: 'note', match: [['input[type=password]']] };
            const save = ROUTINE.steps[1];
            for (const [why, routine] of [
                ['a fill step\'s value', { ...ROUTINE, name, steps: [{ ...fill, value: 'hunter2-secret' }, save] }],
                ['a fill step\'s text', { ...ROUTINE, name, steps: [{ ...fill, text: 'hunter2-secret' }, save] }],
                ['a click step\'s input', { ...ROUTINE, name, steps: [fill, { ...save, input: 'note' }] }],
                ['a field on the routine', { ...ROUTINE, name, password: 'hunter2-secret' }],
                // An empty field name first: it is a field Actor does not read too, and it must not hide the one after it.
                ['a fill step\'s value after an empty field name', { ...ROUTINE, name, steps: [{ ...fill, '': 'x', value: 'hunter2-secret' }, save] }],
                ['a field on the routine after an empty field name', { ...ROUTINE, name, '': 'x', password: 'hunter2-secret' }],
            ]) {
                const r = await post(base, { routine });
                assert.strictEqual(r.status, 422, `${why}: ${r.text}`);
                assert.strictEqual(r.json().code, 'actor.routine.invalid');
                assert.ok(!r.text.includes('hunter2'), `${why}: the refusal does not echo the value`);
            }
            assert.strictEqual(Number(await s.db.value('SELECT count(*) FROM actor_routine_versions WHERE owner = $1 AND name = $2', [owner, name])), 0, 'nothing kept');
            const ok = await post(base, { routine: { ...ROUTINE, name, steps: [fill, save] } });
            assert.strictEqual(ok.status, 201, 'the same routine with only the fields Actor reads is kept');
            assert.ok(!JSON.stringify(await s.db.many('SELECT routine FROM actor_routine_versions WHERE owner = $1', [owner])).includes('hunter2'));
        });

        await check('two identical repairs at the same moment make one version, not two: the second meets the first in the insert', async () => {
            const owner = `user:${kim.subject}`;
            const name = 'Overlap';
            const call = { owner, agentId: agent.id, name, version: 1, step: 'save', match: [['#overlap-save']] };
            assert.strictEqual((await routines.record(s, { owner, agentId: agent.id, routine: { ...ROUTINE, name } })).created, true);
            assert.strictEqual((await routines.approve(s, { owner, agentId: agent.id, name, version: 1 })).row.state, 'approved');
            assert.notStrictEqual((await routines.report(s, { owner, agentId: agent.id, receipt: { routine: name, version: 1, state: 'held', hold: 'not_found', at: 'save' } })).repair, null);
            // The first request has looked for the same repair and found none; the second runs whole before the first reads
            // the newest number (which is now the second's version) and inserts.
            let second = null;
            const slow = { ...s, db: new Proxy(s.db, { get: (db, k) => (k === 'value' ? async (sql, args) => {
                if (!second && /max\(version\)/.test(sql)) second = await routines.repair(s, call);
                return db.value(sql, args);
            } : (typeof db[k] === 'function' ? db[k].bind(db) : db[k])) }) };
            const first = await routines.repair(slow, call);
            assert.strictEqual(second.created, true, JSON.stringify(second));
            assert.strictEqual(Number(second.row.version), 2);
            assert.ok(!first.error, JSON.stringify(first));
            assert.strictEqual(first.created, false, 'the first is the version the second made');
            assert.strictEqual(Number(first.row.version), 2);
            const kept = await s.db.many('SELECT version, repair_of FROM actor_routine_versions WHERE owner = $1 AND agent_id = $2 AND name = $3 ORDER BY version', [owner, agent.id, name]);
            assert.deepStrictEqual(kept.map((x) => [Number(x.version), x.repair_of == null ? null : Number(x.repair_of)]), [[1, null], [2, 1]], 'no version 3');
            // A different repair of the same stop is still its own next version.
            const other = await routines.repair(s, { ...call, match: [['#overlap-other']] });
            assert.deepStrictEqual([other.created, Number(other.row.version)], [true, 3]);
        });

        await check('an agent or version deleted while a request waited is no such routine, never a server error or a stray row', async () => {
            const owner = `user:${kim.subject}`;
            const gone = (await personal.create(s, t.config, owner, { name: 'Gone', instructions: 'Soon deleted.', mode: 'balanced', budget_per_run_usd: 0.05, daily_runs_max: 20, schedule: 'off', status: 'active' })).row;
            assert.strictEqual((await routines.record(s, { owner, agentId: gone.id, routine: ROUTINE })).created, true);
            assert.strictEqual((await routines.approve(s, { owner, agentId: gone.id, name: ROUTINE.name, version: 1 })).row.state, 'approved');
            // Each write meets a row that went between the request's read and its write (the agent deleted meanwhile).
            const read = await routines.list(s, owner, gone.id, ROUTINE.name);
            const vanishing = { ...s, db: new Proxy(s.db, { get: (db, k) => (k === 'maybe' ? async (sql, args) => (/^\s*(UPDATE|INSERT)/.test(sql) ? (await db.query('DELETE FROM actor_agents WHERE id = $1', [gone.id]), db.maybe(sql, args)) : db.maybe(sql, args)) : (typeof db[k] === 'function' ? db[k].bind(db) : db[k])) }) };
            assert.strictEqual(read.versions.length, 1);
            const done = await routines.report(vanishing, { owner, agentId: gone.id, receipt: { routine: ROUTINE.name, version: 1, state: 'done' } });
            assert.strictEqual(done.status, 404, JSON.stringify(done));
        });

        await check('a version recorded for an agent deleted after the request looked it up is no such agent, not a 500', async () => {
            const owner = `user:${kim.subject}`;
            const gone = (await personal.create(s, t.config, owner, { name: 'Gone too', instructions: 'Soon deleted.', mode: 'balanced', budget_per_run_usd: 0.05, daily_runs_max: 20, schedule: 'off', status: 'active' })).row;
            await s.db.query('DELETE FROM actor_agents WHERE id = $1', [gone.id]);
            const again = await routines.record(s, { owner, agentId: gone.id, routine: ROUTINE });
            assert.strictEqual(again.status, 404, 'a version for an agent that is gone is not kept (nor a foreign-key error)');
            assert.strictEqual(Number(await s.db.value('SELECT count(*) FROM actor_routine_versions WHERE agent_id = $1', [gone.id])), 0);
        });
    } finally {
        await t.close();
    }
    done();
})();
