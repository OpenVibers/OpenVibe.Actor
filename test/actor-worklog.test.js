'use strict';
/** The ladder's shared work log (plan item 84): peer leads append to one log per team, lines are
 *  append-only, any participant can dispute a line, and only the team owner settles it — with the
 *  resolution kept beside the entries. Another person's log answers like a missing one.
 *  Structure (review rounds 2-4): EVERYTHING that can fail — setup included — runs inside check(), and
 *  finish() closes the server as a check of its own before done(): a setup failure or a rejected
 *  teardown exits nonzero instead of printing success. */
const assert = require('assert');
const { boot, check } = require('./helpers/boot');
const { finish } = require('./helpers/finish');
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

        await check('a retried append with the same idempotency key writes one line, not two', async () => {
            const post = (json, key) => t.get('/api/v1/me/actor/worklog', { as: bea, json, method: 'POST', headers: { ...SAME, ...(key ? { 'idempotency-key': key } : {}) } });
            const line = { team_id: 'retry', text: 'Lead owner: ship it' };
            const first = await post(line, 'click-0001');
            assert.equal(first.status, 201, first.text);
            assert.ok(!('idem_key' in first.json()), 'the key never comes back in a response');
            const again = await post(line, 'click-0001');
            assert.equal(again.status, 201, again.text);
            assert.equal(again.json().id, first.json().id, 'the retry answers with the line already written');
            // Two at once (a double click): still one line.
            const both = await Promise.all([post({ team_id: 'retry', text: 'twice at once' }, 'click-0002'), post({ team_id: 'retry', text: 'twice at once' }, 'click-0002')]);
            assert.deepEqual(both.map((r) => r.status), [201, 201]);
            assert.equal(both[0].json().id, both[1].json().id);
            // The key in the body works the same as the header.
            const viaBody = await post({ ...line, text: 'by body', idempotency_key: 'click-0003' });
            assert.equal((await post({ ...line, text: 'by body', idempotency_key: 'click-0003' })).json().id, viaBody.json().id);
            const items = (await api(bea, '/worklog?team=retry')).json().items;
            assert.deepEqual(items.map((r) => r.text), ['by body', 'twice at once', 'Lead owner: ship it'], 'one line per key');
            const reused = await post({ team_id: 'retry', text: 'something else' }, 'click-0001');
            assert.equal(reused.status, 409, 'the same key for a different line is a conflict, never the wrong line replayed');
            assert.equal((await post(line, 'bad key!')).status, 422, 'a malformed key is refused');
            // Keys are per person: another person's same key writes their own line.
            const theirs = await t.get('/api/v1/me/actor/worklog', { as: other, json: line, method: 'POST', headers: { ...SAME, 'idempotency-key': 'click-0001' } });
            assert.equal(theirs.status, 201, theirs.text);
            assert.notEqual(theirs.json().id, first.json().id);
            // No key: each append is its own line, as before.
            await post({ team_id: 'retry', text: 'no key' });
            await post({ team_id: 'retry', text: 'no key' });
            assert.equal((await api(bea, '/worklog?team=retry')).json().items.filter((r) => r.text === 'no key').length, 2);
        });

        // Forced races (review round 4): both callers' first reads are held until BOTH have read the line
        // as open, and their conditional UPDATEs are then released one at a time in a chosen order. So the
        // loser always took the stale-open path, its UPDATE matches nothing, and the answer comes from the
        // reread — the lost-update path a serial test never reaches.
        async function race(first, second, firstOp, secondOp) {
            const real = t.ctx.s.db;
            const reads = [], updates = [];
            let releaseReads, releaseUpdates, finished = 0;
            const bothRead = new Promise((r) => { releaseReads = r; });
            const bothUpdating = new Promise((r) => { releaseUpdates = r; });
            const isEntryRead = (sql) => /^SELECT \* FROM actor_work_log WHERE id = \$1/.test(sql);
            const db = Object.assign(Object.create(real), {
                async maybe(sql, args) {
                    const row = await real.maybe(sql, args);
                    if (!isEntryRead(sql) || reads.length >= 2) return row;
                    reads.push(row && row.state);
                    if (reads.length === 2) releaseReads();
                    await bothRead;
                    return row;
                },
                async many(sql, args) {
                    if (!/^UPDATE actor_work_log/.test(sql)) return real.many(sql, args);
                    const slot = { sql, args };
                    slot.ran = new Promise((r) => { slot.go = r; });
                    updates.push(slot);
                    if (updates.length + finished >= 2) releaseUpdates();
                    await bothUpdating;
                    return slot.ran;
                },
            });
            const racing = createWorklog({ ...t.ctx, s: Object.assign(Object.create(t.ctx.s), { db }) });
            const entry = await log.append(owner, { team_id: 'race', text: `raced ${first}/${second}` });
            const call = (op) => (op.kind === 'dispute' ? racing.dispute(owner, 'race', entry.id) : racing.settle(owner, 'race', entry.id, op.resolution));
            const opFor = (slot) => (/SET state = 'disputed'/.test(slot.sql) ? 'dispute' : slot.args[1]);
            const keyOf = (op) => (op.kind === 'dispute' ? 'dispute' : op.resolution);
            // A caller that ends before its UPDATE (it saw a non-open line) must not leave the other waiting.
            const track = (p) => p.finally(() => { finished += 1; if (updates.length + finished >= 2) releaseUpdates(); });
            const results = Promise.allSettled([track(call(firstOp)), track(call(secondOp))]);
            await bothUpdating;
            // Release the UPDATEs strictly one after the other, in the order asked for.
            for (const op of [firstOp, secondOp]) {
                const slot = updates.find((u) => !u.done && opFor(u) === keyOf(op));
                if (!slot) continue;
                slot.done = true;
                slot.go(await real.many(slot.sql, slot.args));
            }
            const [a, b] = await results;
            assert.deepEqual(reads, ['open', 'open'], 'both callers read the line as open before either wrote');
            return { entry, won: a, lost: b, now: await log.detail(owner, 'race', entry.id) };
        }
        const D = { kind: 'dispute' };
        const S = (resolution) => ({ kind: 'settle', resolution });

        await check('forced race dispute/dispute: one wins, the other is a 409 naming disputed', async () => {
            const r = await race('dispute', 'dispute', D, D);
            // The two UPDATEs are identical, so either caller may be the one released first.
            const won = [r.won, r.lost].filter((x) => x.status === 'fulfilled');
            const lost = [r.won, r.lost].filter((x) => x.status === 'rejected');
            assert.equal(won.length, 1, 'exactly one dispute lands');
            assert.equal(won[0].value.state, 'disputed');
            assert.equal(lost.length, 1);
            assert.equal(lost[0].reason.status, 409);
            assert.match(lost[0].reason.message, /^This entry is disputed;/, 'the loser names the current state from the reread');
            assert.equal(r.now.state, 'disputed');
            assert.equal(r.now.resolution, null);
            assert.equal(r.now.text, 'raced dispute/dispute', 'the line is untouched');
        });

        await check('forced race dispute then settle: both land; the settle stands with its resolution', async () => {
            const r = await race('dispute', 'settle', D, S('owner: settled after the dispute'));
            assert.equal(r.won.status, 'fulfilled', r.won.reason && r.won.reason.message);
            assert.equal(r.won.value.state, 'disputed');
            assert.equal(r.lost.status, 'fulfilled', r.lost.reason && r.lost.reason.message);
            assert.equal(r.lost.value.state, 'settled', 'a disputed line can still be settled');
            assert.equal(r.now.state, 'settled');
            assert.equal(r.now.resolution, 'owner: settled after the dispute');
            assert.equal(r.now.text, 'raced dispute/settle');
        });

        await check('forced race settle then dispute: the settle wins, the dispute is a 409 naming settled', async () => {
            const r = await race('settle', 'dispute', S('owner: settled first'), D);
            assert.equal(r.won.status, 'fulfilled', r.won.reason && r.won.reason.message);
            assert.equal(r.won.value.state, 'settled');
            assert.equal(r.lost.status, 'rejected');
            assert.equal(r.lost.reason.status, 409);
            assert.match(r.lost.reason.message, /^This entry is settled;/, 'never the stale open the dispute first read');
            assert.equal(r.now.state, 'settled');
            assert.equal(r.now.resolution, 'owner: settled first', 'the losing dispute leaves the resolution as it was');
            assert.equal(r.now.text, 'raced settle/dispute');
        });

        await check('forced race settle/settle: the first resolution stands, the second is a 409 naming settled', async () => {
            const r = await race('settle', 'settle', S('first ruling'), S('second ruling'));
            assert.equal(r.won.status, 'fulfilled', r.won.reason && r.won.reason.message);
            assert.equal(r.won.value.resolution, 'first ruling');
            assert.equal(r.lost.status, 'rejected');
            assert.equal(r.lost.reason.status, 409);
            assert.match(r.lost.reason.message, /^This entry is settled/);
            assert.equal(r.now.state, 'settled');
            assert.equal(r.now.resolution, 'first ruling', 'the losing settle never overwrites the winning resolution');
            assert.equal(r.now.text, 'raced settle/settle');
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
    }
    // Teardown is a check of its own: a rejected close fails the file (exit 1) instead of "all passed".
    await finish(t, fatal);
})().catch((err) => { console.error(err); process.exit(1); });
