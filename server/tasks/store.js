'use strict';

/**
 * Tasks, their event logs and daily spend in Actor's PostgreSQL database (migrations/0001_tasks.sql), and the task as
 * the wire sees it (platform.task@1). Every function takes the store (server/db.js createStore) first.
 *
 * A requester is 'type:id' (identity.subject-ref@1 in one column): user:usr_…, app:app_…, agent:agt_…, service:<slug>.
 * Spend is kept per requester and UTC day, plus requester '*' for everyone (the operator's daily ceiling).
 */

const OPEN = ['queued', 'running', 'verifying'];
const RETENTION_DAYS = 30;

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const num = (v) => (v == null ? null : Number(v));
const parse = (v) => (v == null ? null : typeof v === 'string' ? JSON.parse(v) : v);

function subjectRef(requester) {
    const i = String(requester).indexOf(':');
    return { type: requester.slice(0, i), id: requester.slice(i + 1) };
}

// follows_note (migration 0109): a turn made after one the approvals page started (its parent's handoff_note, or its
// parent's own follows_note: a follow-up or a fork of such a turn) says so itself, so a shared reader's view
// (http/chat-pages.js sharedTurns) still knows it once that turn is pruned and parent_id is NULL.
async function insertTask(s, t) {
    await s.db.query(
        `INSERT INTO tasks (id, requester, project_id, task, mode, agent, budget_task, budget_day, state, idem_key, idem_hash, created_at, via, webhooks, webhook_secret, timeout_ms, parent_id, fork_of_step, fork_change, agent_id, level, assignment_id, conversation, tools, model, model_source, model_name, tier, run_settings, engine, comparison_id, handoff_note, follows_note)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'queued', $9, $10, $11, $12, $13::jsonb, $14, $15, $16, $17, $18::jsonb, $19, $20, $21, $22::jsonb, $23::jsonb, $24, $25, $26, $27, $28::jsonb, $29::jsonb, $30, $31::jsonb,
                 COALESCE((SELECT p.handoff_note IS NOT NULL OR p.follows_note IS TRUE FROM tasks p WHERE p.id = $16), false))`,
        [t.id, t.requester, t.project_id || null, t.task, t.mode, t.agent || null, t.budget_task, t.budget_day, t.idem_key || null, t.idem_hash || null, t.created_at, t.via || null,
            t.webhooks && t.webhooks.length ? JSON.stringify(t.webhooks) : null, t.webhook_secret || null, t.timeout_ms || null, t.parent_id || null,
            t.fork_of_step == null ? null : Number(t.fork_of_step), t.fork_change ? JSON.stringify(t.fork_change) : null,
            t.agent_id || null, t.level || 'ask', t.assignment_id || null,
            t.conversation ? JSON.stringify(t.conversation) : null, t.tools != null ? JSON.stringify(t.tools) : null, t.model || null,
            t.model_source || null, t.model_name || null, t.tier || null,
            t.run_settings ? JSON.stringify(t.run_settings) : null, t.engine ? JSON.stringify(t.engine) : null, t.comparison_id || null,
            t.handoff_note ? JSON.stringify(t.handoff_note) : null]);
    await addSpend(s, t.requester, 0, { tasks: 1 });
    // Carrying on a chat you removed puts it back on your lists.
    if (t.parent_id && t.fork_of_step == null && await s.db.value('SELECT hidden_at FROM tasks WHERE id = $1 AND requester = $2', [t.parent_id, t.requester])) await hideConversation(s, t.requester, t.parent_id, false);
    return getTask(s, t.id);
}

const getTask = (s, id) => s.db.maybe('SELECT * FROM tasks WHERE id = $1', [id]);

/**
 * The conversation a follow-up continues (Actor v2, stage V2-5b): up to `depth` tasks before it, oldest first, each its
 * question and its answer, only the same person's, only answered ones. An answer's [E#] citations belonged to its own
 * run, so they are taken out: the new run cites only what it fetches itself. Each answer is clipped to `clip` chars.
 */
async function followContext(s, row, { depth = 6, clip = 2500 } = {}) {
    const out = [];
    let at = row && row.parent_id;
    for (let i = 0; at && i < depth; i++) {
        const p = await getTask(s, at);
        if (!p || p.requester !== row.requester) break;
        const result = p.result ? (typeof p.result === 'string' ? JSON.parse(p.result) : p.result) : null;
        if (p.state === 'succeeded' && result && result.answer) {
            const answer = String(result.answer).replace(/\s*\[E\d{1,3}(?:\s*,\s*E\d{1,3})*\]/g, '');
            out.unshift({ task: String(p.task), answer: answer.length > clip ? `${answer.slice(0, clip - 1)}…` : answer });
        }
        at = p.parent_id;
    }
    return out;
}
// A succeeded run whose Codes hand-off Actor did not see end (tasks/handoff.js): not finished, so never "Done".
const UNFINISHED_SQL = "COALESCE(state = 'succeeded' AND result->>'unfinished' = 'true', false)";
/** The follow-ups of a task, oldest first: { id, task, state, created_at, unfinished }. A fork is not a follow-up. */
const followUps = (s, row) => s.db.many(`SELECT id, task, state, created_at, ${UNFINISHED_SQL} AS unfinished FROM tasks WHERE parent_id = $1 AND requester = $2 AND fork_of_step IS NULL ORDER BY created_at, id LIMIT 20`, [row.id, row.requester]);
/** The forks of a task (stage V2-9), newest first: { id, task, state, created_at, fork_of_step, fork_change }. */
const forks = (s, row) => s.db.many('SELECT id, task, state, created_at, fork_of_step, fork_change FROM tasks WHERE parent_id = $1 AND requester = $2 AND fork_of_step IS NOT NULL ORDER BY created_at, id LIMIT 20', [row.id, row.requester]);
/** A person's other finished runs, for the compare links on a task page. */
const recentSucceeded = (s, requester, exceptId, limit = 5) => s.db.many(
    "SELECT id, task, created_at FROM tasks WHERE requester = $1 AND state = 'succeeded' AND id <> $2 ORDER BY id DESC LIMIT $3",
    [requester, exceptId, Math.max(1, limit)],
);
const byIdempotency = (s, requester, key) => s.db.maybe('SELECT * FROM tasks WHERE requester = $1 AND idem_key = $2', [requester, key]);

/** Every turn of the conversation a task belongs to: up to its first turn, then down through the follow-ups. A fork is a conversation of its own. */
const CONVERSATION = `WITH RECURSIVE up AS (
        SELECT id, parent_id, fork_of_step, 0 AS depth FROM tasks WHERE id = $1 AND requester = $2
        UNION ALL
        SELECT p.id, p.parent_id, p.fork_of_step, up.depth + 1 FROM tasks p JOIN up ON p.id = up.parent_id
        WHERE up.fork_of_step IS NULL AND p.requester = $2 AND up.depth < 500
    ), root AS (SELECT id FROM up ORDER BY depth DESC LIMIT 1), turns AS (
        SELECT id, 0 AS depth FROM root
        UNION ALL
        SELECT c.id, turns.depth + 1 FROM tasks c JOIN turns ON c.parent_id = turns.id
        WHERE c.fork_of_step IS NULL AND c.requester = $2 AND turns.depth < 500
    ) SELECT id FROM turns`;

/**
 * Take a conversation off its person's lists, or put it back. One that still works or waits for an answer is not hidden: it would go on spending
 * out of sight. → 'ok' | 'busy' | 'none'
 */
async function hideConversation(s, requester, id, hide = true) {
    const ids = (await s.db.many(CONVERSATION, [id, requester])).map((r) => r.id);
    if (!ids.length) return 'none';
    if (hide) {
        const open = Number(await s.db.value("SELECT count(*) FROM tasks WHERE id = ANY($1) AND state IN ('queued', 'running', 'verifying', 'needs_you')", [ids]));
        if (open) return 'busy';
    }
    await s.db.query('UPDATE tasks SET hidden_at = $2 WHERE id = ANY($1)', [ids, hide ? s.iso() : null]);
    return 'ok';
}

/**
 * A requester's tasks, newest first, without the ones they removed; `via` narrows to the ones that service started for them.
 * `finished` leaves out a succeeded run whose Codes hand-off is not finished (Your tasks' "Done").
 */
async function listTasks(s, requester, { limit = 20, before = null, via = null, states = null, finished = false } = {}) {
    const where = ['requester = $1', 'hidden_at IS NULL'];
    const args = [requester];
    if (via) { args.push(via); where.push(`via = $${args.length}`); }
    // Your tasks' filters (2026-11-19): only these states.
    if (Array.isArray(states) && states.length) { args.push(states); where.push(`state = ANY($${args.length})`); }
    if (finished) where.push(`NOT ${UNFINISHED_SQL}`);
    if (before) { args.push(before); where.push(`id < $${args.length}`); }
    args.push(limit + 1);
    const rows = await s.db.many(`SELECT * FROM tasks WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT $${args.length}`, args);
    const page = rows.slice(0, limit);
    return { rows: page, next: rows.length > limit ? page[page.length - 1].id : null };
}

/**
 * Exact count of a requester's tasks in `states` (default OPEN). It counts what the Now strip lists: a running task
 * stays in it even when its conversation was taken off the lists, because it still spends out of sight (listTasks
 * caps its page at `limit` and skips hidden ones; a badge must not under-count either way).
 */
async function liveCount(s, requester, states = OPEN) {
    return Number(await s.db.value('SELECT count(*) FROM tasks WHERE requester = $1 AND state = ANY($2)', [requester, states]));
}

/**
 * The attempt a fenced write names (plan 18, AW-06): a whole number >= 0, else NaN (an attempt that proves nothing).
 * `undefined`/`null` is "not fenced" and is told apart by the caller.
 */
function fenceOf(attempt) {
    const n = typeof attempt === 'boolean' || attempt === '' ? NaN : Number(attempt);
    return Number.isInteger(n) && n >= 0 ? n : NaN;
}
const fenced = (attempt) => attempt !== undefined && attempt !== null;

/**
 * Patch a task's columns (only the ones named).
 *
 * With `attempt` (plan 18, AW-06), the patch lands only while the row still counts that attempt (its `resumes`, a row
 * from before resumes were counted being attempt 0): once a newer attempt of the task has started, a late write from
 * the older run changes nothing and null is returned. The check is in the same UPDATE, so a resume that counts a new
 * attempt either comes after it or makes it change nothing.
 */
async function updateTask(s, id, patch, { attempt } = {}) {
    const cols = Object.keys(patch);
    const fence = fenced(attempt) ? fenceOf(attempt) : null;
    if (Number.isNaN(fence)) return null;
    if (!cols.length) return getTask(s, id);
    const json = new Set(['result', 'explanation', 'fork_change', 'receipt']);
    const sets = cols.map((c, i) => `${c} = $${i + 2}${json.has(c) ? '::jsonb' : ''}`);
    const vals = cols.map((c) => (json.has(c) && patch[c] != null ? JSON.stringify(patch[c]) : patch[c]));
    if (fence === null) {
        await s.db.query(`UPDATE tasks SET ${sets.join(', ')} WHERE id = $1`, [id, ...vals]);
        return getTask(s, id);
    }
    const hit = await s.db.maybe(`UPDATE tasks SET ${sets.join(', ')} WHERE id = $1 AND COALESCE(resumes, 0) = $${cols.length + 2} RETURNING id`, [id, ...vals, fence]);
    return hit ? getTask(s, id) : null;
}

/** True while the task row still counts `attempt` (a whole number); false once a newer one started or the row is gone. */
async function isAttempt(s, id, attempt) {
    const fence = fenceOf(attempt);
    if (Number.isNaN(fence)) return false;
    return !!(await s.db.maybe('SELECT id FROM tasks WHERE id = $1 AND COALESCE(resumes, 0) = $2', [id, fence]));
}

/**
 * Count a newer attempt of an open task and queue it (a wait that ended, plan A2): the row's `resumes` goes up by one
 * in the statement that writes it. Null when the task is not open, or when the attempt it counts has already written
 * its end (plan 18, AW-06): that end goes out whole (its notice, trigger card, mail reply and row follow the event), so
 * a wake that comes while it does finds the task ending, the same as one that comes just after. The row is locked
 * first, so the end event (appendEvent, fenced on the attempt) and this either come one after the other.
 */
async function requeue(s, id) {
    return s.tx(async () => {
        const row = await s.db.maybe('SELECT state FROM tasks WHERE id = $1 FOR UPDATE', [id]);
        if (!row || !OPEN.includes(row.state)) return null;
        // The newest end, or the newest queueing of an attempt: an end after the last queueing is this attempt's own.
        const last = await s.db.maybe(`SELECT body->>'kind' AS kind FROM task_events WHERE task_id = $1
            AND (body->>'kind' = 'end' OR (body->>'kind' = 'state' AND body->>'state' = 'queued')) ORDER BY seq DESC LIMIT 1`, [id]);
        if (last && last.kind === 'end') return null;
        const hit = await s.db.maybe("UPDATE tasks SET state = 'queued', resumes = COALESCE(resumes, 0) + 1, finished_at = NULL WHERE id = $1 RETURNING id", [id]);
        return hit ? getTask(s, id) : null;
    });
}

/**
 * Append one event; returns it with its seq (the task's own counter). With `attempt` (plan 18, AW-06) it is written
 * only while the row still counts that attempt, in the same statement that takes the seq; else null, nothing written.
 */
async function appendEvent(s, taskId, body, { attempt } = {}) {
    const fence = fenced(attempt) ? fenceOf(attempt) : null;
    if (Number.isNaN(fence)) return null;
    return s.tx(async () => {
        const seq = fence === null
            ? await s.db.value('UPDATE tasks SET last_seq = last_seq + 1 WHERE id = $1 RETURNING last_seq', [taskId])
            : await s.db.maybe('UPDATE tasks SET last_seq = last_seq + 1 WHERE id = $1 AND COALESCE(resumes, 0) = $2 RETURNING last_seq', [taskId, fence])
                .then((r) => (r ? r.last_seq : null));
        if (fence !== null && (seq === null || seq === undefined)) return null;
        // A watching name (item 16) is the owner's journal's alone: never stored with an event, public or detail.
        // A sub-agent's own steps (sub_steps, plan 126) are private detail like a call's arguments: never in the public body.
        // seen_by (plan 18, AW-06): the task and attempt that ran this step; kept beside the event, not on the wire.
        // outcome (plan AW-06): what became of an action, for boot recovery; also kept beside the event.
        // refused_connector (plan 380): the connector whose call Actor's registry refused, for the person's own turn.
        const { args, call_id, full_output, ui_sources, ui_approval, sub_steps, seen_by, outcome, refused_connector, trajectory, watching, ...publicBody } = require('../agent-ui/redact').clean(body);
        const detail = { args, call_id, full_output, ui_sources, ui_approval, sub_steps, seen_by, outcome, refused_connector, trajectory };
        const event = { task_id: taskId, seq: Number(seq), ...publicBody };
        await s.db.query('INSERT INTO task_events (task_id, seq, body, ui_detail) VALUES ($1, $2, $3::jsonb, $4::jsonb)', [taskId, event.seq, JSON.stringify(event), JSON.stringify(detail)]);
        return event;
    });
}

/** A task's newest event, or null. */
async function lastEvent(s, taskId) {
    const row = await s.db.maybe('SELECT body FROM task_events WHERE task_id = $1 ORDER BY seq DESC LIMIT 1', [taskId]);
    if (!row) return null;
    return typeof row.body === 'string' ? JSON.parse(row.body) : row.body;
}

/**
 * The person's newest take-over or hand-back of the desk on this task: 'take', 'back' or null (none yet). The engine's
 * own agent hand-offs (they name an agent) are not the person's.
 */
async function lastHandoff(s, taskId) {
    const rows = await s.db.many("SELECT body FROM task_events WHERE task_id = $1 AND body->>'step' = 'handoff' AND body->>'agent' IS NULL ORDER BY seq DESC LIMIT 1", [taskId]);
    const e = rows[0] ? parse(rows[0].body) : null;
    const text = String((e && e.text) || '');
    if (/^You took over the desk/.test(text)) return 'take';
    if (/^You gave the desk back/.test(text)) return 'back';
    return null;
}

/**
 * Desks plan D4: while an agent waits for its person (hand_to_person), its newest step is the "Needs you" line, until
 * the person has used the desk and let go. Then the task's record says so (needs_you: what, the link to the desk and
 * the step's seq), so whatever shows the task (Vibe's chat) can ask the person where they are.
 */
async function needsYou(s, row) {
    if (!row || !OPEN.includes(row.state)) return null;
    const e = await lastEvent(s, row.id);
    if (!e || e.step !== 'text' || !/^Needs you: /.test(String(e.text || ''))) return null;
    const text = String(e.text).replace(/^Needs you: /, '');
    const url = (text.match(/https:\/\/\S+$/) || [])[0] || null;
    return { seq: Number(e.seq), what: text.replace(/\s*Open your agent's desk.*$/s, '').trim().slice(0, 300), url };
}

/**
 * The desk a running task works on now (Desks plan: Watch and Take over), from its own computer_desk results: a start
 * answers {"watch": <the person's page for that desk on OpenVibe.Bot>, "running": true, "kind"?}, a stop
 * {"running": false}. Tool results come from Actor's own tools, never from the model. → { url, kind } or null.
 */
const DESK_WATCH = /^\{"watch":"(https:\/\/[^"\\\s]{1,300})"/;
function deskFrom(events) {
    let desk = null;
    for (const e of events) {
        if (!e || e.step !== 'tool_result' || e.tool !== 'computer_desk' || e.is_error) continue;
        const t = String(e.text || '');
        const m = DESK_WATCH.exec(t);
        if (m && /"running":true/.test(t)) {
            let parsed = null;
            try { parsed = JSON.parse(t); } catch { parsed = null; }
            desk = { url: m[1], kind: (/"kind":"(browser|desktop)"/.exec(t) || [])[1] || null };
            // See it work: the private Live stream the desk started for this task (Link's desk.stream), if any.
            if (parsed && parsed.stream && typeof parsed.stream === 'object') desk.stream = parsed.stream;
        } else if (/"running":false/.test(t)) desk = null;
    }
    return desk;
}

/**
 * Where a desk is, from Bot's screen page address (agents/computers.js watchUrl): { machine, desk }, the desk 'main'
 * when the address names none; null for any other address. What a watch link needs (plan L55 C1b).
 */
function deskPlace(url) {
    const at = /\/machines\/(dev_[A-Za-z0-9_-]{1,64})\/screen(?:\?desk=([a-z0-9-]{1,40}))?$/.exec(String(url || ''));
    return at ? { machine: at[1], desk: at[2] || 'main' } : null;
}

async function taskDesk(s, row) {
    if (!row || !OPEN.includes(row.state)) return null;
    const rows = await s.db.many('SELECT body FROM task_events WHERE task_id = $1 ORDER BY seq DESC LIMIT 200', [row.id]);
    return deskFrom(rows.map((r) => parse(r.body)).reverse());
}

/**
 * The Computer a task opened (plan 2026-11-07: one id), read from its own computer_desk results: the last start that
 * carried one, cleared by a stop. The event's `computer` is set by the loop from the tool's own answer, never by the
 * model. → { session_id, machine, where, cost_hint } or null.
 */
function computerFrom(events) {
    let computer = null;
    for (const e of events) {
        if (!e || e.step !== 'tool_result' || e.tool !== 'computer_desk' || e.is_error) continue;
        if (e.computer === null) computer = null;
        else if (e.computer && typeof e.computer === 'object' && !Array.isArray(e.computer)) computer = e.computer;
    }
    return computer;
}

async function taskComputer(s, row) {
    if (!row || !OPEN.includes(row.state)) return null;
    const rows = await s.db.many('SELECT body FROM task_events WHERE task_id = $1 ORDER BY seq DESC LIMIT 200', [row.id]);
    return computerFrom(rows.map((r) => parse(r.body)).reverse());
}

async function eventsAfter(s, taskId, after = 0) {
    const rows = await s.db.many('SELECT body FROM task_events WHERE task_id = $1 AND seq > $2 ORDER BY seq', [taskId, after]);
    return rows.map((r) => parse(r.body));
}

/**
 * The events with the detail a replay needs (See it work, W1): the tool args that appendEvent keeps out of the public
 * body (a click's x,y; a browser action). They were stripped of credential-shaped fields before they were stored, and
 * the replay blanks typed text again. Only the task's own replay reads this. `observations: true` also returns a
 * result's stored safe observation (full_output: the whole cleaned output, '[redacted]' for a secret result) instead
 * of leaving only the 600-character preview, plus server-written speech provenance; only ATIF asks for those.
 */
async function eventsDetailed(s, taskId, after = 0, { childSteps = false, observations = false } = {}) {
    const rows = await s.db.many('SELECT body, ui_detail FROM task_events WHERE task_id = $1 AND seq > $2 ORDER BY seq', [taskId, after]);
    return rows.map((r) => {
        const body = parse(r.body) || {};
        const detail = parse(r.ui_detail) || {};
        // A sub-agent's steps only when the caller asks (the task's owner's own page): off by default.
        return {
            ...body,
            ...(detail.args !== undefined ? { args: detail.args } : {}),
            ...(detail.call_id ? { call_id: detail.call_id } : {}),
            ...(detail.seen_by ? { seen_by: detail.seen_by } : {}),
            ...(childSteps && detail.sub_steps ? { sub_steps: detail.sub_steps } : {}),
            ...(detail.refused_connector ? { refused_connector: detail.refused_connector } : {}),
            ...(observations && typeof detail.full_output === 'string' ? { full_output: detail.full_output } : {}),
            ...(observations && detail.trajectory ? { trajectory: detail.trajectory } : {}),
        };
    });
}

/**
 * What the task's own event log says became of these tool calls (plan AW-06). The loop writes every tool_result with
 * its call id and its outcome (both kept in ui_detail) before the next checkpoint, so a pre-act checkpoint is checked
 * against it. The newest result of a call decides:
 *   'confirmed' it finished, or the person said it happened: settled, never run again;
 *   'refused'   Actor refused it before the tool ran (a rule, a setting, an approval declined): nothing happened;
 *   'unknown'   it ended in an error (a timeout, a failure inside the tool), or it waits for the person (a pending
 *               approval card, a Day ask): it may or may not have happened.
 * A call with no result is not in the map (missing: it may or may not have happened). A result written before outcomes
 * were (no outcome) counts as confirmed only when it was not an error; an error is never taken to be a refusal.
 *
 * A call id is the model's, and a model may use one again in a later turn (or a hand-off's model the same ids), so a
 * result counts only when it was written after the action started: `calls` are the checkpoint's intents, and each one's
 * `after_seq` is where the log stood when it was written (loop.js act). An intent without it (the previous release, or
 * a log position that could not be read) counts only a result after the newest tool_call of its id AND stamped later
 * than the intent's own started_at: a call's tool_call event is written only after the call ran, so a process stopped
 * inside a reused id's second call has only the first call's tool_call and result in the log, and that result is not
 * the second's. An intent with neither a position nor a start time settles nothing. A bare id counts every result.
 * → Map call_id → { outcome, text }.
 * A computer_batch step is keyed by its own step_call_id (checkpoint-state recordId, plan 255).
 */
async function actionOutcomes(s, taskId, calls) {
    // A computer_batch step's result is under the step's own id, not the batch's (checkpoint-state recordId, plan 255).
    const { recordId } = require('../runtime/checkpoint-state');
    const after = new Map();
    for (const c of calls || []) {
        const intent = c != null && typeof c === 'object' ? c : { call_id: c };
        if (intent.call_id == null) continue;
        const id = recordId(intent);
        const seq = intent.after_seq != null && Number.isInteger(Number(intent.after_seq)) ? Number(intent.after_seq) : null;
        const legacy = c != null && typeof c === 'object' && seq == null;
        const started = legacy ? Date.parse(String(intent.started_at || '')) : NaN;
        const was = after.get(id);
        // An intent with no position: only a result stamped after it started can be its (Infinity: none can).
        const since = legacy ? (Number.isFinite(started) ? started : Infinity) : -Infinity;
        after.set(id, { seq: Math.max(seq == null ? -1 : seq, was ? was.seq : -1), legacy: legacy || Boolean(was && was.legacy), since: Math.max(since, was ? was.since : -Infinity) });
    }
    const out = new Map();
    if (!taskId || !after.size) return out;
    const rows = await s.db.many(
        `SELECT seq, body->>'step' AS step, ui_detail->>'call_id' AS call_id, ui_detail->>'outcome' AS outcome, body->>'is_error' AS is_error, body->>'text' AS text, body->>'at' AS at
           FROM task_events
          WHERE task_id = $1 AND body->>'step' IN ('tool_call', 'tool_result') AND ui_detail->>'call_id' = ANY($2::text[])
          ORDER BY seq`,
        [taskId, [...after.keys()]],
    );
    for (const r of rows) {
        const id = String(r.call_id);
        const from = after.get(id);
        if (r.step === 'tool_call') {
            // The previous release's intent: its own tool_call is the newest one of its id; an older result is not its.
            if (from.legacy) { out.delete(id); from.seq = Math.max(from.seq, Number(r.seq)); }
            continue;
        }
        if (Number(r.seq) <= from.seq) continue;
        if (from.legacy) {
            const at = Date.parse(String(r.at || ''));
            if (!(Number.isFinite(at) && at > from.since)) continue;
        }
        const failed = r.is_error === 'true';
        const outcome = r.outcome === 'unknown' ? 'unknown'
            : r.outcome === 'confirmed' && !failed ? 'confirmed'
                : r.outcome === 'refused' && failed ? 'refused'
                    : failed ? 'unknown' : 'confirmed';
        out.set(id, { outcome, text: String(r.text || '') });
    }
    return out;
}

/** Add to a requester's and everyone's spend today (tasks counts only the requester's). */
async function addSpend(s, requester, usd, { tasks = 0 } = {}) {
    const day = dayOf(s.now());
    for (const [who, n] of [[requester, tasks], ['*', 0]]) {
        await s.db.query(
            `INSERT INTO spend_daily (requester, day, usd, tasks) VALUES ($1, $2, $3, $4)
             ON CONFLICT (requester, day) DO UPDATE SET usd = spend_daily.usd + EXCLUDED.usd, tasks = spend_daily.tasks + EXCLUDED.tasks`,
            [who, day, usd, n]);
    }
}

/**
 * Lock today's spend rows for a check-then-insert (the global '*' row first, then the person's, so two creations
 * never deadlock) and read them with what open tasks may still spend (their per-task budgets: spend accrues as a
 * task runs, so a check that only saw accrued spend would let concurrent tasks overrun the caps). Inside a
 * transaction. → { mine: { usd, tasks, reserved }, all: { usd, reserved } }
 */
async function lockSpendToday(s, requester) {
    const day = dayOf(s.now());
    await s.db.query(`INSERT INTO spend_daily (requester, day, usd, tasks) VALUES ('*', $1, 0, 0), ($2, $1, 0, 0) ON CONFLICT (requester, day) DO NOTHING`, [day, requester]);
    const all = await s.db.maybe(`SELECT usd FROM spend_daily WHERE requester = '*' AND day = $1 FOR UPDATE`, [day]);
    const mine = await s.db.maybe('SELECT usd, tasks FROM spend_daily WHERE requester = $1 AND day = $2 FOR UPDATE', [requester, day]);
    const open = await s.db.maybe(`SELECT COALESCE(sum(budget_task), 0) AS all_reserved, COALESCE(sum(budget_task) FILTER (WHERE requester = $1), 0) AS mine_reserved
        FROM tasks WHERE state = ANY($2)`, [requester, OPEN]);
    return {
        mine: { usd: Number(mine.usd), tasks: Number(mine.tasks), reserved: Number(open.mine_reserved) },
        all: { usd: Number(all.usd), reserved: Number(open.all_reserved) },
    };
}

async function spendToday(s, requester) {
    const row = await s.db.maybe('SELECT usd, tasks FROM spend_daily WHERE requester = $1 AND day = $2', [requester, dayOf(s.now())]);
    // What runs still open may yet spend: the same reservation the create gate counts, read without locking.
    const open = await s.db.maybe('SELECT COALESCE(sum(budget_task), 0) AS reserved FROM tasks WHERE requester = $1 AND state = ANY($2)', [requester, OPEN]);
    return { usd: row ? Number(row.usd) : 0, tasks: row ? Number(row.tasks) : 0, reserved: Number(open.reserved) };
}

/** The last `days` days of a requester's spend, oldest first, each day present (0 when nothing ran). */
/**
 * What a person's answers used (2026-11-17, the owner on the Vibe session: "display usage stats and tokens and all that
 * for each harness or API balances or cost"): today and the days Actor keeps, from each task's receipt (agents.step@1
 * 1.3.0: tokens and dollars by rung, and the model) and the dollars from spend_daily. A receipt covers its own task's
 * model calls only, so summing them counts each call once. Tasks from before receipts (2026-11-16) count in the dollars
 * and the tasks, not in the tokens.
 */
const USAGE_RUNGS = ['allowance', 'key', 'plan', 'machine', 'credits'];
function sumUsage(rows, today) {
    const n = (v) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : 0; };
    const blank = () => ({ usd: 0, tokens: 0, tasks: 0, by: {} });
    const out = { today: blank(), period: blank(), models: new Map() };
    for (const row of rows || []) {
        let r = null;
        try { r = parse(row.receipt); } catch { r = null; }
        const c = r && r.cost && typeof r.cost === 'object' ? r.cost : null;
        const day = String(row.created_at || '').slice(0, 10);
        const into = day === today ? [out.today, out.period] : [out.period];
        for (const t of into) {
            t.tasks += 1;
            if (!c) continue;
            t.tokens += n(c.tokens);
            for (const k of USAGE_RUNGS) {
                const b = c.by && c.by[k];
                if (!b) continue;
                const was = t.by[k] || (t.by[k] = { usd: 0, tokens: 0, tasks: 0 });
                was.usd += n(b.usd); was.tokens += n(b.tokens); was.tasks += 1;
            }
        }
        if (!c) continue;
        // Each model a task used gets its own share (plan 249: receipts since 2026-12-22 list every model, `models`);
        // an older receipt names only the last model, which then counts for the whole task as before.
        const listed = Array.isArray(r.models) ? r.models.filter((m) => m && typeof m.id === 'string' && m.id) : [];
        const shares = listed.length ? listed.map((m) => ({ m, usd: n(m.usd), tokens: n(m.tokens) }))
            : (r.model && typeof r.model.id === 'string' && r.model.id ? [{ m: r.model, usd: n(c.usd), tokens: n(c.tokens) }] : []);
        const counted = new Set();
        for (const { m, usd, tokens } of shares) {
            const id = m.id.slice(0, 200);
            const was = out.models.get(id) || { id, provider: typeof m.provider === 'string' ? m.provider.slice(0, 40) : null, usd: 0, tokens: 0, tasks: 0 };
            was.usd += usd; was.tokens += tokens;
            if (!counted.has(id)) { was.tasks += 1; counted.add(id); }
            out.models.set(id, was);
        }
    }
    const r6 = (x) => Math.round(x * 1e6) / 1e6;
    const tidy = (t) => {
        const by = {};
        for (const k of USAGE_RUNGS) if (t.by[k]) by[k] = { usd: r6(t.by[k].usd), tokens: Math.round(t.by[k].tokens), tasks: t.by[k].tasks };
        return { usd: r6(t.usd), tokens: Math.round(t.tokens), tasks: t.tasks, by };
    };
    return {
        today: tidy(out.today), period: tidy(out.period),
        models: [...out.models.values()].sort((a, b) => b.tokens - a.tokens || b.usd - a.usd).slice(0, 12)
            .map((m) => ({ ...m, usd: r6(m.usd), tokens: Math.round(m.tokens) })),
    };
}

/** The person's usage today and over `days` (at most what Actor keeps): sumUsage over their tasks, dollars by day. */
async function usageOf(s, requester, days = RETENTION_DAYS) {
    const span = Math.max(1, Math.min(RETENTION_DAYS, Math.floor(Number(days)) || RETENTION_DAYS));
    const today = dayOf(s.now());
    const since = new Date(Date.parse(`${today}T00:00:00Z`) - (span - 1) * 86_400_000).toISOString();
    const [rows, spend] = await Promise.all([
        s.db.many('SELECT created_at, receipt FROM tasks WHERE requester = $1 AND created_at >= $2 ORDER BY id DESC LIMIT 5000', [requester, since]),
        spendDays(s, requester, span),
    ]);
    const out = sumUsage(rows, today);
    // Dollars: spend_daily is what Actor counts against the day's limit (every task, also those before receipts).
    out.today.usd = Math.max(out.today.usd, Math.round(Number(spend[spend.length - 1].usd) * 1e6) / 1e6);
    out.period.usd = Math.max(out.period.usd, Math.round(spend.reduce((t, d) => t + Number(d.usd), 0) * 1e6) / 1e6);
    return { days: span, since: since.slice(0, 10), ...out };
}

async function spendDays(s, requester, days = 7) {
    const today = Date.parse(`${dayOf(s.now())}T00:00:00Z`);
    const keys = Array.from({ length: days }, (_, i) => dayOf(today - (days - 1 - i) * 86_400_000));
    const rows = await s.db.many('SELECT day, usd, tasks FROM spend_daily WHERE requester = $1 AND day = ANY($2)', [requester, keys]);
    const by = new Map(rows.map((r) => [String(r.day).slice(0, 10), r]));
    return keys.map((day) => ({ day, usd: by.has(day) ? Number(by.get(day).usd) : 0, tasks: by.has(day) ? Number(by.get(day).tasks) : 0 }));
}

/** Every task a stopped process left open: the boot's resume pass looks at each one (stage V2-9). */
const openTasks = (s) => s.db.many(
    "SELECT * FROM tasks WHERE state IN ('queued', 'running', 'verifying', 'needs_you') ORDER BY id",
);

/**
 * At boot: the tasks the resume pass could not continue (no checkpoint, the resume cap, checkpoints off) are failed
 * rather than re-run behind the person's back. `ids` narrows it to those; `detail` says why when it is not the default.
 */
async function failInterrupted(s, { ids = null, detail = null, report = false } = {}) {
    const args = [s.iso(), detail || 'Actor restarted while this task was running. Nothing was charged after the restart; ask again.'];
    // With session reports on, the same statement marks the report due: the failure and its delivery are one write.
    // The due time is its own parameter ($3): finished_at is text and report_due_at a timestamptz.
    if (report) args.push(args[0]);
    let sql = `UPDATE tasks SET state = 'failed', error_code = 'actor.task.interrupted',
                error_detail = $2, finished_at = $1, result = NULL${report ? ', report_due_at = $3, report_attempts = 0' : ''}
         WHERE state IN ('queued', 'running', 'verifying', 'needs_you')`;
    if (Array.isArray(ids)) {
        if (!ids.length) return [];
        args.push(ids);
        sql += ' AND id = ANY($' + args.length + '::text[])';
    }
    sql += ' RETURNING id';
    const rows = await s.db.many(sql, args);
    return rows.map((r) => r.id);
}

/** Tasks (and their events) older than the retention window go. */
async function prune(s) {
    const cutoff = new Date(s.now() - RETENTION_DAYS * 86_400_000).toISOString();
    const n = await s.db.exec('DELETE FROM tasks WHERE created_at < $1', [cutoff]);
    await s.db.query('DELETE FROM spend_daily WHERE day < $1', [cutoff.slice(0, 10)]);
    // See it work: a replay's pictures go with the task that saw them.
    await require('./stills').prune(s).catch(() => null);
    // The ended waits openvibe-sdk held for those tasks (plan 377): no foreign key takes them with the task.
    await require('../waits/sdk').prune(s);
    return n;
}

/** A task row → platform.task@1. */
function toWire(row, { baseUrl }) {
    const ended = !OPEN.includes(row.state);
    const t = {
        id: row.id,
        requester: subjectRef(row.requester),
        task: row.task,
        mode: row.mode,
        budget: { per_task_usd: num(row.budget_task), per_day_usd: num(row.budget_day) },
        state: row.state,
        created_at: row.created_at,
        finished_at: row.finished_at || null,
        result: row.state === 'succeeded' || (row.state === 'cancelled' && row.result) ? parse(row.result) : null,
        cost: row.cost_usd == null ? null : { usd: Math.round(num(row.cost_usd) * 1e6) / 1e6, free_allowance_used: Math.round(num(row.free_usd || 0) * 1e6) / 1e6 },
        explanation: parse(row.explanation),
        progress: ended ? null : { stream_url: `${baseUrl}/api/v1/tasks/${row.id}/events`, last_seq: Number(row.last_seq || 0), events: ['output', 'state', 'end'] },
        cancel: row.cancel_at ? { requested_at: row.cancel_at, ...(row.cancel_by ? { requested_by: subjectRef(row.cancel_by) } : {}) } : null,
        error: row.error_code ? { code: row.error_code, detail: row.error_detail || '' } : null,
    };
    // A task is a thread (A-1): the contact it runs as and its own level. effective_level needs the parent chain, so
    // the API adds it on a read (contacts.effectiveLevelFor); the row itself carries the thread's own level.
    if (row.agent_id) t.agent_id = row.agent_id;
    t.level = row.level || 'ask';
    if (row.project_id) t.project_id = row.project_id;
    if (t.explanation && !t.explanation.length) t.explanation = null;
    // What the task registered; the signing secret is never part of the task as read (only the creating answer has it).
    const hooks = parse(row.webhooks);
    if (hooks && hooks.length) t.webhooks = hooks.map((h) => ({ url: h.url, events: h.events, ...(h.secret_ref ? { secret_ref: h.secret_ref } : {}) }));
    return t;
}

/** Ended tasks whose session report is due: the mark is on the task row, written with its terminal state. */
async function pendingReports(s, limit = 50, due = s.iso()) {
    return s.db.many(
        'SELECT id AS task_id, COALESCE(report_attempts, 0) AS attempts FROM tasks WHERE report_due_at IS NOT NULL AND report_due_at <= $1 ORDER BY report_due_at, id LIMIT $2',
        [due, limit]);
}

async function ackReport(s, taskId) {
    await s.db.query('UPDATE tasks SET report_due_at = NULL, report_attempts = 0 WHERE id = $1', [String(taskId)]);
}

const backoff = (attempts) => Math.min(300_000, 1000 * 2 ** Math.min(10, Number(attempts) || 0));

async function bumpReportAttempt(s, { task_id, attempts }) {
    await s.db.query('UPDATE tasks SET report_attempts = COALESCE(report_attempts, 0) + 1, report_due_at = $2 WHERE id = $1 AND report_due_at IS NOT NULL',
        [String(task_id), new Date(s.now() + backoff(attempts)).toISOString()]);
}

/** The copy Report may hold for a task: { task_id, audience, attempts } or null. */
const reportCopy = (s, taskId) => s.db.maybe('SELECT task_id, audience, attempts FROM report_copies WHERE task_id = $1', [String(taskId)]);

/** Before a POST: remember the widest audience that may now exist at Report. */
async function recordReportCopy(s, taskId, audience) {
    if (audience !== 'public' && audience !== 'link') throw new Error('a report copy is public or link');
    await s.db.query(`INSERT INTO report_copies (task_id, audience, next_attempt_at) VALUES ($1, $2, $3)
        ON CONFLICT (task_id) DO UPDATE SET audience = CASE WHEN report_copies.audience = 'public' OR excluded.audience = 'public' THEN 'public' ELSE 'link' END`,
        [String(taskId), audience, s.iso()]);
}

async function dropReportCopy(s, taskId) {
    await s.db.query('DELETE FROM report_copies WHERE task_id = $1', [String(taskId)]);
}

/** Copies with no delivery left to settle them (the task was erased, or its delivery ended): each must be withdrawn. */
async function orphanReportCopies(s, limit = 50, due = s.iso()) {
    return s.db.many(`SELECT c.task_id, c.audience, c.attempts FROM report_copies c
        LEFT JOIN tasks t ON t.id = c.task_id
        WHERE (t.id IS NULL OR t.report_due_at IS NULL) AND c.next_attempt_at <= $1
        ORDER BY c.next_attempt_at, c.task_id LIMIT $2`, [due, limit]);
}

async function bumpReportCopy(s, { task_id, attempts }) {
    await s.db.query('UPDATE report_copies SET attempts = attempts + 1, next_attempt_at = $2 WHERE task_id = $1',
        [String(task_id), new Date(s.now() + backoff(attempts)).toISOString()]);
}

module.exports = { insertTask, getTask, byIdempotency, listTasks, liveCount, hideConversation, updateTask, isAttempt, requeue, appendEvent, eventsAfter, eventsDetailed, actionOutcomes, lastEvent, lastHandoff, needsYou, deskFrom, deskPlace, taskDesk, computerFrom, taskComputer, addSpend, spendToday, spendDays, usageOf, sumUsage, lockSpendToday, failInterrupted, openTasks, prune, toWire, subjectRef, dayOf, parseJson: parse, OPEN, RETENTION_DAYS, followContext, followUps, forks, recentSucceeded, pendingReports, ackReport, bumpReportAttempt, reportCopy, recordReportCopy, dropReportCopy, orphanReportCopies, bumpReportCopy };
