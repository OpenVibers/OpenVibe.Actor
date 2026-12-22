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
// words ("Searched the web for B") and whether it answered, and the parent's one delegate result carries that list, so
// the conversation shows what each sub-agent read, also after a reload or on another device (the event is stored).
// actor.task-event@2 has no field for nested steps, so the list rides in the result's text, in a fixed form that
// readReport() reads back: "Its steps:" then one line a step, "✓ " answered, "✗ " failed, "· " no answer recorded.
const { titleFor, toolWords, oneLine } = require('../agent-ui/mapper');

const MAX_STEPS_SHOWN = 12;
const MARK = { ok: '\u2713', bad: '\u2717', none: '\u00b7' };
const STEP_LINE = /^([\u2713\u2717\u00b7]) (.+)$/;
const MORE_LINE = /^\+ (\d+) more steps?$/;

/**
 * Records a sub-agent's own steps from the events it would emit. Only the tool name and its already stripped event
 * arguments are read, through clean() (the loop's redactText); a tool's output never is. A result finds its call by
 * call_id, else the oldest open call of the same tool (a refused call's result carries no id).
 */
function stepRecorder({ clean = (t) => t, max = MAX_STEPS_SHOWN } = {}) {
    const calls = [];
    return {
        emit: async (e) => {
            if (!e || typeof e !== 'object') return;
            if (e.step === 'tool_call') {
                const name = String(e.tool || '');
                const args = e.args !== undefined ? e.args : e.input;
                const said = titleFor(name, args);
                calls.push({ id: e.call_id || null, tool: name, title: oneLine(clean((said && said.title) || toolWords(name, args)), 160), ok: null });
                return;
            }
            if (e.step !== 'tool_result') return;
            const open = calls.filter((c) => c.ok === null);
            const hit = (e.call_id && open.find((c) => c.id === e.call_id)) || open.find((c) => c.tool === String(e.tool || ''));
            if (hit) hit.ok = !e.is_error;
        },
        steps: () => ({ list: calls.slice(0, max).map((c) => ({ title: c.title, ok: c.ok })), more: Math.max(0, calls.length - max) }),
    };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The delegate step's result text: how much it did, each step in words, then its answer. */
function reportText({ steps = { list: [], more: 0 }, evidence = [], answer = '' } = {}) {
    const list = steps.list || [];
    const total = list.length + (steps.more || 0);
    const head = `Sub-agent: ${plural(total, 'step')}, ${plural(evidence.length, 'finding')}.`;
    const lines = list.map((s) => `${s.ok === true ? MARK.ok : s.ok === false ? MARK.bad : MARK.none} ${oneLine(s.title, 160)}`);
    if (steps.more) lines.push(`+ ${plural(steps.more, 'more step')}`);
    const did = lines.length ? `\nIts steps:\n${lines.join('\n')}` : '';
    return `${head}${did}\n\n${String(answer || '').slice(0, 3000)}`.trim();
}

/** reportText read back: { steps: [{ title, ok }], more, rest } with rest the text without the list; null for any other text. */
function readReport(text) {
    const all = String(text == null ? '' : text).split('\n');
    const at = all.indexOf('Its steps:');
    if (!/^Sub-agent: /.test(all[0] || '') || at !== 1) return null;
    const steps = [];
    let more = 0;
    let end = at + 1;
    for (; end < all.length; end++) {
        const m = STEP_LINE.exec(all[end]);
        const n = MORE_LINE.exec(all[end]);
        if (m) steps.push({ title: m[2], ok: m[1] === MARK.ok ? true : m[1] === MARK.bad ? false : null });
        else if (n) more = Number(n[1]);
        else break;
    }
    return { steps, more, rest: [all[0], ...all.slice(end)].join('\n').replace(/\n{3,}/g, '\n\n').trim() };
}

module.exports = { childContext, narrowTools, assertWithinParent, SCOPE_RANK, stepRecorder, reportText, readReport, MAX_STEPS_SHOWN };
