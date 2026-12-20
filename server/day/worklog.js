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

    async function append(owner, { team_id, agent_id = null, text } = {}) {
        const teamId = teamOf(team_id);
        const body = textOf(text);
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
        await s.db.query(
            'INSERT INTO actor_work_log (id, owner, team_id, agent_id, author_kind, text, state, resolution, created_at, settled_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
            [row.id, row.owner, row.team_id, row.agent_id, row.author_kind, row.text, row.state, row.resolution, row.created_at, row.settled_at]);
        return row;
    }

    async function list(owner, teamId) {
        const team = teamOf(teamId);
        return s.db.many('SELECT * FROM actor_work_log WHERE owner = $1 AND team_id = $2 ORDER BY id DESC LIMIT 100', [owner, team]);
    }

    async function ownEntry(owner, teamId, id) {
        const team = teamOf(teamId);
        if (typeof id !== 'string' || !ID.test(id)) fail('No such work log entry.', 404);
        const row = await s.db.maybe('SELECT * FROM actor_work_log WHERE id = $1 AND owner = $2 AND team_id = $3', [id, owner, team]);
        if (!row) fail('No such work log entry.', 404);
        return row;
    }

    async function dispute(owner, teamId, id) {
        const row = await ownEntry(owner, teamId, id);
        if (row.state !== 'open') fail(`This entry is ${row.state}; only an open entry can be disputed.`, 409);
        const [done] = await s.db.many("UPDATE actor_work_log SET state = 'disputed' WHERE id = $1 AND state = 'open' RETURNING *", [row.id]);
        return done || row;
    }

    async function settle(owner, teamId, id, resolution) {
        const row = await ownEntry(owner, teamId, id);
        const text = textOf(resolution, 'Write the resolution', 1000);
        if (row.state === 'settled') fail('This entry is already settled.', 409);
        const [done] = await s.db.many(
            "UPDATE actor_work_log SET state = 'settled', resolution = $2, settled_at = $3 WHERE id = $1 AND state IN ('open','disputed') RETURNING *",
            [row.id, text, s.iso()]);
        return done || fail('This entry is already settled.', 409);
    }

    return { append, list, dispute, settle };
}

module.exports = { createWorklog };
