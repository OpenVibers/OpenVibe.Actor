'use strict';
/**
 * The shared work log (plan item 84, the ladder's peer rung): long-lived leads — the person's personal
 * agents, and the person — append to ONE log per team, newest first. Entries are append-only: nobody edits
 * or deletes a line. Any participant can mark a line disputed when two leads disagree; settling it
 * (arbitration) is the team owner's alone, and the resolution is kept beside the entries it settles, so
 * the disagreement and its answer stay readable together.
 *
 * Access mirrors the day teams (owner-scoped): the log's owner is the team owner; an agent author must be
 * that owner's own agent. HTTP routes (day/routes.js) are the person's surface — append-as-person,
 * dispute, settle. Agents append through this module from their runs (the tool wiring is a later slice).
 */
const fail = (text, status = 422) => { throw Object.assign(new Error(text), { status, code: 'actor.day.invalid' }); };
const TEAM = /^[A-Za-z0-9._-]{1,80}$/;
const ID = /^wl_[0-9A-HJKMNP-TV-Z]{26}$/;
const KEY = /^[A-Za-z0-9._:-]{8,128}$/; // the same shape runs-api accepts

function createWorklog(ctx) {
    const s = ctx.s;

    function teamOf(teamId) {
        if (typeof teamId !== 'string' || !TEAM.test(teamId)) fail('Name the team (letters, numbers, dots, dashes or underscores, up to 80).');
        return teamId;
    }
    function textOf(text, what = 'Write the log entry', max = 2000) {
        if (typeof text !== 'string' || !text.trim()) fail(`${what} (1-${max} characters).`);
        if (text.length > max) fail(`${what} (1-${max} characters).`);
        return text.trim();
    }

    // seq is the internal ordering column: it never leaves the module (responses and cursors carry ids),
    // and neither does the caller's idempotency key.
    const pub = (row) => { if (!row) return row; const { seq, idem_key, ...rest } = row; return rest; };

    // An idempotency key makes a retry safe: the log is append-only, so a second line from a double click or
    // a resent request could never be removed. The same key from the same owner answers with the line it
    // already wrote; the same key naming a different line is a 409, never a silent replay of the wrong one.
    async function append(owner, { team_id, agent_id = null, text, idempotency_key = null } = {}) {
        const teamId = teamOf(team_id);
        const body = textOf(text);
        const key = idempotency_key == null || idempotency_key === '' ? null : idempotency_key;
        if (key != null && (typeof key !== 'string' || !KEY.test(key))) fail('An idempotency key is 8-128 letters, numbers, dots, colons, dashes or underscores.');
        let kind = 'person';
        if (agent_id != null) {
            const agent = await s.db.maybe('SELECT id FROM actor_agents WHERE id = $1 AND owner = $2', [agent_id, owner]);
            if (!agent) fail('No such agent of yours.', 404);
            kind = 'agent';
        }
        const row = {
            id: s.newId('wl'), owner, team_id: teamId, agent_id: agent_id || null, author_kind: kind,
            text: body, state: 'open', resolution: null, created_at: s.iso(), settled_at: null,
        };
        const [made] = await s.db.many(
            'INSERT INTO actor_work_log (id, owner, team_id, agent_id, author_kind, text, state, resolution, created_at, settled_at, idem_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (owner, idem_key) WHERE idem_key IS NOT NULL DO NOTHING RETURNING id',
            [row.id, row.owner, row.team_id, row.agent_id, row.author_kind, row.text, row.state, row.resolution, row.created_at, row.settled_at, key]);
        if (made) return pub(row);
        const had = await s.db.maybe('SELECT * FROM actor_work_log WHERE owner = $1 AND idem_key = $2', [owner, key]);
        if (!had || had.team_id !== row.team_id || had.text !== row.text || (had.agent_id || null) !== row.agent_id) {
            fail('That idempotency key was already used for another line.', 409);
        }
        return pub(had);
    }

    // Newest first, paged by an entry-id cursor (resolved to its seq inside this owner+team scope —
    // a cursor from another team, or garbage, is a 422, never a raw seq or a BIGINT reaching SQL):
    // without paging, the 101st line pushes the oldest (and its resolution) out of reach. Order is
    // seq, not id/created_at, so lines appended in the same millisecond still read back in append order.
    async function list(owner, teamId, { limit = 100, before = null } = {}) {
        const team = teamOf(teamId);
        const lim = Number(limit);
        if (!Number.isInteger(lim) || lim < 1 || lim > 200) fail('A page is 1-200 lines.');
        const where = ['owner = $1', 'team_id = $2'];
        const args = [owner, team];
        if (before != null && String(before) !== '') {
            if (typeof before !== 'string' || !ID.test(before)) fail('That page cursor is not one of ours.');
            const anchor = await s.db.maybe('SELECT seq FROM actor_work_log WHERE id = $1 AND owner = $2 AND team_id = $3', [before, owner, team]);
            if (!anchor) fail('That page cursor is not one of ours.');
            args.push(anchor.seq); where.push(`seq < $${args.length}`);
        }
        args.push(lim + 1);
        const rows = await s.db.many(`SELECT * FROM actor_work_log WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT $${args.length}`, args);
        const items = rows.slice(0, lim);
        return { items: items.map(pub), next_cursor: rows.length > lim ? items[items.length - 1].id : null };
    }

    async function detail(owner, teamId, id) {
        return pub(await ownEntry(owner, teamId, id));
    }

    async function ownEntry(owner, teamId, id) {
        const team = teamOf(teamId);
        if (typeof id !== 'string' || !ID.test(id)) fail('No such work log entry.', 404);
        const row = await s.db.maybe('SELECT * FROM actor_work_log WHERE id = $1 AND owner = $2 AND team_id = $3', [id, owner, team]);
        if (!row) fail('No such work log entry.', 404);
        return row;
    }

    // A lost race (a concurrent dispute/settle landed first) answers 409 naming the CURRENT state,
    // never a stale copy of the row as first read.
    async function dispute(owner, teamId, id) {
        const row = await ownEntry(owner, teamId, id);
        if (row.state !== 'open') fail(`This entry is ${row.state}; only an open entry can be disputed.`, 409);
        const [done] = await s.db.many("UPDATE actor_work_log SET state = 'disputed' WHERE id = $1 AND state = 'open' RETURNING *", [row.id]);
        if (done) return pub(done);
        const cur = await ownEntry(owner, teamId, id);
        fail(`This entry is ${cur.state}; only an open entry can be disputed.`, 409);
    }

    async function settle(owner, teamId, id, resolution) {
        const row = await ownEntry(owner, teamId, id);
        const text = textOf(resolution, 'Write the resolution', 1000);
        if (row.state === 'settled') fail('This entry is already settled.', 409);
        const [done] = await s.db.many(
            "UPDATE actor_work_log SET state = 'settled', resolution = $2, settled_at = $3 WHERE id = $1 AND state IN ('open','disputed') RETURNING *",
            [row.id, text, s.iso()]);
        if (done) return pub(done);
        const cur = await ownEntry(owner, teamId, id);
        fail(`This entry is ${cur.state}.`, 409);
    }

    return { append, list, detail, dispute, settle };
}

module.exports = { createWorklog };
