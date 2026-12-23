'use strict';

/**
 * The loop's state as a checkpoint, and back (Actor v2, stage V2-9).
 *
 * A checkpoint has to hold everything the loop needs to continue after a restart: the messages, the evidence ledger,
 * the plan and the brain's two ledgers, the allow-list, the budget spent and the tier. It holds no functions, no
 * signal, no store and no tool module: those are rebuilt from the live process.
 *
 *   snapshot(state, { spent }) → a JSON-safe object
 *   restore(snapshot)           → a state the loop's drive() can continue, or null for an unknown version
 *
 * A tool result the tool marked secret is kept as a redacted item (checkpoints.js strips it before sealing); its
 * evidence id stays, so an answer that cited it still has a coherent ledger. The restored ledger is rebuilt item by
 * item, so ids stay E1, E2, … exactly as they were.
 *
 * This module is pure: no database, no crypto, so a test can round-trip a state.
 */

const { createLedger } = require('./evidence');
const { createProgress } = require('./brain/ledger');
const { createEscalations } = require('./brain/escalate');

const VERSION = 1;
const MAX_MESSAGES = 2000;
const MAX_SEEN = 1000;

const clone = (value) => (value == null ? value : JSON.parse(JSON.stringify(value)));

function safeMessage(message) {
    if (!message || typeof message !== 'object') return message;
    const out = {};
    for (const key of ['role', 'content', 'tool_call_id', 'name']) {
        if (message[key] !== undefined) out[key] = message[key];
    }
    if (Array.isArray(message.tool_calls)) out.tool_calls = message.tool_calls;
    // A tool result the tool marked secret is stored as the fact that the call happened, never its content: the model
    // needs only that, and a checkpoint must never hold a credential.
    let secret = message.secret === true;
    if (!secret && message.role === 'tool' && typeof message.content === 'string') {
        try { secret = JSON.parse(message.content).secret === true; } catch { secret = false; }
    }
    if (secret) out.content = JSON.stringify({ error: 'the tool marked this result secret; its content was not stored' });
    return out;
}

/**
 * Who saw each tool read and completed action (plan 18, AW-06). A task is one session (a fork is its own task); its
 * attempt is how many times it was continued (the task row's `resumes`). Each record names the task and attempt that
 * ran the call, so a resume or a fork that restores a checkpoint keeps the original owner, and the same call noted
 * again (a replayed step) is not counted twice.
 *
 * An owner that is not known is never guessed: a missing task or attempt stays null, never the current run's and never
 * attempt 0, and `attribution` says how much is known ('known' both, 'partial' one, 'unknown' neither). An intent
 * written before AW-06 carries no owner, so an action it started is 'unknown', not this attempt's.
 *
 *   ownerOf(task_id, attempt) → { task_id | null, attempt | null, attribution }
 *   attemptOf(resumes, { resuming }) → the attempt a run is: the row's count, 0 for a first run, null when unknown
 *   noteSeen(state, { call_id, step, tool, kind: 'read' | 'action', outcome: 'done' | 'error' | 'confirmed', owner? })
 *   seenAccount(seen, { task_id?, attempt? }) → { reads, actions }: completed work, for one session or attempt; a
 *     filter of null matches only records whose owner is not known
 */
const given = (v) => v !== undefined && v !== null && v !== '';
const attemptNumber = (v) => {
    const n = given(v) && typeof v !== 'boolean' ? Number(v) : NaN;
    return Number.isInteger(n) && n >= 0 ? n : null;
};

function ownerOf(taskId, attempt) {
    const task_id = given(taskId) ? String(taskId) : null;
    const a = attemptNumber(attempt);
    const attribution = task_id !== null && a !== null ? 'known' : (task_id !== null || a !== null ? 'partial' : 'unknown');
    return { task_id, attempt: a, attribution };
}

function attemptOf(resumes, { resuming = false } = {}) {
    // A run that continues a checkpoint while the row never counted its resumes is an attempt nobody wrote down.
    if (resumes === undefined || resumes === null) return resuming ? null : 0;
    return attemptNumber(resumes);
}

function noteSeen(state, rec = {}) {
    if (!state || !rec.call_id) return null;
    if (!Array.isArray(state.seen)) state.seen = [];
    const src = rec.owner ? rec.owner : (state.seenBy || { task_id: state.taskId, attempt: null });
    const entry = {
        call_id: String(rec.call_id),
        step: Number(rec.step) || 0,
        tool: String(rec.tool || 'tool'),
        kind: rec.kind === 'action' ? 'action' : 'read',
        outcome: ['error', 'confirmed'].includes(rec.outcome) ? rec.outcome : 'done',
        evidence: rec.evidence || null,
        ...ownerOf(src.task_id, src.attempt),
    };
    const same = (e) => e.task_id === entry.task_id && e.step === entry.step && e.call_id === entry.call_id;
    if (state.seen.some(same)) return null;
    state.seen.push(entry);
    if (state.seen.length > MAX_SEEN) {
        state.seen.splice(0, state.seen.length - MAX_SEEN);
        state.seenPartial = true; // the oldest records fell off: what is left is a floor, never the whole
    }
    return entry;
}

/** A record read back from a checkpoint: an owner field it lacks is unknown (null), never filled in. */
function seenRecord(e) {
    if (!e || typeof e !== 'object') return null;
    return { ...e, ...ownerOf(e.task_id, e.attempt) };
}

function seenAccount(seen, { task_id: taskId, attempt } = {}) {
    const out = { reads: 0, actions: 0 };
    const wantAttempt = attempt === undefined ? undefined : (attempt === null ? null : attemptNumber(attempt));
    if (attempt != null && wantAttempt === null) return out; // a filter that is not an attempt matches nothing
    for (const raw of Array.isArray(seen) ? seen : []) {
        const e = seenRecord(raw);
        if (!e) continue;
        if (taskId !== undefined && e.task_id !== (taskId === null ? null : String(taskId))) continue;
        if (wantAttempt !== undefined && e.attempt !== wantAttempt) continue;
        if (e.kind === 'action' && (e.outcome === 'done' || e.outcome === 'confirmed')) out.actions += 1;
        else if (e.kind === 'read' && e.outcome === 'done') out.reads += 1;
    }
    return out;
}

/**
 * Whether a checkpoint's record of reads and actions may lack some of them: it says so (`seen_partial`), or it was
 * written before that flag and either holds no record while its messages hold tool results (a run from before AW-06)
 * or holds as many records as are kept (the oldest may have fallen off).
 */
function seenPartial(snap) {
    if (!snap || typeof snap !== 'object') return false;
    if (Object.prototype.hasOwnProperty.call(snap, 'seen_partial')) return snap.seen_partial === true;
    if (Array.isArray(snap.seen)) return snap.seen.length >= MAX_SEEN;
    const tools = Array.isArray(snap.messages) && snap.messages.some((m) => m && m.role === 'tool');
    return tools || (Array.isArray(snap.ledger) && snap.ledger.length > 0);
}

/**
 * One session's account for its own page (plan 18, AW-06): the finished reads and actions the checkpoint credits to
 * this task, in total and by attempt (oldest first, an unrecorded attempt last), and apart from them what it holds but
 * does not credit here: work of the task it was forked from, and work whose task is not known. Nothing is guessed:
 * an action the checkpoint holds as started but not returned (`acting`) is `unsettled`, never none, and `partial`
 * says the record may lack older work, so the counts are a floor.
 *
 *   sessionAccount(seen, taskId, { acting?, partial? })
 *     → { total, attempts: [{ attempt | null, reads, actions }], inherited, unknown, unsettled, partial }
 */
function sessionAccount(seen, taskId, { acting = [], partial = false } = {}) {
    const list = Array.isArray(seen) ? seen.map(seenRecord).filter(Boolean) : [];
    const id = given(taskId) ? String(taskId) : null;
    const total = id === null ? { reads: 0, actions: 0 } : seenAccount(list, { task_id: id });
    const mine = [...new Set(list.filter((e) => id !== null && e.task_id === id).map((e) => e.attempt))]
        .sort((a, b) => (a === null) - (b === null) || a - b);
    const attempts = mine.map((attempt) => ({ attempt, ...seenAccount(list, { task_id: id, attempt }) }))
        .filter((a) => a.reads || a.actions);
    const unknown = seenAccount(list, { task_id: null });
    const all = seenAccount(list);
    const inherited = { reads: all.reads - total.reads - unknown.reads, actions: all.actions - total.actions - unknown.actions };
    // An intent of this task, or one whose task is not known (written before AW-06), that never returned.
    const unsettled = (Array.isArray(acting) ? acting : [])
        .filter((a) => a && typeof a === 'object' && (!given(a.task_id) || (id !== null && String(a.task_id) === id))).length;
    return { total, attempts, inherited, unknown, unsettled, partial: partial === true };
}

/** The loop's state as a checkpoint. `spent` is what the task has spent so far (the loop does not know the budget). */
function snapshot(state, { spent = 0, now = () => Date.now() } = {}) {
    if (!state) return null;
    const brain = state.brain || {};
    const progressState = brain.progressLedger && brain.progressLedger.state ? clone(brain.progressLedger.state) : null;
    return {
        v: VERSION,
        saved_at: new Date(now()).toISOString(),
        task: String(state.task || ''),
        mode: state.mode || null,
        tier: state.tier || null,
        baseTier: state.baseTier || state.tier || null,
        model: state.model || null,
        family: state.family || null,
        provider: state.provider || null,
        calls: Number(state.calls) || 0,
        lastText: String(state.lastText || ''),
        dayMessageIds: clone(state.dayMessageIds || []),
        answered: state.answered === true,
        // An acting tool call that started but had not returned: a resume must ask the person, never run it again on
        // its own (stage V2-9 follow-up).
        acting: clone(Array.isArray(state.acting) ? state.acting : []),
        // Which task and attempt ran each read and action (plan 18, AW-06).
        seen: clone(Array.isArray(state.seen) ? state.seen.slice(-MAX_SEEN) : []),
        // The record above may lack older reads and actions (cut at MAX_SEEN, or the run began before it was kept).
        seen_partial: state.seenPartial === true || (Array.isArray(state.seen) && state.seen.length > MAX_SEEN),
        stopped: state.stopped || null,
        selfReflections: Number(state.selfReflections) || 0,
        fixedTier: state.fixedTier === true,
        readOutside: state.readOutside === true,
        // The run's own open work and how often it was reminded (plan 1.7): a resume keeps both.
        work: clone(Array.isArray(state.work) ? state.work : []),
        workHeld: clone(state.workHeld || null),
        context: clone(Array.isArray(state.context) ? state.context : []),
        plan: clone(state.plan || { assumptions: [], steps: [] }),
        messages: (() => {
            const all = Array.isArray(state.messages) ? state.messages : [];
            // Keep the system prompt at the head even on a very long run; the newest messages are what continue.
            const kept = all.length > MAX_MESSAGES ? [all[0], ...all.slice(-(MAX_MESSAGES - 1))] : all;
            return kept.map(safeMessage);
        })(),
        ledger: clone(state.ledger && Array.isArray(state.ledger.items) ? state.ledger.items : []),
        counts: state.counts instanceof Map ? [...state.counts.entries()].map(([k, n]) => [String(k), Number(n) || 0]) : [],
        allow: state.allow instanceof Set ? [...state.allow] : (Array.isArray(state.allow) ? state.allow.slice() : null),
        tools: Array.isArray(state.tools) ? state.tools.map((t) => t && t.function && t.function.name).filter(Boolean) : [],
        brain: {
            understanding: clone(brain.understanding || null),
            kind: brain.kind || 'answer',
            personAnswer: brain.personAnswer || null,
            ledger: clone(brain.ledger || null),
            progress: clone(brain.progress || null),
            progressState,
            prior: brain.prior instanceof Map ? [...brain.prior.entries()].map(([k, v]) => [String(k), clone(v)]) : [],
            steps: clone(Array.isArray(brain.steps) ? brain.steps : []),
            tiers: brain.tiers instanceof Set ? [...brain.tiers] : (Array.isArray(brain.tiers) ? brain.tiers.slice() : []),
            tools: brain.tools instanceof Set ? [...brain.tools] : (Array.isArray(brain.tools) ? brain.tools.slice() : []),
            demoted: Array.isArray(brain.demoted) ? brain.demoted.slice() : [],
            triedTiers: Array.isArray(brain.triedTiers) ? brain.triedTiers.slice() : [],
            triedTools: Array.isArray(brain.triedTools) ? brain.triedTools.slice() : [],
            questions: Number(brain.questions) || 0,
            toolRuns: Number(brain.toolRuns) || 0,
            lastTool: brain.lastTool || null,
            lastLine: brain.lastLine || null,
            withheld: brain.withheld || null,
            escalations: brain.escalations && typeof brain.escalations.snapshot === 'function' ? clone(brain.escalations.snapshot()) : null,
        },
        spent: Number(spent) || 0,
    };
}

/** The state a checkpoint describes, ready for drive(); null when the version is not this one. */
function restore(snap) {
    if (!snap || typeof snap !== 'object' || snap.v !== VERSION) return null;
    const b = snap.brain || {};
    const state = {
        task: String(snap.task || ''),
        requester: null,
        taskId: null,
        mode: snap.mode || 'balanced',
        tier: snap.tier || 'smart',
        baseTier: snap.baseTier || snap.tier || 'smart',
        signal: null,
        messages: clone(Array.isArray(snap.messages) ? snap.messages : []),
        lastText: String(snap.lastText || ''),
        dayMessageIds: clone(snap.dayMessageIds || []),
        answered: snap.answered === true,
        acting: clone(Array.isArray(snap.acting) ? snap.acting : []),
        seen: (Array.isArray(snap.seen) ? clone(snap.seen) : []).map(seenRecord).filter(Boolean),
        seenPartial: seenPartial(snap),
        model: snap.model || null,
        family: snap.family || null,
        provider: snap.provider || null,
        calls: Number(snap.calls) || 0,
        ledger: createLedger(),
        plan: clone(snap.plan || { assumptions: [], steps: [] }),
        counts: new Map(Array.isArray(snap.counts) ? snap.counts.map(([k, n]) => [String(k), Number(n) || 0]) : []),
        stopped: snap.stopped || null,
        selfReflections: Number(snap.selfReflections) || 0,
        fixedTier: snap.fixedTier === true,
        readOutside: snap.readOutside === true,
        work: clone(Array.isArray(snap.work) ? snap.work : []),
        workHeld: clone(snap.workHeld || null),
        ctx: null,
        context: clone(Array.isArray(snap.context) ? snap.context : []),
        depth: 0,
        tools: [],
        allow: new Set(Array.isArray(snap.allow) ? snap.allow : []),
        fixedTier: false,
        brain: {
            understanding: clone(b.understanding || null),
            kind: b.kind || 'answer',
            personAnswer: b.personAnswer || null,
            ledger: clone(b.ledger || null),
            work: clone(Array.isArray(snap.work) ? snap.work : []),
            progressLedger: createProgress({ nextGoal: b.progressState && b.progressState.nextGoal ? b.progressState.nextGoal : null }),
            progress: clone(b.progress || null),
            prior: new Map(Array.isArray(b.prior) ? b.prior.map(([k, v]) => [String(k), clone(v)]) : []),
            steps: clone(Array.isArray(b.steps) ? b.steps : []),
            tiers: new Set(Array.isArray(b.tiers) ? b.tiers : []),
            tools: new Set(Array.isArray(b.tools) ? b.tools : []),
            demoted: Array.isArray(b.demoted) ? b.demoted.slice() : [],
            triedTiers: Array.isArray(b.triedTiers) ? b.triedTiers.slice() : [],
            triedTools: Array.isArray(b.triedTools) ? b.triedTools.slice() : [],
            questions: Number(b.questions) || 0,
            toolRuns: Number(b.toolRuns) || 0,
            lastTool: b.lastTool || null,
            lastLine: b.lastLine || null,
            withheld: b.withheld || null,
            escalations: createEscalations({
                total: b.escalations && b.escalations.total,
                byStep: b.escalations && b.escalations.byStep,
            }),
            // Where the steps recorded in the outcome table start: a resumed run records only what it does after the
            // checkpoint, not the same outcomes again.
            stepsFrom: Array.isArray(b.steps) ? b.steps.length : 0,
        },
    };
    if (b.progressState) Object.assign(state.brain.progressLedger.state, clone(b.progressState));
    for (const item of Array.isArray(snap.ledger) ? snap.ledger : []) {
        state.ledger.add({
            tool: item && item.tool,
            input: item && item.input,
            text: item && item.text,
            data: item && item.data,
            sources: item && item.sources,
            artifacts: item && item.artifacts,
            refs: item && item.refs,
            secret: item && item.secret === true,
            at: item && item.at,
        });
    }
    return state;
}

module.exports = { snapshot, restore, noteSeen, seenAccount, sessionAccount, seenPartial, ownerOf, attemptOf, VERSION, MAX_MESSAGES, MAX_SEEN };
