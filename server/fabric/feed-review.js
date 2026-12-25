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
 *   list(s, owner, { limit })                      → [{ id, agent_id, agent_name, at, link, text, task_id, suggested, runs }]
 *   approve(ctx, owner, observeId, { repos })      → { tasks, task } | { error, status }
 *   takeOver(ctx, owner, observeId, taskId)        → { ok } | { error, status }
 *   follow(s, owner, fromTaskId, toTaskId)         → the request's run that was task `fromTaskId` is now `toTaskId`
 *
 * A run's progress is what is true on the owner's machine, not only what Actor's own task says: a task Actor ended
 * while Codes still works (an unfinished hand-off), or ended by asking its owner first (a pending approval), is not done.
 */
const { createTask } = require('../tasks/create');
const { REPO } = require('../agents/codes');
const handoffs = require('../tasks/handoff');

const MAX_REPOS = 3;
const WHOLE_REPO = new RegExp(`^${REPO.source}$`);
const ANY_REPO = new RegExp(REPO.source, 'g');
const OPEN = new Set(['queued', 'running', 'verifying', 'needs_you']);
// A Codes task's end states (tasks/handoff.js): of these only 'cancelled' says a Stop stopped it.
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'expired']);
const VIA = 'feed';
const clean = (url) => url.replace(/[.,;:!?)]+$/, '').replace(/\.git$/, '');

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

/** The held Feed requests of one owner, newest first; each with its post link and its words. */
async function list(s, owner, { limit = 50, id = null } = {}) {
    const rows = await s.db.many(`SELECT o.id, o.agent_id, o.record, o.created_at, a.name AS agent_name, f.task_id, f.tasks
        FROM actor_fabric_observe o JOIN actor_agents a ON a.id = o.agent_id AND a.owner = o.owner
        LEFT JOIN actor_feed_approvals f ON f.owner = o.owner AND f.observe_id = o.id
        WHERE o.owner = $1 AND o.record->'review'->>'source' = 'feed' AND ($2::text IS NULL OR o.id = $2)
        ORDER BY o.created_at DESC, o.seq DESC LIMIT $3`, [owner, id, Math.max(1, Math.min(200, Number(limit) || 50))]);
    if (!rows.length) return [];
    const agents = [...new Set(rows.map((r) => r.agent_id))];
    const states = new Map((await s.db.many('SELECT agent_id, state FROM actor_work_fabric WHERE owner = $1 AND agent_id = ANY($2::text[])', [owner, agents]))
        .map((r) => [r.agent_id, parse(r.state)]));
    const out = [];
    for (const r of rows) {
        const record = parse(r.record), review = record.review || {};
        if (review.removed) continue;
        const link = (Array.isArray(review.links) ? review.links : []).find((l) => typeof l === 'string' && HTTPS.test(l));
        const triggers = (states.get(r.agent_id) || {}).triggers || {};
        const words = (record.trigger_ids || []).map((t) => Object.hasOwn(triggers, t) ? triggers[t].text : null).filter((t) => typeof t === 'string' && t.trim());
        // No link or no words left: the request was removed, and only its audit row stays.
        if (!link || !words.length) continue;
        const text = words.join('\n\n').slice(0, 8000);
        const runs = Array.isArray(parse(r.tasks)) ? parse(r.tasks) : (r.task_id ? [{ repo: null, task_id: r.task_id }] : []);
        out.push({ id: r.id, agent_id: r.agent_id, agent_name: r.agent_name, at: r.created_at, link, text, task_id: r.task_id || null, suggested: reposIn(text), runs });
    }
    // Each started task's progress: its state now, read from the owner's own tasks only, and what its result says
    // about the work (a hand-off still on the machine, an approval still pending).
    const ids = out.flatMap((f) => f.runs.map((x) => x.task_id)).filter(Boolean);
    const taskRows = new Map(ids.length ? (await s.db.many('SELECT id, state, result, error_code FROM tasks WHERE requester = $1 AND id = ANY($2::text[])', [owner, ids])).map((t) => [t.id, t]) : []);
    const askIds = [...new Set([...taskRows.values()].map((t) => (parse(t.result).approval || {}).id).filter((id) => APPROVAL.test(String(id))))];
    const asked = new Map(askIds.length ? (await s.db.many('SELECT id, state FROM actor_approvals WHERE owner = $1 AND id = ANY($2::text[])', [owner, askIds])).map((a) => [a.id, a.state]) : []);
    for (const f of out) f.runs = f.runs.map((x) => ({ repo: x.repo || null, task_id: x.task_id, taken_over_at: x.taken_over_at || null, ...progressOf(taskRows.get(x.task_id), asked) }));
    return out;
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

async function approve(ctx, owner, observeId, { repos: input = '' } = {}) {
    const { s, config, engine, webhooks } = ctx;
    const [request] = await list(s, owner, { id: String(observeId || '').slice(0, 120), limit: 1 });
    if (!request) return { error: 'No such Feed request of yours, or it was removed.', status: 404 };
    if (request.task_id) return { error: 'You already approved this request.', status: 409, task_id: request.task_id };
    const named = parseRepos(input);
    if (named.error) return { error: named.error, status: 422 };
    // The claim comes first, so two clicks start one set of tasks.
    const claimed = await s.db.maybe(`INSERT INTO actor_feed_approvals (owner, observe_id, agent_id, approved_at) VALUES ($1, $2, $3, $4)
        ON CONFLICT (owner, observe_id) DO NOTHING RETURNING observe_id`, [owner, request.id, request.agent_id, s.iso()]);
    if (!claimed) return { error: 'You already approved this request.', status: 409 };
    const started = [];
    let failure = null;
    for (const repo of named.repos) {
        let out;
        try {
            // The owner just approved these exact words, so the task does not ask again (as approvals.js does for a
            // codes.task); the always-ask floor still applies (the words may still ask for a deletion or a payment).
            // via 'feed': the words are a stranger's, so no model reads them to choose the work. A task with a via goes
            // straight to the Codes adapter, which takes the owner's repository (the first line); the unified loop
            // (engine.js unifiedCode, on in production) would let a model call codes_task with an instruction whose
            // first address is the one the stranger named. It also keeps the words out of the person's own text.
            out = await createTask({ s, config, engine, webhooks, principal: { requester: owner, via: VIA, project: null }, body: { task: workOf(request, repo), agent: 'codes', mode: 'balanced', level: 'full' }, ownMachine: true });
        } catch (err) {
            out = { detail: 'The task could not start.', status: 500, err };
        }
        if (!out || !out.task) { failure = out || {}; break; }
        started.push({ repo, task: out.task });
    }
    if (!started.length) {
        await s.db.query('DELETE FROM actor_feed_approvals WHERE owner = $1 AND observe_id = $2 AND task_id IS NULL', [owner, request.id]);
        if (failure.err) throw failure.err;
        return { error: failure.detail || 'The task could not start.', status: failure.status || 422 };
    }
    const tasks = started.map((x) => ({ repo: x.repo, task_id: x.task.id }));
    await s.db.query('UPDATE actor_feed_approvals SET task_id = $3, tasks = $4::jsonb WHERE owner = $1 AND observe_id = $2', [owner, request.id, tasks[0].task_id, JSON.stringify(tasks)]);
    // A later repository that could not start is said, not hidden: the others already run.
    const partial = failure ? `Started ${started.length} of ${named.repos.length}: ${failure.detail || 'the next task could not start.'}` : null;
    return { tasks: started.map((x) => x.task), task: started[0].task, partial };
}

/** One request's run, read again from the owner's own rows: { request, run }. */
const runOf = async (s, owner, observeId, taskId) => {
    const [request] = await list(s, owner, { id: String(observeId || '').slice(0, 120), limit: 1 });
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
async function takeOver(ctx, owner, observeId, taskId) {
    const { s, engine } = ctx;
    const { request, run } = await runOf(s, owner, observeId, taskId);
    if (!run) return { error: 'No such task of this request.', status: 404 };
    if (run.taken_over_at) return { ok: true };
    if (!run.open) return { error: run.state === 'approval' ? 'This task has not started: it waits for your approval.' : 'This task has already stopped.', status: 409 };
    let now = run;
    if (run.actor_open) {
        await engine.cancel(run.task_id, owner);
        // The runner ends after Codes has answered its cancel: only then is it known whether the machine stopped.
        if (typeof engine.settled === 'function') await engine.settled(run.task_id);
        now = (await runOf(s, owner, observeId, taskId)).run;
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
            const again = (await runOf(s, owner, observeId, taskId)).run;
            state = again ? again.codes_state : null;
        } else {
            const stop = ctx.adapters && ctx.adapters.stop && ctx.adapters.stop.codes;
            const out = typeof stop === 'function' ? await stop({ requester: owner, taskId: now.codes_task }).catch(() => null) : null;
            state = out && typeof out.state === 'string' ? out.state : null;
        }
        if (state !== 'cancelled') return notStopped(state, now.url);
    }
    // Marked in place, in one statement: two take-overs of a request's tasks at once must both be kept (a list read
    // before and written after would put back the other's copy without its mark). A row from before migration 0101
    // has only task_id.
    await s.db.query(`UPDATE actor_feed_approvals SET tasks = (
            SELECT jsonb_agg(CASE WHEN e->>'task_id' = $3 AND NOT (e ? 'taken_over_at') THEN e || jsonb_build_object('taken_over_at', $4::text) ELSE e END ORDER BY n)
            FROM jsonb_array_elements(COALESCE(tasks, jsonb_build_array(jsonb_build_object('repo', NULL, 'task_id', task_id)))) WITH ORDINALITY AS x(e, n))
        WHERE owner = $1 AND observe_id = $2`, [owner, request.id, run.task_id, s.iso()]);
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

module.exports = { list, approve, takeOver, follow, progressOf, VIA, workOf, reposIn, parseRepos, MAX_REPOS };
