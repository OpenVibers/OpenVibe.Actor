'use strict';

/**
 * Actor's Action Center items (plan 2026-10-28 §3.10, common.action-item@1): the person's tasks, the approvals
 * waiting on them, and their personal agents' next scheduled runs. The mapping from Actor's own states to the five
 * Action Center buckets lives in bucketFor(), so the table can be tested on its own; byStage() is the list's order.
 */

const PUBLIC_ORIGIN = 'https://openvibe.actor';
const kinds = require('../agents/kinds');
// The shared code map (Contracts' ai.run-error@1): the words, next step and action every product shows for a code.
const RUN_ERRORS = require('openvibe-contracts/manifests/ai-run-error-codes.v1.json').codes;
const { recoveryUnsure } = require('../runtime/checkpoint-state');
const OPEN = ['queued', 'running', 'verifying'];
// A task that can still wait on its person: the open states and needs_you (tasks/store.js failInterrupted's list).
const LIVE = [...OPEN, 'needs_you'];
const UNSURE_NEXT = 'Open the task and check what its last action did before you try again.';
const NOT_RERUNNABLE_NEXT = 'Open the task to review it.';

// Actor's own word → the Action Center bucket. A task whose newest event is a "Needs you:" line is waiting, though
// its state is still running; the route passes needsYou for that.
const STATE_BUCKET = Object.freeze({
    queued: 'running',
    running: 'running',
    verifying: 'running',
    needs_you: 'waiting',
    pending: 'waiting',
    scheduled: 'scheduled',
    succeeded: 'done',
    approved: 'done',
    done: 'done',
    failed: 'failed',
    interrupted: 'failed',
    declined: 'failed',
    cancelled: 'failed',
    expired: 'failed',
});

function bucketFor(state, { needsYou = false } = {}) {
    if (needsYou && OPEN.includes(state)) return 'waiting';
    return STATE_BUCKET[state] || 'failed';
}

// The order a person reads the list in (plan 61): what waits on them first, then what is running, then what failed or
// was interrupted (a stop or a deploy records a task as failed), then what is coming up, then what is done.
const STAGE_ORDER = Object.freeze(['waiting', 'running', 'failed', 'scheduled', 'done']);

function stageRank(bucket) {
    const i = STAGE_ORDER.indexOf(bucket);
    return i < 0 ? STAGE_ORDER.length : i;
}

function ms(value) {
    const n = value instanceof Date ? value.getTime() : Date.parse(String(value || ''));
    return Number.isFinite(n) ? n : 0;
}

/** Sort items by stage; inside a stage the newest first, and an upcoming run the soonest first. */
function byStage(a, b) {
    const rank = stageRank(a.bucket) - stageRank(b.bucket);
    if (rank) return rank;
    if (a.bucket === 'scheduled') {
        const next = ms(a.next_run_at) - ms(b.next_run_at);
        if (next) return next;
    }
    const newer = ms(b.updated_at) - ms(a.updated_at);
    if (newer) return newer;
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/** What the person may do from the list (common.action-item@1.actions). */
function actionsFor(bucket, { approval = false, canCancel = false, canRetry = false } = {}) {
    if (bucket === 'waiting' && approval) return ['approve', 'decline', 'open'];
    if (bucket === 'running') return canCancel ? ['open', 'cancel'] : ['open'];
    if (bucket === 'failed') return canRetry ? ['open', 'retry'] : ['open'];
    return ['open'];
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' };

/** Plain text (no HTML or Markdown), single line, at most `max` characters. */
function plain(value, max = 400) {
    let s = value == null ? '' : String(value);
    s = s.replace(/```[\s\S]*?```/g, ' ').replace(/<\/?[^>]+>/g, ' ')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/&([a-zA-Z#0-9]+);/g, (m, k) => (Object.hasOwn(ENTITIES, k) ? ENTITIES[k] : m))
        .replace(/[`*_~]+/g, '').replace(/^[#>\s-]+/gm, '')
        .replace(/\s+/g, ' ').trim();
    if (s.length > max) s = `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
    return s;
}

function parse(value) {
    if (value == null) return null;
    if (typeof value !== 'string') return value;
    try { return JSON.parse(value); } catch { return null; }
}

/** The "Needs you:" hand-off in a task's newest event, if it is one (tasks/store.js needsYou). */
function needsYou(event) {
    if (!event || event.step !== 'text' || !/^Needs you: /.test(String(event.text || ''))) return null;
    const text = String(event.text).replace(/^Needs you: /, '');
    const url = (text.match(/https:\/\/\S+$/) || [])[0] || null;
    return { seq: Number(event.seq), what: text.replace(/\s*Open your agent's desk.*$/s, '').trim().slice(0, 300), url };
}

function answerOf(result) {
    const r = parse(result);
    if (!r || typeof r !== 'object') return '';
    for (const key of ['answer', 'text', 'summary']) if (typeof r[key] === 'string') return r[key];
    return '';
}

/**
 * The quiet line a waiting task shows (plan A2): the wait's own words and how long it has waited. The task's
 * state is still running (a wait is a row beside the task, not a new state), so this is where the person sees
 * that nothing is happening on purpose.
 */
function waitLineOf(wait, now = () => Date.now()) {
    const line = plain(wait && wait.line ? wait.line : '', 200);
    if (!line) return null;
    const started = Date.parse(String(wait.created_at || ''));
    if (!Number.isFinite(started)) return line;
    const mins = Math.max(0, Math.round((now() - started) / 60_000));
    return `${line} · ${mins} min`;
}

function runErrorFor(code) {
    const known = RUN_ERRORS[code] || RUN_ERRORS.unknown;
    return { code: RUN_ERRORS[code] ? code : 'unknown', words: known.words, next: known.next, action: known.action };
}

function taskItem(row, { lastEvent = null, steps = null, wait = null, now = () => Date.now(), retryable = true } = {}) {
    // A "Needs you:" line or an open wait counts only while the task can still go on. A finished task keeps its own
    // ending: a restart that failed a task waiting on its person (store.failInterrupted takes needs_you too) leaves
    // that last event and may leave the wait row open, and neither may hide why the task stopped.
    const live = LIVE.includes(row.state);
    const needs = live ? needsYou(lastEvent) : null;
    const interrupted = row.state === 'failed' && row.error_code === 'actor.task.interrupted';
    const state = needs ? 'needs_you' : (interrupted ? 'interrupted' : row.state);
    const bucket = bucketFor(row.state, { needsYou: Boolean(needs) });
    const updated = row.finished_at || (lastEvent && lastEvent.at) || row.created_at;
    const stale = !live && Boolean(needsYou(lastEvent));
    const last = lastEvent && !stale && (lastEvent.text || (lastEvent.tool ? `Using ${lastEvent.tool}` : ''));
    const waiting = live ? waitLineOf(wait, now) : null;
    // A task a restart or a deploy stopped is its own state, not a failure like any other: the person sees that
    // Actor stopped (not the task), and why it was not continued. Its error_detail is always a sentence Actor wrote
    // itself (tasks/store.js failInterrupted, tasks/engine.js, runtime/checkpoint-state.js recoveryDetail), never a
    // provider's text, so it is safe to show; any other failure keeps its raw detail out of the list.
    // A stop after an action that may or may not have happened (plan AW-06) is never retried from here: the task's own
    // page asks the person to say they checked it first, and the Action Center's Retry would skip that. So its next
    // step and action replace the code map's one-tap retry.
    const unsure = row.state === 'failed' && recoveryUnsure({ code: row.error_code, detail: row.error_detail });
    const mapped = row.state === 'failed' ? runErrorFor(interrupted ? 'run.interrupted' : 'task.failed') : null;
    // A skill run whose skill is no longer offered to its owner at the pinned version (skills.rerunnable) has no
    // Retry either, so neither its next step nor its action may say retry.
    const failure = mapped && unsure ? { ...mapped, next: UNSURE_NEXT, action: 'open' }
        : (mapped && !retryable ? { ...mapped, next: NOT_RERUNNABLE_NEXT, action: 'open' } : mapped);
    const reason = interrupted ? plain(row.error_detail, 400) : '';
    const summary = waiting || (needs ? needs.what : (failure ? (reason || failure.words) : (answerOf(row.result) || last)));
    const duration = row.started_at && row.finished_at ? Math.max(0, Date.parse(row.finished_at) - Date.parse(row.started_at)) : null;
    return {
        service: 'actor',
        id: row.id,
        kind: 'agent_task',
        title: plain(row.skill_subject_title || row.skill_name || row.task || row.id, 160) || row.id,
        summary: summary ? plain(summary, 400) : null,
        bucket,
        state,
        agent: row.agent ? plain(row.agent, 80) : (lastEvent && lastEvent.agent ? plain(lastEvent.agent, 80) : null),
        cost_usd: row.cost_usd == null ? null : Number(row.cost_usd),
        steps: steps == null ? null : Number(steps),
        error: failure ? failure.words : null,
        run_error: failure,
        skill: row.skill_slug || null,
        subject: { kind: row.skill_slug && /wiki|article/.test(row.skill_slug) ? 'wiki' : row.skill_slug && /post|changelog/.test(row.skill_slug) ? 'post' : row.skill_slug && /image|pic/.test(row.skill_slug) ? 'image' : 'task', title: plain(row.skill_subject_title || row.skill_name || row.task || row.id, 160) || row.id, url: `${PUBLIC_ORIGIN}/tasks/${row.id}` },
        model: null, maker: null,
        duration_ms: Number.isFinite(duration) ? duration : null,
        step: bucket === 'running' ? plain(last || 'Working on your task', 240) : null,
        created_at: row.created_at,
        updated_at: updated,
        href: `${PUBLIC_ORIGIN}/tasks/${row.id}`,
        actions: actionsFor(bucket, { canCancel: OPEN.includes(row.state), canRetry: retryable && ((row.state === 'failed' && !unsure) || row.state === 'cancelled') }),
    };
}

/**
 * The approval a finished task stopped at, if it did (tasks/engine.js: a coding task that must be approved first ends
 * 'succeeded' with result.approval and nothing run). That row says succeeded, but the work has not started: the
 * person's yes is what it waits for. An answer that only mentions an approval does not count.
 */
function stoppedAtApproval(row) {
    if (!row || row.state !== 'succeeded') return null;
    const r = parse(row.result);
    const id = r && r.approval && typeof r.approval.id === 'string' ? r.approval.id : null;
    return id && r.checked && r.checked.by === 'none' ? id : null;
}

function approvalItem(row, { agentName = null, thread = null, held = null, noteHeld = false } = {}) {
    const bucket = bucketFor(row.state);
    const payload = parse(row.payload) || {};
    // A payment (plan HO7): once approved, the item says what was paid and who received it, not what it would do.
    // A pending tip keeps the ordinary words: nothing has been paid yet.
    const money = row.kind === 'money' && row.state === 'approved' && payload && payload.spend === 'tip' && payload.amount
        ? `Paid ${Number(payload.amount)} Vibes to ${payload.to_label || payload.to || 'a creator'}`
        : null;
    // The kind in plain words and the thread it came from (plan HO1): a raw agent id says nothing to a person,
    // so the agent's own name is used, and the kind reads as a phrase. A request with no thread of its own
    // (an old row) keeps its own words.
    const detail = (thread ? plain(thread, 200) : null) || (payload.task ? plain(payload.task, 200) : null);
    const device = row.kind === 'device.camera' ? `device.camera · ${plain(payload.why || row.summary, 250)}`
        : row.kind === 'device.location' ? `device.location${payload.precise ? '.precise' : ''} · ${plain(payload.why || row.summary, 250)}` : null;
    const about = device || money || [kinds.label(row.kind), detail].filter(Boolean).join(' · ');
    const deviceAnswer = row.kind === 'device.camera' || row.kind === 'device.location';
    return {
        service: 'actor',
        id: row.id,
        kind: 'approval',
        title: plain(row.summary || row.id, 160) || row.id,
        summary: about ? plain(about, 400) : null,
        bucket,
        state: row.state,
        agent: agentName ? plain(agentName, 80) : null,
        // The task that stopped here (held): one item for one decision, carrying what that task already spent and did,
        // and the step its worker stopped at, so the queue counts it once and never as done.
        cost_usd: held && held.row.cost_usd != null ? Number(held.row.cost_usd) : null,
        steps: held && held.steps != null ? Number(held.steps) : null,
        ...(held ? { step: plain(`Stopped at: ${row.summary || kinds.label(row.kind)}. Nothing has run yet.`, 240) } : {}),
        error: row.state === 'expired' ? 'This approval expired before it was decided.' : null,
        created_at: row.created_at,
        updated_at: row.decided_at || row.created_at,
        href: `${PUBLIC_ORIGIN}/me/approvals/${row.id}`,
        // A device answer is given on its page; so is a coding request that also sends an earlier run's note (noteHeld,
        // agents/approvals.js noteOf): only its page shows what goes, so only there can it be approved.
        actions: (deviceAnswer || noteHeld) && bucket === 'waiting' ? ['open', 'decline'] : actionsFor(bucket, { approval: true }),
    };
}

function deviceNotice(row, agentName = null) {
    return {
        service: 'actor', id: row.id, kind: 'agent_task', title: plain(row.title, 160),
        summary: `notify · ${plain(row.body, 380)}`, bucket: 'done', state: 'done',
        agent: agentName ? plain(agentName, 80) : null, cost_usd: null, steps: null, error: null,
        created_at: row.created_at, updated_at: row.created_at,
        href: `${PUBLIC_ORIGIN}/tasks/${row.task_id}`, actions: ['open'],
    };
}

function scheduledItem(agent) {
    return {
        service: 'actor',
        id: agent.id,
        kind: 'agent_task',
        title: plain(agent.name || agent.id, 160) || agent.id,
        summary: agent.instructions ? plain(agent.instructions, 400) : null,
        bucket: 'scheduled',
        state: 'scheduled',
        agent: plain(agent.name || agent.id, 80),
        cost_usd: null,
        steps: null,
        error: null,
        created_at: agent.created_at,
        updated_at: agent.updated_at || agent.created_at,
        next_run_at: agent.next_run_at,
        href: `${PUBLIC_ORIGIN}/me/agents/${agent.id}`,
        actions: ['open'],
    };
}

module.exports = { PUBLIC_ORIGIN, OPEN, STAGE_ORDER, bucketFor, byStage, actionsFor, plain, needsYou, waitLineOf, taskItem, stoppedAtApproval, approvalItem, deviceNotice, scheduledItem };
