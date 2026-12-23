'use strict';
/**
 * Forget means forgotten (plan item 19, "a confirmed Forget must invalidate the saved copies").
 *
 * The night's tidy (HO5) keeps a few words about each note it changed: the merged text, or why it retired a note. When
 * the person deletes a note, from any of the places a note can be deleted (/memory, the agent's page, the token API,
 * "Forget everything"), those words go too, and they are no longer in the account export. A change whose note was
 * deleted is no longer undoable: an Undo would drop the note the merge made and bring nothing back. A note deleted while
 * the night's model is still thinking is not merged into a new note. Changes made before this release are cleaned once
 * by migrations/0092_actor_memory_forgotten.sql.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/boot');
const memory = require('../server/memory');
const tidy = require('../server/memory/tidy');
const personal = require('../server/agents/personal');
const accountData = require('../server/identity/account-data');

const SAME = { 'sec-fetch-site': 'same-origin' };
const PAST = '2020-01-01T00:00:00.000Z';

function fakeModels() {
    let answer = () => ({});
    return {
        calls: 0,
        set(fn) { answer = fn; },
        resolve(tier) { return { tier, provider: 'fake', model: 'fake-1', family: 'fake', available: true, reason: null }; },
        async warm() {},
        async chat(req) {
            this.calls += 1;
            const text = JSON.stringify(await answer(req));
            return { message: { role: 'assistant', content: text }, text, toolCalls: [], cost_usd: 0, model: 'fake-1', provider: 'fake', family: 'fake', latency_class: req.latency || null };
        },
    };
}

(async () => {
    const models = fakeModels();
    const t = await boot({ models });
    const u = t.network.addUser('forget-person');
    const own = `user:${u.subject}`;
    const { s } = t.ctx;
    await tidy.setEnabled(s, own, true, Date.now());

    let n = 0;
    const makeAgent = async () => (await personal.create(s, t.ctx.config, own, {
        name: `Helper ${++n}`, instructions: 'Help with the day.', mode: 'balanced', budget_per_run_usd: 0.01, daily_runs_max: 1, schedule: 'off', status: 'active',
    })).row;
    const note = async (agent, text) => {
        const out = await memory.add(s, { owner: own, agentId: agent.id, text, source: 'agent', status: 'active' });
        if (out.error) throw new Error(out.error);
        return out.row.id;
    };
    const diary = 'I merged two notes. I retired an old one.';
    /** One agent with four notes, and a night that merges the first two and retires the third. */
    const tidied = async () => {
        const agent = await makeAgent();
        const ids = [
            await note(agent, 'MARKER-ALPHA the person drinks green tea.'),
            await note(agent, 'MARKER-ALPHA the person likes green tea.'),
            await note(agent, 'MARKER-BRAVO the old office is on floor two.'),
            await note(agent, 'The person likes trains.'),
        ];
        models.set(() => ({
            changes: [
                { kind: 'merge', sources: [ids[0], ids[1]], text: 'MARKER-ALPHA the person likes green tea.' },
                { kind: 'retire', id: ids[2], reason: 'MARKER-BRAVO a newer note says it' },
            ],
            diary,
        }));
        await s.db.query('UPDATE actor_memory_tidy SET next_due_at = $1 WHERE owner = $2', [PAST, own]);
        await tidy.runDue(t.ctx, { now: Date.now() });
        const changes = await tidy.changes(s, own, { agentId: agent.id, limit: 10 });
        const merge = changes.find((c) => c.kind === 'merge');
        const retire = changes.find((c) => c.kind === 'retire');
        assert.ok(merge && retire, 'the night made a merge and a retire');
        assert.ok(merge.detail && retire.detail, 'and kept a few words about each');
        return { agent, ids, merge, retire };
    };
    const changeOf = async (id) => (await tidy.changes(s, own, { limit: 100 })).find((c) => c.id === id);
    const exported = async () => JSON.stringify((await accountData.create({ db: s.db, log: console }).exportPart(u.subject)).files
        .find((f) => f.name === 'agent-memory-changes.json').content);

    try {
        await check('deleting the merged note on /memory takes its words out of the change log and the export', async () => {
            const { merge, retire } = await tidied();
            assert.match(await exported(), /MARKER-ALPHA/, 'before: the merged text is in the export');
            const del = await t.get(`/memory/${merge.result_id}/delete`, { as: u, method: 'POST', form: { tab: 'active' }, headers: SAME });
            assert.strictEqual(del.status, 303);
            assert.strictEqual((await changeOf(merge.id)).detail, null, 'the merged text is gone');
            assert.ok((await changeOf(retire.id)).detail, 'a change about another note keeps its words');
            assert.doesNotMatch(await exported(), /MARKER-ALPHA/, 'and it is not in the export');
        });

        await check('deleting a source on the agent\'s page: Undo is refused and the merged note stays', async () => {
            const { agent, ids, merge } = await tidied();
            const del = await t.get(`/me/agents/${agent.id}/memory/${ids[0]}/delete`, { as: u, method: 'POST', form: {}, headers: SAME });
            assert.strictEqual(del.status, 303);
            const change = await changeOf(merge.id);
            assert.strictEqual(change.detail, null, 'the words about it are gone');
            assert.strictEqual(change.forgotten, true);
            assert.strictEqual(change.undoable, false, 'no Undo is offered');
            const out = await tidy.undo(s, own, merge.id, { now: Date.now() });
            assert.strictEqual(out.status, 409);
            assert.match(out.error, /was deleted/);
            assert.ok(await memory.get(s, own, merge.result_id), 'the note the merge made is still there');
            assert.strictEqual((await memory.get(s, own, ids[1])).status, 'archived', 'and the other source is as it was');
            assert.strictEqual(await memory.get(s, own, ids[0]), null, 'the deleted note stays deleted');
            const page = await t.get('/memory', { as: u });
            assert.match(page.text, /a note in it was deleted/);
            assert.ok(!page.text.includes(`/memory/changes/${merge.id}/undo`), 'no Undo on /memory');
            const agentPage = await t.get(`/me/agents/${agent.id}`, { as: u });
            assert.match(agentPage.text, /a note in it was deleted/);
            assert.ok(!agentPage.text.includes(`/changes/${merge.id}/undo`), 'nor on the agent\'s page');
            const posted = await t.get(`/memory/changes/${merge.id}/undo`, { as: u, method: 'POST', form: {}, headers: SAME });
            assert.strictEqual(posted.status, 303);
            assert.ok(await memory.get(s, own, merge.result_id), 'a posted Undo changes nothing');
        });

        await check('the token API: one note, then Forget everything, take the words with them', async () => {
            const { agent, ids, retire, merge } = await tidied();
            const one = await t.get(`/api/v1/me/agents/${agent.id}/memory/${ids[2]}`, { as: u, method: 'DELETE', headers: SAME });
            assert.strictEqual(one.status, 204);
            assert.strictEqual((await changeOf(retire.id)).detail, null, 'the retire reason is gone');
            assert.ok((await changeOf(merge.id)).detail, 'the merge is about other notes');
            const all = await t.get(`/api/v1/me/agents/${agent.id}/memory`, { as: u, method: 'DELETE', headers: SAME });
            assert.strictEqual(all.status, 204);
            assert.strictEqual((await changeOf(merge.id)).detail, null, 'everything forgotten');
            assert.strictEqual((await memory.forAgent(s, own, agent.id)).length, 0);
        });

        await check('Forget everything on the agent\'s page takes the words too', async () => {
            const { agent, merge, retire } = await tidied();
            const out = await t.get(`/me/agents/${agent.id}/forget`, { as: u, method: 'POST', form: {}, headers: SAME });
            assert.strictEqual(out.status, 303);
            assert.strictEqual((await changeOf(merge.id)).detail, null);
            assert.strictEqual((await changeOf(retire.id)).detail, null);
            assert.strictEqual((await changeOf(merge.id)).undoable, false);
        });

        await check('a note deleted while the night\'s model is thinking is not merged into a new note', async () => {
            const agent = await makeAgent();
            const a = await note(agent, 'MARKER-CHARLIE the person walks the dog at six.');
            const b = await note(agent, 'MARKER-CHARLIE the dog walk is at six.');
            await note(agent, 'The person likes trains.');
            let deleted = false;
            models.set(async () => {
                if (!deleted) { deleted = true; assert.ok(await memory.remove(s, own, a), 'the person deletes it while the call is out'); }
                return { changes: [{ kind: 'merge', sources: [a, b], text: 'MARKER-CHARLIE the dog walk is at six.' }], diary };
            });
            await s.db.query('UPDATE actor_memory_tidy SET next_due_at = $1 WHERE owner = $2', [PAST, own]);
            await tidy.runDue(t.ctx, { now: Date.now() });
            const rows = await memory.forAgent(s, own, agent.id);
            assert.strictEqual(rows.filter((r) => /MARKER-CHARLIE/.test(r.text)).length, 1, 'no merged note carries the deleted words');
            assert.strictEqual(rows.find((r) => r.id === b).status, 'active', 'the other note is untouched');
            assert.strictEqual((await tidy.changes(s, own, { agentId: agent.id })).length, 0, 'no change was made');
        });

        await check('the migration cleans changes made before this release, and keeps an undone merge', async () => {
            const agent = await makeAgent();
            const kept = await note(agent, 'The person likes trains.');
            const gone = 'mem_01KPZZZZZZZZZZZZZZZZZZZZZZ';
            const gone2 = 'mem_01KPZZZZZZZZZZZZZZZZZZZZZY';
            const row = (id, kind, noteIds, result, detail, undone = null) => s.db.query(`INSERT INTO actor_memory_changes
                (id, owner, agent_id, kind, note_ids, result_id, detail, before_state, created_at, undone_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,'[]'::jsonb,$8,$9)`,
            [id, own, agent.id, kind, JSON.stringify(noteIds), result, detail, s.iso(), undone]);
            await row('mch_old_source', 'merge', [gone, kept], kept, 'MARKER-DELTA source deleted');
            await row('mch_old_result', 'merge', [kept], gone2, 'MARKER-DELTA result deleted');
            await row('mch_old_undone', 'merge', [kept], gone2, 'MARKER-ECHO undone merge', s.iso());
            await row('mch_old_fine', 'retire', [kept], null, 'MARKER-ECHO still here');
            await s.db.query(fs.readFileSync(path.join(__dirname, '..', 'migrations', '0092_actor_memory_forgotten.sql'), 'utf8'));
            const detail = async (id) => (await s.db.maybe('SELECT detail FROM actor_memory_changes WHERE id = $1', [id])).detail;
            assert.strictEqual(await detail('mch_old_source'), null);
            assert.strictEqual(await detail('mch_old_result'), null);
            assert.strictEqual(await detail('mch_old_undone'), 'MARKER-ECHO undone merge', 'an undo is not a deletion by the person');
            assert.strictEqual(await detail('mch_old_fine'), 'MARKER-ECHO still here');
        });
    } finally {
        await t.close();
    }
    done();
})();
