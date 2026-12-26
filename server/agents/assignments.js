'use strict';

/**
 * The assignment tree (plan §12, A-2): one record for all delegated work. Every hand-off is one node —
 * a person giving Actor a task, a routine or Watch trigger starting a run, an agent handing work to
 * another agent, or Actor starting a Codes or Space task. A task that predates the tree gets its root
 * node lazily, the first time one is needed.
 *
 * The fields are actor.assignment@1. The effective level is the higher of the agent's own and the one
 * inherited from the parent, and only a person's or a routine's line passes a level down: outside work
 * never does. A child never runs above its parent's effective level, so no hand-off approves more than the
 * root was granted. The root's budget is the tree's budget; a child is refused once it is spent. A child's
 * grant (its tools, files and own budget cap, server/agents/grants.js) is a subset of its parent's or the
 * child is not opened. A cancel cascades down the tree, and the tasks the nodes ran are stopped by the API.
 *
 *   ensureForTask(s, config, task, { origin })  → the task's root node (created lazily)
 *   openChild(s, { owner, parent, ... })       → one hand-off below a node | { error, status, code }
 *   closeChild(s, owner, id, state, { spentUsd }) → the node, ended once (the first end stays)
 *   tree(s, owner, id)                         → { assignment, children } | null (owner-only)
 *   cancelTree(s, owner, id)                   → { assignment, cancelled } | null (owner-only)
 *   endLeftOpen(s, root, taskId)               → the children an earlier attempt of the task left open, ended
 *   syncTaskState(s, task) / syncSpent(s, root) / spendOf(s, root)
 *   wire(row, budget), ID, ORIGINS, MODES, REPLIES, STATES, TERMINAL
 */

const levels = require('./levels');
const contacts = require('./contacts');
const grants = require('./grants');

const ID = /^asg_[0-9A-HJKMNP-TV-Z]{26}$/;
const ORIGINS = ['person', 'routine', 'outside'];
const MODES = ['work', 'consult', 'notify'];
const REPLIES = ['resume', 'poll', 'none'];
const STATES = ['queued', 'running', 'waiting', 'succeeded', 'failed', 'cancelled'];
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
const OPEN_STATES = new Set(['queued', 'running', 'waiting']);

const round = (n) => Math.round(Math.max(0, Number(n) || 0) * 1e6) / 1e6;
const isoOrNull = (v) => (v ? String(v) : null);

/** A task's state as the assignment state that shows it on the tree. */
const stateOf = (state) => (state === 'needs_you' ? 'waiting' : ['running', 'verifying'].includes(state) ? 'running' : STATES.includes(state) ? state : 'queued');

/** The level a node's steps run at: its own and the agent's, plus the inherited level when the line passes one down. */
function effectiveLevel(own, agentLevel = 'ask', parent = null) {
    const inherited = parent && (parent.origin === 'person' || parent.origin === 'routine') ? parent.effective_level : null;
    return levels.maxLevel(own, agentLevel, inherited);
}

/** The node as actor.assignment@1 answers it. */
function wire(row, budget = null) {
    const b = budget || {
        limit_usd: round(row.budget_usd),
        spent_usd: round(row.budget_spent_usd),
        remaining_usd: round(Math.max(0, Number(row.budget_usd) - Number(row.budget_spent_usd))),
    };
    return {
        id: row.id,
        root: row.root,
        parent: row.parent || null,
        depth: Number(row.depth) || 0,
        origin: row.origin,
        mode: row.mode,
        reply: row.reply,
        agent_id: row.agent_id || null,
        task_id: row.task_id || null,
        level: row.level,
        effective_level: row.effective_level,
        budget: { limit_usd: round(b.limit_usd), spent_usd: round(b.spent_usd), remaining_usd: round(b.remaining_usd) },
        state: row.state,
        created_at: row.created_at,
        updated_at: row.updated_at,
        started_at: isoOrNull(row.started_at),
        ended_at: isoOrNull(row.ended_at),
    };
}

const byId = (s, owner, id) => (ID.test(String(id || '')) ? s.db.maybe('SELECT * FROM actor_assignments WHERE id = $1 AND owner = $2', [id, owner]) : null);
const rootOf = async (s, row) => (row && row.root === row.id ? row : row ? s.db.maybe('SELECT * FROM actor_assignments WHERE id = $1 AND owner = $2', [row.root, row.owner]) : null);

/** What a root has spent: the task ids of its tree count once, whatever number of nodes names them. */
async function spendOf(s, rootId) {
    const value = await s.db.value(`SELECT COALESCE(SUM(cost_usd), 0) FROM tasks WHERE id IN
        (SELECT DISTINCT task_id FROM actor_assignments WHERE root = $1 AND task_id IS NOT NULL)`, [rootId]);
    return round(value);
}

/** The root's budget with what the tree has spent so far. */
async function budgetOf(s, root) {
    const limit = round(root && root.budget_usd);
    const spent = await spendOf(s, root && root.root);
    return { limit_usd: limit, spent_usd: spent, remaining_usd: round(Math.max(0, limit - spent)) };
}

/** Who started the line, when the caller did not say. */
function originOf(task, explicit) {
    if (ORIGINS.includes(explicit)) return explicit;
    if (!String((task && task.requester) || '').startsWith('user:')) return 'outside';
    // An agent-started run without a caller's origin is a routine: a person's manual run passes 'person'.
    if (/^agent:agt_/.test(String((task && task.via) || ''))) return 'routine';
    return 'person';
}

/** The agent of a task (its own, the personal agent that started it, or the person's Vibe). */
const agentOf = (s, config, task) => contacts.agentForTask(s, config, task).catch(() => null);

/** Make the task's root node, or return the one it already has. */
async function ensureForTask(s, config, task, { origin = null, level = null } = {}) {
    if (!task || !task.id || !String(task.requester || '').startsWith('user:')) return null;
    if (task.assignment_id) {
        const linked = await byId(s, task.requester, task.assignment_id);
        if (linked) return linked;
    }
    const existing = await s.db.maybe('SELECT * FROM actor_assignments WHERE task_id = $1 AND depth = 0 ORDER BY created_at, id LIMIT 1', [task.id]);
    if (existing) {
        if (!task.assignment_id) await s.db.query('UPDATE tasks SET assignment_id = $2 WHERE id = $1 AND assignment_id IS NULL', [task.id, existing.id]);
        return existing;
    }
    const agent = await agentOf(s, config, task);
    const own = levels.LEVELS.includes(task.level) ? task.level : 'ask';
    // A routine runs at the level the person made it with and never above it: the agent's standing level may raise
    // an ordinary hand-off, but a trigger made in a thread cannot borrow more autonomy than that thread had.
    const effective = ORIGINS.includes(origin) && origin === 'routine' && levels.LEVELS.includes(level)
        ? levels.minLevel(effectiveLevel(own, agent && agent.level), level)
        : effectiveLevel(own, agent && agent.level);
    const now = s.iso();
    const id = s.newId('asg');
    let row = await s.db.maybe(`INSERT INTO actor_assignments
        (id, owner, root, parent, depth, origin, mode, reply, agent_id, task_id, level, effective_level, budget_usd, budget_spent_usd, state, created_at, updated_at, started_at, ended_at)
        VALUES ($1,$2,$1,NULL,0,$3,'work','resume',$4,$5,$6,$7,$8,0,$9,$10,$10,$11,$12)
        ON CONFLICT DO NOTHING RETURNING *`,
    [id, task.requester, originOf(task, origin), agent ? agent.id : (task.agent_id || null), task.id, own, effective,
        round(task.budget_task), stateOf(task.state), now, OPEN_STATES.has(stateOf(task.state)) ? now : null, TERMINAL.has(stateOf(task.state)) ? task.finished_at || now : null]);
    if (!row) row = await s.db.maybe('SELECT * FROM actor_assignments WHERE task_id = $1 AND depth = 0 ORDER BY created_at, id LIMIT 1', [task.id]);
    if (row) await s.db.query('UPDATE tasks SET assignment_id = $2 WHERE id = $1 AND assignment_id IS NULL', [task.id, row.id]);
    return row;
}

/** The node and every node above it, root first: the line whose grants a child's must sit inside. */
const chainOf = (s, row) => s.db.many(`WITH RECURSIVE up AS (
        SELECT * FROM actor_assignments WHERE id = $1 AND owner = $2
        UNION ALL
        SELECT a.* FROM actor_assignments a JOIN up u ON a.id = u.parent WHERE a.owner = $2
    ) SELECT * FROM up ORDER BY depth`, [row.id, row.owner]);

/**
 * What a parent can still give a new child: its own cap and the root's money left, less what its open children
 * hold. A child's hold is released when it ends; what it really spent is in the root's spend by then. An open child
 * from before plan 246 (no budget of its own) holds everything, so nothing more is promised beside it.
 */
async function availableUnder(s, parent, parentGrant, budget) {
    const moneyLeft = budget.remaining_usd;
    const cap = parentGrant.budget_usd == null ? moneyLeft : Math.min(parentGrant.budget_usd, moneyLeft);
    const held = await s.db.maybe(`SELECT COALESCE(SUM(grant_budget_usd), 0) AS held, COUNT(*) FILTER (WHERE grant_budget_usd IS NULL) AS unbounded
        FROM actor_assignments WHERE parent = $1 AND owner = $2 AND state IN ('queued', 'running', 'waiting')`, [parent.id, parent.owner]);
    if (Number(held && held.unbounded) > 0) return 0;
    return Math.max(0, cap - Number((held && held.held) || 0));
}

/**
 * One hand-off below a node. Refused when the parent has ended, the root's budget is spent or the child asks for more
 * than its parent holds. The check and the insert are one step under a lock on the root's row, so two children opened
 * at once cannot both be promised the same money, and a Stop that ends the line first leaves nothing opened below it.
 */
async function openChild(s, { owner, parent, origin = null, mode = 'work', reply = 'resume', agentId = null, taskId = null, level = null, state = 'queued', grant = null }) {
    if (!parent || parent.owner !== owner || !parent.id) return { error: 'no such assignment of yours', status: 404, code: 'actor.assignment.not_found' };
    const asked = grants.parse(grant);
    if (asked.error) return { error: asked.error, status: 422, code: 'actor.assignment.grant' };
    let agentLevel = 'ask';
    if (agentId) {
        const row = await s.db.maybe('SELECT level FROM actor_agents WHERE id = $1 AND owner = $2', [agentId, owner]);
        if (row) agentLevel = row.level;
    }
    return s.tx(async () => {
        // The root's row is the one place every admission and every cancel in this tree takes turns.
        const root = await s.db.maybe('SELECT * FROM actor_assignments WHERE id = $1 AND owner = $2 FOR UPDATE', [parent.root || parent.id, owner]);
        if (!root) return { error: 'the root of that assignment is gone', status: 409, code: 'actor.assignment.ended' };
        // The parent as it is now, not as the caller last saw it: a Stop may have ended it since.
        const chain = await chainOf(s, parent);
        const fresh = chain[chain.length - 1];
        if (!fresh || fresh.id !== parent.id || chain[0].id !== root.id) return { error: 'no such assignment of yours', status: 404, code: 'actor.assignment.not_found' };
        if (chain.some((n) => TERMINAL.has(n.state))) return { error: 'that assignment has ended', status: 409, code: 'actor.assignment.ended' };
        const budget = await budgetOf(s, root);
        if (budget.limit_usd > 0 && budget.remaining_usd <= 0) return { error: 'the assignment tree has spent its budget', status: 429, code: 'actor.assignment.budget' };
        const held = grants.fold(chain);
        if (held.error) return { error: `nothing can be opened below it: ${held.error}`, status: 409, code: 'actor.assignment.grant' };
        const available = await availableUnder(s, fresh, held.grant, budget);
        const given = grants.narrow(held.grant, asked.grant, { availableUsd: available });
        if (given.wider) return { error: `the child asked for more than its parent holds: ${given.wider.join(', ')}`, status: 403, code: 'actor.assignment.wider' };
        const own = levels.LEVELS.includes(level) ? level : agentLevel;
        // Never above the parent: an agent's own standing level does not lift a hand-off over what its line was granted,
        // and a parent whose level cannot be read passes down the lowest.
        const ceiling = levels.LEVELS.includes(fresh.effective_level) ? fresh.effective_level : 'ask';
        const effective = levels.minLevel(effectiveLevel(own, agentLevel, fresh), ceiling);
        const now = s.iso();
        const stateNow = STATES.includes(state) && !TERMINAL.has(state) ? state : 'queued';
        return s.db.maybe(`INSERT INTO actor_assignments
            (id, owner, root, parent, depth, origin, mode, reply, agent_id, task_id, level, effective_level, budget_usd, budget_spent_usd, state, created_at, updated_at, started_at, ended_at,
             grant_tools, grant_files, grant_budget_usd)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,0,$14,$15,$15,$16,NULL,$17::jsonb,$18::jsonb,$19) RETURNING *`,
        [s.newId('asg'), owner, root.id, fresh.id, Number(fresh.depth) + 1, ORIGINS.includes(origin) ? origin : fresh.origin,
            MODES.includes(mode) ? mode : 'work', REPLIES.includes(reply) ? reply : 'resume', agentId || null, taskId || null, own, effective,
            round(root.budget_usd), stateNow, now, stateNow === 'running' || stateNow === 'waiting' ? now : null,
            given.grant.tools ? JSON.stringify(given.grant.tools) : null, given.grant.files ? JSON.stringify(given.grant.files) : null, given.grant.budget_usd]);
    });
}

/**
 * End one child node (a Codes task, a Space action, a sub-agent's consult). A node ends once: the first terminal state
 * written stays (a Stop that cancelled it is not turned into "succeeded" by the child returning after it, nor the
 * other way round), and the node as it stands is returned. `spentUsd` records what the child really spent.
 */
async function closeChild(s, owner, id, state, { spentUsd = null } = {}) {
    const next = STATES.includes(state) ? state : 'failed';
    const spent = spentUsd == null || !Number.isFinite(Number(spentUsd)) ? null : round(spentUsd);
    const row = await s.db.maybe(`UPDATE actor_assignments SET state = $3, updated_at = $4,
        started_at = COALESCE(started_at, CASE WHEN $3 IN ('running','waiting','succeeded','failed','cancelled') THEN $4 END),
        ended_at = CASE WHEN $3 IN ('succeeded','failed','cancelled') THEN COALESCE(ended_at, $4) ELSE ended_at END,
        budget_spent_usd = COALESCE($5::double precision, budget_spent_usd)
        WHERE id = $1 AND owner = $2 AND state NOT IN ('succeeded', 'failed', 'cancelled') RETURNING *`, [id, owner, next, s.iso(), spent]);
    return row || byId(s, owner, id);
}

/** The node and its direct children, owner-only. */
async function tree(s, owner, id) {
    const node = await byId(s, owner, id);
    if (!node) return null;
    const root = await rootOf(s, node);
    const budget = root ? await budgetOf(s, root) : null;
    const children = await s.db.many('SELECT * FROM actor_assignments WHERE parent = $1 AND owner = $2 ORDER BY created_at, id LIMIT 100', [node.id, owner]);
    return { assignment: wire(node, budget), children: children.map((c) => wire(c, budget)) };
}

/**
 * Cancel a node and every node below it. Nodes that already ended keep their end: a cancel stops work,
 * it does not rewrite history. The caller (the API) stops the tasks the returned nodes ran.
 */
async function cancelTree(s, owner, id) {
    const node = await byId(s, owner, id);
    if (!node) return null;
    const now = s.iso();
    // Under the root's lock, like an admission: a child being opened right now is either refused or cancelled here.
    const cancelled = await s.tx(async () => {
        await s.db.maybe('SELECT id FROM actor_assignments WHERE id = $1 AND owner = $2 FOR UPDATE', [node.root, owner]);
        return s.db.many(`WITH RECURSIVE subtree AS (
            SELECT id FROM actor_assignments WHERE id = $1 AND owner = $2
            UNION ALL
            SELECT a.id FROM actor_assignments a JOIN subtree t ON a.parent = t.id WHERE a.owner = $2
        )
        UPDATE actor_assignments SET state = 'cancelled', updated_at = $3, ended_at = COALESCE(ended_at, $3)
        WHERE id IN (SELECT id FROM subtree) AND owner = $2
          AND state NOT IN ('succeeded', 'failed', 'cancelled')
        RETURNING *`, [id, owner, now]);
    });
    const after = await byId(s, owner, id);
    const root = after ? await rootOf(s, after) : null;
    const budget = root ? await budgetOf(s, root) : null;
    return {
        assignment: after ? wire(after, budget) : null,
        cancelled: cancelled.map((row) => wire(row, budget)),
        task_ids: [...new Set(cancelled.map((row) => row.task_id).filter(Boolean))],
    };
}

/**
 * Keep the root node's state with its task's (the engine calls this after every state change). A task that is
 * stopped also ends the nodes it opened itself (its consults, Codes and Space hand-offs) that are still open, under the
 * root's lock: whichever of the Stop and the child's own return comes first is the child's one end.
 */
async function syncTaskState(s, task) {
    if (!task || !task.id) return;
    const state = stateOf(task.state);
    const now = s.iso();
    await s.db.query(`UPDATE actor_assignments SET state = $2, updated_at = $3,
        started_at = COALESCE(started_at, CASE WHEN $2 IN ('running','waiting') THEN $3 END),
        ended_at = CASE WHEN $2 IN ('succeeded','failed','cancelled') THEN COALESCE(ended_at, $3) ELSE ended_at END
        WHERE task_id = $1 AND depth = 0`, [task.id, state, now]);
    if (state === 'cancelled') {
        const tops = await s.db.many('SELECT id, owner FROM actor_assignments WHERE task_id = $1 AND depth = 0', [task.id]);
        for (const top of tops) {
            await s.tx(async () => {
                await s.db.maybe('SELECT id FROM actor_assignments WHERE id = $1 AND owner = $2 FOR UPDATE', [top.id, top.owner]);
                await s.db.query(`UPDATE actor_assignments SET state = 'cancelled', updated_at = $3, ended_at = COALESCE(ended_at, $3)
                    WHERE root = $1 AND task_id = $2 AND depth > 0 AND state NOT IN ('succeeded', 'failed', 'cancelled')`, [top.id, task.id, now]);
            });
        }
    }
    const roots = await s.db.many('SELECT DISTINCT root FROM actor_assignments WHERE task_id = $1', [task.id]);
    for (const r of roots) await syncSpent(s, r.root);
}

/**
 * A run of a task starts: nothing an earlier attempt of the same task opened below its root can still be running (one
 * task runs one attempt at a time). A process that stopped before a child's end was written (a crash, or a deploy that
 * closed the store first) leaves that child open, and an open child holds its budget (one from the release before
 * plan 246 holds everything), so the run's own hand-offs would be refused for money nobody uses. Those children end
 * here, as failed, under the root's lock like an admission. Returns the nodes it ended.
 */
async function endLeftOpen(s, root, taskId) {
    if (!root || !root.id || !taskId) return [];
    return s.tx(async () => {
        await s.db.maybe('SELECT id FROM actor_assignments WHERE id = $1 AND owner = $2 FOR UPDATE', [root.id, root.owner]);
        return s.db.many(`UPDATE actor_assignments SET state = 'failed', updated_at = $4, ended_at = COALESCE(ended_at, $4)
            WHERE root = $1 AND owner = $2 AND task_id = $3 AND depth > 0 AND state IN ('queued', 'running', 'waiting') RETURNING *`,
        [root.id, root.owner, taskId, s.iso()]);
    });
}

/** Write the tree's spend onto the root (a read of the tree also computes it live). */
async function syncSpent(s, rootId) {
    const spent = await spendOf(s, rootId);
    await s.db.query('UPDATE actor_assignments SET budget_spent_usd = $2 WHERE id = $1', [rootId, spent]);
    return spent;
}

module.exports = {
    ID, ORIGINS, MODES, REPLIES, STATES, TERMINAL, stateOf, effectiveLevel, wire,
    byId, ensureForTask, openChild, closeChild, endLeftOpen, tree, cancelTree, syncTaskState, syncSpent, spendOf, budgetOf,
};
