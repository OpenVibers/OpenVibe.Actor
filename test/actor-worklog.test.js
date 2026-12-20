'use strict';
/** The ladder's shared work log (plan item 84): peer leads append to one log per team, lines are
 *  append-only, any participant can dispute a line, and only the team owner settles it — with the
 *  resolution kept beside the entries. Another person's log answers like a missing one.
 *  Structure (review rounds 2-3): EVERYTHING that can fail — setup included — runs inside check(),
 *  cleanup runs before done(), and done() is called only after cleanup, so a setup failure exits
 *  nonzero with the server closed instead of being swallowed by done()'s exit code. */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const personal = require('../server/agents/personal');
const { createWorklog } = require('../server/day/worklog');
const SAME = { 'sec-fetch-site': 'same-origin' };

(async () => {
    let t = null, fatal = null;
    let bea, other, owner, api, log, agent, fromAgent, personId;
    try {
        t = await boot();
        bea = t.network.addUser('bea');
        other = t.network.addUser('other');
        owner = 'user:' + bea.subject;
        api = (user, path = '', json, method) => t.get('/api/v1/me/actor' + path, { as: user, json, method, headers: SAME });
        log = createWorklog(t.ctx);

        await check('setup: the lead agent exists', async () => {
            agent = (await personal.create(t.ctx.s, t.config, owner, { name: 'Lead', instructions: 'Lead the team.', mode: 'balanced', budget_per_run_usd: 0.01, daily_runs_max: 1, schedule: 'off', status: 'active' })).row;
            assert.ok(agent, 'the lead agent exists');
        });

        await check('agent and person append to one shared log, newest first', async () => {
            fromAgent = await log.append(owner, { team_id: 'alpha', agent_id: agent.id, text: 'Lead: the build is green' });
            assert.equal(fromAgent.author_kind, 'agent');
            assert.equal(fromAgent.state, 'open');
            assert.ok(!('seq' in fromAgent), 'the internal sequence never reaches a response');
            const posted = await api(bea, '/worklog', { team_id: 'alpha', text: 'Lead owner: noted, shipping at noon' }, 'POST');
            assert.equal(posted.status, 201, posted.text);
            assert.equal(posted.json().author_kind, 'person');
            personId = posted.json().id;
            const listed = (await api(bea, '/worklog?team=alpha')).json();
            assert.deepEqual(listed.items.map((r) => r.id), [personId, fromAgent.id], 'one shared log, newest first, both leads’ lines together');
            assert.equal(listed.next_cursor, null);
        });

        await check('serial transitions: dispute→dispute and settles conflict naming current state; direct settle from open works', async () => {
            const mine = await log.append(owner, { team_id: 'alpha', text: 'serial entry' });
            const d1 = await api(bea, `/worklog/${mine.id}/dispute`, { team_id: 'alpha' }, 'POST');
            assert.equal(d1.status, 200, d1.text);
            assert.equal(d1.json().state, 'disputed');
            const d2 = await api(bea, `/worklog/${mine.id}/dispute`, { team_id: 'alpha' }, 'POST');
            assert.equal(d2.status, 409, 'dispute/dispute conflicts');
            assert.ok(d2.text.includes('disputed'), 'the conflict names the current state');
            const s1 = await api(bea, `/worklog/${mine.id}/settle`, { team_id: 'alpha', resolution: 'settled it' }, 'POST');
            assert.equal(s1.status, 200, s1.text);
            const s2 = await api(bea, `/worklog/${mine.id}/settle`, { team_id: 'alpha', resolution: 'again' }, 'POST');
            assert.equal(s2.status, 409, 'settle/settle conflicts');
            const direct = await log.append(owner, { team_id: 'alpha', text: 'direct settle' });
            const sd = await api(bea, `/worklog/${direct.id}/settle`, { team_id: 'alpha', resolution: 'straight to settled' }, 'POST');
            assert.equal(sd.status, 200, sd.text);
            assert.equal(sd.json().state, 'settled');
        });

        await check('dispute then settle keeps the resolution beside the untouched line', async () => {
            const disputed = await api(bea, `/worklog/${fromAgent.id}/dispute`, { team_id: 'alpha' }, 'POST');
            assert.equal(disputed.status, 200, disputed.text);
            assert.equal(disputed.json().state, 'disputed');
            const settled = await api(bea, `/worklog/${fromAgent.id}/settle`, { team_id: 'alpha', resolution: 'Both right: green on the retry' }, 'POST');
            assert.equal(settled.status, 200, settled.text);
            assert.equal(settled.json().resolution, 'Both right: green on the retry');
            assert.equal(settled.json().text, 'Lead: the build is green', 'settling never rewrites the entry (append-only)');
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

        await check('pagination: page 2 reaches the oldest line and its resolution; cursors are scoped ids, never the global sequence', async () => {
            for (let i = 0; i < 105; i++) await log.append(owner, { team_id: 'paged', text: `line ${i}` });
            const page1 = (await api(bea, '/worklog?team=paged')).json();
            assert.equal(page1.items.length, 100);
            assert.ok(page1.next_cursor, 'a second page exists');
            assert.ok(!('seq' in page1.items[0]), 'items carry no internal sequence');
            assert.ok(!/^\d+$/.test(String(page1.next_cursor)), 'the cursor is an entry id, not a global write count');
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
            // A cursor from another team, garbage, and an out-of-BIGINT-range number are all a scoped 422.
            assert.equal((await api(bea, `/worklog?team=paged&before=${fromAgent.id}`)).status, 422, 'a foreign team’s cursor does not page this team');
            assert.equal((await api(bea, '/worklog?team=paged&before=99999999999999999999')).status, 422, 'an out-of-range cursor is a 422, never a BIGINT error');
            assert.equal((await api(bea, '/worklog?team=paged&before=wl_nope')).status, 422);
            // Rapid same-millisecond appends read back in exact append order (internal seq, not timestamps).
            const a = await log.append(owner, { team_id: 'order', text: 'one' });
            const b = await log.append(owner, { team_id: 'order', text: 'two' });
            const c = await log.append(owner, { team_id: 'order', text: 'three' });
            const ordered = (await log.list(owner, 'order')).items;
            assert.deepEqual(ordered.map((r) => r.id), [c.id, b.id, a.id]);
        });
    } catch (err) {
        fatal = err;
    } finally {
        if (t) await t.close().catch(() => {});
    }
    if (fatal) { console.error(fatal); process.exit(1); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
