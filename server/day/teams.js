'use strict';
/**
 * Team enrollment (A10 slice 1): a person names a team and enrolls other people in it by
 * their account subject. Membership here is enrollment only — it grants no access to
 * anyone's day data yet; sharing a team's Actor day view is the ACL slice that follows,
 * and joining a shared coding session stays the Agent SDK's room. Every read and write
 * is owner-scoped: another person's team answers exactly like a missing one.
 */
const fail = (text, status = 422) => { throw Object.assign(new Error(text), { status, code: 'actor.day.invalid' }); };
// The canonical account id only (`user:usr_<ULID>`, as Network issues it and account erasure matches it): a handle or
// any other `user:` form would be a row no deletion of that person could ever find.
const SUBJECT = /^user:usr_[0-9A-HJKMNP-TV-Z]{26}$/;

function createTeams(ctx) {
    const s = ctx.s;

    async function mine(owner) {
        const actor = await ctx.ensure(owner);
        return s.db.many(`SELECT t.id, t.name, t.created_at,
            (SELECT count(*) FROM actor_day_team_members m WHERE m.team_id=t.id) AS members
            FROM actor_day_teams t WHERE t.owner=$1 AND t.actor_id=$2 ORDER BY t.created_at, t.id`,
            [owner, actor.id]);
    }

    async function ownTeam(owner, teamId) {
        const actor = await ctx.ensure(owner);
        const team = await s.db.maybe('SELECT * FROM actor_day_teams WHERE id=$1 AND owner=$2 AND actor_id=$3', [teamId, owner, actor.id]);
        if (!team) fail('Team not found.', 404);
        return team;
    }

    async function create(owner, name) {
        const actor = await ctx.ensure(owner);
        if (typeof name !== 'string' || !name.trim() || name.length > 120) fail('Name your team in up to 120 characters.');
        const id = s.newId('atm');
        await s.db.query('INSERT INTO actor_day_teams (id, actor_id, owner, name, created_at) VALUES ($1,$2,$3,$4,$5)',
            [id, actor.id, owner, name.trim(), s.iso()]);
        return { id, name: name.trim(), members: 0 };
    }

    async function members(owner, teamId) {
        await ownTeam(owner, teamId);
        return s.db.many('SELECT subject, added_at FROM actor_day_team_members WHERE team_id=$1 ORDER BY added_at, subject', [teamId]);
    }

    async function addMember(owner, teamId, subject) {
        const team = await ownTeam(owner, teamId);
        if (typeof subject !== 'string' || !SUBJECT.test(subject)) fail('Enroll a person by their account id (user:usr_…).');
        if (subject === owner) fail('You already own this team; enroll someone else.');
        await s.db.query('INSERT INTO actor_day_team_members (team_id, team_owner, subject, added_at) VALUES ($1,$2,$3,$4) ON CONFLICT (team_id, subject) DO NOTHING',
            [team.id, team.owner, subject, s.iso()]);
        return members(owner, teamId);
    }

    async function removeMember(owner, teamId, subject) {
        const team = await ownTeam(owner, teamId);
        await s.db.query('DELETE FROM actor_day_team_members WHERE team_id=$1 AND subject=$2', [team.id, subject]);
        return members(owner, teamId);
    }

    return { mine, create, members, addMember, removeMember };
}

module.exports = { createTeams };
