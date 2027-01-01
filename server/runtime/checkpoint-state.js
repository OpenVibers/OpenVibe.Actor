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
const { restoreCounts } = require('./tool-call-key');
const { createProgress } = require('./brain/ledger');
const { createEscalations } = require('./brain/escalate');
// What the person's messages carried, kept even when the messages themselves are dropped (the hand-off note, plan 249).
const { heardOf } = require('./handoff');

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
        // The oldest records fell off: what is left is a floor, never the whole, and what they said of a read or an
        // action is no longer known (the task page's run account, and runtime/handoff.js).
        state.seenPartial = true;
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
 * an action the checkpoint holds as started but not returned (`acting`) is settled only by the task's own event log,
 * by the rule boot recovery and the loop's resume use (`outcomes`, store.actionOutcomes; reconcileActing): one that
 * finished (confirmed) is counted as done by the task and attempt that started it, one Actor refused before the tool
 * ran did not happen and is not counted, and the rest are `unsettled` (no result recorded: `unclear` of them ended in
 * an error, a timeout or a wait for the person), never none. Without `outcomes` (a log that cannot be read) nothing is
 * settled. `partial` says the record may lack older work, so the counts are a floor.
 *
 *   sessionAccount(seen, taskId, { acting?, partial?, outcomes? })
 *     → { total, attempts: [{ attempt | null, reads, actions }], inherited, unknown, unsettled, unclear, partial }
 */
function sessionAccount(seen, taskId, { acting = [], partial = false, outcomes = null } = {}) {
    const list = Array.isArray(seen) ? seen.map(seenRecord).filter(Boolean) : [];
    const id = given(taskId) ? String(taskId) : null;
    // An intent of this task, or one whose task is not known (written before AW-06), that never returned.
    const open = (Array.isArray(acting) ? acting : [])
        .filter((a) => a && typeof a === 'object' && (!given(a.task_id) || (id !== null && String(a.task_id) === id)))
        .map((a) => ({ ...a, tool: a.tool || 'tool' }));
    const split = reconcileActing({ acting: open }, outcomes);
    for (const a of split.confirmed) {
        // Finished before the stop and recorded on the task: done by whoever started it, as the loop's resume notes it.
        const entry = seenRecord({ call_id: String(a.call_id), step: Number(a.step) || 0, tool: String(a.tool), kind: 'action', outcome: 'done', task_id: a.task_id, attempt: a.attempt });
        if (!list.some((e) => e.task_id === entry.task_id && e.step === entry.step && e.call_id === entry.call_id)) list.push(entry);
    }
    const total = id === null ? { reads: 0, actions: 0 } : seenAccount(list, { task_id: id });
    const mine = [...new Set(list.filter((e) => id !== null && e.task_id === id).map((e) => e.attempt))]
        .sort((a, b) => (a === null) - (b === null) || a - b);
    const attempts = mine.map((attempt) => ({ attempt, ...seenAccount(list, { task_id: id, attempt }) }))
        .filter((a) => a.reads || a.actions);
    const unknown = seenAccount(list, { task_id: null });
    const all = seenAccount(list);
    const inherited = { reads: all.reads - total.reads - unknown.reads, actions: all.actions - total.actions - unknown.actions };
    const unsettled = split.missing.length + split.unknown.length;
    return { total, attempts, inherited, unknown, unsettled, unclear: split.unknown.length, partial: partial === true };
}

/** The waits a parked step paused on (loop.js: `wait_ids`, then `wait_id`), each once; [] when it is not parked. */
function parkedWaitIds(parked) {
    if (!parked || typeof parked.wait_id !== 'string') return [];
    const ids = Array.isArray(parked.wait_ids) ? parked.wait_ids.filter((w) => typeof w === 'string') : [];
    return [...new Set([...ids, parked.wait_id])];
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
        parked_wait_id: typeof state.parked?.wait_id === 'string' ? state.parked.wait_id : null,
        // Every wait the step paused on, the one above last (plan 18, AW-06): a wake of any of them goes on from here.
        parked_wait_ids: parkedWaitIds(state.parked),
        // A day run's call that parked for approval: the sealed input an approved resume executes in place (the model's
        // own copy of the call keeps only safe metadata).
        parked_call: state.parked?.call && typeof state.parked.call === 'object' ? clone(state.parked.call) : null,
        // An acting tool call that started but had not returned: a resume must ask the person, never run it again on
        // its own (stage V2-9 follow-up).
        acting: clone(Array.isArray(state.acting) ? state.acting : []),
        // What that same turn refused (a tool not offered, withheld, down, a repeat): a resume answers it with the refusal.
        actingRefused: clone(Array.isArray(state.actingRefused) ? state.actingRefused : []),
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
        // The plan's steps keep their evidence ids (plan 247); `from` is the first ledger item a step may claim.
        stepEvidence: { from: Math.max(0, Number(state.stepEvidenceFrom) || 0) },
        // A step edit the run acknowledged but has not said to the model yet (plan 247): a resume says it first.
        planNote: typeof state.planNote === 'string' && state.planNote ? state.planNote : null,
        // The plan's revision (each step edit) and the one the model has heard: a resumed run binds results the same way.
        planEdits: Number(state.planEdits) || 0,
        planHeard: Number(state.planHeard) || 0,
        messages: (() => {
            const all = Array.isArray(state.messages) ? state.messages : [];
            // Keep the system prompt at the head even on a very long run; the newest messages are what continue.
            const kept = all.length > MAX_MESSAGES ? [all[0], ...all.slice(-(MAX_MESSAGES - 1))] : all;
            return kept.map(safeMessage);
        })(),
        // Which private inputs the person's messages ever carried (an attached file, a wait's event, their steering, ...),
        // read from every message before old ones are dropped, and whether any were dropped: a resume or the hand-off
        // note must not take a long run's dropped messages for messages that never were (runtime/handoff.js).
        heard: heardOf(state.heard, state.messages),
        messagesTrimmed: state.messagesTrimmed === true || (Array.isArray(state.messages) && state.messages.length > MAX_MESSAGES),
        ledger: clone(state.ledger && Array.isArray(state.ledger.items) ? state.ledger.items : []),
        counts: state.counts instanceof Map ? [...state.counts.entries()].map(([k, n]) => [String(k), Number(n) || 0]) : [],
        allow: state.allow instanceof Set ? [...state.allow] : (Array.isArray(state.allow) ? state.allow.slice() : null),
        // Code mode (plan §AD.26): the read tools behind tools_search and tools_code are not on the allow-list, so their
        // names are kept here; a resume or a fork offers the script at most these, never every read the registry has now.
        codeReads: Array.isArray(state.codeTools) ? state.codeTools.map((t) => t && t.function && t.function.name).filter(Boolean) : null,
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
        parkedCall: snap.parked_call && typeof snap.parked_call === 'object' ? clone(snap.parked_call) : null,
        actingRefused: clone(Array.isArray(snap.actingRefused) ? snap.actingRefused : []),
        seen: (Array.isArray(snap.seen) ? clone(snap.seen) : []).map(seenRecord).filter(Boolean),
        seenPartial: seenPartial(snap),
        model: snap.model || null,
        family: snap.family || null,
        provider: snap.provider || null,
        calls: Number(snap.calls) || 0,
        ledger: createLedger(),
        plan: clone(snap.plan || { assumptions: [], steps: [] }),
        // A checkpoint from before plan 247 has items no step kept: which step found them is not known, so none claims
        // them on the resumed run (the loop's linkStepEvidence starts after them).
        stepEvidenceFrom: snap.stepEvidence && typeof snap.stepEvidence === 'object'
            ? Math.max(0, Number(snap.stepEvidence.from) || 0)
            : (Array.isArray(snap.ledger) ? snap.ledger.length : 0),
        ...(typeof snap.planNote === 'string' && snap.planNote ? { planNote: snap.planNote } : {}),
        planEdits: Number(snap.planEdits) || 0,
        planHeard: Number(snap.planHeard) || 0,
        heard: heardOf(snap.heard, []),
        messagesTrimmed: snap.messagesTrimmed === true,
        counts: restoreCounts(snap.counts),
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
        codeReads: Array.isArray(snap.codeReads) ? snap.codeReads.map(String) : null,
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
            error: !!item && item.error === true,
            at: item && item.at,
        });
    }
    return state;
}

/**
 * Why a stopped task was not continued, in the person's words (plan AW-06). `reason` is 'absent' (no step was saved),
 * 'unreadable' (a saved step exists but does not open), 'unsavedPark' (a wait ended but the step the task paused on was
 * never saved), 'fork' (the parent's step a fork that never started would start
 * from is gone), 'forkAbsent' (a fork that had started was stopped before it saved a step of its own) or 'capped' (the
 * resume cap: `resumes` already made, `max` allowed).
 *
 * `state` is the newest readable checkpoint, when there is one, and `outcomes` what the task's own event log says became
 * of its acting calls (store.actionOutcomes: call id → { outcome }). Each action the checkpoint had started is then
 * confirmed (it finished, or the person said it happened), refused (Actor refused it before the tool ran: it did not
 * happen), unknown (it ended in an error or a timeout) or missing (no result was recorded). Confirmed and refused are
 * settled and said so; unknown and missing may or may not have happened: they are named, never run again, and "ask
 * again" is never offered bare. A checkpoint with no open action was cleared: only the reason is said. At most
 * NAMES_SHOWN tool names are written in all, the unsure ones first, so the whole warning always fits where it is shown
 * (RECOVERY_MAX). The loop's resume (below the cap) settles and asks by the same split (loop.js resolveActing).
 */
const REASONS = {
    // A task that had started and saved no step is not known to be clear either: a coding run on the person's machine or
    // any other agent the task was handed to saves no step, and a step that could not be written does not stop an action.
    absent: ['Actor restarted before this task saved a step, so it was not started over on its own. Nothing was charged after the restart, but what it did before the restart may have happened: a run handed to another agent, or a step that could not be saved, leaves no saved step.', 'Check that before you ask again.'],
    unreadable: ['Actor restarted and the saved step of this task could not be opened, so it was not started over on its own. What it did before the restart may have happened.', 'Check that before you ask again.'],
    fork: ['The step this fork starts from is no longer saved, so it was not started.', 'Fork it again.'],
    // A fork that started and saved no step of its own is not known to be clear: a checkpoint that could not be written
    // does not stop an action (loop.js saveCheckpoint), and a sub-agent's actions save none. So it asks for a check.
    forkAbsent: ['Actor restarted after this fork had started and before it saved a step of its own, so it was not started over from the step it was forked from. What it did after it started may have happened.', 'Check that before you fork it again.'],
    // A wait ended, but the step the task paused on was never saved: its newest step is from before that turn, and going
    // on from there would run the turn again (engine.js pausedBefore). What that turn did is not known.
    unsavedPark: ['This task paused to wait, but the step it paused on could not be saved, so when the wait ended it was not started again from an earlier step. What it did just before it paused may have happened.', 'Check that before you ask again.'],
};
const NAMES_SHOWN = 4;
const RECOVERY_MAX = 1000;
const times = (n) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);

/** The resume cap in its real numbers: a cap of 0 never resumed anything, so it does not say "twice". */
function cappedWhy(resumes, max) {
    const cap = Math.max(0, Math.floor(Number(max)) || 0);
    if (!cap) return 'Actor restarted while this task ran, and resuming a task after a restart is turned off here (a resume limit of 0), so it was not resumed.';
    const made = Math.max(cap, Math.floor(Number(resumes)) || 0);
    return `This task was interrupted ${times(made)} before and resumed ${made === 1 ? 'that time' : made === 2 ? 'both times' : 'each time'}; Actor resumes a task at most ${times(cap)}, so after this restart it was not resumed again.`;
}

const toolName = (a) => String(a.tool).replace(/[^\w.-]/g, '').slice(0, 60);
function namesOf(list, shownMax = NAMES_SHOWN) {
    const names = [...new Set(list.map(toolName).filter(Boolean))];
    if (!names.length) return 'an unnamed tool';
    const k = Math.max(1, shownMax);
    const shown = names.slice(0, k).join(', ');
    return names.length > k ? `${shown} and ${names.length - k} more` : shown;
}

const OUTCOMES = ['confirmed', 'refused', 'unknown'];
/**
 * The call id a started action's result is written under. A direct call's is its own call id. A computer_batch step's
 * mark keeps the batch's call id (the resume finds the model's turn by it) and names the step's own id as
 * `step_call_id` (plan 255): the step's tool_result carries that one, so that is where its outcome is read.
 */
function recordId(a) {
    if (!a || typeof a !== 'object') return a == null ? a : String(a);
    const id = a.step_call_id != null ? a.step_call_id : a.call_id;
    return id == null ? id : String(id);
}
/**
 * The checkpoint's started actions, split by what the task's event log says became of them: { cleared, confirmed,
 * refused, unknown, missing }. `outcomes` is a Map (or object) of call id → { outcome } or the outcome itself; a call
 * it does not name, or names with anything else, is missing.
 */
function reconcileActing(state, outcomes = null) {
    const open = state && Array.isArray(state.acting) ? state.acting.filter((a) => a && a.tool) : [];
    const get = (id) => (outcomes instanceof Map ? outcomes.get(id) : outcomes && typeof outcomes === 'object' ? outcomes[id] : undefined);
    const out = { cleared: open.length === 0, confirmed: [], refused: [], unknown: [], missing: [] };
    for (const a of open) {
        const key = recordId(a);
        const v = key != null ? get(key) : undefined;
        const outcome = v && typeof v === 'object' ? v.outcome : v;
        out[OUTCOMES.includes(outcome) ? outcome : 'missing'].push(a);
    }
    return out;
}

/** How many names each group may show, NAMES_SHOWN in all: one for each group first, then the unsure ones. */
function allot(groups) {
    const left = groups.map(() => 0);
    let free = NAMES_SHOWN;
    groups.forEach((g, i) => { if (g.length && free > 0) { left[i] = 1; free -= 1; } });
    groups.forEach((g, i) => { const more = Math.min(free, Math.max(0, g.length - left[i])); left[i] += more; free -= more; });
    return left;
}

function recoveryDetail(reason, { state = null, outcomes = null, resumes = null, max = 2 } = {}) {
    const [why, next] = reason === 'capped' ? [cappedWhy(resumes, max), 'Ask again.'] : (REASONS[reason] || REASONS.absent);
    const { confirmed, refused, unknown, missing } = reconcileActing(state, outcomes);
    const [nMissing, nUnknown, nRefused, nConfirmed] = allot([missing, unknown, refused, confirmed]);
    const parts = [why];
    if (confirmed.length) {
        parts.push(confirmed.length === 1
            ? `The action it had started (${namesOf(confirmed, nConfirmed)}) finished and its result is recorded on this task, so it is not in doubt.`
            : `The ${confirmed.length} actions it had started (${namesOf(confirmed, nConfirmed)}) finished and their results are recorded on this task, so they are not in doubt.`);
    }
    if (refused.length) {
        parts.push(refused.length === 1
            ? `The action it had started (${namesOf(refused, nRefused)}) was refused before it ran, so it did not happen.`
            : `The ${refused.length} actions it had started (${namesOf(refused, nRefused)}) were refused before they ran, so they did not happen.`);
    }
    const unsure = missing.length + unknown.length;
    const tail = unsure === 1
        ? 'It may or may not have happened, so it was not run again; check it before you ask again.'
        : 'They may or may not have happened, so they were not run again; check them before you ask again.';
    if (missing.length && unknown.length) {
        parts.push(`${unsure} actions had started without a clear result (${namesOf(missing, nMissing)}: never recorded; ${namesOf(unknown, nUnknown)}: ended in an error or a timeout). ${tail}`);
    } else if (missing.length) {
        parts.push(missing.length === 1
            ? `An action had started and its result was never recorded (${namesOf(missing, nMissing)}). ${tail}`
            : `${missing.length} actions had started and their results were never recorded (${namesOf(missing, nMissing)}). ${tail}`);
    } else if (unknown.length) {
        parts.push(unknown.length === 1
            ? `An action had started and ended in an error or a timeout (${namesOf(unknown, nUnknown)}), so its result is not clear. ${tail}`
            : `${unknown.length} actions had started and ended in an error or a timeout (${namesOf(unknown, nUnknown)}), so their results are not clear. ${tail}`);
    } else {
        parts.push(next);
    }
    return parts.join(' ');
}

const RECOVERY = Object.fromEntries([...Object.keys(REASONS), 'capped'].map((r) => [r, recoveryDetail(r)]));

/**
 * Whether a failed task's own words say something may have happened that nobody recorded (plan AW-06): its retry then
 * asks the person to check first, never one tap. A task whose stop is known to be clear keeps the plain retry.
 */
const UNSURE = /\bmay (?:or may not )?have happened\b/;
function recoveryUnsure(err) {
    if (!err) return false;
    if (err.code === 'actor.acting.unresolved' || err.code === 'actor.checkpoint.invalid') return true;
    return err.code === 'actor.task.interrupted' && UNSURE.test(String(err.detail || ''));
}

module.exports = { snapshot, restore, noteSeen, seenAccount, sessionAccount, seenPartial, ownerOf, attemptOf, recoveryDetail, reconcileActing, recordId, recoveryUnsure, RECOVERY, RECOVERY_MAX, VERSION, MAX_MESSAGES, MAX_SEEN };
