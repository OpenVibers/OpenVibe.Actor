'use strict';
/**
 * Forget means forgotten (plan item 19, "a confirmed Forget must invalidate the saved copies").
 *
 * The night's tidy (HO5) keeps a few words about each note it changed: the merged text, or why it retired a note. When
 * the person deletes a note, from any of the places a note can be deleted (/memory, the agent's page, the token API,
 * "Forget everything"), those words go too, and they are no longer in the account export. A change whose note was
 * deleted is no longer undoable: an Undo would drop the note the merge made and bring nothing back. A note deleted while
 * the night's model is still thinking is not merged into a new note. Changes made before this release are cleaned once
 * by migrations/0106_actor_memory_forgotten.sql.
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
    // Each check has its own agent; the ones before it go, so the owner's agent cap is never reached.
    const makeAgent = async () => (await s.db.query('DELETE FROM actor_agents WHERE owner = $1 AND NOT is_vibe', [own]), await personal.create(s, t.ctx.config, own, {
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

        await check('a note rewritten while the night\'s model is thinking is not merged: its old words do not come back', async () => {
            const agent = await makeAgent();
            const a = await note(agent, 'MARKER-FOXTROT the person walks the dog at six.');
            const b = await note(agent, 'The dog walk is at six.');
            await note(agent, 'The person likes trains.');
            let edited = false;
            models.set(async () => {
                if (!edited) { edited = true; assert.ok(!(await memory.edit(s, own, a, { text: 'The person walks the dog.' })).error, 'the person rewrites it while the call is out'); }
                return { changes: [{ kind: 'merge', sources: [a, b], text: 'MARKER-FOXTROT the dog walk is at six.' }] };
            });
            await s.db.query('UPDATE actor_memory_tidy SET next_due_at = $1 WHERE owner = $2', [PAST, own]);
            await tidy.runDue(t.ctx, { now: Date.now() });
            const rows = await memory.forAgent(s, own, agent.id);
            assert.strictEqual(rows.filter((r) => /MARKER-FOXTROT/.test(r.text)).length, 0, 'the words the person took out stay out');
            assert.strictEqual(rows.find((r) => r.id === a).status, 'active', 'the rewritten note is untouched');
            assert.strictEqual((await tidy.changes(s, own, { agentId: agent.id })).length, 0, 'no change was made');
        });

        await check('a note pinned by hand while the night\'s model is thinking is left alone', async () => {
            const agent = await makeAgent();
            const a = await note(agent, 'The person takes the train at eight.');
            await note(agent, 'The person likes trains.');
            await note(agent, 'The person drinks tea.');
            let pinned = false;
            models.set(async () => {
                if (!pinned) { pinned = true; assert.ok(await memory.pin(s, own, a, { by: 'person' }), 'the person pins it while the call is out'); }
                return { changes: [{ kind: 'retire', id: a, reason: 'stale' }] };
            });
            await s.db.query('UPDATE actor_memory_tidy SET next_due_at = $1 WHERE owner = $2', [PAST, own]);
            await tidy.runDue(t.ctx, { now: Date.now() });
            const row = await memory.get(s, own, a);
            assert.strictEqual(row.status, 'active', 'a note the person pinned is never retired');
            assert.strictEqual((await tidy.changes(s, own, { agentId: agent.id })).length, 0, 'no change was made');
        });

        await check('a night whose notes were deleted while the model was thinking writes no diary from them', async () => {
            const agent = await makeAgent();
            const a = await note(agent, 'MARKER-GOLF the person takes insulin at eight.');
            await note(agent, 'The person likes trains.');
            await note(agent, 'The person drinks tea.');
            let deleted = false;
            models.set(async () => {
                if (!deleted) { deleted = true; assert.strictEqual((await memory.forget(s, own, { agentId: agent.id })).length, 3, 'Forget everything while the call is out'); }
                return { changes: [], diary: 'I learned MARKER-GOLF the person takes insulin at eight. I also learned they like trains.' };
            });
            await s.db.query('UPDATE actor_memory_tidy SET next_due_at = $1 WHERE owner = $2', [PAST, own]);
            await tidy.runDue(t.ctx, { now: Date.now() });
            assert.strictEqual(await memory.get(s, own, a), null);
            assert.strictEqual((await tidy.diary(s, own, { agentId: agent.id })).length, 0, 'no diary entry carries the forgotten words');
            const night = await tidy.lastRun(s, own, { agentId: agent.id });
            assert.ok(!night || !night.diary, 'nor does the night\'s record');
        });

        await check('Forget everything and the night take the agent\'s lock first, so a merge made meanwhile is deleted too', async () => {
            const agent = await makeAgent();
            const a = await note(agent, 'The person walks the dog at six.');
            const b = await note(agent, 'The dog walk is at six.');
            const seen = [];
            const orig = { query: s.db.query, maybe: s.db.maybe, many: s.db.many };
            for (const k of Object.keys(orig)) s.db[k] = function (sql, ...rest) { seen.push(String(sql).replace(/\s+/g, ' ')); return orig[k].call(this, sql, ...rest); };
            const firstLock = () => seen.findIndex((q) => /FROM actor_agents WHERE id = \$1 AND owner = \$2 FOR UPDATE/.test(q));
            try {
                const notes = await tidy.candidateNotes(s, own, agent.id);
                seen.length = 0;
                await s.tx(() => tidy.applyProposal(s, { owner: own, agentId: agent.id, notes, proposal: { changes: [] } }));
                const notesRead = seen.findIndex((q) => /FROM actor_agent_memory/.test(q));
                assert.ok(firstLock() >= 0 && firstLock() < notesRead, 'the night locks the agent before it reads its notes');
                seen.length = 0;
                await memory.forget(s, own, { agentId: agent.id });
                const del = seen.findIndex((q) => /^DELETE FROM actor_agent_memory/.test(q));
                assert.ok(firstLock() >= 0 && firstLock() < del, 'Forget everything waits on the same lock before it deletes');
            } finally {
                Object.assign(s.db, orig);
            }
            assert.strictEqual(await memory.get(s, own, a), null);
            assert.strictEqual(await memory.get(s, own, b), null);
        });

        // A table with no rows of the person is not a file in the export.
        const exportedFile = async (name) => {
            const file = (await accountData.create({ db: s.db, log: console }).exportPart(u.subject)).files.find((f) => f.name === name);
            return file ? JSON.stringify(file.content) : '';
        };
        const diaryRows = async (agent) => s.db.many('SELECT id, text, deleted_at FROM actor_memory_diary WHERE owner = $1 AND agent_id = $2', [own, agent.id]);
        /** One agent with three notes and a night that retells the first in its diary. */
        const diarised = async (marker) => {
            const agent = await makeAgent();
            const ids = [
                await note(agent, `${marker} the person is allergic to nuts.`),
                await note(agent, 'The person likes trains.'),
                await note(agent, 'The person drinks tea.'),
            ];
            models.set(() => ({ changes: [], diary: `I learned ${marker} the person is allergic to nuts. They also like trains.` }));
            await s.db.query('UPDATE actor_memory_tidy SET next_due_at = $1 WHERE owner = $2', [PAST, own]);
            await tidy.runDue(t.ctx, { now: Date.now() });
            assert.strictEqual((await tidy.diary(s, own, { agentId: agent.id })).length, 1, 'the night wrote a diary');
            assert.match((await tidy.lastRun(s, own, { agentId: agent.id })).diary, new RegExp(marker));
            return { agent, ids };
        };

        await check('deleting a note the diary was written from takes the diary out of /memory and the export', async () => {
            const { agent, ids } = await diarised('MARKER-INDIA');
            assert.match(await exportedFile('agent-diary.json'), /MARKER-INDIA/, 'before: the diary is in the export');
            assert.match(await exportedFile('agent-memory-nights.json'), /MARKER-INDIA/, 'and the night\'s copy');
            const later = await note(agent, 'The person reads on Sundays.');
            assert.ok(await memory.remove(s, own, later));
            assert.strictEqual((await tidy.diary(s, own, { agentId: agent.id })).length, 1, 'a note the diary was not written from leaves it alone');
            const del = await t.get(`/memory/${ids[0]}/delete`, { as: u, method: 'POST', form: { tab: 'active' }, headers: SAME });
            assert.strictEqual(del.status, 303);
            assert.strictEqual((await diaryRows(agent)).length, 0, 'the diary entry is gone, not only hidden');
            assert.strictEqual((await tidy.lastRun(s, own, { agentId: agent.id })).diary, null, 'the night keeps no copy');
            assert.doesNotMatch(await exportedFile('agent-diary.json'), /MARKER-INDIA/);
            assert.doesNotMatch(await exportedFile('agent-memory-nights.json'), /MARKER-INDIA/);
            assert.doesNotMatch((await t.get('/memory', { as: u })).text, /MARKER-INDIA/);
        });

        await check('Forget everything takes every diary entry of the agent, even one edited or deleted by hand', async () => {
            const { agent } = await diarised('MARKER-JULIET');
            const [entry] = await tidy.diary(s, own, { agentId: agent.id });
            assert.ok(!(await tidy.editDiary(s, own, entry.id, 'MARKER-JULIET I learned about nuts. I also learned about trains.')).error);
            assert.ok(!(await tidy.deleteDiary(s, own, entry.id)).error, 'deleted by hand: hidden, still in the export');
            assert.match(await exportedFile('agent-diary.json'), /MARKER-JULIET/);
            const out = await t.get(`/me/agents/${agent.id}/forget`, { as: u, method: 'POST', form: {}, headers: SAME });
            assert.strictEqual(out.status, 303);
            assert.strictEqual((await diaryRows(agent)).length, 0);
            assert.strictEqual((await tidy.lastRun(s, own, { agentId: agent.id })).diary, null);
            assert.doesNotMatch(await exportedFile('agent-diary.json'), /MARKER-JULIET/);
        });

        await check('a diary entry an older release wrote (no note list) goes when an older note of its agent is deleted', async () => {
            const agent = await makeAgent();
            const gone = await note(agent, 'The person is allergic to nuts.');
            const born = new Date(Date.now() + 1000).toISOString();
            const entry = (id, at) => s.db.query('INSERT INTO actor_memory_diary (id, owner, agent_id, text, created_at) VALUES ($1,$2,$3,$4,$5)',
                [id, own, agent.id, `${id} I learned about nuts. I also learned about trains.`, at]);
            await entry('dia_prev_after', born);
            await entry('dia_prev_before', PAST);
            assert.ok(await memory.remove(s, own, gone));
            assert.deepStrictEqual((await diaryRows(agent)).map((r) => r.id), ['dia_prev_before'], 'the entry written after the note goes; one written before it stays');
        });

        await check('a note the agent\'s full memory lets go of takes the diary written from it too', async () => {
            const { agent, ids } = await diarised('MARKER-KILO');
            for (let i = (await memory.forAgent(s, own, agent.id)).length; i < memory.MAX_PER_AGENT; i += 1) await note(agent, `Filler note ${i} about the week.`);
            assert.strictEqual((await tidy.diary(s, own, { agentId: agent.id })).length, 1, 'a full memory alone leaves the diary');
            await note(agent, 'The person walks to work.');
            assert.strictEqual(await memory.get(s, own, ids[0]), null, 'the oldest note went to make room');
            assert.strictEqual((await diaryRows(agent)).length, 0, 'and the diary written from it');
            assert.strictEqual((await tidy.lastRun(s, own, { agentId: agent.id })).diary, null, 'and the night\'s copy');
            assert.doesNotMatch(await exportedFile('agent-diary.json'), /MARKER-KILO/);
            assert.doesNotMatch(await exportedFile('agent-memory-nights.json'), /MARKER-KILO/);
        });

        await check('a diary whose note the previous release deleted is cleaned by the sweep; an undone merge keeps its diary', async () => {
            const { agent, ids } = await diarised('MARKER-LIMA');
            await s.db.query('DELETE FROM actor_agent_memory WHERE id = $1', [ids[0]]); // the previous release: no diary scrub
            await memory.scrubTraces(s, own, [ids[0]]);
            const undone = 'mem_01KPZZZZZZZZZZZZZZZZZZZZZX';
            await s.db.query(`INSERT INTO actor_memory_changes (id, owner, agent_id, kind, note_ids, result_id, detail, before_state, created_at, undone_at)
                VALUES ('mch_lima_undone', $1, $2, 'merge', $3::jsonb, $4, NULL, '[]'::jsonb, $5, $5)`, [own, agent.id, JSON.stringify([ids[1]]), undone, s.iso()]);
            const entry = (id, noteIds) => s.db.query('INSERT INTO actor_memory_diary (id, owner, agent_id, text, created_at, note_ids) VALUES ($1,$2,$3,$4,$5,$6::jsonb)',
                [id, own, agent.id, `${id} I learned about trains. I also learned about tea.`, s.iso(), noteIds == null ? null : JSON.stringify(noteIds)]);
            await entry('dia_lima_undone', [undone, ids[1]]);
            await entry('dia_lima_there', [ids[1], ids[2]]);
            await entry('dia_lima_legacy', null);
            assert.ok(await memory.scrubForgotten(s) >= 1);
            const left = (await diaryRows(agent)).map((r) => r.id).sort();
            assert.deepStrictEqual(left, ['dia_lima_legacy', 'dia_lima_there', 'dia_lima_undone'], 'only the entry whose note was deleted goes');
            assert.strictEqual((await tidy.lastRun(s, own, { agentId: agent.id })).diary, null, 'and the night\'s copy of it');
            assert.doesNotMatch(await exportedFile('agent-diary.json'), /MARKER-LIMA/);
            assert.doesNotMatch(await exportedFile('agent-memory-nights.json'), /MARKER-LIMA/);
        });

        await check('a note the previous release deleted after the migration ran is cleaned by the sweep', async () => {
            const agent = await makeAgent();
            const kept = await note(agent, 'The person likes trains.');
            const gone = await note(agent, 'MARKER-HOTEL the person lives on Elm street.');
            await s.db.query(`INSERT INTO actor_memory_changes (id, owner, agent_id, kind, note_ids, result_id, detail, before_state, created_at)
                VALUES ('mch_prev_release', $1, $2, 'retire', $3::jsonb, NULL, 'MARKER-HOTEL moved', '[]'::jsonb, $4)`, [own, agent.id, JSON.stringify([gone]), s.iso()]);
            await s.db.query('DELETE FROM actor_agent_memory WHERE id = $1', [gone]); // the previous release: no scrub
            assert.strictEqual(await memory.scrubForgotten(s), 1);
            assert.strictEqual((await s.db.maybe("SELECT detail FROM actor_memory_changes WHERE id = 'mch_prev_release'")).detail, null);
            assert.ok(await memory.get(s, own, kept));
            const stops = tidy.startJobs({ ...t.ctx, config: { ...t.ctx.config, nodeEnv: 'production', drill: false } }, { log: { warn() {} } });
            try { assert.strictEqual(stops.length, 2, 'the sweep runs beside the night in production'); } finally { for (const stop of stops) stop(); }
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
            await s.db.query(fs.readFileSync(path.join(__dirname, '..', 'migrations', '0106_actor_memory_forgotten.sql'), 'utf8'));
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
