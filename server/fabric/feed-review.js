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
 *   list(s, owner, { limit })        → [{ id, agent_id, agent_name, at, link, text, task_id }]
 *   approve(ctx, owner, observeId)   → { task } | { error, status }
 */
const { createTask } = require('../tasks/create');

const HTTPS = /^https:\/\/[^\s<>"]+$/;
const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v) || {};

/** The held Feed requests of one owner, newest first; each with its post link and its words. */
async function list(s, owner, { limit = 50, id = null } = {}) {
    const rows = await s.db.many(`SELECT o.id, o.agent_id, o.record, o.created_at, a.name AS agent_name, f.task_id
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
        out.push({ id: r.id, agent_id: r.agent_id, agent_name: r.agent_name, at: r.created_at, link, text: words.join('\n\n').slice(0, 8000), task_id: r.task_id || null });
    }
    return out;
}

/**
 * The coding task an approved request starts: the post's words, then where they came from. The post's address is
 * written without its scheme: Codes takes the first https URL in a task as its repository (agents/codes.js repoIn).
 */
function workOf(request) {
    return `${request.text}\n\n(A request from the Feed post ${request.link.replace(/^https:\/\//, '')}, which I read and approved.)`;
}

async function approve(ctx, owner, observeId) {
    const { s, config, engine, webhooks } = ctx;
    const [request] = await list(s, owner, { id: String(observeId || '').slice(0, 120), limit: 1 });
    if (!request) return { error: 'No such Feed request of yours, or it was removed.', status: 404 };
    if (request.task_id) return { error: 'You already approved this request.', status: 409, task_id: request.task_id };
    // The claim comes first, so two clicks start one task.
    const claimed = await s.db.maybe(`INSERT INTO actor_feed_approvals (owner, observe_id, agent_id, approved_at) VALUES ($1, $2, $3, $4)
        ON CONFLICT (owner, observe_id) DO NOTHING RETURNING observe_id`, [owner, request.id, request.agent_id, s.iso()]);
    if (!claimed) return { error: 'You already approved this request.', status: 409 };
    let out;
    try {
        // The owner just approved these exact words, so the task does not ask again (as approvals.js does for a
        // codes.task); the always-ask floor still applies (the words may still ask for a deletion or a payment).
        out = await createTask({ s, config, engine, webhooks, principal: { requester: owner, via: null, project: null }, body: { task: workOf(request), agent: 'codes', mode: 'balanced', level: 'full' }, ownMachine: true });
    } catch (err) {
        out = { detail: 'The task could not start.', status: 500, err };
    }
    if (!out || !out.task) {
        await s.db.query('DELETE FROM actor_feed_approvals WHERE owner = $1 AND observe_id = $2 AND task_id IS NULL', [owner, request.id]);
        if (out && out.err) throw out.err;
        return { error: (out && out.detail) || 'The task could not start.', status: (out && out.status) || 422 };
    }
    await s.db.query('UPDATE actor_feed_approvals SET task_id = $3 WHERE owner = $1 AND observe_id = $2', [owner, request.id, out.task.id]);
    return { task: out.task };
}

module.exports = { list, approve, workOf };
