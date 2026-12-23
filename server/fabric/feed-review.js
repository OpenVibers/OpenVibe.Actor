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
 * An observe record's id is numbered per agent (engine.js recordObserve: observe_1, observe_2, …), so a request is
 * named by its agent and its id together. The agent's aggregate is the truth and keeps its newest records; its SQL
 * mirror keeps the older ones, but drops a record whose id another agent's record already took (actor_fabric_observe's
 * key is the id alone), so both are read.
 *
 *   list(s, owner, { limit })                → [{ id, agent_id, agent_name, at, link, text, task_id }]
 *   approve(ctx, owner, agentId, observeId)  → { task } | { error, status }
 */
const { createTask } = require('../tasks/create');

const HTTPS = /^https:\/\/[^\s<>"]+$/;
const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v) || {};
const isFeed = (record) => record && record.review && record.review.source === 'feed' && !record.review.removed;
// The SQL rows read beside the aggregates: held requests live 14 days at most, so this bounds a page, not a person.
const SQL_ROWS = 2000;

/** The held Feed requests of one owner, newest first; each with its post link and its words. */
async function list(s, owner, { limit = 50, agent = null, id = null } = {}) {
    const max = Math.max(1, Math.min(200, Number(limit) || 50));
    const aggregates = await s.db.many(`SELECT f.agent_id, f.state, a.name AS agent_name FROM actor_work_fabric f
        JOIN actor_agents a ON a.id = f.agent_id AND a.owner = f.owner
        WHERE f.owner = $1 AND ($2::text IS NULL OR f.agent_id = $2)`, [owner, agent]);
    if (!aggregates.length) return [];
    const agents = new Map(aggregates.map((r) => [r.agent_id, { name: r.agent_name, state: parse(r.state) }]));
    // One entry per agent and record id; the aggregate's copy wins over the mirror's.
    const found = new Map();
    const key = (agentId, recordId) => `${agentId}\u0000${recordId}`;
    const mirrored = await s.db.many(`SELECT agent_id, record FROM actor_fabric_observe
        WHERE owner = $1 AND record->'review'->>'source' = 'feed' AND NOT jsonb_exists(record->'review', 'removed')
        AND ($2::text IS NULL OR agent_id = $2) AND ($3::text IS NULL OR id = $3)
        ORDER BY created_at DESC, seq DESC LIMIT ${SQL_ROWS}`, [owner, agent, id]);
    for (const r of mirrored) {
        const record = parse(r.record);
        if (agents.has(r.agent_id) && record.id != null) found.set(key(r.agent_id, String(record.id)), { agent_id: r.agent_id, record });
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
        const triggers = agents.get(agentId).state.triggers || {};
        const words = (Array.isArray(record.trigger_ids) ? record.trigger_ids : []).map((t) => (Object.hasOwn(triggers, t) ? triggers[t].text : null)).filter((t) => typeof t === 'string' && t.trim());
        // No link or no words left: the request was removed, and only its audit row stays.
        if (!link || !words.length) continue;
        out.push({ id: String(record.id), agent_id: agentId, agent_name: agents.get(agentId).name, at: record.at, seq: Number(record.seq) || 0, link, text: words.join('\n\n').slice(0, 8000), task_id: null });
    }
    out.sort((a, b) => (String(b.at || '') > String(a.at || '') ? 1 : String(b.at || '') < String(a.at || '') ? -1 : b.seq - a.seq));
    const shown = out.slice(0, max);
    if (shown.length) {
        const approved = new Map((await s.db.many('SELECT agent_id, observe_id, task_id FROM actor_feed_approvals WHERE owner = $1 AND agent_id = ANY($2::text[])',
            [owner, [...new Set(shown.map((r) => r.agent_id))]])).map((r) => [key(r.agent_id, r.observe_id), r.task_id]));
        for (const r of shown) r.task_id = approved.get(key(r.agent_id, r.id)) || null;
    }
    return shown.map(({ seq, ...r }) => r);
}

/**
 * The coding task an approved request starts: the post's words, then where they came from. The post's address is
 * written without its scheme: Codes takes the first https URL in a task as its repository (agents/codes.js repoIn).
 */
function workOf(request) {
    return `${request.text}\n\n(A request from the Feed post ${request.link.replace(/^https:\/\//, '')}, which I read and approved.)`;
}

/** The task's idempotency key: one task per request, however often the approve is sent or retried. */
const approvalKey = (agentId, observeId) => `feed-approve:${agentId}:${observeId}`;

async function approve(ctx, owner, agentId, observeId) {
    const { s, config, engine, webhooks } = ctx;
    const agent = String(agentId || '').slice(0, 60), id = String(observeId || '').slice(0, 60);
    const [request] = /^[A-Za-z0-9_]+$/.test(agent) && /^[A-Za-z0-9_]+$/.test(id) ? await list(s, owner, { agent, id, limit: 1 }) : [];
    if (!request) return { error: 'No such Feed request of yours, or it was removed.', status: 404 };
    if (request.task_id) return { error: 'You already approved this request.', status: 409, task_id: request.task_id };
    // The owner just approved these exact words, so the task does not ask again (as approvals.js does for a
    // codes.task); the always-ask floor still applies (the words may still ask for a deletion or a payment). The key
    // makes two clicks, or a retry after an approve that was cut off, start the one task (tasks/create.js replayTask).
    const out = await createTask({ s, config, engine, webhooks, principal: { requester: owner, via: null, project: null }, body: { task: workOf(request), agent: 'codes', mode: 'balanced', level: 'full', idempotency_key: approvalKey(request.agent_id, request.id) }, ownMachine: true });
    if (!out || !out.task) return { error: (out && out.detail) || 'The task could not start.', status: (out && out.status) || 422 };
    await s.db.query(`INSERT INTO actor_feed_approvals (owner, agent_id, observe_id, task_id, approved_at) VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (owner, agent_id, observe_id) DO NOTHING`, [owner, request.agent_id, request.id, out.task.id, s.iso()]);
    return { task: out.task };
}

module.exports = { list, approve, workOf };
