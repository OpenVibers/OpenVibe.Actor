'use strict';

// The most a task's clock waits for its person, in all (Desks plan D4: hand_to_person).
const turnShape = require('../runtime/turn-shape');
const inputs = require('./inputs');
const PERSON_WAIT_MAX_MS = 15 * 60_000;
// A teach session's whole wait (plan §AD.33): the person shows the agent a task, which can take a while.
const TEACH_WAIT_MAX_MS = 20 * 60_000;

/**
 * The task engine: a queued task runs here, in the process that accepted it (no claims, no leases).
 *
 *   queued → running: classify the task (a cheap model, or the heuristic in private mode) and route it
 *            (agents/router.js); nothing eligible → failed with why (budget, private mode, no agent)
 *   running: the selected agent's adapter works, its steps stream as events, every call's cost is metered at once
 *   verifying: another model family checks the answer (agents/check.js)
 *   → succeeded with the result, the cost and the explanation; or the next eligible agent gets the task (an error, a
 *     failed check) — at most MAX_ATTEMPTS agents, each placement appended to the explanation — or failed
 *
 * Budgets are hard (ADR-044 §8): the planner never picks an agent whose typical cost is over what is left, and an
 * adapter stops before a call when nothing is left. Cancel aborts the running call; what was spent stays spent.
 * At most config.maxRunning tasks run at once; the rest wait queued in order.
 */
const store = require('./store');
const stills = require('./stills');
const looks = require('../agents/looks');
const { NAME: COMPUTER_BATCH } = require('../runtime/computer-batch');
const modelPrefs = require('../runtime/model-prefs');
const { allowanceSpent, autoModel, autoRoute } = require('../runtime/allowance');
// The one order a turn is routed by (plan §AD.17): Actor walks it; the Frame answers it for the composer's chip.
const roads = require('openvibe-sdk/agents/roads');
// The person's own model choice rides with the models layer (plan L55 C3). A stand-in models object (a test's)
// does not carry it, and a run then keeps today's behaviour.
const withChoice = (models, choice, fn) => (models && typeof models.withChoice === 'function' ? models.withChoice(choice, fn) : fn());
const catalog = require('../agents/catalog');
const { classify, heuristic } = require('../agents/classify');
const { route, whyNone } = require('../agents/router');
const { check } = require('../agents/check');
const { check: checkClaims } = require('../runtime/check');
const { queueEdit } = require('../runtime/loop');
const approvals = require('../agents/approvals');
const { buildActorReport, hasReportOwner, isReportAck, modelOf, REPORT_SKIPPED } = require('../report');
const allows = require('../agents/allows');
const contacts = require('../agents/contacts');
const assignments = require('../agents/assignments');
const runTokens = require('../triggers/tokens');
const levels = require('../agents/levels');
const runPolicy = require('../runtime/run-policy');
const handoffNotes = require('../runtime/handoff');
const { recoveryDetail } = require('../runtime/checkpoint-state');
const spend = require('../agents/spend');
const { repoIn: codesRepoIn, noteRoom: codesNoteRoom } = require('../agents/codes');
const openApprovals = require('../agents/open-approvals');
const handoffs = require('./handoff');
// Why each agent's attempt ended (plan 249).
const attemptEnd = require('../agents/attempt-end');
// A Codes task Actor handed on but did not see end (tasks/handoff.js): the result says it is not finished.
const withHandoff = (result, out) => { const h = handoffs.unfinishedOf(out); return h ? { ...result, unfinished: true, handoff: h } : result; };
const memory = require('../memory');
const taskNotices = require('../notify/task-notices');
const agentCard = require('../notify/agent-card');
const confidence = require('../runtime/brain/confidence');
const learn = require('../runtime/brain/learn');
const canvases = require('../canvases');
// The connectors of a run (plan §Z.6): the owner's switches and the person's own.
const connectors = require('../runtime/connectors');
const { attemptOf } = require('../runtime/checkpoint-state');
const { noteCall, callCount } = require('../runtime/receipt-calls');

const { engineOf, label: engineLabel, createEngines } = require('../engines');

const MAX_ATTEMPTS = 2;
// The one loop's agent id on the event stream and in the result (the old runtime's id, kept for readers).
const LOOP_AGENT = 'openvibe-runtime';

// What a task asked in a public chat may be (chat/asks.js): nothing that uses the person's own computers, robots or code.
const PUBLIC_CLASSES = ['answer', 'lookup', 'research', 'web'];

/** A product conversation turn's allow-list as stored (one-engine slice): an array of registry tool names, or null. */
function parseTurnTools(value) {
    if (value == null) return null;
    try {
        const v = typeof value === 'string' ? JSON.parse(value) : value;
        if (!Array.isArray(v)) return null;
        return v.filter((n) => typeof n === 'string');
    } catch { return null; }
}

/**
 * A turn's model calls → its receipt (agents.step@1 1.3.0's cost and model): the totals, the spend by rung of the ladder
 * (allowance, key, machine), and the model that wrote the answer (the last call that named one). A call that threw
 * counts in none of them. A long run's oldest calls arrive folded into one entry per model (runtime/receipt-calls.js);
 * its numbers add up the same way, and `model` is the same as with every call kept: a kept call that names one is newer
 * than every folded one, and when none does it is the list's `latestFolded`, the newest folded call that named one
 * (also one folded into a total that names no model, past the named totals' bound).
 *
 * Plan 249 (a model switch keeps its evidence): `models` is every model the turn used, in the order each was first
 * called, with what each took (calls, tokens, dollars, seconds). A run that switched model mid-way (a fallback, the
 * person's own key, their computer, a new choice) shows the earlier ones too; `model` alone named only the last.
 * A folded entry counts its `calls`; folding keeps first-used order, because the oldest calls fold first. Calls folded
 * into a total that names no model (past receipt-calls' MAX_FOLDED) count in the totals but for no model.
 * At most MAX_RECEIPT_MODELS, and the model that wrote the answer (`model`) is always one of them: past the bound the
 * list keeps the first ones and that model, `models_more` is how many models were left off, and the totals still
 * count every call. (Usage by model, store.js sumUsage, reads this list: an answer model left off it counted nowhere.)
 * A call that threw is on no model's line either: it took nothing, and before calls said why they ended it was not noted.
 *
 * `calls` (plan 249): the last RECEIPT_CALLS calls in order, each with its tier, model, rung and why it ended
 * (runtime/models.js endOfCall), so every switch of model or rung says why the call before it stopped; `calls_more`
 * counts the earlier ones, folded ones too. Notes from before a call said why it ended list nothing.
 */
const MAX_RECEIPT_MODELS = 20;
const RECEIPT_CALLS = 40;

// What the task says when the step it paused on could not be saved (plan 18, AW-06).
const PARK_UNSAVED = 'Its place could not be saved while it waits. When the wait ends, it will stop and tell you, rather than start again from an earlier step.';
// What it says when the saved step could not be read back to check it: it may well have been saved, and then the wake
// goes on from it, so no stop is promised.
const PARK_UNCHECKED = 'Actor could not check that its place was saved while it waits. If it was not, it will stop and tell you when the wait ends, rather than start again from an earlier step.';

/**
 * A run woken from a wait (`wake`, the engine's wake payload) whose newest step is not the pause on that wait (plan 18,
 * AW-06): it holds no wait (it was saved before the turn that paused), or none of the waits it paused on is the one
 * that woke it (`wake.wait_id`: the pause on the later wait was never saved). Either way going on from it would run
 * again what came after it. One turn may pause on more than one wait (ACTOR_WAIT_PER_TASK above 1): the step names
 * them all (parked_wait_ids), and a wake of any of them goes on from it. A step saved before it named them all names
 * only the last (parked_wait_id). A step from before checkpoints named their wait (no parked_wait_id field at all)
 * proves nothing either way and resumes as it did; so does a wake that names no wait.
 */
function pausedBefore(state, wake) {
    if (!wake || !state || typeof state !== 'object') return false;
    if (!Object.prototype.hasOwnProperty.call(state, 'parked_wait_id')) return false;
    if (state.parked_wait_id == null) return true;
    if (typeof wake.wait_id !== 'string' || wake.wait_id === '') return false;
    const paused = Array.isArray(state.parked_wait_ids) ? state.parked_wait_ids : [state.parked_wait_id];
    return !paused.includes(wake.wait_id);
}
const RECEIPT_RUNGS = ['machine', 'plan', 'key', 'allowance', 'credits'];
function receiptOf(calls) {
    const by = {};
    const used = new Map();
    let tokens = 0, usd = 0, ms = 0, model = null, last = null;
    const ends = [];
    let foldedCalls = 0;
    for (const c of calls || []) {
        if (!c || !RECEIPT_RUNGS.includes(c.rung)) continue;
        if (c.folded) foldedCalls += Math.max(0, Number(c.calls) || 0);
        else if (typeof c.ended === 'string' && c.ended) ends.push({ ...(c.tier ? { tier: c.tier } : {}), model: c.model || null, rung: c.rung, ended: c.ended });
        if (c.failed) continue;
        const r = by[c.rung] || (by[c.rung] = { tokens: 0, usd: 0, seconds: 0 });
        r.tokens += c.tokens || 0; r.usd += c.usd || 0; r.seconds += (c.ms || 0) / 1000;
        tokens += c.tokens || 0; usd += c.usd || 0; ms += c.ms || 0;
        // A model named as an object (a provider's nested id) still counts under its id, never as '[object Object]'.
        const named = modelOf(c.model, typeof c.provider === 'string' ? c.provider : null);
        if (!named) continue;
        const key = `${named.provider || ''}\n${named.id}`;
        if (!c.folded) { model = named; last = key; }
        let m = used.get(key);
        if (!m) {
            m = { ...named, rungs: [], calls: 0, tokens: 0, usd: 0, seconds: 0 };
            used.set(key, m);
        }
        if (!m.rungs.includes(c.rung)) m.rungs.push(c.rung);
        m.calls += c.folded ? Math.max(0, Number(c.calls) || 0) : 1; m.tokens += c.tokens || 0; m.usd += c.usd || 0; m.seconds += (c.ms || 0) / 1000;
    }
    // No kept call names a model: the answer's model is the newest named call that was folded, as with every call kept.
    // Every folded call is older than every kept one; it is kept apart from the totals (receipt-calls.js latestFolded).
    const lf = calls && calls.latestFolded;
    const lfNamed = !model && lf && RECEIPT_RUNGS.includes(lf.rung) ? modelOf(lf.model, typeof lf.provider === 'string' ? lf.provider : null) : null;
    if (lfNamed) {
        model = lfNamed;
        last = `${lfNamed.provider || ''}\n${lfNamed.id}`;
    }
    const r6 = (n) => Math.round(n * 1e6) / 1e6, r1 = (n) => Math.round(n * 10) / 10;
    for (const k of Object.keys(by)) by[k] = { tokens: by[k].tokens, usd: r6(by[k].usd), seconds: r1(by[k].seconds) };
    const out = { cost: { usd: r6(usd), tokens, seconds: r1(ms / 1000), by }, model };
    let kept = [...used.keys()];
    if (kept.length > MAX_RECEIPT_MODELS) {
        kept = kept.slice(0, MAX_RECEIPT_MODELS);
        // First used first still holds: a model that is not among the first ones was first called after all of them.
        // A model folded into a total that names none has no line of its own (its calls count there): nothing to pin.
        if (!kept.includes(last) && used.has(last)) kept[MAX_RECEIPT_MODELS - 1] = last;
    }
    if (kept.length) out.models = kept.map((k) => used.get(k)).map((m) => ({ ...m, usd: r6(m.usd), seconds: r1(m.seconds) }));
    if (used.size > kept.length) out.models_more = used.size - kept.length;
    if (ends.length) {
        out.calls = ends.slice(-RECEIPT_CALLS);
        const more = Math.max(0, ends.length - RECEIPT_CALLS) + foldedCalls;
        if (more) out.calls_more = more;
    }
    return out;
}

function createEngine({ config, s, adapters, stream, webhooks = null, now = () => Date.now(), log = console, models = null, loop = null, notifier = null, registry = null, checkpoints = null, waits: waitsArg = null, triggers: triggersArg = null, computersOf = null, connectors: connectorsService = null, reportClient = null }) {
    // The engines that answer without the loop (server/engines): one model, the Decisions API, an outside agent (A2A).
    const standalone = createEngines({ models, log, connectors: connectorsService });
    // The router asks the Decisions API only where it is configured (models.decideReady); a stand-in models object
    // (a test's) without it never does.
    const decisionsHere = () => Boolean(models && typeof models.decide === 'function' && typeof models.decideReady === 'function' && models.decideReady());
    const running = new Map();      // id → AbortController
    const finished = new Map();     // id → the promise of its run, until the run has ended
    const waiting = [];
    // A question the loop asked before any tool ran (stage V2-8): the task waits in needs_you, the page shows the
    // question, and POST /tasks/:id/answer resumes this same run with the person's words.
    const asking = new Map();       // task id → resolve(answer)
    // The waits (plan A2): the notice and the event of a wait that ended, waiting for the run it
    // resumes. One per task: the task is queued again and the payload is taken when it starts.
    const wakes = new Map();
    // A wake that came while the run that parked was still live (plan 18, AW-06): the wait row is written inside the
    // tool, so an event, a tap or a deadline can end it before the run has saved its paused step. It is held here
    // and the task is queued again only when that run has let go of it, so the resumed attempt starts from that step.
    const held = new Map();
    // Approved coding tasks the boot follows again on the person's machine (resumeInterrupted), until each runs.
    const refollows = new Set();
    // How many times the boot resumes (or follows again) one task; a coding task past it keeps its Codes link instead.
    const maxResumes = () => (config.checkpoints && config.checkpoints.maxResumes != null ? config.checkpoints.maxResumes : 2);
    let waits = waitsArg;
    // Triggers are created after the engine (they need it to run now); the app sets them once.
    let triggers = triggersArg;

    /**
     * The latency class a run asks AI's router for (plan BA track, HO3/HO4). A routine's run — a schedule, an
     * event or a goal — may wait, so it asks for "background": AI then picks the cheapest tier that can wait (a
     * Flex service tier, off-peak, or the host's own idle model). An interactive task asks for nothing and keeps
     * the router's normal choice. server/runtime/models.js sends the class only when ACTOR_AI_LATENCY_CLASSES is
     * on, so a server pointed at an AI still on the older contract (before options.latency) is never refused.
     */
    async function latencyClass(taskId) {
        const root = await s.db.maybe('SELECT origin FROM actor_assignments WHERE task_id = $1 AND depth = 0', [taskId]).catch(() => null);
        return root && root.origin === 'routine' ? 'background' : null;
    }
    const setTriggers = (t) => { triggers = t || null; };
    // An agent's answer to a letter (track HO6): the mail consumer turns a finished run into a reply or the person's
    // approval. Injected like the triggers, so the engine does not depend on the mail module.
    let mailReplies = null;
    const setMailReplies = (m) => { mailReplies = m || null; };
    // The work fabric's executor reports a run's outcome on its Ticket (server/fabric/adapters.js). Injected like the
    // triggers and mail: the engine knows nothing about the fabric's storage.
    let fabric = null;
    const setFabric = (f) => { fabric = f || null; };
    const controls = new Map();     // task id → the run's control object (live assumptions)
    let stopped = false;
    let day = null;
    const setDay = (value) => { day = value; };

    const iso = () => new Date(now()).toISOString();
    const subjectOf = (requester) => (typeof requester === 'string' && requester.startsWith('user:') ? requester.slice(5) : null);

    /** The task as a person would name it in a notification (a personal run is its agent, not its whole prompt). */
    async function taskTitle(row) {
        const via = String(row.via || '');
        if (/^agent:agt_/.test(via)) {
            const agent = await s.db.maybe('SELECT name FROM actor_agents WHERE id = $1 AND owner = $2', [via.slice(6), row.requester]).catch(() => null);
            if (agent) return agent.name;
        }
        const t = String(row.task || '').replace(/^Personal agent instructions[\s\S]*?\n\n/, '').replace(/\s+/g, ' ').trim();
        return (t.length > 160 ? `${t.slice(0, 159)}…` : t) || 'Your task';
    }

    /**
     * "Tell me when it's done": one Network notification per task per outcome. The row in actor_task_notices is the
     * claim, so a retried end or a second hand-off in one run never tells the person twice. It never fails a task.
     */
    async function tellPerson(row, kind, detail = {}) {
        if (!notifier || !row) return;
        const subject = subjectOf(row.requester);
        if (!subject) return;
        try {
            if (!(await taskNotices.once(s, row.id, kind))) return;
            // The notice wears the face of the agent the task belongs to (plan §AB.31).
            const agent = await agentCard.cardForTaskId(s, row.id);
            if (kind === 'needs_you') {
                await notifier.needsYou({ subject, what: detail.what, kind: detail.kind || null, title: await taskTitle(row), url: detail.url || `${config.baseUrl}/tasks/${row.id}`, agent });
            } else {
                await notifier.taskEnded({
                    subject, state: kind, taskId: row.id, title: await taskTitle(row),
                    url: `${config.baseUrl}/tasks/${row.id}`, detail: kind === 'failed' ? (row.error_detail || row.error_code || null) : null, agent,
                });
            }
        } catch (err) { log.warn && log.warn('[Actor] task notification failed:', row.id, err && err.message); }
    }

    /**
     * The closing REMEMBER:/IMPROVE: lines (agents/personal.js), in either order. A REMEMBER line is an agent-written
     * note, so it is always a suggestion now: a run that read a page can put words in the agent's mouth, and only the
     * person's own words may make an active memory (stage V2-6).
     */
    async function absorbClosingLines(answer, row, taskId, out) {
        let text = answer;
        const personal = require('../agents/personal');
        const closing = [];
        for (let i = 0; i < 3; i++) {
            const match = text.match(/(?:^|\n)(REMEMBER|IMPROVE|SKILL_DRAFT): ([^\n]*)[ \t]*$/);
            if (!match) break;
            text = text.slice(0, match.index).trimEnd();
            closing.push({ kind: match[1], line: match[2].trim() });
        }
        const skill = closing.find((c) => c.kind === 'SKILL_DRAFT');
        const steps = out && out.brain && Array.isArray(out.brain.steps) ? out.brain.steps.filter((step) => step.step_kind === 'work' && step.ok).length : 0;
        if (skill && steps >= 3 && skill.line.length <= 5000) {
            try { await personal.addSkillProposal(s, row.requester, row.via.slice(6), JSON.parse(skill.line), taskId); } catch (err) { log.warn && log.warn('[Actor] skill draft refused:', err && err.message); }
        }
        for (const c of closing) {
            if (!c.line || c.line.length > 300) continue;
            if (c.kind === 'REMEMBER') await memory.add(s, { owner: row.requester, agentId: row.via.slice(6), text: c.line, source: 'agent', status: 'suggested', sourceTask: taskId });
            else if (c.kind === 'IMPROVE' && !(skill && steps >= 3)) await personal.addProposal(s, row.requester, row.via.slice(6), c.line, taskId);
        }
        return text;
    }

    // A step event names its assignment node (plan §12 A-2), so the Dock can draw the tree later. New tasks
    // carry the id on the row; an older task gets its root lazily here, once.
    const assignmentIds = new Map();
    async function assignmentIdFor(taskId, row = null) {
        if (assignmentIds.has(taskId)) return assignmentIds.get(taskId);
        let id = row && row.assignment_id;
        if (!id) {
            const task = row || await store.getTask(s, taskId);
            if (task) {
                const node = await assignments.ensureForTask(s, config, task).catch((err) => {
                    log.warn && log.warn('[Actor] assignment:', taskId, (err && err.message) || err);
                    return null;
                });
                id = node && node.id;
            }
        }
        if (id) assignmentIds.set(taskId, id);
        return id || null;
    }
    async function emit(id, body, { attempt } = {}) {
        const event = { at: iso(), ...body };
        if (event.kind === 'output' && !event.assignment_id) {
            const assignmentId = await assignmentIdFor(id);
            if (assignmentId) event.assignment_id = assignmentId;
        }
        // With an attempt (plan 18, AW-06) the event is written only while the row still counts it: null when refused.
        const saved = await store.appendEvent(s, id, event, { attempt });
        if (!saved) return null;
        if (day) await day.event(id, event);
        stream.publish(id, saved);
        // See it work (W1): every computer step keeps the picture it saw, for the finished run's replay. The desk's
        // own curtain has already blanked a secret screen before the shot reached Actor; typed text is not a picture.
        // A computer_batch's own result is not a step: its steps each had theirs (plan 255).
        if (event.kind === 'output' && event.step === 'tool_result' && /^computer_/.test(String(event.tool || '')) && event.tool !== COMPUTER_BATCH && saved.seq) {
            const shot = looks.get(id);
            if (shot) await stills.save(s, id, saved.seq, { ...shot, tool: event.tool }).catch(() => null);
        }
        return saved;
    }
    // Session reports (server/report.js). The pending delivery is a mark on the task row, written by the same UPDATE
    // that ends the task, so it cannot fail after the task's effects went out. Only a currently shared task gets a
    // wire payload, and the client repeats this check just before every POST, including retries.
    let sharing = null;
    const setSharing = (next) => { sharing = next || null; };
    const RANK = { link: 1, public: 2 };
    const AUDIENCE_OF = { public: 'public', unlisted: 'link' };
    async function currentReport(taskId) {
        if (stopped) throw new Error('Actor is stopping');
        if (!sharing) throw new Error('Actor sharing is not ready');
        const context = typeof sharing.reportContextOf === 'function'
            ? await sharing.reportContextOf(taskId)
            : { task: await store.getTask(s, taskId), audience: await sharing.audienceOf(taskId) };
        if (!context || !context.task || !hasReportOwner(context.task)) return null;
        const { task, audience } = context;
        // A default applies only when a run gets registered. A missing share is not public;
        // a lookup error or unresolved value is never a permission decision and must retry.
        if (audience == null || audience === 'private' || audience === 'people') return null;
        if (audience !== 'public' && audience !== 'link') throw new Error('Actor report audience unresolved');
        return buildActorReport(task, s.iso(), audience);
    }
    /** A copy at Report wider than what may be shown now (or anything, when nothing may be) must go first. */
    const tooWide = (copy, payload) => Boolean(copy) && (!payload || RANK[copy.audience] > RANK[AUDIENCE_OF[payload.visibility]]);

    async function withdrawCopy(taskId) {
        await reportClient.withdraw(taskId);
        await store.dropReportCopy(s, taskId);
    }

    async function deliver(row) {
        const id = row.task_id;
        const payload = await currentReport(id);
        // Report answers a repeat with the copy it already holds: a copy left by a lost answer is withdrawn
        // before a narrower one is sent, and before a delivery that may no longer send is dropped.
        if (tooWide(await store.reportCopy(s, id), payload)) await withdrawCopy(id);
        if (payload) {
            const ack = await reportClient.send(payload, { authorize: async () => {
                const current = await currentReport(id);
                if (!current || tooWide(await store.reportCopy(s, id), current)) return null;
                // Written before the POST: from here a lost answer still leaves the copy on the books.
                await store.recordReportCopy(s, id, AUDIENCE_OF[current.visibility]);
                return current;
            } });
            if (ack === REPORT_SKIPPED) {
                if (await store.reportCopy(s, id)) throw new Error('a report copy must be withdrawn first');
            } else if (!isReportAck(ack)) {
                throw new Error('Report answered without a confirmed report id');
            }
        }
        // Settle under the task's row lock, so an erasure either waits for this or leaves the copy to withdraw.
        const settled = await s.tx(async () => {
            const locked = await s.db.maybe('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [String(id)]);
            const copy = await store.reportCopy(s, id);
            if (copy) {
                if (!locked || tooWide(copy, await currentReport(id))) return false;
                await store.dropReportCopy(s, id);
            }
            await store.ackReport(s, id);
            return true;
        });
        if (!settled) throw new Error('the report audience narrowed during delivery');
    }

    let draining = null;
    let requested = false;
    function kickReports() {
        if (!reportClient || stopped || config.drill) return Promise.resolve();
        requested = true;
        if (draining) return draining;
        draining = (async () => {
            while (requested && !stopped) {
                requested = false;
                // Freeze this pass's cutoff so a deferred row cannot keep itself at its head.
                const due = s.iso();
                for (;;) {
                    if (stopped) return;
                    const rows = await store.pendingReports(s, 50, due);
                    if (!rows.length) break;
                    for (const row of rows) {
                        if (stopped) return;
                        try {
                            await deliver(row);
                        } catch {
                            // Persist scheduling only, not raw errors that might contain task data.
                            await store.bumpReportAttempt(s, row);
                            log.warn && log.warn('[Actor] session report deferred:', row.task_id);
                        }
                    }
                }
                // Copies no delivery will settle (an erased task, a share removed): withdraw each.
                for (;;) {
                    if (stopped) return;
                    const copies = await store.orphanReportCopies(s, 50, due);
                    if (!copies.length) break;
                    for (const copy of copies) {
                        if (stopped) return;
                        try {
                            await withdrawCopy(copy.task_id);
                        } catch {
                            await store.bumpReportCopy(s, copy);
                            log.warn && log.warn('[Actor] session report withdrawal deferred:', copy.task_id);
                        }
                    }
                }
            }
        })().catch(() => { log.warn && log.warn('[Actor] session report queue unavailable'); })
            .finally(() => { draining = null; if (requested && !stopped) kickReports(); });
        return draining;
    }
    const flushReports = () => kickReports();
    const startReportJobs = (intervalMs = 1000) => reportClient && !config.drill
        ? require('../utils/jobs').every('actor-report-delivery', intervalMs, flushReports, { log })
        : () => {};

    // Boot recovery marks the report due in the same statement that fails the task.
    const failInterrupted = (options = {}) => store.failInterrupted(s, { ...options, report: Boolean(reportClient) });

    /**
     * A task's state, and everything that hangs off it.
     *
     * The task's own row is the signal everyone waits for: the Dock, the chat, the person's notification.
     * So everything a reader of that signal needs is written, and awaited, first — the event, the
     * assignment tree, the trigger's card and its answer in the thread, the notification — and the row
     * flips last. The PostgreSQL pool hands out its connections as they come, so a task that read
     * "succeeded" while its trigger's card still said "0 runs" would be a state that never existed;
     * PGlite, which keeps every statement in order, would never have shown it.
     */
    // The receipt calls of each task in flight (execute's receiptCalls): the turn's end writes its receipt with its state.
    const turnReceipts = new Map();
    // A run's states name the attempt it is (plan 18, AW-06): the task row's `resumes` when the run started. Once a
    // newer attempt of the task has started (a restart elsewhere, a wait that ended, a person's answer), the older run
    // that is still finishing writes no state, and above all no end: no event, no notification, no trigger or Day
    // state, no row, no webhook, no fabric report. The newer attempt is the one that moves and ends the task (an old
    // "verifying" over its "queued" would also keep it from starting). The event and the row are fenced in the
    // statement that writes them; the trigger's card, a mail reply, the person's notice and Day's state are checked again
    // right before they go out.
    async function setState(id, state, { agentForEvent, attempt = null, ...patch } = {}) {
        const ended = ['succeeded', 'failed', 'cancelled'].includes(state);
        const fence = attempt !== null && attempt !== undefined ? attempt : null;
        const refused = async () => {
            log.warn && log.warn(`[Actor] task state not written: a newer attempt of this task has started (stale attempt ${fence}, ${state}):`, id);
            return await store.getTask(s, id).catch(() => null);
        };
        const stale = async () => fence !== null && !(await store.isAttempt(s, id, fence));
        const calls = ended ? turnReceipts.get(id) : null;
        // `written` counts calls, not entries: past the cap a new call folds an old one and the length stays the same.
        if (calls && calls.length) { patch.receipt = receiptOf(calls); calls.written = callCount(calls); }
        // The row as it will be once this state is written: the trigger's card and the notification read it.
        const before = await store.getTask(s, id);
        if (fence !== null && (!before || await stale())) return refused();
        const row = before ? { ...before, ...patch, state } : null;
        if (row) {
            const said = await emit(id, { kind: ended ? 'end' : 'state', state, ...(agentForEvent ? { agent: agentForEvent } : {}) }, { attempt: fence });
            if (!said) return refused();
            // The assignment tree follows the task it runs (plan §12 A-2), and its root's spend is written with it.
            await assignments.syncTaskState(s, row).catch((err) => log.warn && log.warn('[Actor] assignment state:', id, (err && err.message) || err));
            // A trigger's card follows its run: a failure streak grows, five in a row pause it, a success clears it.
            if (triggers) {
                if (await stale()) return refused();
                await triggers.taskState(row).catch((err) => log.warn && log.warn('[Actor] trigger state:', id, (err && err.message) || err));
            }
            // A run that answered a letter settles that letter: sent, waiting for the person, or failed. Only a run
            // the mail consumer started has a row, so this is a no-op for every other task.
            if (mailReplies) {
                if (await stale()) return refused();
                await mailReplies(row).catch((err) => log.warn && log.warn('[Actor] mail reply:', id, (err && err.message) || err));
            }
            // "Tell me when it's done" (stage V2-6): done or failed, once per task. Cancelled is the person's own action.
            // A routine's run is the exception (plan HO4): its answer already goes into the conversation that made the
            // trigger, so the person is told through notifications only when the routine asked for it. Work still on
            // their machine (an unfinished Codes hand-off) is not done, so no "done" notice goes out for it.
            if (ended && (state === 'failed' || (state === 'succeeded' && !handoffs.isUnfinished(patch.result)))) {
                const routine = triggers && typeof triggers.tellsPerson === 'function' ? await triggers.tellsPerson(row).catch(() => null) : null;
                if (routine !== false) {
                    if (await stale()) return refused();
                    await tellPerson(row, state);
                }
            }
        }
        if (day && row) {
            if (await stale()) return refused();
            await day.taskState(row);
        }
        // The report's pending mark rides on the same UPDATE as the state: no separate write that could fail after
        // the effects above went out and leave them describing a state that was never saved. That UPDATE is fenced on
        // the run's attempt (plan 18, AW-06), so a stale run's end marks no report either.
        const reportDue = ended && reportClient && row && hasReportOwner(row) ? { report_due_at: iso(), report_attempts: 0 } : {};
        const saved = await store.updateTask(s, id, { state, ...patch, ...reportDue }, { attempt: fence });
        if (fence !== null && !saved) return refused();
        if (ended && fabric) await fabric(saved).catch((err) => log.warn && log.warn('[Actor] fabric task report:', id, (err && err.message) || err));
        if (ended && saved) kickReports();
        if (ended) runTokens.drop(id);
        if (ended) stream.end(id);
        // The agent improves its own skills (Teach, plan §AD.33): a run that used one of the person's skills and failed
        // or needed them writes that skill's next version. In the background: it never holds the task's end up.
        if (ended && saved && /^agent:/.test(String(saved.via || '')) && !config.drill) {
            setImmediate(() => { require('../teach').afterRun({ s, models, row: saved, log }).catch(() => {}); });
        }
        // Webhooks that asked for this state hear it; a delivery never holds the task up or fails it.
        if (webhooks && saved && saved.webhooks) {
            try {
                await webhooks.enqueue(id, state);
                if (ended) await webhooks.forgetSecretIfDone(id);
            } catch (err) { log.warn('[Actor] webhook enqueue failed:', id, err && err.message); }
        }
        return saved;
    }

    /**
     * The person's answer to the one question (stage V2-8). The run is waiting in needs_you inside execute(); this
     * resolves it, and the same run continues with the answer as the person's words.
     */
    async function answer(id, text, form = null) {
        const pending = asking.get(id);
        if (!pending) return false;
        // A form names the question it answers (plan AW-06): the seq of its question event. A late or repeated post
        // never answers the next question, and an acting card ("Run it again") is answered only by its own form.
        // In-process callers (no form) answer the open question as before.
        if (form) {
            const named = form.question == null || form.question === '' ? null : String(form.question);
            if (named == null ? pending.acting : named !== String(pending.question)) return false;
        }
        asking.delete(id);
        pending.resolve(String(text == null ? '' : text).slice(0, 2000));
        return true;
    }

    /**
     * A run that was stopped (Stop, a timeout, a shutdown) keeps its control until it has wound down, and its row stays
     * open meanwhile: a plan edit then would be acknowledged, queued or applied for a run that will not take another
     * turn. Refused instead, on both plan forms, whatever the run is doing when it arrives.
     */
    const stopping = (id) => Boolean(running.get(id) && running.get(id).signal.aborted);

    /** An assumption edit on a live task's page is a follow-up turn in the same run (stage V2-8). */
    async function assume(id, text) {
        const control = controls.get(id);
        if (!control || typeof control.assume !== 'function') return { ok: false, reason: 'this task is not running a plan you can edit' };
        if (stopping(id)) return { ok: false, reason: 'the task is stopping' };
        return await control.assume(text);
    }

    /** A step edit on a live task's page (plan 247): the steps still to do become the person's, in the same run. */
    async function editSteps(id, text) {
        const control = controls.get(id);
        if (!control || typeof control.editSteps !== 'function') return { ok: false, reason: 'this task is not running a plan you can edit' };
        if (stopping(id)) return { ok: false, reason: 'the task is stopping' };
        return await control.editSteps(text);
    }

    /** Words for a running task (the chat's composer while it works): the run hears them at its next turn. */
    async function steer(id, text) {
        const control = controls.get(id);
        if (!control || typeof control.steer !== 'function') return { ok: false, reason: 'this task is not running' };
        return await control.steer(text);
    }

    function submit(id) {
        if (stopped || waiting.includes(id)) return;
        waiting.push(id);
        pump();
    }
    function pump() {
        while (!stopped && running.size < config.maxRunning && waiting.length) {
            const index = waiting.findIndex((id) => !running.has(id));
            if (index < 0) break;
            const [id] = waiting.splice(index, 1);
            const ac = new AbortController();
            running.set(id, ac);
            const run = execute(id, ac.signal)
                .catch((err) => log.error('[Actor] task crashed:', id, err && err.message))
                // A wake held for this run (release) is part of its end: settled() resolves once the task is queued
                // again or ended, so a Take over reads the row the cancel left. A run the wake starts keeps its own entry.
                .finally(() => { running.delete(id); const after = release(id); pump(); return after; })
                .finally(() => { if (finished.get(id) === run) finished.delete(id); });
            finished.set(id, run);
        }
    }
    /**
     * The run let go of the task: a wake held for it now queues it (resumeWithEvent reads the row again). → a promise
     * that resolves when that is done (at once when nothing was held); it never rejects.
     */
    function release(id) {
        const payload = held.get(id);
        if (!payload) return Promise.resolve();
        held.delete(id);
        // Shutting down: the row stays as the run left it, and the boot resumes it from its checkpoint.
        if (stopped) return Promise.resolve();
        return wakeHeld(id, payload).catch((err) => log.warn && log.warn('[Actor] held wake not resumed:', id, (err && err.message) || err));
    }
    /**
     * A held wake, once its run has ended. The person may have cancelled the task meanwhile: that cancel aborted a run
     * already saving its paused step, which ends without a state, so the task ends cancelled here and is not queued. It
     * ends as every cancel does (endStopped): a Codes task its events name gets the Stop, and the row keeps its link.
     */
    async function wakeHeld(id, payload) {
        const row = await store.getTask(s, id);
        if (row && store.OPEN.includes(row.state) && row.cancel_at) return endStopped(id);
        return resumeWithEvent(id, payload);
    }

    /**
     * The checkpoint a queued task continues from (stage V2-9), or null. A fork that never started starts from its
     * parent's checkpoint at fork_of_step; once it has started or saved a step of its own (plan AW-06), only its own
     * newest one continues it, never the parent's step again. A task the boot resumed uses its own newest one. A task
     * that was only ever queued has neither and starts fresh.
     */
    function parseJson(value) {
        if (value == null) return null;
        return typeof value === 'string' ? JSON.parse(value) : value;
    }
    async function loadStart(row, { boot = false } = {}) {
        if (!checkpoints || !checkpoints.enabled || !row) return null;
        const last = async (id) => {
            try { return await checkpoints.last(id); } catch (err) { log.warn && log.warn('[Actor] checkpoint could not be opened (the task is not re-run blind):', row.id, (err && err.message) || err); return null; }
        };
        if (row.fork_of_step != null) {
            const own = await last(row.id);
            if (own) return { kind: 'resume', checkpoint: own };
            // Its own step exists but does not open, or it had started and saved none: starting it over from the
            // parent's step would re-run what it already did, behind the person's back.
            if (forkStarted(row) || await savedCount(row.id)) return null;
            let start = null;
            try { start = await checkpoints.at(row.parent_id, Number(row.fork_of_step)); } catch (err) { log.warn && log.warn('[Actor] fork checkpoint could not be opened:', row.id, (err && err.message) || err); }
            if (start) return { kind: 'fork', checkpoint: start, step: Number(row.fork_of_step), change: parseJson(row.fork_change) };
            return null;
        }
        // At boot, any open task may have a checkpoint (the row's `resumes` counts resumes already made, and a task
        // that was interrupted for the first time has none yet). While executing, only a task the boot requeued does.
        if (boot || Number(row.resumes) > 0) {
            const own = await last(row.id);
            if (own) return { kind: 'resume', checkpoint: own };
        }
        return null;
    }

    /**
     * Whether the step a run paused on holds its wait (plan 18, AW-06): true, false, or null when the newest step could
     * not be read back. That proves nothing either way: the wake decides from what it reads then (pausedBefore).
     */
    async function parkSaved(id, waitId) {
        let last;
        try { last = await checkpoints.last(id); } catch { return null; }
        return last?.state?.parked_wait_id === waitId;
    }

    // Every state a run writes goes through its own setState below, which names the run's attempt (plan 18, AW-06).
    const setTaskState = setState;

    /** A task (or fork) that has run (a running row at boot, or one the boot already resumed), not one only ever queued. */
    function forkStarted(row) {
        return row.state !== 'queued' || Number(row.resumes) > 0;
    }
    async function savedCount(id) {
        try { return await checkpoints.count(id); } catch { return 0; }
    }

    /**
     * Why a task has no checkpoint to continue from (plan AW-06): one of its own that does not open, none saved, or for
     * a fork, none of its own after it started ('forkAbsent') versus the parent's step it never started from ('fork').
     */
    async function checkpointGap(row) {
        if (checkpoints && checkpoints.enabled && await savedCount(row.id)) return 'unreadable';
        if (row.fork_of_step != null) return forkStarted(row) ? 'forkAbsent' : 'fork';
        return 'absent';
    }

    async function execute(id, signal) {
        const row = await store.getTask(s, id);
        if (!row || row.state !== 'queued') return;
        // The attempt this run is (plan 18, AW-06): the row's `resumes` now; a row from before resumes were counted is
        // attempt 0. Its states, its end and the receipt written after it land only while the row still counts it.
        const runAttempt = Number(row.resumes || 0);
        const setState = (taskId, state, opts = {}) => setTaskState(taskId, state, { ...opts, attempt: taskId === id ? runAttempt : null });
        // The turn's receipt (agents.step@1 1.3.0): every model call notes what paid for it (models.js noteReceipt);
        // written on the task (tasks.receipt) with the state that ends the turn, for the answer to carry.
        const receiptCalls = [];
        turnReceipts.set(id, receiptCalls);
        const turnAt = now();
        let dayRun = day ? await day.run(id) : null;
        if (dayRun && dayRun.segment_at) {
            // An interrupted slice cannot get another full time allowance after a restart.
            await day.segmentEnd(id);
            dayRun = await day.run(id);
        }
        if (dayRun && !dayRun.enabled) return setState(id, 'cancelled', { finished_at: iso() });
        if (dayRun && Number(dayRun.active_ms) >= Number(dayRun.reserved_ms)) return setState(id, 'failed', { error_code: 'actor.task.timeout', error_detail: 'This goal has used its time for this run.', finished_at: iso() });
        const start = await loadStart(row);
        const resume = start && start.kind === 'resume' ? { step: start.checkpoint.step, state: start.checkpoint.state } : null;
        const fork = start && start.kind === 'fork' ? { step: start.step, checkpoint: start.checkpoint, change: start.change } : null;
        // A resumed task keeps what it already spent; a fork has its own budget from zero (the parent's spend is not its).
        const budget = Number(row.budget_task);
        let spent = resume && resume.state ? Math.max(Number(row.cost_usd) || 0, Number(resume.state.spent) || 0) : (Number(row.cost_usd) || 0);
        // A coding task the boot follows again has no checkpoint to read: the same Codes task key is its resume.
        const refollow = refollows.delete(id);
        const unrecoverable = (Number(row.resumes) > 0 && !resume && !refollow) || (row.fork_of_step != null && !resume && !fork);
        // Following it again: the repository the first run sent to Codes (a private one it made has a name that exists).
        let sentRepo = null;
        const meter = async (usd) => {
            const v = Number(usd) || 0;
            if (!v) return;
            spent += v;
            // Billing (T5) is not in the loop yet: every cent is the free allowance's, and says so.
            await store.updateTask(s, id, { cost_usd: spent, free_usd: spent });
            await store.addSpend(s, row.requester, v);
            if (dayRun) await day.recordSpend(id, v);
        };
        const budgetLeft = () => budget - spent;
        const abortAtEnd = () => { if (running.has(id)) running.get(id).abort('timeout'); };
        // The task's own clock (Actor v2): set at creation (10 minutes by default, up to an hour for mode best).
        // A task that waited (plan A2) keeps the wall clock it had left when it parked: the wait was not its
        // time to spend. Its budget clock stops while it waits, because no model runs.
        let timeoutMs = Math.max(10_000, Number(row.timeout_ms) || config.taskTimeoutMs);
        if (dayRun) timeoutMs = Math.max(1, Math.min(timeoutMs, Number(dayRun.reserved_ms) - Number(dayRun.active_ms)));
        const parked = waits ? await waits.remaining(id) : null;
        if (parked) timeoutMs = Math.max(10_000, Math.min(timeoutMs, parked));
        let ends = Date.now() + timeoutMs;
        let timer = setTimeout(abortAtEnd, timeoutMs);
        timer.unref();
        // Desks plan D4: a task that handed its person a step on its desk (a sign-in, a CAPTCHA, a payment) waits for
        // them; its clock waits too, up to PERSON_WAIT_MAX_MS in all. Answers how long it may wait (0: no more).
        let waited = 0;
        // A teach session (learn_from_person) waits up to TEACH_WAIT_MAX_MS: the person is showing a whole task.
        const waitForPerson = (ms, { teach = false } = {}) => {
            const add = Math.max(0, Math.min(Number(ms) || 0, (teach ? TEACH_WAIT_MAX_MS : PERSON_WAIT_MAX_MS) - waited));
            if (!add) return 0;
            waited += add;
            ends += add;
            clearTimeout(timer);
            timer = setTimeout(abortAtEnd, Math.max(0, ends - Date.now()));
            timer.unref();
            return add;
        };
        // One question, before any tool (stage V2-8): the task waits in needs_you; its clock waits with the person,
        // up to the same 15 minutes a desk hand-off gets. The answer resumes this same run.
        const askPerson = async ({ text, options, questionKind = 'question', tool = null, input = null } = {}) => {
            const protectedAction = dayRun && questionKind === 'acting';
            const clean = protectedAction ? 'The Actor stopped during a tool step. Check what happened before deciding whether to run it again.'
                : String(text || '').replace(/\s+/g, ' ').trim().slice(0, 300);
            const list = (Array.isArray(options) ? options : []).map((o) => String(o || '').replace(/\s+/g, ' ').trim().slice(0, 120)).filter(Boolean).slice(0, 4);
            if (!clean || list.length < 2) return null;
            // The promise is armed before the state flips, so an answer can never arrive before the run waits for it.
            // Its question id is set once its event is written: no form can name it before then.
            const pending = { resolve: null, question: null, acting: questionKind === 'acting' };
            const waiting = new Promise((resolve) => {
                pending.resolve = resolve;
                asking.set(id, pending);
                const onAbort = () => { asking.delete(id); resolve(null); };
                if (signal.aborted) { onAbort(); return; }
                signal.addEventListener('abort', onAbort, { once: true });
            });
            if (signal.aborted) { asking.delete(id); return null; }
            // `question_kind: 'acting'` is the resume card (stage V2-9): the run stopped inside an action and the person
            // chooses whether to run it again, believe it happened, or stop. The event itself stays actor.task-event.
            const asked = await emit(id, {
                kind: 'output', step: 'question', agent: LOOP_AGENT, text: clean, options: list,
                ...(questionKind === 'acting' ? { question_kind: 'acting', tool: protectedAction ? 'tool step' : tool || null, input: protectedAction ? null : input || null } : {}),
            });
            pending.question = asked && asked.seq != null ? asked.seq : null;
            // The person is told before the task says it needs them: a reader that sees the task waiting
            // for an answer must find the notification already sent, the same way the run's own end is
            // published last (see setState).
            await tellPerson(row, 'needs_you', {
                what: questionKind === 'acting' ? `An action stopped halfway: ${clean}` : clean,
                kind: questionKind === 'acting' ? 'choose' : 'answer', url: `${config.baseUrl}/tasks/${id}`,
            });
            await setState(id, 'needs_you');
            waitForPerson(15 * 60_000);
            const answer = await waiting;
            asking.delete(id);
            if (answer == null) return null;
            await setState(id, 'running');
            await emit(id, { kind: 'output', step: 'answer', agent: LOOP_AGENT, text: String(answer).slice(0, 2000) });
            return answer;
        };
        // The contact this task runs as and the level its steps run at (A-1). The agent is the thread's own, else the
        // personal agent that started it, else the person's Vibe. Another person's or a service's work has no contact.
        let taskAgent = null;
        let taskLevel = 'ask';
        let assignment = null;
        try {
            taskAgent = await contacts.agentForTask(s, config, row);
            taskLevel = await contacts.effectiveLevelFor(s, row, taskAgent);
            assignment = await assignments.ensureForTask(s, config, row);
            if (assignment && assignment.effective_level) taskLevel = assignment.effective_level;
        } catch (err) {
            // Unknown authority is the lowest: a run whose level or tree cannot be read asks before it acts.
            taskLevel = 'ask';
            log.warn && log.warn('[Actor] task agent/level:', id, (err && err.message) || err);
        }
        // What an earlier attempt of this task left open below its root ends now: it holds no money for this run.
        if (assignment) {
            await assignments.endLeftOpen(s, assignment, id)
                .catch((err) => log.warn && log.warn('[Actor] assignment left open:', id, (err && err.message) || err));
        }
        // HO7: what this agent may spend this week. The spending tool is offered only when the person set a
        // weekly allowance on the agent's page (0 = off: the tool is not there at all).
        const spendAllowance = taskAgent
            ? await spend.allowance(s, row.requester, taskAgent.id).catch(() => null)
            : null;
        // The run's settings and the permission rules (plan 11c): the settings the task started with (a task from
        // before 11c reads as the person's defaults), the owner's rules and the person's, read per run. Rules that
        // cannot be read make the run ask before anything that is not a read: never fewer asks than the rules.
        let policyForRun;
        try {
            const loaded = await runPolicy.load(s, row.requester);
            policyForRun = { site: loaded.site, person: loaded.person, settings: row.run_settings || runPolicy.runSettings(loaded, null, null) };
        } catch (err) {
            log.warn && log.warn('[Actor] run policy:', id, (err && err.message) || err);
            const why = 'the permission rules could not be read, so this run asks first';
            policyForRun = {
                site: ['writes', 'sends', 'spends', 'secrets'].map((risk) => ({ match: { risk }, decision: 'ask', why })),
                person: [],
                settings: row.run_settings || runPolicy.runSettings(null, null, null),
            };
        }
        const runSettings = policyForRun.settings;
        // Both execution paths get the same gate and assignment callbacks: the one loop passes them into its
        // tools, and an adapter that starts a Codes task gets them too.
        let requestApproval = null;
        let assign = null;
        let closeAssignment = null;
        // One place every approval gate asks through: the level, then the always-ask floor, then (for approve-for-me)
        // a reviewer model of another family. Returns { asked: false } when the step may go ahead.
        // A standing permission the person gave for this exact kind and target (plan HO1) is read here: it lets the
        // step go on, and it never covers the floor.
        // `level` is a child's own node level (plan 246): it can only lower the run's, and one that cannot be read is 'ask'.
        const askForApproval = async ({ kind, summary, payload, stored = null, category = null, act = 'act', recipientKnown = null, agent = LOOP_AGENT, target = null, spendStep = false, rule = null, level = null, stranger = false }) => {
            const stepLevel = level == null ? taskLevel : levels.LEVELS.includes(level) ? levels.minLevel(taskLevel, level) : 'ask';
            const categories = levels.classify({ category, summary, payload, recipientKnown });
            // HO7: money is the person's own. Before a tip reaches them, its recipient is resolved (a person
            // usr_… or a creator's OpenVibe page) and the agent's weekly allowance is checked. An ask that
            // cannot pay is refused here, with one plain line, and the person never sees a card for it.
            let money = null;
            if (kind === 'money' && spendStep) {
                money = await spend.prepare({ config, s, owner: row.requester, agentId: taskAgent ? taskAgent.id : null, payload });
                if (!money.ok) return { asked: false, decision: { ask: false }, refusal: money.message };
            }
            const rules = taskAgent ? await allows.list(s, row.requester, taskAgent.id) : [];
            const scopedTarget = kind === 'device.notify' && taskAgent ? taskAgent.name : target;
            const decision = await levels.decide({ level: stepLevel, categories, act, models, summary, payload, signal, allow: { kind, target: scopedTarget, rules }, rule, stranger });
            if (!decision.ask) return { asked: false, decision };
            // `stored` is what the request keeps beyond what was decided on (a frozen hand-off note): never part of the decision.
            const asking = { owner: row.requester, agentId: taskAgent ? taskAgent.id : null, taskId: id, kind, summary: money ? money.summary : summary, payload: money ? money.payload : (stored || payload), target: scopedTarget };
            // The same step of this task already waits for the person (the model tried it again, or a resumed turn after
            // a restart did): that card is the answer, so the person never gets a second one, nor a second notice.
            const waiting = await approvals.pendingSame(s, asking);
            if (waiting) return { asked: true, decision, ask: waiting, url: `${config.baseUrl}/me/approvals/${waiting.id}` };
            const ask = await approvals.request(s, { ...asking, categories });
            const url = `${config.baseUrl}/me/approvals/${ask.id}`;
            const shown = money ? money.summary : summary;
            await emit(id, { kind: 'output', step: 'text', agent, ui_approval: { id: ask.id, question: String(shown), actions: [{ id: 'review', label: 'Review approval', url }] }, text: `Your agent wants to ${String(shown).toLowerCase()} Nothing runs until you approve it: ${url}` });
            await tellPerson(row, 'needs_you', { what: String(shown), kind: 'approve', url });
            return { asked: true, decision, ask, url };
        };
        /**
         * What the stopped run leaves for the next engine (plan 249, off unless ACTOR_HANDOFF_NOTES=1): from its newest
         * checkpoint, fitted whole into the room the task leaves in Codes' prompt. { text, receipt, note } or null
         * (`note` is the unfitted note, for fitting again beside the approvals still waiting: fitBeside).
         */
        async function handoffNote(taskId, because) {
            if (config.handoffNotes !== true || !checkpoints || !checkpoints.enabled) return null;
            try {
                const cp = await checkpoints.last(taskId);
                const note = cp ? handoffNotes.fromCheckpoint(cp.state, { because }) : null;
                return note ? { ...handoffNotes.fit(note, codesNoteRoom(row.task)), note } : null;
            } catch (e) {
                log.warn && log.warn('[Actor] hand-off note not read (the task goes on without it):', taskId, (e && e.message) || e);
                return null;
            }
        }
        /**
         * Runs Codes with a hand-off note and settles its receipt from what the adapter saw (delivered, refused, not
         * known), whatever happens: the route reason at `reasonAt` says the same as the receipt. Returns { got, receipt }
         * or throws the adapter's error after settling.
         */
        async function codesWithNote(carry, reasonAt, call) {
            const sendable = carry && carry.receipt && carry.receipt.state === 'offered' ? carry.text : null;
            let receipt = carry ? carry.receipt : null;
            const write = async () => {
                if (!receipt || !reasonAt) return;
                const kept = (Array.isArray(reasonAt.reasons) ? reasonAt.reasons : []).filter((r) => !String(r).startsWith('hand-off note: '));
                reasonAt.reasons = [...kept, `hand-off note: ${handoffNotes.reason(receipt)}`];
                await store.updateTask(s, id, { explanation });
            };
            await write();
            try {
                const got = await call(sendable);
                if (receipt) {
                    const delivery = sendable ? (got && got.note_delivery) || 'unknown' : 'not_sent';
                    receipt = handoffNotes.settle(receipt, { delivery, state: got && got.handoff ? got.handoff.state : 'succeeded' });
                    await write();
                }
                return { got, receipt };
            } catch (err) {
                if (receipt) {
                    const delivery = sendable ? (err && err.noteDelivery) || 'unknown' : 'not_sent';
                    const before = receipt.state;
                    // Codes took the task and it then ended without its work (failed, cancelled, expired) or was stopped:
                    // the error carries where that task stands, so the receipt keeps it (delivered, and how it ended).
                    const linked = err && typeof err === 'object' && err.handoff && typeof err.handoff === 'object' ? err.handoff.state : null;
                    receipt = handoffNotes.settle(receipt, { delivery, ...(typeof linked === 'string' ? { state: linked } : {}) });
                    await write().catch(() => {});
                    // The settled receipt rides on the error: a hand-off left open (endOpen) keeps it in its result.
                    if (err && typeof err === 'object') err.noteReceipt = receipt;
                    // Only what is in doubt is said here: a note Codes took is in the route reason, never "not known".
                    if (before === 'offered' && (receipt.state === 'not_delivered' || receipt.state === 'unknown')) {
                        await emit(id, { kind: 'output', step: 'text', agent: 'codes', text: receipt.state === 'not_delivered' ? 'The earlier run\'s note did not reach OpenVibe.Codes.' : 'It is not known whether the earlier run\'s note reached OpenVibe.Codes.' }).catch(() => {});
                    }
                }
                throw err;
            }
        }
        /**
         * The next road when the free AI is spent (plan §AD.17): one of the person's computers is online and lets their
         * agent use it, so Codes runs the task there (Codes picks a coding agent signed in on it). Null when there is no
         * such road (a public chat, private mode, a service's run, no computer online, Codes off) or it failed too;
         * the task then fails with the allowance's own words and the menu's setup card.
         */
        /** A Codes hand-off whose state is not known ends the run as not finished, linked: no second agent, no failure. */
        async function endOpen(err, open, { agent, cls, route = null, note = null }) {
            await emit(id, { kind: 'output', step: 'text', agent, text: String((err && err.message) || 'It is not known whether your machine got the task.').slice(0, 2000) });
            const result = withHandoff({ answer: String((err && err.message) || ''), sources: [open.url], agent, model: 'openvibe-codes', class: cls, checked: false, ...(route ? { route } : {}), ...(note ? { handoff_note: note } : {}) }, { handoff: open });
            return await setState(id, 'succeeded', { result, finished_at: iso() });
        }
        /**
         * A Codes task stopped on the machine (cancelled there, or by a Stop Codes confirmed): the work was stopped, so
         * Actor's task ends cancelled with the link. Never failed, and never handed to another agent, which would start
         * again the work someone stopped.
         */
        async function endCancelled(link, { agent, note = null }) {
            await emit(id, { kind: 'output', step: 'text', agent, text: `The task was cancelled on OpenVibe.Codes, so nothing more runs for it: ${link.url}`.slice(0, 2000) });
            // The hand-off note's receipt (delivered, and the task ended cancelled) stays beside the link.
            return await setState(id, 'cancelled', { result: { handoff: link, ...(note ? { handoff_note: note } : {}) }, finished_at: iso() });
        }
        async function ownComputerRoad(err, { cls, fromChat }) {
            if (fromChat || row.mode === 'private' || !String(row.requester || '').startsWith('user:')) return null;
            if (!adapters.run || typeof adapters.run.codes !== 'function') return null;
            const computers = typeof computersOf === 'function' ? computersOf() : null;
            if (!computers || computers.enabled === false || typeof computers.mine !== 'function') return null;
            let mine = null;
            try { mine = await computers.mine(row.requester.slice(5)); } catch { mine = null; }
            const online = Array.isArray(mine) ? mine.filter((m) => m && m.online) : [];
            if (!online.length) return null;
            const where = String(online[0].name || 'your computer').slice(0, 60);
            // The note is made before any ask, so a pending approval holds exactly what the person approves (frozen).
            const carry = await handoffNote(id, 'OpenVibe\'s free AI for today was used up');
            const paused = await askBeforeCodesTask('codes', cls, carry);
            if (paused) return paused;
            // The approvals this task's run asked for that still wait for the person (plan 249, ACTOR_HANDOFF_NOTES=1, off by
            // default): Codes reads them by id and link after the task, so it never does or asks for those actions again.
            // When they cannot be read, the task is not handed on: Codes told nothing could do an action still waiting.
            let waiting;
            try {
                waiting = await waitingFor(id);
            } catch (e) {
                log.warn && log.warn('[Actor] open approvals:', id, (e && e.message) || e);
                await emit(id, { kind: 'output', step: 'text', agent: 'codes', text: `${where} could not take it: the approvals this task still waits on could not be read, so it was not handed on.`, is_error: true });
                return null;
            }
            const approvalsNote = waiting.note;
            const waitingCount = waiting.total;
            const waitingWords = openApprovals.wordsOf(waitingCount);
            // The run's own note goes in the room the task and the approvals note leave (agents/codes.js promptOf): fitted
            // again beside them, so what the step says goes is what fits. Nothing was frozen on this road (no ask paused it).
            const sent = carry && carry.note && approvalsNote ? { ...handoffNotes.fit(carry.note, codesNoteRoom(row.task, approvalsNote)), note: carry.note } : carry;
            const receipt0 = sent ? sent.receipt : null;
            await emit(id, { kind: 'output', step: 'handoff', agent: 'codes', text: `OpenVibe's free AI is used up for today, so ${where} takes it: a coding agent there, on your own sign-in.${receipt0 ? ` ${handoffNotes.summary(receipt0)}` : ''}${waitingWords}` });
            const from = receipt0 ? receipt0.from : null;
            const ranOn = from && from.calls ? ` after ${from.calls} model call${from.calls === 1 ? '' : 's'}${from.model ? ` on ${from.model}` : ''}` : '';
            const reasonAt = { selected: 'codes', objective: 'route', reasons: [`the free AI was used up (${String((err && err.message) || '').slice(0, 120)})${ranOn}, and ${where} is online`, ...(approvalsNote ? [`${waitingCount} open approval${waitingCount === 1 ? '' : 's'} named by id`] : [])], candidates: [], decided_at: iso() };
            explanation.push(reasonAt);
            await store.updateTask(s, id, { explanation });
            let got;
            let receipt = null;
            try {
                ({ got, receipt } = await codesWithNote(sent, reasonAt, (note) => adapters.run.codes({ task: row.task, ...(approvalsNote ? { handoffNote: approvalsNote } : {}), ...(note ? { runNote: note } : {}), requester: row.requester, taskId: id, cls, mode: row.mode, signal, meter, budgetLeft, waitForPerson, requestApproval, assign, closeAssignment, emit: (e) => emit(id, { kind: 'output', agent: 'codes', ...e }) })));
            } catch (e2) {
                if (signal.aborted) throw e2;
                // Not known whether the machine got it: it stays open, linked, never a failure that lets the task be sent again.
                const open = handoffs.openOf(e2);
                if (open) return await endOpen(e2, open, { agent: 'codes', cls, route: { road: 'own-computer', where, because: 'the free AI was used up', ...(e2 && e2.noteReceipt ? { handoff_note: e2.noteReceipt } : {}) } });
                const stoppedThere = handoffs.cancelledOf(e2);
                if (stoppedThere) return await endCancelled(stoppedThere, { agent: 'codes', note: e2 && e2.noteReceipt ? e2.noteReceipt : null });
                await emit(id, { kind: 'output', step: 'text', agent: 'codes', text: `${where} could not take it either: ${String((e2 && e2.message) || e2).slice(0, 400)}`, is_error: true });
                return null;
            }
            noteCall(receiptCalls, { rung: 'machine', provider: 'machine', model: String(got.model || '').slice(0, 200), tokens: Math.max(0, Math.round(Number(got.tokens) || 0)), usd: 0, ms: Math.max(0, now() - turnAt), ended: 'answered' });
            const result = withHandoff({ answer: got.text, sources: got.sources || [], agent: 'codes', model: got.model || null, class: cls,
                route: { road: 'own-computer', where, because: 'the free AI was used up', ...(receipt ? { handoff_note: receipt } : {}) } }, got);
            return await setState(id, 'succeeded', { result, finished_at: iso() });
        }
        /**
         * Codes' hand-off note (plan 249, ACTOR_HANDOFF_NOTES=1): the approvals of `taskId` still waiting for the person, by
         * id and link, and how many wait in all; `except` is left out (the approval being answered now). Off, nothing.
         * A failed read throws: the caller never reads it as "none is waiting".
         */
        const waitingFor = async (taskId, except = null) => {
            if (config.handoffNotes !== true || !taskId) return { note: '', total: 0 };
            const waiting = await openApprovals.openFor(s, { owner: row.requester, taskId, baseUrl: config.baseUrl, now: iso(), except });
            const note = openApprovals.noteOf(waiting.open, waiting.total);
            return { note, total: note ? waiting.total : 0 };
        };
        /**
         * A task the person started by approving a codes.task request (agents/approvals.js): the approvals still waiting
         * on the task that asked go with it, as they would have when that task's own road handed it on (ownComputerRoad).
         */
        const waitingBehindApproval = async () => {
            if (config.handoffNotes !== true || row.agent !== 'codes') return { note: '', total: 0 };
            const from = await s.db.maybe("SELECT id, task_id FROM actor_approvals WHERE result_task_id = $1 AND owner = $2 AND kind = 'codes.task'", [id, row.requester]);
            return from && from.task_id && from.task_id !== id ? await waitingFor(from.task_id, from.id) : { note: '', total: 0 };
        };
        // `carry` is a fitted hand-off note ({ text, receipt }): the request freezes it, beside the task but outside what the
        // decision reads, so approving starts exactly that note with the work and declining or expiry carries nothing.
        /**
         * The owner's yes that started this very task (agents/approvals.js decide writes result_task_id in the task's own
         * insert, over a request still pending): 'yes' when it approved exactly this work (the same words, the same
         * repository), 'none' when no such yes exists, 'unread' when it could not be read. That yes is the decision the
         * always-ask floor and a Feed request's stranger check ask for, given on the card that showed these words: the task
         * it started does not ask again for the same work. Asking again made a new task with the same words on each yes,
         * and the owner's decision never ended (a Feed post "deleting the old lock file" asked forever, Codes never started).
         */
        const yesForThisWork = async () => {
            try {
                const yes = await s.db.maybe("SELECT payload, summary, target FROM actor_approvals WHERE result_task_id = $1 AND owner = $2 AND kind = 'codes.task' AND state = 'approved' ORDER BY decided_at, id LIMIT 1", [id, row.requester]);
                if (!yes) return 'none';
                const repo = codesRepoIn(row.task);
                const target = repo ? allows.exact(require('../agents/actions').repoTarget(repo)) : null;
                // The repository is read from the words, so the same words are the same repository. A card that named one
                // of its own (its target) must name this one; a card that named none (a request made with the work
                // alone) showed only these words, and its yes covers them.
                const same = approvals.codesWork(store.parseJson(yes.payload), yes.summary) === row.task && (!yes.target || yes.target === (target || null));
                return same ? 'yes' : 'none';
            } catch (err) {
                log.warn && log.warn('[Actor] the yes for this coding task not read:', id, (err && err.message) || err);
                return 'unread';
            }
        };
        const askBeforeCodesTask = async (agentId, cls, carry = null) => {
            const repo = codesRepoIn(row.task);
            if (!taskAgent) return null;
            const yes = await yesForThisWork();
            if (yes === 'yes') return null;
            // A task an approval started (its key is the request's own, agents/approvals.js) whose yes cannot be read: asking
            // again would put the same card in front of the owner once more. It ends here instead, plainly, with nothing run.
            // That card is decided and stays so (approvals.js decide answers 409; its page has no button left), so the
            // way on is a new task, never the approvals page.
            if (yes === 'unread' && String(row.idem_key || '').startsWith('approval:')) {
                const detail = 'Your approval for this coding task could not be read just now, so nothing ran on your machine and nothing was asked again. That approval stays as you decided it and cannot be used again: to run this work, submit it as a new task.';
                await emit(id, { kind: 'output', step: 'text', agent: agentId, text: detail, is_error: true });
                return await setState(id, 'failed', { error_code: 'actor.codes.not_run', error_detail: detail, finished_at: iso() });
            }
            // A Feed request's task (fabric/feed-review.js) holds a stranger's words, which the floor's word list cannot read:
            // it asks once on the approvals page, at every level (the Feed page's approve only named the repositories). A
            // lookup of the yes that failed asks too.
            const stranger = row.via === require('../fabric/feed-review').VIA;
            const where = repo || 'a new private repository';
            const summary = stranger ? `Start a coding task on your machine in ${where}, from a Feed post someone else wrote` : `Start a coding task on your machine in ${where}`;
            // No repository named: Codes makes a private one of the person's own for the work (agents/codes.js
            // scratchRepo), so the level has nothing of theirs to ask about. The always-ask floor still does: words
            // that delete or pay never reach their machine unasked, at any level, with or without a repository.
            if (!repo && !stranger && !levels.floorFor(levels.classify({ summary, payload: { task: row.task } })).length) return null;
            const frozen = carry && carry.receipt && carry.receipt.state === 'offered' ? { text: carry.text, receipt: carry.receipt } : null;
            const asked = await askForApproval({
                kind: 'codes.task', summary, stranger,
                payload: { task: row.task }, ...(frozen ? { stored: { task: row.task, handoff_note: frozen } } : {}), act: 'edit', agent: agentId,
                target: repo ? require('../agents/actions').repoTarget(repo) : null,
            });
            if (!asked.asked) return null;
            const carried = frozen ? ` If you approve it, the earlier run's note goes with it as it is now: ${handoffNotes.summary(frozen.receipt)}` : '';
            const result = {
                answer: `Your agent asked to start a coding task on your own machine (OpenVibe.Codes) in ${where}. Nothing has run: approve or decline it at ${asked.url}. The request expires in ${approvals.EXPIRES_DAYS} days.${carried}`,
                sources: [asked.url], agent: agentId, model: null, class: cls,
                approval: { id: asked.ask.id, url: asked.url },
                checked: { by: 'none', cross_family: false, reason: 'Nothing was run: its owner decides first.' },
            };
            return await setState(id, 'succeeded', { result, finished_at: iso() });
        };
        // A child hand-off (a sub-agent's consult, a Codes task, a Space action) is one node below this task's.
        // The root's budget decides whether it may start at all: when it is spent, nothing below it starts. A person's
        // task whose tree could not be read hands nothing on: no child runs on authority nobody issued.
        assign = assignment ? async (spec = {}) => {
            try {
                return await assignments.openChild(s, { agentId: taskAgent ? taskAgent.id : null, ...spec, owner: row.requester, parent: assignment, taskId: id });
            } catch (err) {
                log.warn && log.warn('[Actor] assignment child:', id, (err && err.message) || err);
                return { error: 'the assignment could not be recorded, so nothing ran', status: 500, code: 'actor.assignment.failed' };
            }
        } : String(row.requester || '').startsWith('user:')
            ? async () => ({ error: 'the assignment tree of this task could not be read, so nothing is handed on', status: 503, code: 'actor.assignment.unavailable' })
            : null;
        closeAssignment = async (nodeId, state, extra = {}) => {
            try { return await assignments.closeChild(s, row.requester, nodeId, state, extra); }
            catch (err) { log.warn && log.warn('[Actor] assignment close:', nodeId, (err && err.message) || err); return null; }
        };
        const explanation = [];
        const tried = new Map();
        // The quality tier a hand-off may not go below: the tier of the best agent tried so far (catalog quality).
        let floor = null;
        const raise = (agent) => { if (agent && agent.quality === 'high') floor = 'high'; else if (agent && agent.quality === 'standard' && floor !== 'high') floor = 'standard'; };
        try {
            // A resume keeps what the run already spent; otherwise the row says what the counter starts from: zero for a
            // fresh task, and what it already spent for one that runs again after a person answered. Zeroing that here
            // lost the earlier spend whenever the rest cost nothing (a step on the person's own computer meters $0).
            await setState(id, 'running', resume ? {} : { cost_usd: spent, free_usd: spent });
            if (unrecoverable) {
                const why = recoveryDetail(await checkpointGap(row));
                return await setState(id, 'failed', { error_code: 'actor.task.interrupted', error_detail: why, finished_at: iso() });
            }
            // Woken from a wait whose paused step was never saved (plan 18, AW-06): the newest step is from before
            // that turn, and going on from it would run the turn again without the wait in it. It stops with the reason,
            // and what the saved step had started is checked against the task's event log, as at boot.
            if (resume && pausedBefore(resume.state, wakes.get(id))) {
                wakes.delete(id);
                const state = resume.state;
                const calls = Array.isArray(state.acting) ? state.acting.filter((a) => a && typeof a === 'object' && a.call_id != null) : [];
                const outcomes = calls.length ? await store.actionOutcomes(s, id, calls).catch(() => new Map()) : new Map();
                return await setState(id, 'failed', { error_code: 'actor.task.interrupted', error_detail: recoveryDetail('unsavedPark', { state, outcomes }), finished_at: iso() });
            }
            if (refollow) {
                const sent = await s.db.maybe(`SELECT body->>'input' AS repo FROM task_events WHERE task_id = $1 AND body->>'kind' = 'output'
                    AND body->>'step' = 'tool_call' AND body->>'tool' = 'codes.task.start' AND body->>'agent' = 'codes' ORDER BY seq DESC LIMIT 1`, [id]);
                sentRepo = (sent && sent.repo) || null;
            }
            // A task with no budget spends nothing: not even a classification call. A resumed task whose saved step is
            // already an answer is still delivered (it owes nothing more).
            // A task pinned to Codes (an approved coding task, tasks/create.js ownMachine) runs on the person's machine and
            // costs Actor nothing, so a $0 budget is its own, not a refusal (11-18: "This task has a $0 budget, so nothing
            // ran" after Approve, the day's free AI spent).
            const ownWork = row.agent === 'codes';
            if (budget <= 0 && !ownWork && !(resume && resume.state && resume.state.answered)) {
                return await setState(id, 'failed', { error_code: 'actor.budget.exceeded', error_detail: 'This task has a $0 budget, so nothing ran. Give it a budget above $0.', finished_at: iso() });
            }
            // Resolve the model route (a goal's brain, a task override or the person's own choice) before any model call.
            // An explicit key, Link or pinned model is never classified on the Auto route or billed to Auto's meter; Auto
            // still classifies, on the selected Auto route, as before.
            const chosenEngine = engineOf(row);
            const tier = row.mode === 'best' && chosenEngine?.kind !== 'model' ? 'best' : 'smart';
            const canFallback = (choice) => row.mode !== 'private' && row.agent !== 'open-model'
                && autoRoute(tier, choice, config.ai?.models?.[tier]);
            // Asked in a public chat (chat/asks.js): the answer is posted where everyone reads it, so only what needs
            // nothing of the person's own — never their computers, robots or code on their machine.
            const chatContext = await s.db.maybe('SELECT * FROM actor_chat_tasks WHERE task_id = $1', [id]);
            const chatPolicy = chatContext ? chatContext.policy : null;
            const fromChat = row.via === 'chat' || (chatPolicy && chatPolicy !== 'dm');
            // Where the person's tasks run (plan L55 C3, /chat/model): 'computer' sends every model call of the loop to
            // the model on their own computer, and a coding task to Codes on their machine. Never in private mode (the
            // open model on OpenVibe's server is the point) nor for a public chat's ask.
            const runsOn = row.mode === 'private' || fromChat || !String(row.requester || '').startsWith('user:')
                ? 'openvibe' : await modelPrefs.runsOnFor(s, row.requester).catch(() => 'openvibe');
            // The model the loop will actually use, with existing precedence: day brain/override, person's saved choice,
            // runs-on-computer, task model override, then the content tier. A goal's brain can be pinned even with no row model.
            let explicitSelection = false;
            const resolveChoice = async () => {
                let chosen = dayRun ? await day.modelChoice(id) : await modelPrefs.choiceFor(s, row.requester).catch(() => null);
                let explicit = Boolean(chosen && (chosen.provider || !autoModel(chosen.model)));
                // Day uses its own brain selector. A chat-level machine preference must not override it.
                if (!dayRun && runsOn === 'computer' && chosen?.provider !== 'link') {
                    chosen = modelPrefs.computerChoice(row.requester);
                    explicit = false;   // Runs on: computer is a placement, not an explicit model selection.
                }
                const subject = subjectOf(row.requester);
                if (!chosen?.subject && subject) chosen = { ...(chosen || {}), subject };
                if (typeof row.model === 'string' && row.model.trim()) {
                    const model = row.model.trim().slice(0, 256);
                    chosen = { ...(chosen || {}), model };
                    explicit = Boolean(chosen.provider || !autoModel(model));
                }
                if (row.tier === 'uncensored') chosen = { ...(chosen || {}), policy: 'uncensored' };
                explicitSelection = explicit;
                return chosen;
            };
            let choice = await resolveChoice();
            // An explicit key, their own computer or a pinned model is not Auto: the classifier must not send the task
            // to another provider or funding source (nor charge Auto when that credential is missing or denied).
            const explicitRoute = Boolean(choice && (choice.provider || !autoModel(choice.model)));
            // An ordinary task whose model the person explicitly selected keeps that model and loop even when its
            // explanatory text classifies as code; Codes/unified coding is for Auto-routed coding work.
            const explicitModel = explicitSelection && !ownWork && !row.agent && (!chosenEngine || chosenEngine.kind === 'agent');

            // What kind of task this is. Private mode never sends the text anywhere to find out. A resumed run already
            // chose its route, so it does not pay to classify again. An explicit route uses the free heuristic and
            // dispatches directly under that route.
            let cls;
            if (resume || fork) {
                cls = 'answer';
                await emit(id, { kind: 'output', step: 'plan', text: resume ? `Continuing from step ${resume.step}.` : `Starting from step ${fork.step} of the original run.` });
            } else if (ownWork) {
                // Pinned to Codes: a coding task, without paying a model to say so.
                cls = 'code';
            } else if (chosenEngine?.kind === 'a2a' || row.mode === 'private' || explicitRoute || (!adapters.checkers.deepseek && !decisionsHere())) {
                // An outside agent answers on its own; no model call just to classify its text.
                cls = heuristic(row.task);
            } else {
                // The Decisions API first (plan §AD.27 item 6), then the cheap model, then the heuristic. With OpenVibe.AI on,
                // the cheap model is its fast tier (any maker), not a provider key of Actor's own (11-21: model-agnostic).
                const quick = decisionsHere() && typeof models.chat === 'function' ? (args) => models.chat({ tier: 'fast', ...args }) : (adapters.checkers.deepseek || null);
                // Auto classification keeps its pre-existing behaviour: no person/own-key route is held in the choice
                // store while it asks (an explicit-key, Link or pinned-model route above already skipped this branch).
                const c = await classify(row.task, { chat: quick, decide: decisionsHere() ? models.decide : null, signal });
                await meter(c.cost_usd);
                cls = c.class;
            }
            // The engine the person chose (server/engines; the owner, 11-16: "use an agent or harness or model system or a
            // decisions API or swap between and benchmark"). A harness is a coding run whatever the class says.
            if (chosenEngine && chosenEngine.kind === 'harness') cls = 'code';
            if (!resume && !fork) await emit(id, { kind: 'output', step: 'plan', text: `This is a "${cls}" task.` });
            if (chatPolicy && (!loop || !models)) return await setState(id, 'failed', { error_code: 'actor.chat.unavailable', error_detail: 'The chat agent is unavailable.', finished_at: iso() });
            if (fromChat && !chatPolicy && !PUBLIC_CLASSES.includes(cls)) {
                return await setState(id, 'failed', { error_code: 'actor.task.not_public', error_detail: 'Asked in a public chat, Actor uses public tools only: ask on openvibe.actor to use your own computers, robots or code.', finished_at: iso() });
            }

            // A product conversation turn (one-engine slice): the registry tool names the run may call, stored at
            // creation. A turn always runs in the loop below, the path that honors the list — a code-classified
            // turn must not escape to the Codes agent.
            const turnAllowed = parseTurnTools(row.tools);
            const standaloneRun = !resume && !fork && ['model', 'decisions', 'a2a'].includes(chosenEngine?.kind);
            const pinnedAway = Boolean(row.agent && row.agent !== LOOP_AGENT && (row.agent !== 'codes' || chosenEngine?.kind === 'harness'));
            // Coding work the person approved from a task that still has approvals waiting (plan 249, ACTOR_HANDOFF_NOTES=1):
            // Codes is told them. It goes to the Codes adapter directly, which carries the note (the loop's codes_task does
            // not); when they cannot be read it does not start there either (the attempt below says why). A task the boot
            // follows again (refollow) is not read: Codes already has it under the same key and answers with the task it
            // has, so a note would change nothing, and a failed read must not end work the machine goes on with.
            let behind = { note: '', total: 0 };
            let behindUnread = null;
            if (row.agent === 'codes' && config.handoffNotes === true && !refollow) {
                try { behind = await waitingBehindApproval(); } catch (e) {
                    log.warn && log.warn('[Actor] open approvals:', id, (e && e.message) || e);
                    behindUnread = new Error('the approvals still waiting for you on the task that asked could not be read, so it was not started');
                }
            }
            // An approved coding task that carries the earlier run's frozen note (agents/approvals.js) goes to the Codes
            // adapter too, for the same reason: the loop's codes_task does not carry it.
            const frozenRunNote = row.agent === 'codes' && config.handoffNotes === true && Boolean(handoffNotes.frozen(store.parseJson(row.handoff_note)));
            // An approved $0 Codes task uses its adapter directly: the unified loop needs budget to call codes_task.
            const unifiedCode = cls === 'code' && config.unifiedCodeRuns === true && !fromChat && !dayRun && !refollow
                && !row.via && (!row.agent || row.agent === 'codes') && Boolean(subjectOf(row.requester))
                && !(ownWork && budget <= 1e-9) && !explicitModel && !behind.note && !behindUnread && !frozenRunNote;
            const useLoop = !standaloneRun && loop && models && row.mode !== 'private' && !pinnedAway
                && (cls !== 'code' || chatPolicy || dayRun || turnAllowed || unifiedCode || explicitModel);
            // Resolve the model the loop will actually use before considering the allowance road.
            if (!useLoop) choice = null;
            let preflightKey = null;
            const usePreflightKey = (chosen) => preflightKey && canFallback(chosen)
                ? { ...chosen, provider: preflightKey.provider, subject: preflightKey.subject, model: null } : chosen;
            const stillAuto = async () => {
                if (dayRun) choice = await resolveChoice();
                return canFallback(choice);
            };
            // A turn that cannot finish never starts on the free AI (plan §AD.17; 11-17: two probe turns spent 22k free
            // tokens and answered nothing, each refused halfway). The road is the one order every surface shares
            // (openvibe-sdk/agents/roads, which the Frame answers for the composer's chip too): the person's own pick,
            // the free AI when the turn fits what is left today, their key, their computer (taking the road there
            // dispatches the turn), else it says so at once and spends nothing. Each rung is asked only when reached.
            // One model (Chat mode) is one small call and is not held; a coding run is Codes', not the allowance's.
            if (!resume && !fork && useLoop && cls !== 'code' && runsOn !== 'computer' && !fromChat
                && subjectOf(row.requester) && canFallback(choice) && typeof models.allowanceFor === 'function') {
                const need = Math.max(1000, Number(config.freeTurnTokens) || 12000);
                let leftWords = '';
                let taken = null;
                const road = await roads.walk({
                    mode: 'agent', need,
                    allowance: async () => {
                        const a = await models.allowanceFor(row.requester);
                        if (a && a.left != null) leftWords = `${Number(a.left).toLocaleString('en-US')} tokens`;
                        return await stillAuto() ? a : null;
                    },
                    key: async () => await stillAuto() && typeof models.ownKeyFor === 'function'
                        ? models.ownKeyFor(row.requester).catch(() => null) : null,
                    computer: async () => {
                        if (!await stillAuto()) return null;
                        const short = Object.assign(new Error(`The free AI allowance is spent for a task this size: ${leftWords} left today.`), { code: 'ai.allowance_spent' });
                        taken = await ownComputerRoad(short, { cls, fromChat });
                        return taken || null;
                    },
                });
                if (road.road === 'computer') {
                    return taken;
                } else if (road.road === 'key' && await stillAuto()) {
                    const own = road.value;
                    preflightKey = own;
                    choice = usePreflightKey(choice);
                    await emit(id, { kind: 'output', step: 'plan', text: `OpenVibe's free AI has ${leftWords} left today, not enough for this, so your own ${own.provider === 'link' ? 'computer\'s model' : `${own.provider} key`} takes it.` });
                } else if (road.road === 'none' && await stillAuto()) {
                    const detail = `OpenVibe's free AI has ${leftWords} left today, and a task like this takes about ${need.toLocaleString('en-US')}: the free AI allowance is spent for anything this size until midnight UTC. Add your own AI key or your computer to keep going.`;
                    await emit(id, { kind: 'output', step: 'text', text: detail, is_error: true });
                    return await setState(id, 'failed', { error_code: 'ai.allowance_spent', error_detail: detail, finished_at: iso() });
                }
            }
            // One model, or the Decisions API: the engine answers on its own, without the loop or the router. Its answer
            // is that engine's own (a comparison grades it), so the loop's check does not rewrite or refuse it.
            if (standaloneRun) {
                const engineId = chosenEngine.kind === 'model' ? 'one-model' : chosenEngine.kind === 'a2a' ? 'a2a' : 'decisions';
                // An outside agent's next turn continues its own conversation: the contextId its last answer gave.
                let contextId = null;
                if (chosenEngine.kind === 'a2a' && row.parent_id) {
                    const prev = await store.getTask(s, row.parent_id).catch(() => null);
                    let pr = null;
                    try { pr = prev ? store.parseJson(prev.result) : null; } catch { pr = null; }
                    if (pr && pr.a2a && typeof pr.a2a.contextId === 'string' && pr.engine && pr.engine.url === chosenEngine.url) contextId = pr.a2a.contextId;
                }
                explanation.push({ selected: engineId, objective: 'chosen', reasons: [`${engineLabel(chosenEngine)}, chosen for this task`], candidates: [], decided_at: iso() });
                await store.updateTask(s, id, { explanation });
                await emit(id, { kind: 'output', step: 'plan', agent: engineId, text: `${engineLabel(chosenEngine)} takes it, as you chose.` });
                const subject = String(row.requester || '').startsWith('user:') ? row.requester.slice(5) : null;
                let out;
                // Its model calls note their receipt like the loop's (models.js noteReceipt).
                const runOne = () => standalone[chosenEngine.kind]({ task: row.task, subject, model: chosenEngine.model || null, url: chosenEngine.url || null, contextId, signal, meter, budgetLeft, emit: (e) => emit(id, { kind: 'output', agent: engineId, ...e }) });
                try {
                    out = await (models && typeof models.withMetering === 'function'
                        ? models.withMetering({ taskId: id, task: 'actor.task', startedAt: now(), seq: 0, receipt: receiptCalls }, runOne) : runOne());
                } catch (err) {
                    if (signal.aborted) throw err;
                    // Chat mode finds a way too (plan §AD.17): the free AI spent and no key of theirs answered (models.js
                    // tried them), the same words go to their own computer, as the loop's do.
                    if (chosenEngine.kind !== 'a2a' && autoModel(row.model)
                        && canFallback({ model: chosenEngine.model }) && allowanceSpent(err)) {
                        const taken = await ownComputerRoad(err, { cls, fromChat });
                        if (taken) return taken;
                    }
                    const why = String((err && err.message) || err).slice(0, 600);
                    await emit(id, { kind: 'output', step: 'text', agent: engineId, text: why, is_error: true });
                    return await setState(id, 'failed', { error_code: (err && /^actor\./.test(String(err.code)) ? err.code : 'actor.engine.failed'), error_detail: why, finished_at: iso() });
                }
                const result = { answer: out.text, sources: out.sources || [], agent: engineId, model: out.model || null, offer: out.offer || null, class: cls, engine: chosenEngine, ...(out.a2a ? { a2a: out.a2a } : {}), ...(out.decision ? { decision: out.decision } : {}) };
                return await setState(id, 'succeeded', { result, finished_at: iso() });
            }
            if (useLoop) {
                const agentId = LOOP_AGENT;
                if (unifiedCode) {
                    const paused = await askBeforeCodesTask('codes', cls);
                    if (paused) return paused;
                }
                // The person-authored part of the task (never a run input that may come from a watch or a webhook),
                // and the personal agent this run is for, so the memory tools scope their writes.
                const ownAgent = chatContext && chatPolicy === 'dm' ? chatContext.agent_id : /^agent:agt_/.test(String(row.via || '')) ? row.via.slice(6) : null;
                const personText = ownAgent ? require('../agents/personal').personText(row.task)
                    : (row.via == null || row.via === 'chat' ? row.task : '');
                const notifyTask = (kind, detail) => tellPerson(row, kind, detail || {});
                const why = resume ? `the one agent loop resumed after a restart (step ${resume.step})`
                    : fork ? `the one agent loop forked from step ${fork.step}`
                        : runsOn === 'computer' ? 'the one agent loop, thinking on the model on your computer (Runs on: my computer)'
                            : `the one agent loop (${row.mode === 'best' ? 'best' : 'smart'} tier)`;
                explanation.push({ selected: agentId, objective: row.mode === 'best' ? 'correctness' : 'balanced', reasons: [why], candidates: [], decided_at: iso() });
                await store.updateTask(s, id, { explanation });
                // The plan event makes the assumptions form visible. Install its control first so an edit sent
                // immediately after the page appears is queued even while the loop is still being prepared.
                // An empty edit is refused here too, and a newer edit replaces an older queued one of its kind
                // (runtime/loop.js queueEdit), so the run applies the person's latest intent.
                const control = { pending: [] };
                control.assume = async (text) => queueEdit(control.pending, text);
                control.editSteps = async (text) => queueEdit(control.pending, { steps: text });
                // Words steered at the run before the loop's own handler exists wait here too, and the loop hears them
                // at its first turn (runtime/loop.js). Taking back a device answer relies on this (plan item 166): the
                // queued wake is screened below, so a taking-back after that screen must still reach this run.
                control.steers = [];
                control.steer = async (text) => {
                    if (control.steers.length >= 20) return { ok: false, reason: 'this task is not running yet' };
                    control.steers.push(String(text == null ? '' : text));
                    return { ok: true, queued: true };
                };
                controls.set(id, control);
                if (!resume && !fork) await emit(id, { kind: 'output', step: 'plan', agent: agentId, text: 'The agent starts with a plan, then works through it.' });
                // The run's settings on its card (plan 11c): what it may touch, the network, how it asks. A plan step in
                // words (actor.task-event@2 has no settings step yet); the values are on the task (run_settings). It
                // names no agent, so the task page keeps it inside this attempt instead of starting another.
                if (!resume && !fork) await emit(id, { kind: 'output', step: 'plan', text: `Settings: ${runPolicy.describe(runSettings, taskLevel)}.` });
                // A task that would start coding work on the person's machine asks through the same gate (levels.js):
                // the level first, then the always-ask floor. Full access or auto-edits may let an edit through; a
                // payment, password, deletion or a new recipient never does.
                requestApproval = taskAgent ? async ({ kind, summary, payload, category = null, act = 'act', recipientKnown = null, target = null, spend = false, rule = null, level = null }) => {
                    const out = await askForApproval({ kind, summary, payload, category, act, recipientKnown, target, spendStep: spend, rule, level });
                    // A refusal (plan HO7): the step does not run and the model is told why.
                    if (out.refusal) return { refused: out.refusal };
                    if (!out.asked) return null;
                    // An unattended run (plan 11c) never waits: the card stays for the person, and the step says so.
                    return { pending: true, id: out.ask.id, url: out.url, unattended: runSettings.unattended || null };
                } : null;
                // The wait that ended (plan A2), if this run was woken by one: the notice, and the event as data.
                let wakePayload = wakes.get(id) || (dayRun ? await day.wakePayload(id) : null);
                if (wakePayload) wakes.delete(id);
                // A photo or location the person took back after its answer was queued is not delivered, and a
                // taking-back this run has not heard yet is said first (plan item 166). Only a resumed run carries
                // the wake (and what it read before) into the model.
                if (resume) wakePayload = await approvals.screenWake(s, id, wakePayload);
                let out = null;
                // The AI meter (ai-metrics.md): every model call of this task carries its id and wall clock, wherever
                // the call is made — the run, its plan, its check, its revision. A product without a model layer or
                // a process without a meter simply runs the call.
                const aiMetering = { taskId: id, task: 'actor.task', startedAt: now(), seq: 0, receipt: receiptCalls };
                const metered = (fn) => (typeof models.withMetering === 'function' ? models.withMetering(aiMetering, fn) : fn());
                // The files attached to this message in the chat (plan L55 C2): text as data; images described first.
                const attachments = await metered(() => inputs.forRun(s, id, { models, meter, signal, log }).catch((err) => { log.warn('[Actor] attachments:', (err && err.message) || err); return []; }));
                try {
                    // The conversation so far, and any canvas tick the person made since the last turn (HO9): a
                    // tick starts no turn by itself, so the next run is told which item changed.
                    const context = row.parent_id && row.fork_of_step == null && !resume ? await store.followContext(s, row) : [];
                    if (!resume && !fork) context.push(...await canvases.takeNoticesForTask(s, row));
                    // The connectors of this run (plan §Z.6): the owner's switch for the site and this person's own.
                    // A task with no signed-in requester (a chat ask, a watch) uses the site switches and the defaults.
                    // Switches that cannot be read turn every connector off for this run: no connector runs on a guess
                    // (the owner may have turned it off; spending, saved logins and email wait for the person).
                    const switchesFor = fromChat ? null : row.requester;
                    const switches = await connectors.load(s, { requester: switchesFor }).catch((err) => {
                        log.warn('[Actor] the connector switches could not be read; every connector is off for this run:', (err && err.message) || err);
                        return connectors.unknown({ requester: switchesFor });
                    });
                    out = await metered(() => withChoice(models, choice, async () => loop.run({
                        task: row.task, requester: fromChat ? null : row.requester, taskId: id, mode: row.mode, signal,
                        connectorSwitches: switches,
                        runPolicy: policyForRun,
                        // A fork carries its parent's state in the checkpoint, not as a follow-up conversation.
                        context,
                        emit: (e) => emit(id, { kind: 'output', agent: agentId,
                            ...(dayRun ? day.safeToolEvent(e) : e) }),
                        // The answer as it is written (plan L55 C2): to the readers that asked, never stored.
                        // The loop streams a model call only while such a reader is there (wanted).
                        delta: typeof stream.delta === 'function' ? Object.assign((d) => stream.delta(id, d), { wanted: () => stream.wants(id) }) : null,
                        meter, budgetLeft, waitForPerson, requestApproval, assign, closeAssignment,
                        // Day refreshes its brain between calls, including a person's live model switch. Only
                        // carry the preflight key while that call still resolves to Auto.
                        day: dayRun ? { ...day, modelChoice: async () => {
                            choice = usePreflightKey(await resolveChoice());
                            return choice;
                        } } : null,
                        chatPolicy, approveChatTool: chatPolicy ? (tool, input) => require('../chat-apps/policy').approve(s, { taskId: id, owner: row.requester, tool, input, signal }) : null,
                        personText, agentId: ownAgent, notifyTask,
                        askPerson, control, resume, fork, spent: () => spent,
                        // Which attempt of this task runs now (plan 18, AW-06): each read and action is noted with it. A
                        // resume whose row never counted its resumes is an unknown attempt (null), not attempt 0.
                        attempt: attemptOf(row.resumes, { resuming: !!resume }),
                        waits, waitEvent: wakePayload, attachments,
                        // What this agent may spend this week (plan HO7): the spending tool is offered only
                        // when the person set a weekly allowance on the agent's page.
                        spend: spendAllowance,
                        // A routine's or a goal's run may wait (plan BA/HO): the class it asks AI's router for.
                        latency: await latencyClass(id),
                        // A product conversation turn (one-engine slice): the tools this run may call.
                        allowedTools: unifiedCode && !turnAllowed ? ['codes_task'] : turnAllowed,
                        // A specialist (plan §AD.25): Design's brief and tools on this loop.
                        specialist: chosenEngine && chosenEngine.kind === 'agent' && chosenEngine.specialist ? chosenEngine.specialist : null,
                        // Code mode (plan §AD.26): asked for on the engine, and Design's own way unless turned off (it carries
                        // Design's and Vision's tools, and a review chains them).
                        codeMode: !!(chosenEngine && chosenEngine.kind === 'agent' && (chosenEngine.code === true || (chosenEngine.specialist === 'design' && chosenEngine.code !== false))),
                    })));
                    // The run parked (plan A2): the wait is open, so the task is not finished. It stays open
                    // ('running' is the closest state there is today), its wall clock waits with it, and its
                    // budget clock stops because no model runs while it waits. The desk is closed with the run.
                    if (out && out.parked) {
                        const wait = waits ? await waits.get(out.parked.wait_id) : null;
                        const left = Math.max(0, ends - Date.now());
                        // The parked run hears nothing more: words steered at it now would land in a closed run and be
                        // lost while the caller is told they arrived. Without a control, steer says "not running" and
                        // what must reach the run waits for its resume (approvals.screenWake).
                        controls.delete(id);
                        if (dayRun) await day.segmentEnd(id);
                        // The desk goes with the run: while the task waits, nothing holds it.
                        await loop.close(out && out.state).catch(() => {});
                        // A wake that already came is held for the end of this run: the page is not told it still waits.
                        if (!held.has(id)) await emit(id, { kind: 'output', step: 'text', agent: agentId, text: 'Waiting: ' + (wait ? wait.line : 'for something') + '. Nothing runs until it arrives or the deadline passes.' });
                        if (wait) {
                            if (dayRun) {
                                const checkpoint = await checkpoints.last(id);
                                if (checkpoint?.state?.parked_wait_id !== wait.id) {
                                    throw Object.assign(new Error('The Actor could not save its waiting place.'), { code: 'actor.checkpoint.missing' });
                                }
                            } else if (checkpoints && checkpoints.enabled) {
                                // The step it paused on was not saved (plan 18, AW-06): the task says so now, and the
                                // attempt the wait wakes stops with the reason (pausedBefore: its wake names this wait)
                                // instead of going on from an earlier step as if nothing had happened since. A step
                                // that could not be read back is said as unchecked: the wake may find it saved.
                                const saved = await parkSaved(id, wait.id);
                                if (saved !== true) {
                                    log.warn && log.warn(saved === false ? '[Actor] the paused step was not saved:' : '[Actor] the paused step could not be checked:', id);
                                    await emit(id, { kind: 'output', step: 'text', agent: agentId, text: saved === false ? PARK_UNSAVED : PARK_UNCHECKED });
                                }
                            }
                            await waits.setRemaining(wait.id, left);
                            if (dayRun) await day.waitReady(id, wait.id).catch(() => log.warn('[Actor] an armed ask could not notify yet'));
                        }
                        // A goal's ask answered before the run finished parking found no parked run to wake
                        // (resumeAnswers needs remaining_ms): wake it now, past the checkpoint, not at the next tick.
                        if (wait && dayRun) await day.resumeAnswers(id);
                        return undefined;
                    }
                    if (unifiedCode) {
                        const steps = out && out.state && out.state.brain && out.state.brain.steps
                            || out && out.brain && out.brain.steps || [];
                        // A start Codes never confirmed is a step that is not ok, yet Codes may have the task: it stays open
                        // and linked (the ledger holds the link), never "did not run" with a retry that could start it twice.
                        const open = handoffs.unfinishedOf(out);
                        if (!open && !steps.some((step) => step.tool === 'codes_task' && step.ok === true)) {
                            // The Codes task ran and was cancelled on the machine: it did run, and it was stopped there,
                            // so the task ends cancelled with its link, never "did not run … retry".
                            const stoppedThere = handoffs.cancelledOf(out);
                            if (stoppedThere) {
                                controls.delete(id);
                                await loop.close(out && out.state).catch(() => {});
                                return await endCancelled(stoppedThere, { agent: agentId });
                            }
                            // The loop's codes_task stopped to ask its owner (the approval gate made a request in this
                            // turn): the turn waits for that yes, it did not fail (11-18: "did not run … Connect your
                            // machine" sat above the card asking to start it).
                            const asked = await s.db.maybe(`SELECT id FROM actor_approvals WHERE task_id = $1 AND state = 'pending' ORDER BY created_at DESC LIMIT 1`, [id]).catch(() => null);
                            if (asked) {
                                const said = 'It needs your yes before it starts: approve the coding task below, and it starts on your machine.';
                                await emit(id, { kind: 'output', step: 'text', agent: agentId, text: said });
                                controls.delete(id);
                                await loop.close(out && out.state).catch(() => {});
                                const result = { answer: said, sources: [], agent: agentId, model: null, class: cls,
                                    approval: { id: asked.id, url: `${String(config.baseUrl || '').replace(/\/$/, '')}/me/approvals/${asked.id}` },
                                    checked: { by: 'none', cross_family: false, reason: 'Nothing was run: its owner decides first.' } };
                                return await setState(id, 'succeeded', { result, finished_at: iso() });
                            }
                            const detail = 'OpenVibe.Codes did not run this task. Connect your machine on openvibe.link/machines, or retry after Codes is available.';
                            await emit(id, { kind: 'output', step: 'text', agent: agentId, text: detail, is_error: true });
                            controls.delete(id);
                            await loop.close(out && out.state).catch(() => {});
                            return await setState(id, 'failed', { error_code: 'actor.codes.not_run', error_detail: detail, finished_at: iso() });
                        }
                    }
                } catch (err) {
                    if (signal && signal.aborted) throw err;
                    // The person chose "Stop the task" on an interrupted action (stage V2-9): end it cancelled, not failed.
                    // A Codes hand-off an earlier step answered stays linked (the loop puts it on the error), as on a Stop.
                    // A restart can cut the run before its ledger holds the Codes answer: the row's own events still name the task,
                    // so the Stop is passed on to it from there (stopLink).
                    if (err && err.code === 'actor.task.cancelled') {
                        const link = await stopLink(row, err);
                        return await setState(id, 'cancelled', { finished_at: iso(), ...(link ? { result: { handoff: link } } : {}) });
                    }
                    // The route always finds a way (plan §AD.17; the owner, 11-17: "it can use different harnesses …
                    // smart"): OpenVibe's free AI is spent and no key of the person's answered (runtime/models.js tried
                    // them), so the same task goes to their own computer through Codes, on the sign-ins there.
                    if (canFallback(choice) && allowanceSpent(err)) {
                        controls.delete(id);
                        const taken = await ownComputerRoad(err, { cls, fromChat });
                        if (taken) return taken;
                    }
                    const detail = (err && err.message) || String(err);
                    const code = err && err.code === 'actor.model.unavailable' ? 'actor.model.unavailable'
                        // An explicit key/Link the person chose explains itself; never rewritten as another route's failure.
                        : err && (err.code === 'actor.model.no_own_key' || err.code === 'actor.model.not_allowed') ? err.code
                        : err && err.code === 'actor.budget.exceeded' ? 'actor.budget.exceeded'
                            : err && err.code === 'actor.checkpoint.invalid' ? 'actor.checkpoint.invalid'
                                : err && err.code === 'actor.acting.unresolved' ? 'actor.acting.unresolved'
                                    // An exact AI Exchange id AI refused (PLAN G-P9): the person sees AI's own error.
                                    : err && (err.code === 'ai.model_not_found' || err.code === 'ai.model_unavailable') ? err.code
                                        : 'actor.agent.failed';
                    return await setState(id, 'failed', { error_code: code, error_detail: detail.slice(0, 2000), finished_at: iso() });
                }
                try {
                    await setState(id, 'verifying', { agentForEvent: agentId });
                    const verify = async (current) => metered(() => withChoice(models, choice, () => checkClaims({
                        task: row.task, answer: current.text, evidence: current.evidence, models,
                        writerFamily: current.family || null, signal, now: () => now(),
                        trace: current.state && current.state.ctx && current.state.ctx.trace,
                    })));
                    // No claim check where there is nothing to check (11-21): a reply that only asks the person something,
                    // or a quick ask's short answer. It was another model call and a "Checked by …" Thought every turn.
                    const u = out.state && out.state.brain && out.state.brain.understanding;
                    const checkIt = turnShape.worthChecking({ understanding: u, task: row.task, attachments: (out.state && out.state.attachments) || [], text: out.text, evidence: out.evidence || [] });
                    let verdict = checkIt ? await verify(out) : { ok: true, skipped: true, cost_usd: 0 };
                    await meter(verdict.cost_usd);
                    const showCheck = (v) => emit(id, { kind: 'output', step: 'check', agent: agentId, text: `${v.ok ? 'Checked' : 'Check failed'}${v.by ? ` by ${v.by}${v.cross ? '' : ' (same family)'}` : ''}: ${v.reason || ''}`.slice(0, 2000), is_error: !v.ok });
                    if (!verdict.skipped) await showCheck(verdict);
                    // The last progress ledger for a task that will not deliver (stage V2-8 review): done no, no next,
                    // and the reason it stopped. A delivered task keeps the loop's final "done" ledger.
                    const finalPlan = async (stopped) => {
                        const brain = out && out.state && out.state.brain;
                        if (!brain || !brain.progressLedger || !out.plan) return;
                        const progress = brain.progressLedger.finish({ done: false, stopped });
                        brain.progress = progress;
                        await emit(id, { kind: 'output', step: 'plan', agent: agentId, text: loop.planText(out.plan, { ledger: brain.ledger, progress }, { evidence: true }) });
                    };
                    // A live claim with no evidence never reaches the person: the loop gets one turn to fetch it or
                    // drop it, then the check runs again (at most config.loop.checkReflections passes by another family).
                    const maxRounds = config.loop && config.loop.checkReflections != null ? config.loop.checkReflections : 2;
                    let rounds = 0;
                    let escalated = false;
                    while (!verdict.ok && !verdict.unavailable && verdict.unsupported && verdict.unsupported.length && rounds < maxRounds && budgetLeft() > 0 && out.text) {
                        rounds += 1;
                        // Escalate first (stage V2-8): one tier up for this step, never the identical call. If no rung is
                        // available, the normal revision pass runs as before.
                        let revised = null;
                        if (!escalated) {
                            escalated = true;
                            revised = await metered(() => loop.escalate(out, verdict.unsupported));
                        }
                        if (!revised || revised === out || !revised.text || revised.text === out.text) revised = await metered(() => loop.revise(out, verdict.unsupported));
                        if (!revised || revised === out || !revised.text || revised.text === out.text) break;
                        out = revised;
                        verdict = await verify(out);
                        await meter(verdict.cost_usd);
                        await showCheck(verdict);
                    }
                    // The answer the last check turned down (no pass left, no budget, nothing changed) says so on the
                    // receipt too (plan 249), not only the ones a step-up or a revision came after.
                    if (!verdict.ok && !verdict.unavailable && typeof loop.turnedDown === 'function') loop.turnedDown(out);
                    // Contested claims (stage V2-7b), "best" mode only: where the evidence disagrees, one judgement per
                    // claim (two at most) lays out the sides and picks the better-supported one; the page shows both.
                    let contested = [];
                    if (verdict.ok && row.mode === 'best' && Array.isArray(verdict.contested) && verdict.contested.length) {
                        const { adjudicate } = require('../runtime/adjudicate');
                        for (const c of verdict.contested.slice(0, 2)) {
                            if (budgetLeft() <= 0) break;
                            try {
                                const j = await metered(() => withChoice(models, choice, () => adjudicate({ claim: c, evidence: out.evidence, task: row.task, models, writerFamily: out.family || null, signal, now: () => now(), trace: out.state && out.state.ctx && out.state.ctx.trace })));
                                if (j) { await meter(j.cost_usd); if (!j.failed) contested.push({ claim: j.claim, sides: j.sides, pick: j.pick, reason: j.reason, by: j.by }); }
                            } catch (err) {
                                if (signal && signal.aborted) throw err;
                            }
                        }
                        if (contested.length) await emit(id, { kind: 'output', step: 'text', agent: agentId, text: `Sources disagree on ${contested.length} point${contested.length === 1 ? '' : 's'}; both sides are shown with the answer.` });
                    }
                    // A checker that could not run (no checker answered, a provider error) no longer throws the answer away
                    // (11-18: a paid demo answer was written and then withheld because the checker gave no verdict). It is
                    // delivered, marked as not checked, and the step says why.
                    if (verdict.unavailable) {
                        await emit(id, { kind: 'output', step: 'check', agent: agentId, text: `Not checked: ${verdict.reason}. The answer is shown as it was written.` });
                        verdict = { ...verdict, ok: true, unchecked: true };
                    }
                    if (verdict.ok) {
                        // Confidence and the challenge (stage V2-8): grade every claim, counter-search the high-stakes
                        // ones at likely/unverified. It spends against the same task budget, and the page shows it.
                        const brain = out.brain || {};
                        let review = null;
                        if (Array.isArray(verdict.claims) && verdict.claims.length) {
                            const outward = !!(out.state && out.state.brain && out.state.brain.understanding && out.state.brain.understanding.outward);
                            try {
                                review = await metered(() => withChoice(models, choice, () => confidence.review({
                                    claims: verdict.claims, evidence: out.evidence, task: row.task, mode: row.mode, models,
                                    outward, signal, trace: out.state && out.state.ctx && out.state.ctx.trace,
                                    budgetLeft, writerFamily: out.family || null, now: () => now(),
                                    search: async (query) => (registry
                                        ? registry.run('search_web', { query }, { config, log, signal, requester: row.requester, now, connectorSwitches: switches, runPolicy: policyForRun })
                                        : { text: 'no search is configured', isError: true }),
                                })));
                                await meter(review.cost_usd);
                                if (review.challenged) await emit(id, { kind: 'output', step: 'check', agent: agentId, text: `Challenged ${review.challenged} high-stakes claim${review.challenged === 1 ? '' : 's'} with a counter-evidence search; ${review.unsure} could not be confirmed.`.slice(0, 2000) });
                            } catch (err) {
                                if (signal && signal.aborted) throw err;
                                log.warn && log.warn('[Actor] confidence review failed (the checked answer is delivered):', (err && err.message) || err);
                            }
                        }
                        await learn.recordCheck({ store: s, kind: brain.kind || 'answer', tiers: brain.tiers || [], tools: brain.tools || [], ok: true, log, now: () => now() }).catch(() => {});
                        let answer = out.text;
                        if (row.via && /^agent:agt_/.test(row.via)) answer = await absorbClosingLines(answer, row, id, out);
                        const claims = review ? review.claims : (Array.isArray(verdict.claims) ? verdict.claims : []);
                        const confidenceCounts = claims.reduce((out2, c) => {
                            const k = c && c.confidence ? c.confidence : 'unverified';
                            out2[k] = (out2[k] || 0) + 1;
                            return out2;
                        }, { sure: 0, likely: 0, unverified: 0, unsure: 0 });
                        if (claims.some((c) => c && c.confidence === 'unsure')) answer += confidence.unsureLine(claims);
                        const artifacts = Array.isArray(out.artifacts) ? out.artifacts.slice(0, 20) : [];
                        const result = {
                            answer,
                            sources: out.sources || [],
                            agent: agentId,
                            model: out.model || null,
                            class: cls,
                            tier: out.tier || null,
                            checked: {
                                by: verdict.by, cross_family: !!verdict.cross, reason: verdict.reason,
                                claims: claims.length, grounded: claims.length - (verdict.unsupported ? verdict.unsupported.length : 0),
                                confidence: confidenceCounts,
                                claims_detail: claims.slice(0, 40).map((c) => ({
                                    claim: c.claim, kind: c.kind, confidence: c.confidence, high_stakes: !!c.high_stakes,
                                    evidence: c.evidence || [], ...(c.challenge ? { challenge: c.challenge } : {}),
                                })),
                            },
                            evidence: (review ? review.evidence : out.evidence) || [],
                            citations: out.citations || [],
                            artifacts,
                            plan: out.plan || null,
                            turns: out.turns || null,
                            brain,
                            ...(contested.length ? { contested } : {}),
                        };
                        // The files and charts travel with each tool result that made them (the loop's tool_result events),
                        // and the result carries them all; a live page shows them as they land.
                        if (verdict.unchecked) result.checked = false;
                        return await setState(id, 'succeeded', { result: withHandoff(result, out), finished_at: iso() });
                    }
                    if (verdict.unavailable) {
                        await finalPlan('the answer could not be checked');
                        return await setState(id, 'failed', { error_code: 'actor.check.unavailable', error_detail: `The answer could not be checked (${verdict.reason}), so it was not delivered.`, finished_at: iso() });
                    }
                    // The refused answer, kept on the task page folded away, never delivered as the answer.
                    await learn.recordCheck({ store: s, kind: (out.brain && out.brain.kind) || 'answer', tiers: (out.brain && out.brain.tiers) || [], tools: (out.brain && out.brain.tools) || [], ok: false, log, now: () => now() }).catch(() => {});
                    await finalPlan('its answer failed the check');
                    await emit(id, { kind: 'output', step: 'text', agent: agentId, text: String(out.text || '').slice(0, 8000), is_error: true });
                    // The run handed work to the person's machine that is still open (running, or not known): the model's
                    // answer is not delivered, but the Codes task is, as the open link it is, in Actor's own words (as on
                    // the router path). A failure here would drop the link and invite a retry that could start it twice.
                    const openLink = handoffs.unfinishedOf(out);
                    if (openLink) return await endOpen({ message: `The written answer failed its check, so it is not shown. The coding task it handed to your machine is still open: ${openLink.url}` }, openLink, { agent: agentId, cls });
                    const bad = (verdict.unsupported || []).slice(0, 5).map((c) => c.claim).join('; ');
                    return await setState(id, 'failed', {
                        error_code: 'actor.check.ungrounded',
                        error_detail: `The answer claimed ${(verdict.unsupported || []).length} live fact(s) with no evidence from its tools${bad ? ` (${bad})` : ''}, so it was not delivered.`.slice(0, 2000),
                        finished_at: iso(),
                    });
                } catch (err) {
                    // A Stop during the check or a revision throws a fresh error; a Codes hand-off the run already answered
                    // stays on it, so the stopped task keeps its link in the state it was last known in.
                    if (signal.aborted && err && typeof err === 'object' && !err.handoff) {
                        const open = handoffs.unfinishedOf(out);
                        if (open) err.handoff = { ...open, unstopped: true };
                    }
                    throw err;
                } finally {
                    controls.delete(id);
                    await loop.close(out && out.state).catch(() => {});
                }
            }

            // "Runs on: my computer" (plan L55 C3): a coding task goes to the codes agent, OpenVibe.Codes on the person's
            // own paired machine, unless the task already names its agent.
            const pinnedAgent = row.agent || (runsOn === 'computer' && cls === 'code' ? 'codes' : null);
            let noneLeft = null;   // the router's answer when nothing else could take the task after a failure
            // Each attempt that ended without delivering (plan 249): why it ended, named on its own placement in the
            // explanation. Only the reason: nothing of the attempt is passed to the next agent.
            const endings = [];
            const endAttempt = async (placement, end) => {
                endings.push(end);
                placement.reasons = [...(placement.reasons || []), `this attempt ended: ${end.label}`];
                await store.updateTask(s, id, { explanation });
            };
            for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
                const placement = route({ cls, mode: row.mode, agent: pinnedAgent, budgetUsd: Math.max(0, budgetLeft()), config, tried, now: now(), floor: row.mode === 'private' ? null : floor });
                explanation.push(placement);
                await store.updateTask(s, id, { explanation });
                if (!placement.selected) {
                    if (attempt > 1) { noneLeft = placement; break; }
                    const why = pinnedAgent === 'codes' && !row.agent
                        ? { code: 'actor.no_agent', detail: 'Your coding tasks run on your own machine (Runs on: my computer) through OpenVibe.Codes, and it is not connected here. Add your machine on https://openvibe.link/machines, or switch Runs on back to OpenVibe at https://openvibe.actor/chat/model.' }
                        : whyNone(placement, { cls, mode: row.mode, budgetUsd: budgetLeft() });
                    return await setState(id, 'failed', { error_code: why.code, error_detail: why.detail, finished_at: iso() });
                }
                const agentId = placement.selected;
                const agent = catalog.byId(agentId);
                // The approval gate (levels.js + agents/approvals.js): a coding task on the person's machine asks at ask
                // and for the always-ask floor; auto-edits lets the edit through, full access skips the gate, and
                // approve-for-me asks a reviewer of another family first.
                // A coding task the person approved with an earlier run's note (agents/approvals.js): exactly the note they
                // approved, frozen in the request, goes with it; nothing is read again from the stopped run. That yes is not
                // asked again (askBeforeCodesTask, yesForThisWork), so the note it approved is the note that goes.
                const carry = agentId === 'codes' && config.handoffNotes === true && row.agent === 'codes' ? handoffNotes.frozen(store.parseJson(row.handoff_note)) : null;
                if (agentId === 'codes') {
                    const paused = await askBeforeCodesTask(agentId, cls, carry);
                    if (paused) return paused;
                }
                // The approvals still waiting behind an approved coding task (read above): Codes is told them, and when they
                // could not be read it does not start (the catch below says why).
                const waiting = agentId === 'codes' ? behind : { note: '', total: 0 };
                const unread = agentId === 'codes' ? behindUnread : null;
                // The frozen note is never fitted again (it is what the person approved): one that does not fit whole beside
                // the task and the approvals note is not sent, and the step says so (agents/codes.js promptOf).
                const sendCarry = carry && waiting.note && carry.text.length > codesNoteRoom(row.task, waiting.note) ? { text: '', receipt: handoffNotes.withhold(carry.receipt) } : carry;
                const lastEnd = endings.length ? endings[endings.length - 1] : null;
                const endWords = lastEnd ? ` The last attempt ended with ${lastEnd.reason === 'error' ? 'an error' : `a ${lastEnd.label}`}.` : '';
                await emit(id, { kind: 'output', step: attempt > 1 ? 'handoff' : 'plan', agent: agentId, text: `${agent.name} takes it${placement.reasons && placement.reasons[0] ? `: ${placement.reasons[0]}` : ''}.${endWords}${unread ? '' : `${sendCarry ? ` ${handoffNotes.summary(sendCarry.receipt)}` : ''}${openApprovals.wordsOf(waiting.total)}`}` });
                let out;
                let noteReceipt = null;
                try {
                    if (unread) throw unread;
                    // From chat the runtime is never offered the person's own robots or computers (no requester for its tools).
                    const runAgent = (note) => adapters.run[agentId]({ task: row.task, ...(waiting.note ? { handoffNote: waiting.note } : {}), ...(note ? { runNote: note } : {}), requester: fromChat ? null : row.requester, taskId: id, cls, mode: row.mode, signal, meter, budgetLeft, waitForPerson, requestApproval, assign, closeAssignment, emit: (e) => emit(id, { kind: 'output', agent: agentId, ...e }),
                        // The harness the person chose (Codes validates it; absent, Codes' router picks).
                        ...(agentId === 'codes' && chosenEngine && chosenEngine.harness ? { agent: chosenEngine.harness } : {}),
                        ...(agentId === 'codes' && sentRepo ? { repo: sentRepo } : {}) });
                    if (sendCarry) ({ got: out, receipt: noteReceipt } = await codesWithNote(sendCarry, placement, runAgent));
                    else out = await runAgent(null);
                } catch (err) {
                    if (signal.aborted) throw err;
                    // Codes may have the task (its start was never confirmed): keep it open and linked, never try another agent.
                    const open = agentId === 'codes' ? handoffs.openOf(err) : null;
                    if (open) return await endOpen(err, open, { agent: agentId, cls, note: sendCarry && err && err.noteReceipt ? err.noteReceipt : null });
                    // Cancelled on the machine: stopped work is never handed to another agent to start again.
                    const stoppedThere = agentId === 'codes' ? handoffs.cancelledOf(err) : null;
                    if (stoppedThere) return await endCancelled(stoppedThere, { agent: agentId, note: sendCarry && err && err.noteReceipt ? err.noteReceipt : null });
                    const why = (err && err.message) || String(err);
                    const end = attemptEnd.ofError(err);
                    await emit(id, { kind: 'output', step: 'text', agent: agentId, text: `${agent.name} stopped${end.reason === 'error' ? '' : ` (${end.label})`}: ${why}`.slice(0, 2000), is_error: true });
                    if (err && err.code === 'actor.budget.exceeded') {
                        return await setState(id, 'failed', { error_code: 'actor.budget.exceeded', error_detail: `The task used its whole $${budget.toFixed(3)} budget before an agent finished.`, finished_at: iso() });
                    }
                    await endAttempt(placement, end);
                    tried.set(agentId, why);
                    raise(agent);
                    continue;
                }
                await setState(id, 'verifying', { agentForEvent: agentId });
                // Work still on the person's machine (Actor's time ran out, or Codes' state is not known): its answer is
                // a follow link, not work to check, and a failed check must never hand the same task to another agent.
                const unfinished = agentId === 'codes' ? handoffs.unfinishedOf(out) : null;
                // Work on the person's own machine with no allowance left to pay a checker (tasks/create.js ownMachine):
                // delivered as written, and it says so, rather than failing on a cent the person was never asked for.
                let verdict = unfinished ? { ok: false, unavailable: true, reason: 'the work is not finished on your machine yet, so there is nothing to check', cost_usd: 0 }
                    : agentId === 'codes' && budgetLeft() <= 1e-9
                    ? { ok: false, unavailable: true, reason: 'nothing was left of today\'s free allowance for a second opinion, and the work ran on your machine', cost_usd: 0 }
                    : await check({ task: row.task, answer: out.text, sources: out.sources || [], evidence: out.evidence || [], agentId, mode: row.mode, checkers: adapters.checkers, signal, now: () => now(),
                        // Model-agnostic (11-21): OpenVibe.AI's Decisions API and check tier when this server has it.
                        ...(decisionsHere() ? { decide: models.decide, routed: models, wroteWith: out.model || null } : {}) });
                await meter(verdict.cost_usd);
                if (!verdict.unavailable) await emit(id, { kind: 'output', step: 'check', agent: agentId, text: `${verdict.ok ? 'Checked' : 'Check failed'}${verdict.by ? ` by ${verdict.by}${verdict.cross ? '' : ' (same family)'}` : ''}: ${verdict.reason || ''}`.slice(0, 2000), is_error: !verdict.ok });
                if (verdict.unavailable) {
                    await emit(id, { kind: 'output', step: 'check', agent: agentId, text: `Not checked: ${verdict.reason}. The answer is shown as it was written.` });
                    verdict = { ...verdict, ok: true, unchecked: true };
                }
                if (verdict.ok) {
                    let answer = out.text;
                    if (row.via && /^agent:agt_/.test(row.via)) answer = await absorbClosingLines(answer, row, id, out);
                    const result = { answer, sources: out.sources || [], agent: agentId, model: out.model || catalog.modelOf(agent, config) || null, offer: out.offer || null, class: cls, artifacts: Array.isArray(out.artifacts) ? out.artifacts : [], checked: { by: verdict.by, cross_family: !!verdict.cross, reason: verdict.reason } };
                    if (verdict.unchecked) result.checked = false;
                    if (noteReceipt) result.handoff_note = noteReceipt;
                    return await setState(id, 'succeeded', { result: unfinished ? withHandoff(result, out) : result, finished_at: iso() });
                }
                if (verdict.unavailable) {
                    return await setState(id, 'failed', { error_code: 'actor.check.unavailable', error_detail: `The answer could not be checked (${verdict.reason}), so it was not delivered.`, finished_at: iso() });
                }
                // The refused answer, right after its failed check: the task page shows it folded away, never as the answer.
                await emit(id, { kind: 'output', step: 'text', agent: agentId, text: out.text.slice(0, 8000), is_error: true });
                await endAttempt(placement, attemptEnd.ofAnswer(out));
                tried.set(agentId, `its answer failed the check: ${verdict.reason}`);
                raise(agent);
                await setState(id, 'running');
            }
            const last = [...tried.entries()].pop();
            // What happened, in the person's words (2026-11-19, the owner's screenshot: "No agent gave an answer that
            // passed its check" over a task whose one agent never answered: OpenVibe.Codes could not clone its repository).
            // An agent that stopped is named with its reason, and so is why no other agent took the task.
            const checkFailed = !!last && /^its answer failed the check/.test(String(last[1]));
            const overBudget = !!noneLeft && (noneLeft.candidates || []).some((c) => /over \$/.test(c.excluded_because || ''));
            const lastName = last ? ((catalog.byId(last[0]) || {}).name || last[0]) : '';
            const lastStop = endings.length ? endings[endings.length - 1] : null;
            const stopTag = lastStop && lastStop.reason !== 'error' ? ` (${lastStop.label})` : '';
            const detail = !last || checkFailed
                ? `No agent finished this task with an answer that passed its check${last ? ` (last: ${last[0]}, ${last[1]})` : ''}.`
                : `${lastName} stopped before it answered${stopTag}: ${String(last[1]).replace(/\s+/g, ' ').trim()}${overBudget ? ` No other agent could take it within this task's $${budget.toFixed(2)} budget.` : ''}`;
            return await setState(id, 'failed', { error_code: 'actor.agents.exhausted', error_detail: detail.slice(0, 2000), finished_at: iso() });
        } catch (err) {
            if (signal.aborted) {
                if (signal.reason === 'shutdown') return undefined;    // stop() records it as interrupted
                // The Stop reached a Codes task: the row keeps its link, in the state Codes left it (cancelled only when confirmed).
                const link = await stopLink(row, err);
                // The hand-off note's receipt (settled as the adapter stopped) stays with the link, so a repeat Stop that
                // later hears how the Codes task ended moves it on (repeatStop).
                const kept = link && err && typeof err === 'object' && err.noteReceipt ? { handoff_note: err.noteReceipt } : {};
                if (signal.reason === 'cancelled') return await setState(id, 'cancelled', { finished_at: iso(), ...(link ? { result: { handoff: link, ...kept } } : {}) });
                const seconds = Math.round(timeoutMs / 1000);
                // Said as stopped only where nothing can still be running: no Codes task, or one Codes confirmed ended.
                if (link && handoffs.isOpen(link)) {
                    const answer = `The task ran longer than ${seconds} seconds. Actor asked your machine to stop it, but OpenVibe.Codes has not confirmed that it stopped, so it may still be running: ${link.url}`;
                    await emit(id, { kind: 'output', step: 'text', agent: 'codes', text: answer, is_error: true });
                    return await setState(id, 'succeeded', { result: { answer, sources: [link.url], agent: 'codes', model: 'openvibe-codes', checked: false, unfinished: true, handoff: link, ...kept }, finished_at: iso() });
                }
                const endNote = link ? ` Its OpenVibe.Codes task ${link.state === 'cancelled' ? 'was cancelled on your machine' : `had ended (${link.state})`}: ${link.url}` : '';
                return await setState(id, 'failed', { error_code: 'actor.task.timeout', error_detail: `The task ran longer than ${seconds} seconds and was stopped.${endNote}`.slice(0, 2000), finished_at: iso() });
            }
            log.error('[Actor] task failed unexpectedly:', id, err && err.message);
            return await setState(id, 'failed', { error_code: 'actor.internal', error_detail: 'Something went wrong on Actor\'s side. Nothing more will be charged for this task.', finished_at: iso() });
        } finally {
            clearTimeout(timer);
            turnReceipts.delete(id);
            // A call after the state was written (a late check), or a turn that ended without one: written here.
            if (receiptCalls.length && receiptCalls.written !== callCount(receiptCalls)) await store.updateTask(s, id, { receipt: receiptOf(receiptCalls) }, { attempt: runAttempt }).catch((err) => log.warn('[Actor] receipt not written:', (err && err.message) || err));
        }
    }

    /** The end of a task's run in this process: resolved when it is over (at once for a task that is not running here). */
    const settled = (id) => finished.get(id) || Promise.resolve();

    /** The public base of OpenVibe.Codes: only a page of it is kept as a link (the start's answer names the task there). */
    const codesPages = () => String((config.services && config.services.codesPublicUrl) || 'https://openvibe.codes').replace(/\/+$/, '');

    /**
     * The Codes task a row's own events say Codes took, as an open link (state not known): for a Stop that reaches a
     * run whose ledger holds no answer from Codes (a restart cut it between the start and its recorded result).
     */
    async function recoverLink(row) {
        const link = handoffs.startedIn(await store.eventsAfter(s, row.id, 0).catch(() => []));
        return link && link.url.startsWith(`${codesPages()}/`) ? link : null;
    }

    /**
     * The Stop passed on to that Codes task, once: → the link in the state Codes answered (never 'cancelled' unless Codes
     * said so; not known when it did not answer or Codes is off here), with `stop`.
     */
    async function passStop(row, link) {
        const stop = adapters.stop && adapters.stop.codes;
        const said = stop && link.task_id ? await stop({ requester: row.requester, taskId: link.task_id }).catch(() => null) : null;
        const state = said && typeof said.state === 'string' ? said.state : link.state;
        return handoffs.stoppedOf({ handoff: { state, task_id: link.task_id, url: link.url } });
    }

    /**
     * The link a stopped row keeps, with the Stop passed on where nothing has done it: the adapter that was following the
     * Codes task passed it on itself (its error's link), a link the loop kept from an earlier step (`unstopped`) or one
     * found in the row's events (no link on the error) has not had it yet. → the link, or null when no Codes task.
     */
    async function stopLink(row, err) {
        const own = err && typeof err === 'object' && err.handoff && typeof err.handoff === 'object' ? err.handoff : null;
        if (own && !own.unstopped) return handoffs.stoppedOf(err);
        const link = own ? handoffs.stoppedOf(err) : await recoverLink(row);
        if (!link) return null;
        if (!String(row.requester || '').startsWith('user:')) return handoffs.stoppedOf({ handoff: link });
        return await passStop(row, link);
    }

    /**
     * A repeat Stop on a task that ended with a Stop Codes never confirmed (Codes answers a task it has only reserved as
     * still queued, and the original submission can still launch): asked again, only for the person the task is
     * (`by`), and only for a link a Stop was already passed on to. The row keeps what Codes now answers.
     */
    async function repeatStop(row, by) {
        const result = store.parseJson(row.result);
        const link = result && result.handoff;
        const stopped = row.state === 'cancelled' || (row.state === 'succeeded' && result && result.unfinished === true);
        // A hand-off Actor stopped following at its own time limit (the machine still on it, no Stop passed on yet) is
        // the same: the person's first Stop reaches it, and what Codes answers (stopped, or ended meanwhile) is kept.
        const unstopped = row.state === 'succeeded' && result && result.unfinished === true && link && link.stop !== true
            && Boolean(adapters.stop && adapters.stop.codes);
        if (!stopped || !link || (link.stop !== true && !unstopped) || !link.task_id || !handoffs.isOpen(link)) return row;
        if (!by || by !== row.requester || !String(row.requester).startsWith('user:')) return row;
        const now2 = await passStop(row, link);
        // Asked, and Codes answered nothing new: a link a Stop was not yet passed on to now says it was asked.
        if (now2 && now2.state === link.state && unstopped) {
            await emit(row.id, { kind: 'output', step: 'text', agent: 'codes', text: `Asked your machine to stop. OpenVibe.Codes has not confirmed it stopped yet: ${now2.url}`, is_error: true });
            await store.updateTask(s, row.id, { result: { ...result, handoff: now2 } });
            return store.getTask(s, row.id);
        }
        if (!now2 || now2.state === link.state) return row;
        return lateEnd(row, result, now2);
    }

    /**
     * What Codes said later about a hand-off it was not seen to end (a repeat Stop, or the owner reading the task):
     * said on the task, its note's receipt and route reason moved on (laterNote), and the link kept in that state. Work
     * Codes says it finished is no longer "not finished": an unfinished result loses `unfinished` and answers that the
     * machine finished it. Any other end keeps it not finished, in words that say how it ended (tasks/handoff.js words).
     */
    async function lateEnd(row, result, now2) {
        const done = now2.state === 'succeeded';
        const text = now2.state === 'cancelled' ? `Stopped on your machine: ${now2.url}`
            : done ? `Your machine finished it. What it did is on OpenVibe.Codes: ${now2.url}` : `OpenVibe.Codes now says: ${now2.state}. ${now2.url}`;
        await emit(row.id, { kind: 'output', step: 'text', agent: 'codes', text, ...(now2.state === 'cancelled' || done ? {} : { is_error: true }) });
        const later = laterNote(row, result, now2.state);
        const next = { ...later.result, handoff: now2, ...(result.unfinished === true ? { answer: text } : {}) };
        if (done) delete next.unfinished;
        await store.updateTask(s, row.id, { result: next, ...(later.explanation ? { explanation: later.explanation } : {}) });
        return store.getTask(s, row.id);
    }

    // When each hand-off was last read for its owner (refreshHandoff): one read of Codes per task in this window, however
    // often the page or the API is read.
    const looked = new Map();
    const LOOK_EVERY_MS = 15_000;
    /**
     * The owner reads a task whose Codes hand-off Actor stopped following while it was still open (its own time limit
     * came, or a Stop Codes has not confirmed): where that Codes task stands is read again, read only, and an end it has
     * reached meanwhile is kept (lateEnd), so a refresh shows it, not "running". Only for the person the task is (`by`),
     * only a link that is still open, and at most once a window per task. → the row as it is now.
     */
    async function refreshHandoff(row, by) {
        const look = adapters.look && adapters.look.codes;
        if (!look || !row || !by || by !== row.requester || !String(row.requester || '').startsWith('user:')) return row;
        const result = store.parseJson(row.result);
        const link = result && result.handoff;
        const following = (row.state === 'succeeded' && result && result.unfinished === true) || (row.state === 'cancelled' && link && link.stop === true);
        if (!following || !link || !link.task_id || !handoffs.isOpen(link)) return row;
        const at = now();
        if (looked.has(row.id) && at - looked.get(row.id) < LOOK_EVERY_MS) return row;
        if (looked.size > 5000) looked.clear();
        looked.set(row.id, at);
        const said = await look({ requester: row.requester, taskId: link.task_id }).catch(() => null);
        if (!said || !['succeeded', 'failed', 'cancelled', 'expired'].includes(said.state)) return row;
        // Read again under the answer: a Stop or another read may have moved it on meanwhile.
        const fresh = await store.getTask(s, row.id);
        const freshResult = fresh ? store.parseJson(fresh.result) : null;
        const freshLink = freshResult && freshResult.handoff;
        if (!freshLink || freshLink.task_id !== link.task_id || !handoffs.isOpen(freshLink) || fresh.state !== row.state) return fresh || row;
        return lateEnd(fresh, freshResult, { ...freshLink, state: said.state });
    }

    /**
     * A Codes state heard after the task ended (a repeat Stop): the hand-off note's receipt the result keeps (on the road,
     * on an approved coding task, or beside a stopped link) and its route reason move with it, open to ended and never
     * back (runtime/handoff.js settle). Only a note Codes is known to hold: a start whose delivery was not known stays so,
     * since the task Codes answers may be one an earlier start made. → { result, explanation | null }
     */
    function laterNote(row, result, state) {
        const move = (r) => (r && r.state === 'delivered' ? handoffNotes.settle(r, { delivery: 'delivered', state }) : r);
        const out = { ...result };
        let moved = null;
        if (out.handoff_note && move(out.handoff_note) !== out.handoff_note) out.handoff_note = moved = move(out.handoff_note);
        if (out.route && out.route.handoff_note && move(out.route.handoff_note) !== out.route.handoff_note) {
            moved = move(out.route.handoff_note);
            out.route = { ...out.route, handoff_note: moved };
        }
        if (!moved) return { result: out, explanation: null };
        const said = `hand-off note: ${handoffNotes.reason(moved)}`;
        const explanation = (store.parseJson(row.explanation) || []).map((p) => (p && Array.isArray(p.reasons) && p.reasons.some((r) => String(r).startsWith('hand-off note: '))
            ? { ...p, reasons: p.reasons.map((r) => (String(r).startsWith('hand-off note: ') ? said : r)) } : p));
        return { result: out, explanation };
    }

    /** The task ends cancelled; a Codes task its events name gets the Stop, and the row keeps its link. */
    async function endStopped(id) {
        const row = await store.getTask(s, id);
        const link = row ? await stopLink(row, null) : null;
        return setState(id, 'cancelled', { finished_at: iso(), ...(link ? { result: { handoff: link } } : {}) });
    }

    /** Cancel: a queued task ends at once; a running one is aborted and ends cancelled when its call returns. */
    async function cancel(id, by) {
        const row = await store.getTask(s, id);
        // A task waiting for its one question is still running here (its run is in `running`); cancel must abort it.
        if (row && !(store.OPEN.includes(row.state) || row.state === 'needs_you')) return await repeatStop(row, by);
        if (!row) return row;
        await store.updateTask(s, id, { cancel_at: iso(), cancel_by: by || null });
        const i = waiting.indexOf(id);
        if (i >= 0) {
            waiting.splice(i, 1);
            return endStopped(id);
        }
        const ac = running.get(id);
        if (ac) {
            ac.abort('cancelled');
            // A day run can be parking when the Stop (or a Pause) comes: its loop has already returned and nothing reads
            // the abort again. Once that run is over here, a task it left open on its wait ends stopped, exactly as one
            // found parked does below, never "running" until the wait's deadline.
            if (day) settled(id).then(() => stopParked(id)).catch((err) => log.warn && log.warn('[Actor] a parked task could not be stopped:', id, (err && err.message) || err));
        } else if (day && await day.run(id)) return endStopped(id);
        return store.getTask(s, id);
    }
    async function stopParked(id) {
        const again = running.get(id);
        if (again) { again.abort('cancelled'); return; }    // woken again meanwhile: that run ends cancelled itself
        const row = await store.getTask(s, id);
        if (row && (store.OPEN.includes(row.state) || row.state === 'needs_you') && await day.run(id)) await endStopped(id);
    }

    /**
     * A day Ask written but never armed (remaining_ms unset): the process stopped between the guard and the engine's
     * park. After the parking checkpoint, the wait is armed and the person told, exactly as the park would have; the
     * parked call runs only when they approve. Before it, true: the task resumes from its last checkpoint, where the
     * step goes back through the guard and parks on the same Ask (an action behind the guard never ran unapproved).
     */
    async function reopenUnarmedAsk(row) {
        if (!day || !checkpoints || !checkpoints.enabled || !await day.run(row.id)) return false;
        const q = await day.unarmedAsk(row.id);
        if (!q) return false;
        let last = null;
        try { last = await checkpoints.last(row.id); } catch { last = null; }
        if (last?.state?.parked_wait_id !== q.wait_id) return true;
        await day.segmentEnd(row.id);
        const dayRun = await day.run(row.id);
        const left = Math.max(1, Math.min(Number(row.timeout_ms) || config.taskTimeoutMs, Number(dayRun.reserved_ms) - Number(dayRun.active_ms)));
        await waits.setRemaining(q.wait_id, left);
        await day.waitReady(row.id, q.wait_id).catch(() => log.warn && log.warn('[Actor] an armed ask could not notify yet'));
        return false;
    }

    /**
     * Boot (stage V2-9): what a stopped process left open. A queued task that never ran is started again; a task that
     * was running resumes from its newest checkpoint; a task with no checkpoint (or past the resume cap) is failed as
     * before, with its webhooks told. Without ACTOR_CHECKPOINT_KEY this is the old failInterrupted, except that a fork
     * and any task that had started say why in their own words (plan AW-06).
     *
     * Returns { resumed, failed, requeued } for the boot log.
     */
    async function resumeInterrupted() {
        const all = await store.openTasks(s);
        const max = maxResumes();
        const resumed = [];
        const failed = [];
        const rows = [];
        for (const row of all) {
            if (!(await codesStarted(row))) { rows.push(row); continue; }
            // Queued: an earlier boot queued the follow and Actor stopped before it ran. It was not interrupted again
            // (nothing ran), so it neither counts as a resume nor meets the cap: Codes still has the task.
            const resumes = Number(row.resumes) || 0;
            const waited = row.state === 'queued';
            if (!waited && resumes >= max) { failed.push({ id: row.id, detail: recoveryDetail('capped', { resumes, max }) }); continue; }
            await store.updateTask(s, row.id, { state: 'queued', resumes: waited ? resumes : resumes + 1, finished_at: null });
            await emit(row.id, { kind: 'state', state: 'queued' });
            await emit(row.id, { kind: 'output', step: 'text', agent: 'codes', text: 'Actor restarted. Your machine went on with the coding task, and Actor follows the same task again.' });
            refollows.add(row.id);
            resumed.push(row.id);
            submit(row.id);
        }
        if (!checkpoints || !checkpoints.enabled) {
            // A run that had handed work to the person's machine keeps its Codes link (the restart is not a Stop).
            const linked = await keepHandedOff([...failed.map((f) => f.id), ...rows.map((row) => row.id)]);
            // A fork keeps its own words (plan AW-06), and any task that had started says it saved no step: either may
            // have acted, so its retry asks for a check. A task only ever queued keeps the old words: nothing of it ran.
            // A coding task followed again above is not among the rows, so it is neither linked nor failed here; one past
            // the cap is linked like any other run that had handed work to the machine (a restart is not a Stop).
            const lost = [];
            for (const f of failed) {
                if (linked.includes(f.id)) continue;
                lost.push(...await failInterrupted({ ids: [f.id], detail: f.detail }));
            }
            for (const row of rows.filter((r) => !linked.includes(r.id) && (r.fork_of_step != null || forkStarted(r)))) {
                lost.push(...await failInterrupted({ ids: [row.id], detail: recoveryDetail(await checkpointGap(row)) }));
            }
            lost.push(...await failInterrupted({ ids: rows.filter((r) => !linked.includes(r.id)).map((r) => r.id) }));
            for (const id of lost) await interrupted(id);
            kickReports();
            return { resumed, failed: lost, requeued: [], linked };
        }
        const requeued = [];
        for (const row of rows) {
            // A task that is waiting (plan A2) is not interrupted: it waits for its event or its deadline. A day Ask
            // whose wait was written but not armed when the process stopped is recovered first, on either side of the
            // parking checkpoint, so it is never left hidden until its deadline.
            if (waits && await waits.hasOpenWait(row.id) && !await reopenUnarmedAsk(row)) continue;
            const start = await loadStart(row, { boot: true });
            // A fork that was only ever queued starts from its parent's step as it would have: that is its first
            // start, not a resume, so it is not counted against the resume cap.
            if (!start || start.kind === 'fork') {
                if (row.state === 'queued' && !Number(row.resumes)) {
                    requeued.push(row.id);
                    submit(row.id);
                } else {
                    failed.push({ id: row.id, detail: recoveryDetail(await checkpointGap(row)) });
                }
                continue;
            }
            const resumes = Number(row.resumes) || 0;
            if (resumes >= max) {
                // An action the saved step had started is checked against the task's event log, as a resume below the
                // cap checks it (loop.js resolveActing): one that finished or was refused before it ran is settled; one
                // that ended in an error or a timeout, or has no result, is named as unsure, and never re-run (plan AW-06).
                // A log that cannot be read settles nothing.
                const state = start.checkpoint && start.checkpoint.state;
                // Each intent with where the log stood when it was written: an older result of the same id is not its.
                const calls = state && Array.isArray(state.acting) ? state.acting.filter((a) => a && typeof a === 'object' && a.call_id != null) : [];
                const outcomes = await store.actionOutcomes(s, row.id, calls).catch(() => new Map());
                failed.push({ id: row.id, detail: recoveryDetail('capped', { state, outcomes, resumes, max }) });
                continue;
            }
            await store.updateTask(s, row.id, { state: 'queued', resumes: resumes + 1, finished_at: null });
            await emit(row.id, { kind: 'state', state: 'queued' });
            resumed.push(row.id);
            submit(row.id);
        }
        // A run that had handed work to the person's machine keeps its Codes link; the rest fail with their reason.
        const linked = await keepHandedOff(failed.map((f) => f.id));
        const lost = [];
        for (const f of failed) {
            if (linked.includes(f.id)) continue;
            lost.push(...await failInterrupted({ ids: [f.id], detail: f.detail }));
        }
        for (const id of lost) await interrupted(id);
        kickReports();
        return { resumed, failed: lost, requeued, linked };
    }

    /**
     * A run the restart cut that had handed work to the person's machine: Actor's restart is not a Stop, so the Codes
     * task goes on there. Failing the row "interrupted, ask again" would drop the link and invite a new Actor task (a new
     * key), so a second Codes task on the same work. The row ends not finished with the link instead, its state not known
     * (Actor no longer follows it). → the ids it ended so.
     */
    async function keepHandedOff(ids) {
        const kept = [];
        for (const id of ids) {
            const link = await recoverLink({ id });
            if (!link) continue;
            const answer = `Actor restarted while your machine was working on this, and no longer follows it. Follow it on OpenVibe.Codes: ${link.url}`;
            await emit(id, { kind: 'output', step: 'text', agent: 'codes', text: answer });
            await setState(id, 'succeeded', { result: { answer, sources: [link.url], agent: 'codes', model: 'openvibe-codes', checked: false, unfinished: true, handoff: link }, finished_at: iso() });
            kept.push(id);
        }
        return kept;
    }

    /**
     * An approved coding task that Codes confirmed (its codes.task.start result is in the task's events) is not lost when
     * Actor restarts: the person's machine goes on. The boot follows it again with the same task key (the Actor task
     * id), and Codes answers with the task it already has, so nothing starts twice. A task that never reached Codes is
     * failed as before: a restart never sends work the machine did not already have.
     * Only the engine's own Codes run counts (events by 'codes'; queued is a follow an earlier boot queued): the loop's
     * codes_task is not followed again, so its row ends with its Codes link instead (keepHandedOff).
     */
    async function codesStarted(row) {
        if (row.agent !== 'codes' || !['queued', 'running', 'verifying'].includes(row.state)) return false;
        if (waits && await waits.hasOpenWait(row.id)) return false;
        const seen = await s.db.maybe(`SELECT 1 AS ok FROM task_events WHERE task_id = $1 AND body->>'kind' = 'output'
            AND body->>'step' = 'tool_result' AND body->>'tool' = 'codes.task.start' AND body->>'agent' = 'codes' LIMIT 1`, [row.id]);
        return Boolean(seen);
    }

    /**
     * A task failed at boot ends like any other: its webhooks hear it and, when the work fabric started it, its
     * Ticket gets the failed report. Without that report the task stays active on the Ticket and holds it open.
     */
    async function interrupted(id) {
        await enqueueFailed(id);
        if (!fabric) return;
        const row = await store.getTask(s, id).catch(() => null);
        if (row) await fabric(row).catch((err) => log.warn && log.warn('[Actor] fabric task report:', id, (err && err.message) || err));
    }

    async function enqueueFailed(id) {
        if (!webhooks) return;
        try { await webhooks.enqueue(id, 'failed'); } catch (err) { log.warn && log.warn('[Actor] webhook enqueue failed:', id, (err && err.message) || err); }
    }

    /**
     * Shutdown: running tasks are aborted and left open (their rows stay running/verifying, so the next boot can resume
     * from the last checkpoint); queued tasks wait for that boot too. Without a checkpoint key they are failed at the
     * next boot by resumeInterrupted, as before.
     */
    async function stop() {
        stopped = true;
        for (const ac of running.values()) ac.abort('shutdown');
        waiting.length = 0;
    }

    /**
     * A wait ended and the task goes back to the queue (plan A2). The run starts again from its checkpoint; the
     * notice (and the event, as untrusted data) reaches the model through the loop. The task's budget, its
     * allow-list and its permissions are exactly what they were: a wait never widens anything. The payload names the
     * wait that ended (`wait_id`), held or not, so the woken attempt can tell its pause was saved (pausedBefore).
     */
    async function resumeWithEvent(taskId, payload) {
        // The wait may end while the run that wrote it is still parking here (an event, "Wake now" or a deadline that
        // comes before the step it parks on is saved). Counting the newer attempt now would fence that run's last
        // checkpoint (plan 18, AW-06) and the woken run would start before the wait, or find no step at all. So the
        // attempt is counted once that run has ended; the caller is not held (the run may be what woke it).
        // So while that run is live here the wake is held (release), and comes back here once the run has let go of
        // the task; the page is not told it still waits for it meanwhile.
        if (running.has(taskId)) {
            held.set(taskId, payload || {});
            return store.getTask(s, taskId);
        }
        const row = await store.getTask(s, taskId);
        if (!row || !store.OPEN.includes(row.state)) return null;
        // Not while the attempt it counts is writing its end (plan 18, AW-06): that end goes out whole, as if this
        // wake came just after it. Else the end event and the notice went out, the row stayed open for a second run,
        // and the task ended twice.
        if (!(await store.requeue(s, taskId))) return null;
        wakes.set(taskId, payload || {});
        await emit(taskId, { kind: 'state', state: 'queued' });
        submit(taskId);
        return row;
    }

    /** The same, with only a notice (a cancelled wait, a deadline that passed). */
    const resumeWithNotice = (taskId, notice, waitId = null) => resumeWithEvent(taskId, { event: null, notice, ...(waitId ? { wait_id: String(waitId) } : {}) });

    /** A wait that timed out with on_timeout 'fail' ends the task. */
    async function failTask(taskId, code, detail) {
        const row = await store.getTask(s, taskId);
        if (!row || !store.OPEN.includes(row.state)) return null;
        return setState(taskId, 'failed', { error_code: code, error_detail: String(detail || '').slice(0, 2000), finished_at: iso() });
    }

    /** The person is told that a wait timed out. */
    async function notifyWaitTimeout(wait) {
        const row = await store.getTask(s, wait.task_id);
        if (!row) return null;
        return tellPerson(row, 'needs_you', { what: 'the wait for "' + wait.line + '" timed out', url: config.baseUrl + '/tasks/' + wait.task_id });
    }

    /** The waits module is created after the engine (it resumes tasks), so it is set here. */
    function setWaits(module) { waits = module; return module; }

    const status = () => ({ running: running.size, waiting: waiting.length });

    return { submit, cancel, settled, stop, status, refreshHandoff, answer, assume, editSteps, steer, resumeInterrupted, resumeWithEvent, resumeWithNotice, failTask, notifyWaitTimeout, setWaits, setTriggers, setMailReplies, setFabric, setDay, setSharing, setState, flushReports, startReportJobs, MAX_ATTEMPTS };
}

module.exports = { createEngine, MAX_ATTEMPTS, receiptOf, RECEIPT_CALLS };
