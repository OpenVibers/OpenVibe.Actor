'use strict';

/**
 * Sub-agent authority (groundwork for V2-7, enforced now). A sub-goal that is a task of its own can run as a child
 * loop with a slice of the budget. The DeepSeek research (Attenu head-to-head, 09-2026) found LangGraph and CrewAI
 * handoffs can WIDEN a child's authority; ours cannot, structurally:
 *
 *   - the child's tools are an intersection of the parent's tool definitions (never a union);
 *   - its scope is the stricter of the parent's and its own (private-ok < person < public);
 *   - its budget is at most the parent's remaining budget;
 *   - private mode can never become non-private.
 *
 * childContext(parent, { task, tools, budgetUsd, mode }) and assertWithinParent(parent, child) make the rule explicit;
 * the test suite checks every combination.
 */

const SCOPE_RANK = { 'private-ok': 0, person: 1, public: 2 };
const WORST = (a, b) => (SCOPE_RANK[a] <= SCOPE_RANK[b] ? a : b);

/** The parent's definitions the child may see: all of them, or only the names it asks for (still an intersection). */
function narrowTools(parentTools = [], wanted = null) {
    const parentNames = new Set(parentTools.map((d) => d && d.function && d.function.name).filter(Boolean));
    if (!wanted) return parentTools.slice();
    const allow = new Set(wanted);
    return parentTools.filter((d) => d && d.function && parentNames.has(d.function.name) && allow.has(d.function.name));
}

function childContext(parent = {}, { task, tools = null, budgetUsd = null, mode = null } = {}) {
    const privateParent = parent.mode === 'private' || parent.scope === 'private-ok';
    const childMode = privateParent ? 'private' : (mode || parent.mode || null);
    const childScope = privateParent || mode === 'private' ? 'private-ok' : (parent.scope || 'public');
    const scope = WORST(parent.scope || 'public', childScope);
    return {
        ...parent,
        task: task == null ? parent.task : String(task),
        mode: childMode,
        scope,
        tools: narrowTools(parent.tools || [], tools),
        budgetUsd: Math.min(Number.isFinite(parent.budgetUsd) ? parent.budgetUsd : Infinity, Number.isFinite(budgetUsd) ? budgetUsd : Infinity),
        depth: (parent.depth || 0) + 1,
    };
}

/** Throws when a child would have more authority than its parent (the test's rule, callable at runtime). */
function assertWithinParent(parent = {}, child = {}) {
    const parentNames = new Set((parent.tools || []).map((d) => d && d.function && d.function.name).filter(Boolean));
    const wider = (child.tools || []).map((d) => d && d.function && d.function.name).filter((n) => n && !parentNames.has(n));
    if (wider.length) throw new Error(`sub-agent tool(s) not held by the parent: ${wider.join(', ')}`);
    if ((SCOPE_RANK[child.scope] || 0) > (SCOPE_RANK[parent.scope] || 0)) throw new Error(`sub-agent scope ${child.scope} is wider than ${parent.scope}`);
    if (parent.mode === 'private' && child.mode !== 'private') throw new Error('a private task cannot hand off to a non-private sub-agent');
    if (Number.isFinite(child.budgetUsd) && Number.isFinite(parent.budgetUsd) && child.budgetUsd > parent.budgetUsd) throw new Error('sub-agent budget is larger than the parent\'s');
    if ((child.depth || 0) > (parent.depth || 0) + 1) throw new Error('sub-agent depth grew by more than one');
    return true;
}

// ── What a sub-agent did, in words (plan 126: visible nested results) ──
// A child's steps used to vanish: the page showed one "Sub-agent: 2 steps" line. Now its emit records each tool call in
// words ("Searched the web for B") and how it ended, and the parent's one delegate result carries that list, so the
// conversation shows what each sub-agent did, also after a reload or on another device (the event is stored).
// The list is structured (`sub_steps` on the result event), never written into the result's text: the text is the same
// one line as before ("Sub-agent: 2 steps, 1 finding. <answer>"), and nothing ever reads steps back out of prose, so a
// report's own words (or an older report) can never pass for steps. store.appendEvent keeps `sub_steps` in the event's
// private detail, beside a call's arguments: the owner's own page shows it, a shared reader, the API stream and a
// webhook never get it.
const { titleFor, toolWords, oneLine, target } = require('../agent-ui/mapper');

const MAX_STEPS_SHOWN = 12;
const TITLE_MAX = 160;
const FULL_MAX = 1000;

const scalar = (x) => x == null || typeof x !== 'object';
const flat = (x) => {
    if (x == null) return '';
    if (typeof x !== 'object') return String(x);
    if (Array.isArray(x) && x.every(scalar)) return x.filter((y) => y != null && y !== '').join(', ');
    try { return JSON.stringify(x); } catch { return ''; }
};

/**
 * Every target a call named, as one line: its main one first (the page, the query, the path), then each other field it
 * was given as "name: value" (all the pages of a read_pages, a place, a symbol, an expression), so the row that opens
 * says exactly what the step was asked, never only the first of it.
 */
function targetsOf(inner) {
    let v = inner;
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return v; } }
    if (v == null) return '';
    if (typeof v !== 'object' || Array.isArray(v)) return flat(v);
    const main = flat(target(v));
    const parts = main ? [main] : [];
    let named = false;   // the field the main target came from is not said twice
    for (const [k, x] of Object.entries(v)) {
        const said = flat(x);
        if (!said) continue;
        if (!named && said === main) { named = true; continue; }
        parts.push(`${k}: ${said}`);
    }
    return parts.join('; ');
}

/** A step's words: its short title (what the row shows) and its full description (what the row opens to), bounded. */
function describe(name, args, clean) {
    const said = titleFor(name, args);
    const title = oneLine(clean((said && said.title) || toolWords(name, args)), TITLE_MAX);
    const inner = name === 'run_tool' && args && typeof args === 'object' ? args.input : args;
    let what = '';
    try { what = oneLine(clean(targetsOf(inner)), FULL_MAX + 1); } catch { what = ''; }
    if (what.length > FULL_MAX) what = `${what.slice(0, FULL_MAX - 1)}\u2026`;   // bounded, and says it was cut
    return { title, full: what && !title.includes(what) ? `${title} \u2014 in full: ${what}` : title };
}

/**
 * Records a sub-agent's own steps from the events it would emit. Only the tool name and its already stripped event
 * arguments are read, through clean() (the loop's redactText); a tool's output never is. A result that names its call
 * (call_id) settles that call or nothing: a second result for a call already settled (an old callback) never marks
 * another step. A result with no id, or one naming a call the recorder never saw, settles the oldest open call of the
 * same tool that has no id of its own. A step whose result never came stays ok: null (not known), never a success.
 */
function stepRecorder({ clean = (t) => t, max = MAX_STEPS_SHOWN } = {}) {
    const calls = [];
    return {
        emit: async (e) => {
            if (!e || typeof e !== 'object') return;
            if (e.step === 'tool_call') {
                const name = String(e.tool || '');
                const args = e.args !== undefined ? e.args : e.input;
                calls.push({ id: e.call_id ? String(e.call_id) : null, tool: name, ...describe(name, args, clean), ok: null });
                return;
            }
            if (e.step !== 'tool_result') return;
            const tool = String(e.tool || '');
            const id = e.call_id ? String(e.call_id) : null;
            const named = id ? calls.find((c) => c.id === id) : null;
            const hit = named ? (named.ok === null ? named : null)
                : calls.find((c) => c.ok === null && c.tool === tool && !(id && c.id));
            if (hit) hit.ok = !e.is_error;
        },
        steps: () => ({ list: calls.slice(0, max).map((c) => ({ title: c.title, full: c.full, ok: c.ok })), more: Math.max(0, calls.length - max) }),
        // While it still works (plan 126, live): its newest steps, and how many came before them.
        recent: (n = 4) => ({ list: calls.slice(-n).map((c) => ({ title: c.title, full: c.full, ok: c.ok })), before: Math.max(0, calls.length - n) }),
    };
}

/**
 * The sub-agents working right now, per task (plan 126, live): the loop opens one just before its delegate row goes up,
 * attaches the child's step recorder once the child starts, and closes it once the delegate's result is written, however
 * it ends. Kept in memory only, in the process that runs the task: the owner's open run card reads it to show the
 * child's steps as they happen, and draws a delegate row with no result as at work only while it is here (a row left by
 * a process that died is not). What a child did is stored once, on its delegate result (sub_steps), also when it was
 * stopped half way.
 */
function liveBoard() {
    const tasks = new Map();   // task id → Map(call id → { goal, rec })
    return {
        open(taskId, callId, goal, rec) {
            if (!taskId || !callId) return;
            if (!tasks.has(taskId)) tasks.set(taskId, new Map());
            tasks.get(taskId).set(String(callId), { goal: String(goal || ''), rec: rec || null });
        },
        /** The child's step recorder, on the entry its delegate call opened (none: nothing is shown). */
        attach(taskId, callId, rec) {
            const m = tasks.get(taskId);
            const x = m && callId ? m.get(String(callId)) : null;
            if (x) x.rec = rec || null;
        },
        close(taskId, callId) {
            const m = tasks.get(taskId);
            if (!m) return;
            m.delete(String(callId));
            if (!m.size) tasks.delete(taskId);
        },
        /** → [{ call_id, goal, steps: { list, before } }] in the order they started; [] when none works. */
        list(taskId, n = 4) {
            const m = tasks.get(taskId);
            return m ? [...m.entries()].map(([id, x]) => ({ call_id: id, goal: x.goal, steps: x.rec ? x.rec.recent(n) : { list: [], before: 0 } })) : [];
        },
    };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The delegate step's result text: how much it did, then its answer, in one line (the steps ride beside it, never in it). */
function reportText({ steps = { list: [], more: 0 }, evidence = [], answer = '' } = {}) {
    const total = (steps.list || []).length + (steps.more || 0);
    return `Sub-agent: ${plural(total, 'step')}, ${plural(evidence.length, 'finding')}. ${String(answer || '')}`.trim();
}

/**
 * A stored `sub_steps` read back for a page: { list: [{ title, full, ok }], more }, each field checked (ok is true,
 * false or null: not known), or null when there is none. Only this structured field is ever read, never text.
 */
function subSteps(value) {
    if (!value || typeof value !== 'object' || !Array.isArray(value.list)) return null;
    const list = value.list.slice(0, MAX_STEPS_SHOWN).filter((st) => st && typeof st === 'object' && typeof st.title === 'string' && st.title.trim())
        .map((st) => {
            const title = oneLine(st.title, TITLE_MAX);
            const full = typeof st.full === 'string' && st.full.trim() ? String(st.full).slice(0, TITLE_MAX + FULL_MAX + 20) : title;
            return { title, full, ok: st.ok === true ? true : st.ok === false ? false : null };
        });
    const more = Number.isInteger(value.more) && value.more > 0 ? value.more : 0;
    return list.length || more ? { list, more } : null;
}

/** A sub-step's state in words, for the row that opens and for a screen reader: never a success it did not report. */
function stepStatus(ok) {
    return ok === true ? 'Done.' : ok === false ? 'Failed.' : 'No result was recorded for this step.';
}

module.exports = { childContext, narrowTools, assertWithinParent, SCOPE_RANK, stepRecorder, liveBoard, reportText, subSteps, stepStatus, MAX_STEPS_SHOWN };
