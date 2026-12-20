'use strict';
/** The ladder's shared work log (plan item 84): peer leads append to one log per team, lines are
 *  append-only, any participant can dispute a line, and only the team owner settles it — with the
 *  resolution kept beside the entries. Another person's log answers like a missing one.
 *  Written with check() throughout: raw asserts outside check() would be swallowed by done()'s
 *  exit code (boot.js counts only check failures), which review round 2 caught. */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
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
        let fromAgent, personId;

        await check('agent and person append to one shared log, newest first', async () => {
            assert.ok(agent, 'the lead agent exists');
            fromAgent = await log.append(owner, { team_id: 'alpha', agent_id: agent.id, text: 'Lead: the build is green' });
            assert.equal(fromAgent.author_kind, 'agent');
            assert.equal(fromAgent.state, 'open');
            const posted = await api(bea, '/worklog', { team_id: 'alpha', text: 'Lead owner: noted, shipping at noon' }, 'POST');
            assert.equal(posted.status, 201, posted.text);
            assert.equal(posted.json().author_kind, 'person');
            personId = posted.json().id;
            const listed = (await api(bea, '/worklog?team=alpha')).json();
            assert.deepEqual(listed.items.map((r) => r.id), [personId, fromAgent.id], 'one shared log, newest first, both leads’ lines together');
            assert.equal(listed.next_cursor, null);
        });

        await check('dispute then settle keeps the resolution beside the untouched line; conflicts name the current state', async () => {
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
            const disputeSettled = await api(bea, `/worklog/${fromAgent.id}/dispute`, { team_id: 'alpha' }, 'POST');
            assert.equal(disputeSettled.status, 409, 'a settled entry cannot be disputed');
            assert.ok(disputeSettled.text.includes('settled'), 'the conflict names the current state, not a stale open');
        });

        await check('isolation: another person’s log is empty and unanswerable; an agent author must belong to the owner', async () => {
            const stolen = await api(other, `/worklog/${personId}/dispute`, { team_id: 'alpha' }, 'POST');
            assert.equal(stolen.status, 404, 'another person’s log answers like a missing one');
            assert.deepEqual((await api(other, '/worklog?team=alpha')).json().items, [], 'and lists empty');
            const otherAgent = (await personal.create(t.ctx.s, t.config, 'user:' + other.subject, { name: 'Other lead', instructions: 'x', mode: 'balanced', budget_per_run_usd: 0.01, daily_runs_max: 1, schedule: 'off', status: 'active' })).row;
            await assert.rejects(
                log.append(owner, { team_id: 'alpha', agent_id: otherAgent.id, text: 'not my lead' }),
                (err) => err.status === 404, 'an agent author must belong to the log owner');
        });

        await check('pagination: page 2 reaches the oldest line and its resolution; same-millisecond appends keep append order', async () => {
            for (let i = 0; i < 105; i++) await log.append(owner, { team_id: 'paged', text: `line ${i}` });
            const page1 = (await api(bea, '/worklog?team=paged')).json();
            assert.equal(page1.items.length, 100);
            assert.ok(page1.next_cursor, 'a second page exists');
            assert.equal(page1.items[0].text, 'line 104');
            const page2 = (await api(bea, `/worklog?team=paged&before=${page1.next_cursor}`)).json();
            assert.equal(page2.items.length, 5);
            assert.equal(page2.items[page2.items.length - 1].text, 'line 0', 'the oldest line is reachable on page 2');
            assert.equal(page2.next_cursor, null);
            const first = page2.items[page2.items.length - 1];
            await log.settle(owner, 'paged', first.id, 'oldest, settled');
            const detail = (await api(bea, `/worklog/${first.id}?team=paged`)).json();
            assert.equal(detail.state, 'settled');
            assert.equal(detail.resolution, 'oldest, settled', 'detail access reaches a settled line’s resolution past page 1');
            // Rapid same-millisecond appends read back in exact append order (seq, not timestamps).
            const a = await log.append(owner, { team_id: 'order', text: 'one' });
            const b = await log.append(owner, { team_id: 'order', text: 'two' });
            const c = await log.append(owner, { team_id: 'order', text: 'three' });
            const ordered = (await log.list(owner, 'order')).items;
            assert.deepEqual(ordered.map((r) => r.id), [c.id, b.id, a.id]);
        });
    } finally {
        await done();
    }
})().catch((err) => { console.error(err); process.exit(1); });
