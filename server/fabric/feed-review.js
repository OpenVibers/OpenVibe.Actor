'use strict';
/**
 * Plan new 124: the owner reviews the Feed requests the work fabric holds, and may turn one into a Codes task.
 *
 * A Feed Source's request never starts work on its own: the engine holds it as an observe record with
 * `review: { source: 'feed', links: [post] }` (fabric/engine.js holdForReview). This reads those records for one owner,
 * with the request's own words from the agent's aggregate, and approves one: it starts a coding task as the owner's
 * own task on the codes agent (their own machine), once. A record whose request was removed (its Source turned off or
 * its review window ended) has no links and no Trigger left, so it is not listed and cannot be approved.
 *
 * The approval names the repositories the work touches, one to three (the request's words only suggest them): one
 * Codes task each, whose progress the page shows. The owner may take any running one over: it stops, with its job on
 * their machine, and they carry on themselves.
 *
 * An observe record's id is numbered per agent (engine.js recordObserve: observe_1, observe_2, …), so a request is
 * named by its agent and its id together, and actor_feed_approvals is keyed by owner, agent and record (migration
 * 0103). The agent's aggregate is the truth and keeps its newest records; its SQL mirror keeps the older ones, but
 * drops a record whose id another agent's record already took (actor_fabric_observe's key is the id alone), so both
 * are read.
 *
 * A held request has a review window (the fabric's `review_until` per Trigger, epoch ms, and never more than
 * FEED_REVIEW_RETENTION_MS after it was held). The fabric's tick sweeps a lapsed request away, but until it runs the
 * words and the link are still there; a request past its window is read as removed here too, so it is neither listed
 * nor approved.
 *
 *   list(s, owner, { limit, from, agent, id })              → [{ id, agent_id, agent_name, at, link, text, task_id, suggested, runs }]
 *   approve(ctx, owner, agentId, observeId, { repos })      → { tasks, task } | { error, status }
 *   takeOver(ctx, owner, agentId, observeId, taskId)        → { ok } | { error, status }
 *   follow(s, owner, fromTaskId, toTaskId)                  → the request's run that was task `fromTaskId` is now `toTaskId`
 *
 * The list puts the requests still waiting first (newest first), then the approved ones; `from` pages through them.
 *
 * A run's progress is what is true on the owner's machine, not only what Actor's own task says: a task Actor ended
 * while Codes still works (an unfinished hand-off), or ended by asking its owner first (a pending approval), is not done.
 */
const crypto = require('crypto');
const { createTask } = require('../tasks/create');
const { REPO } = require('../agents/codes');
const handoffs = require('../tasks/handoff');
const { FEED_REVIEW_RETENTION_MS } = require('./engine');

const MAX_REPOS = 3;
const WHOLE_REPO = new RegExp(`^${REPO.source}$`);
const ANY_REPO = new RegExp(REPO.source, 'g');
const OPEN = new Set(['queued', 'running', 'verifying', 'needs_you']);
// A Codes task's end states (tasks/handoff.js): of these only 'cancelled' says a Stop stopped it.
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'expired']);
const VIA = 'feed';
const clean = (url) => url.replace(/[.,;:!?)]+$/, '').replace(/\.git$/, '');
// The SQL rows read beside the aggregates: held requests live 14 days at most, so this bounds a page, not a person.
const SQL_ROWS = 2000;
const REVIEW_DAYS = FEED_REVIEW_RETENTION_MS / 86_400_000;
// An agent id and an observe record id: letters, digits and underscores (agt_…, observe_12).
const NAME = /^[A-Za-z0-9_]{1,120}$/;

/** The repositories the request's words mention, to fill the approval in: only suggestions, which the owner checks. */
function reposIn(text) {
    return [...new Set((String(text || '').match(ANY_REPO) || []).map(clean))].slice(0, MAX_REPOS);
}

/** The repositories the owner typed: one https address each, one to three. */
function parseRepos(input) {
    const words = String(input == null ? '' : input).slice(0, 2000).split(/[\s,]+/).filter(Boolean);
    const repos = [...new Set(words.map(clean))];
    if (repos.some((r) => !WHOLE_REPO.test(r))) return { error: 'Write each repository as its https address, like https://github.com/you/project.' };
    if (!repos.length) return { error: 'Name the repository the work should change.' };
    if (repos.length > MAX_REPOS) return { error: `Name at most ${MAX_REPOS} repositories.` };
    return { repos };
}

const HTTPS = /^https:\/\/[^\s<>"]+$/;
const APPROVAL = /^apr_[0-9A-HJKMNP-TV-Z]{26}$/;
const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v) || {};
const isFeed = (record) => record && record.review && record.review.source === 'feed' && !record.review.removed;
const iso = (v) => (v instanceof Date ? v.toISOString() : String(v || ''));

/** When a held request's review window ends: the earliest of its Triggers' windows and the window after it was held. */
function reviewEnds(record, until) {
    const ends = (Array.isArray(record.trigger_ids) ? record.trigger_ids : [])
        .map((t) => (Object.hasOwn(until, t) ? Number(until[t]) : NaN)).filter(Number.isFinite);
    const held = Date.parse(record.at);
    // A record with no time of its own has no window to keep it, so it has already lapsed.
    ends.push(Number.isFinite(held) ? held + FEED_REVIEW_RETENTION_MS : -Infinity);
    return Math.min(...ends);
}

/** The repositories a claim named (an approve that was cut off before its tasks were written down). */
const claimedRepos = (tasks) => (Array.isArray(tasks) ? tasks : []).map((x) => x && x.repo).filter((r) => typeof r === 'string' && WHOLE_REPO.test(r));

/** The held Feed requests of one owner, the waiting ones first, newest first; each with its post link and its words. */
async function list(s, owner, { limit = 50, from = 0, agent = null, id = null } = {}) {
    const max = Math.max(1, Math.min(200, Number(limit) || 50));
    const skip = Math.max(0, Math.min(100_000, Math.floor(Number(from)) || 0));
    const now = typeof s.now === 'function' ? s.now() : Date.now();
    const aggregates = await s.db.many(`SELECT f.agent_id, f.state, a.name AS agent_name FROM actor_work_fabric f
        JOIN actor_agents a ON a.id = f.agent_id AND a.owner = f.owner
        WHERE f.owner = $1 AND ($2::text IS NULL OR f.agent_id = $2)`, [owner, agent]);
    if (!aggregates.length) return [];
    const agents = new Map(aggregates.map((r) => [r.agent_id, { name: r.agent_name, state: parse(r.state) }]));
    // One entry per agent and record id; the aggregate's copy wins over the mirror's.
    const found = new Map();
    const key = (agentId, recordId) => `${agentId}\u0000${recordId}`;
    const mirrored = await s.db.many(`SELECT agent_id, record, created_at FROM actor_fabric_observe
        WHERE owner = $1 AND record->'review'->>'source' = 'feed' AND NOT jsonb_exists(record->'review', 'removed')
        AND ($2::text IS NULL OR agent_id = $2) AND ($3::text IS NULL OR id = $3)
        ORDER BY created_at DESC, seq DESC LIMIT ${SQL_ROWS}`, [owner, agent, id]);
    for (const r of mirrored) {
        const record = parse(r.record);
        if (agents.has(r.agent_id) && record.id != null) found.set(key(r.agent_id, String(record.id)), { agent_id: r.agent_id, record: { at: iso(r.created_at), ...record } });
    }
    for (const [agentId, { state }] of agents) {
        for (const record of Array.isArray(state.observe) ? state.observe : []) {
            if (record && record.id != null && (id == null || String(record.id) === id)) found.set(key(agentId, String(record.id)), { agent_id: agentId, record });
        }
    }
    const out = [];
    for (const { agent_id: agentId, record } of found.values()) {
        if (!isFeed(record)) continue;
        const review = record.review;
        const link = (Array.isArray(review.links) ? review.links : []).find((l) => typeof l === 'string' && HTTPS.test(l));
        const { triggers = {}, review_until: until = {} } = agents.get(agentId).state;
        // Past its review window: removed, even before the fabric's tick has swept it.
        if (!(now < reviewEnds(record, until || {}))) continue;
        const words = (Array.isArray(record.trigger_ids) ? record.trigger_ids : []).map((t) => (Object.hasOwn(triggers || {}, t) ? triggers[t].text : null)).filter((t) => typeof t === 'string' && t.trim());
        // No link or no words left: the request was removed, and only its audit row stays.
        if (!link || !words.length) continue;
        const text = words.join('\n\n').slice(0, 8000);
        out.push({ id: String(record.id), agent_id: agentId, agent_name: agents.get(agentId).name, at: record.at, seq: Number(record.seq) || 0, link, text, task_id: null, suggested: reposIn(text), runs: [] });
    }
    // Which were approved is read for every held request before any is cut: a page of newer approved ones never
    // hides an older request that still waits.
    if (out.length) {
        const approved = new Map((await s.db.many(`SELECT agent_id, observe_id, task_id, tasks FROM actor_feed_approvals
            WHERE owner = $1 AND agent_id = ANY($2::text[]) AND observe_id = ANY($3::text[])`,
        [owner, [...new Set(out.map((r) => r.agent_id))], [...new Set(out.map((r) => r.id))]])).map((r) => [key(r.agent_id, r.observe_id), r]));
        for (const f of out) {
            const row = approved.get(key(f.agent_id, f.id));
            if (!row) continue;
            const tasks = parse(row.tasks);
            f.task_id = row.task_id || null;
            // A claim with no task written down yet (an approve cut off, or one still starting): it still waits, and the
            // next approve finishes it with the repositories it named.
            if (!f.task_id) { const named = claimedRepos(tasks); if (named.length) f.suggested = named; continue; }
            f.runs = Array.isArray(tasks) ? tasks : [{ repo: null, task_id: row.task_id }];
        }
    }
    const newest = (a, b) => (String(b.at || '') > String(a.at || '') ? 1 : String(b.at || '') < String(a.at || '') ? -1 : b.seq - a.seq);
    out.sort((a, b) => (a.task_id ? 1 : 0) - (b.task_id ? 1 : 0) || newest(a, b));
    const shown = out.slice(skip, skip + max).map(({ seq, ...r }) => r);
    // Each started task's progress: its state now, read from the owner's own tasks only, and what its result says
    // about the work (a hand-off still on the machine, an approval still pending).
    const ids = shown.flatMap((f) => f.runs.map((x) => x.task_id)).filter(Boolean);
    const taskRows = new Map(ids.length ? (await s.db.many('SELECT id, state, result, error_code FROM tasks WHERE requester = $1 AND id = ANY($2::text[])', [owner, ids])).map((t) => [t.id, t]) : []);
    const askIds = [...new Set([...taskRows.values()].map((t) => (parse(t.result).approval || {}).id).filter((a) => APPROVAL.test(String(a))))];
    const asked = new Map(askIds.length ? (await s.db.many('SELECT id, state FROM actor_approvals WHERE owner = $1 AND id = ANY($2::text[])', [owner, askIds])).map((a) => [a.id, a.state]) : []);
    for (const f of shown) f.runs = f.runs.map((x) => ({ repo: x.repo || null, task_id: x.task_id, taken_over_at: x.taken_over_at || null, ...progressOf(taskRows.get(x.task_id), asked) }));
    return shown;
}

/**
 * Where one started task stands for its owner → { state, open, actor_state, actor_open, codes_task, url, approval }.
 *   state     the page's word: an Actor state, or approval / approved / not_started / placed / unknown
 *   open      the work may still be running, so Take over is offered
 *   actor_open  Actor's own task still runs (Take over stops it); else the work is Codes' alone (Take over cancels there)
 *   codes_state where the Codes task stood when Actor last heard (a stopped task's link: 'cancelled' only when Codes said so)
 */
function progressOf(task, approvalStates) {
    if (!task) return { state: null, open: false, actor_state: null, actor_open: false, codes_task: null, codes_state: null, url: null, approval: null };
    const result = parse(task.result);
    const link = result.handoff && typeof result.handoff === 'object' ? result.handoff : null;
    const base = { actor_state: task.state, actor_open: OPEN.has(task.state), codes_task: null, codes_state: link && typeof link.state === 'string' ? link.state : null, url: null, approval: null };
    // Actor ended this task by asking its owner first: nothing has started, and nothing is done.
    if (task.state === 'succeeded' && result.approval && APPROVAL.test(String(result.approval.id))) {
        const a = approvalStates.get(result.approval.id);
        return { ...base, state: a === 'approved' ? 'approved' : (a === 'pending' ? 'approval' : 'not_started'), open: false, approval: result.approval.id };
    }
    // Actor's own time ran out, or a Stop reached Codes and Codes did not confirm it (engine.js stopLink keeps the link
    // in the state Codes left it, 'cancelled' only when confirmed): the work may still be going on the owner's machine.
    const handed = (task.state === 'succeeded' && handoffs.isUnfinished(result)) || (task.state === 'cancelled' && !!link && !!link.url && handoffs.isOpen(link));
    if (handed) {
        return { ...base, state: ['queued', 'placed', 'running'].includes(link.state) ? link.state : 'unknown', open: true, codes_task: link.task_id || null, url: link.url };
    }
    return { ...base, state: task.state, open: base.actor_open };
}

/**
 * The coding task an approved request starts: the post's words, then where they came from. The post's address is
 * written without its scheme: Codes takes the first https URL in a task as its repository (agents/codes.js repoIn).
 */
function workOf(request, repo) {
    // The owner's repository comes first, so it is the one Codes takes, whatever addresses the stranger's words hold.
    return `Repository: ${repo}\n\n${request.text}\n\n(A request from the Feed post ${request.link.replace(/^https:\/\//, '')}, which I read and approved.)`;
}

/**
 * One task's idempotency key: the request (its agent and record) and the repository. However often the approve is sent
 * or retried, each repository of a request starts one task (tasks/create.js replayTask). The key allows only
 * [A-Za-z0-9._:-], so the repository's address is hashed.
 */
const approvalKey = (agentId, observeId, repo) => `feed-approve:${crypto.createHash('sha256').update(`${agentId}\n${observeId}\n${repo}`).digest('hex').slice(0, 48)}`;

async function approve(ctx, owner, agentId, observeId, { repos: input = '' } = {}) {
    const { s, config, engine, webhooks } = ctx;
    const agent = String(agentId || ''), id = String(observeId || '');
    const [request] = NAME.test(agent) && NAME.test(id) ? await list(s, owner, { agent, id, limit: 1 }) : [];
    if (!request) return { error: 'No such Feed request of yours, or it was removed.', status: 404 };
    if (request.task_id) return { error: 'You already approved this request.', status: 409, task_id: request.task_id };
    const named = parseRepos(input);
    if (named.error) return { error: named.error, status: 422 };
    // The claim comes first, so two clicks start one set of tasks, and it keeps the repositories it named. A claim with
    // no task written down is an approve that was cut off after its tasks began (a deploy, a dropped connection) or one
    // still starting them: this approve finishes it with the claim's repositories, and each task's key returns the task
    // that already started instead of a second one on the machine.
    let repos = named.repos;
    const claimed = await s.db.maybe(`INSERT INTO actor_feed_approvals (owner, agent_id, observe_id, approved_at, tasks) VALUES ($1, $2, $3, $4, $5::jsonb)
        ON CONFLICT (owner, agent_id, observe_id) DO NOTHING RETURNING observe_id`, [owner, request.agent_id, request.id, s.iso(), JSON.stringify(repos.map((repo) => ({ repo })))]);
    if (!claimed) {
        const prior = await s.db.maybe('SELECT task_id, tasks FROM actor_feed_approvals WHERE owner = $1 AND agent_id = $2 AND observe_id = $3', [owner, request.agent_id, request.id]);
        if (!prior || prior.task_id) return { error: 'You already approved this request.', status: 409, task_id: prior ? prior.task_id : null };
        const was = claimedRepos(parse(prior.tasks));
        if (was.length) repos = was;
    }
    const started = [];
    let failure = null;
    for (const repo of repos) {
        let out;
        try {
            // The owner just approved these exact words, so the task does not ask again (as approvals.js does for a
            // codes.task); the always-ask floor still applies (the words may still ask for a deletion or a payment).
            // via 'feed': the words are a stranger's, so no model reads them to choose the work. A task with a via goes
            // straight to the Codes adapter, which takes the owner's repository (the first line); the unified loop
            // (engine.js unifiedCode, on in production) would let a model call codes_task with an instruction whose
            // first address is the one the stranger named. It also keeps the words out of the person's own text.
            out = await createTask({ s, config, engine, webhooks, principal: { requester: owner, via: VIA, project: null }, body: { task: workOf(request, repo), agent: 'codes', mode: 'balanced', level: 'full', idempotency_key: approvalKey(request.agent_id, request.id, repo) }, ownMachine: true });
        } catch (err) {
            out = { detail: 'The task could not start.', status: 500, err };
        }
        if (!out || !out.task) { failure = out || {}; break; }
        started.push({ repo, task: out.task });
    }
    if (!started.length) {
        await s.db.query('DELETE FROM actor_feed_approvals WHERE owner = $1 AND agent_id = $2 AND observe_id = $3 AND task_id IS NULL', [owner, request.agent_id, request.id]);
        if (failure.err) throw failure.err;
        return { error: failure.detail || 'The task could not start.', status: failure.status || 422 };
    }
    const tasks = started.map((x) => ({ repo: x.repo, task_id: x.task.id }));
    await s.db.query('UPDATE actor_feed_approvals SET task_id = $4, tasks = $5::jsonb WHERE owner = $1 AND agent_id = $2 AND observe_id = $3', [owner, request.agent_id, request.id, tasks[0].task_id, JSON.stringify(tasks)]);
    // A later repository that could not start is said, not hidden: the others already run.
    const partial = failure ? `Started ${started.length} of ${repos.length}: ${failure.detail || 'the next task could not start.'}` : null;
    return { tasks: started.map((x) => x.task), task: started[0].task, partial };
}

/** One request's run, read again from the owner's own rows: { request, run }. */
const runOf = async (s, owner, agentId, observeId, taskId) => {
    const agent = String(agentId || ''), id = String(observeId || '');
    const [request] = NAME.test(agent) && NAME.test(id) ? await list(s, owner, { agent, id, limit: 1 }) : [];
    return { request, run: request && request.runs.find((x) => x.task_id === String(taskId || '')) };
};

/** What a Stop that did not stop the work says: it ended first (nothing was stopped), or Codes did not confirm it. */
function notStopped(state, url) {
    const where = url ? ` Stop it at ${url}, or try Take over again.` : ' Try Take over again.';
    if (TERMINAL.has(state) && state !== 'cancelled') return { error: `It had already ended on your machine (${state}) before the stop reached it, so nothing was taken over.`, status: 409 };
    return { error: `OpenVibe.Codes did not confirm that it stopped the job on your machine, so it may still be working.${where}`, status: 409 };
}

/**
 * The owner takes one started task over: the work stops (Actor's task, and the job on their machine with it), and it
 * says so only when it did. Actor signals its runner and the Stop is passed on to Codes, so the page waits for the run
 * to end, and for Codes to answer the task cancelled (engine.js stopLink, codes.js cancelTask), before it says "You took
 * it over". A Codes task that had already ended was not stopped, so it was not taken over either.
 */
async function takeOver(ctx, owner, agentId, observeId, taskId) {
    const { s, engine } = ctx;
    const { request, run } = await runOf(s, owner, agentId, observeId, taskId);
    if (!run) return { error: 'No such task of this request.', status: 404 };
    if (run.taken_over_at) return { ok: true };
    if (!run.open) return { error: run.state === 'approval' ? 'This task has not started: it waits for your approval.' : 'This task has already stopped.', status: 409 };
    let now = run;
    if (run.actor_open) {
        await engine.cancel(run.task_id, owner);
        // The runner ends after Codes has answered its cancel: only then is it known whether the machine stopped.
        if (typeof engine.settled === 'function') await engine.settled(run.task_id);
        now = (await runOf(s, owner, agentId, observeId, taskId)).run;
        if (!now) return { error: 'No such task of this request.', status: 404 };
        // A task that ended between the page's reading and this click (it succeeded or failed) was not taken over: its
        // result stands, and the page must not send the owner to redo it. One still running here could not be stopped.
        if (now.actor_open) return { error: 'The task could not be stopped just now. Try again.', status: 409 };
        if (now.actor_state !== 'cancelled') return { error: 'This task has already stopped.', status: 409 };
        // Stopped, but Codes did not confirm it (the machine may still be working), or its task had already ended.
        if (now.open || (now.codes_state && now.codes_state !== 'cancelled')) return notStopped(now.codes_state, now.url);
    } else {
        // Actor's task is over but the work is still on the machine: only Codes can stop that, and it must say it did.
        if (!now.codes_task) return { error: `Actor does not know which OpenVibe.Codes task this is, so it cannot stop it.${now.url ? ` Stop it at ${now.url}.` : ''}`, status: 409 };
        let state = null;
        if (now.actor_state === 'cancelled') {
            // A Stop Codes never confirmed: asked again through the task (engine.js repeatStop, as the owner), which
            // keeps what Codes now answers, so the task's own page says it too.
            await engine.cancel(run.task_id, owner);
            const again = (await runOf(s, owner, agentId, observeId, taskId)).run;
            state = again ? again.codes_state : null;
        } else {
            const stop = ctx.adapters && ctx.adapters.stop && ctx.adapters.stop.codes;
            const out = typeof stop === 'function' ? await stop({ requester: owner, taskId: now.codes_task }).catch(() => null) : null;
            state = out && typeof out.state === 'string' ? out.state : null;
        }
        if (state !== 'cancelled') return notStopped(state, now.url);
    }
    // Marked in place, in one statement: two take-overs of a request's tasks at once must both be kept (a list read
    // before and written after would put back the other's copy without its mark). A row from before migration 0102
    // has only task_id.
    await s.db.query(`UPDATE actor_feed_approvals SET tasks = (
            SELECT jsonb_agg(CASE WHEN e->>'task_id' = $4 AND NOT (e ? 'taken_over_at') THEN e || jsonb_build_object('taken_over_at', $5::text) ELSE e END ORDER BY n)
            FROM jsonb_array_elements(COALESCE(tasks, jsonb_build_array(jsonb_build_object('repo', NULL, 'task_id', task_id)))) WITH ORDINALITY AS x(e, n))
        WHERE owner = $1 AND agent_id = $2 AND observe_id = $3`, [owner, request.agent_id, request.id, run.task_id, s.iso()]);
    return { ok: true };
}

/**
 * The owner approved what a Feed task asked first (agents/approvals.js): the work now runs as a new task, which takes
 * the old one's place in the request, so the page keeps following it. Only the owner's own request rows are touched.
 */
async function follow(s, owner, fromTaskId, toTaskId) {
    await s.db.query(`UPDATE actor_feed_approvals SET
            task_id = CASE WHEN task_id = $2 THEN $3 ELSE task_id END,
            tasks = (SELECT jsonb_agg(CASE WHEN e->>'task_id' = $2 THEN jsonb_set(e, '{task_id}', to_jsonb($3::text)) ELSE e END ORDER BY n)
                FROM jsonb_array_elements(tasks) WITH ORDINALITY AS x(e, n))
        WHERE owner = $1 AND (task_id = $2 OR (tasks IS NOT NULL AND tasks @> jsonb_build_array(jsonb_build_object('task_id', $2::text))))`, [owner, fromTaskId, toTaskId]);
}

module.exports = { list, approve, takeOver, follow, progressOf, VIA, workOf, reposIn, parseRepos, MAX_REPOS, REVIEW_DAYS };
