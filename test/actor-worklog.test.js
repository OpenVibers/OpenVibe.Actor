'use strict';
/** The ladder's shared work log (plan item 84): peer leads append to one log per team, lines are
 *  append-only, any participant can dispute a line, and only the team owner settles it — with the
 *  resolution kept beside the entries. Another person's log answers like a missing one. */
const assert = require('assert');
const { boot, done } = require('./helpers/boot');
const personal = require('../server/agents/personal');
const { createWorklog } = require('../server/day/worklog');
const SAME = { 'sec-fetch-site': 'same-origin' };

(async () => {
    const t = await boot();
    try {
        const bea = t.network.addUser('bea');
        const other = t.network.addUser('other');
        const owner = 'user:' + bea.subject;
        const api = (user, path = '', json, method) => t.get('/api/v1/me/actor' + path, { as: user, json, method, headers: SAME });
        const log = createWorklog(t.ctx);
        const agent = (await personal.create(t.ctx.s, t.config, owner, { name: 'Lead', instructions: 'Lead the team.', mode: 'balanced', budget_per_run_usd: 0.01, daily_runs_max: 1, schedule: 'off', status: 'active' })).row;
        assert.ok(agent, 'the lead agent exists');

        const fromAgent = await log.append(owner, { team_id: 'alpha', agent_id: agent.id, text: 'Lead: the build is green' });
        assert.equal(fromAgent.author_kind, 'agent');
        assert.equal(fromAgent.state, 'open');

        const posted = await api(bea, '/worklog', { team_id: 'alpha', text: 'Lead owner: noted, shipping at noon' }, 'POST');
        assert.equal(posted.status, 201, posted.text);
        assert.equal(posted.json().author_kind, 'person');
        const personId = posted.json().id;

        const listed = await api(bea, '/worklog?team=alpha');
        assert.equal(listed.status, 200, listed.text);
        assert.deepEqual(listed.json().map((r) => r.id), [personId, fromAgent.id], 'one shared log, newest first, both leads’ lines together');

        const disputed = await api(bea, `/worklog/${fromAgent.id}/dispute`, { team_id: 'alpha' }, 'POST');
        assert.equal(disputed.status, 200, disputed.text);
        assert.equal(disputed.json().state, 'disputed');

        const settled = await api(bea, `/worklog/${fromAgent.id}/settle`, { team_id: 'alpha', resolution: 'Both right: green on the retry' }, 'POST');
        assert.equal(settled.status, 200, settled.text);
        assert.equal(settled.json().state, 'settled');
        assert.equal(settled.json().resolution, 'Both right: green on the retry');
        assert.equal(settled.json().text, 'Lead: the build is green', 'settling never rewrites the entry (append-only)');

        const again = await api(bea, `/worklog/${fromAgent.id}/settle`, { team_id: 'alpha', resolution: 'again' }, 'POST');
        assert.equal(again.status, 409, 'a settled entry stays settled');

        const stolen = await api(other, `/worklog/${personId}/dispute`, { team_id: 'alpha' }, 'POST');
        assert.equal(stolen.status, 404, 'another person’s log answers like a missing one');
        assert.deepEqual((await api(other, '/worklog?team=alpha')).json(), [], 'and lists empty');

        const otherAgent = (await personal.create(t.ctx.s, t.config, 'user:' + other.subject, { name: 'Other lead', instructions: 'x', mode: 'balanced', budget_per_run_usd: 0.01, daily_runs_max: 1, schedule: 'off', status: 'active' })).row;
        await assert.rejects(
            log.append(owner, { team_id: 'alpha', agent_id: otherAgent.id, text: 'not my lead' }),
            (err) => err.status === 404, 'an agent author must belong to the log owner');
        console.log('ok the shared work log: append-only peer lines, dispute, owner-only settlement, owner-scoped');
    } finally {
        await done(t);
    }
})().catch((err) => { console.error(err); process.exit(1); });
