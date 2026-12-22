'use strict';

/**
 * ATIF export for one Actor task (backlog item 90, learning and reuse), in the ATIF-v1.0 core shape the
 * reviewers validate against: required agent.version, a message on every step, tool-call arguments as an
 * object, and observation results carrying source_call_id. The task's stored actor.task-event@1 journal
 * (task_events, seq-ordered) is the source; no model/system fields the format does not define.
 *
 * Mapping rules, honestly bounded by what the journal holds:
 *   - the task text is the opening user step; 'person' steps (teach recorder), the engine's 'answer' steps
 *     (a human answer to an ask) and the loop's `You: …` steer echoes are user steps, never agent output;
 *   - 'text' steps are agent messages, drafts included; the checker's 'check' and 'challenge' lines are system
 *     steps. Exactly one accepted final answer — the exact stored task.result.answer, citations included —
 *     closes the trajectory: the journal's copies of it after the last piece of work fold into that closing
 *     step, so a checker verdict or a status line never ends it; earlier matching drafts, drafts a failed check
 *     rejected and human answers stay where they were; the final is appended when the journal never emitted it;
 *   - 'tool_call' steps carry one call: tool_call_id is the recorded call_id when the emitter kept one, else a
 *     synthesized seq id; an id the journal repeats (a restart re-journals a call) is exported unique (`id#2`),
 *     the newest call taking its result; arguments are the recorded args object when present (redacted at emit
 *     time), else the stored summarized input wrapped as {_input} (or parsed when it is JSON);
 *   - a 'tool_result' joins the observation of the call it answers (matched by call_id, including interleaved
 *     parallel calls, refused, interrupted, retried and resumed turns) with the stored safe observation
 *     (full_output, '[redacted]' for a secret result), falling back to the shown text only on legacy events;
 *     a result with no recorded call, or no call waiting for it, is unidentifiable — left out entirely, never
 *     guessed onto a call and never dressed up as agent speech;
 *   - control steps without text are not trajectory steps; timestamps ride from each event's `at`.
 */

const stripCit = (s) => String(s).replace(/\s*\[E\d{1,3}(?:\s*,\s*E\d{1,3})*\]/g, '').trim();
// The journal clips what it shows (clip() ends a cut text with '…'); a clipped copy of the final is still the final.
const unclip = (s) => stripCit(s).replace(/…$/, '');
function sameAsFinal(message, finalText) {
    const a = stripCit(message);
    const b = stripCit(finalText);
    if (a === b) return true;
    const cut = unclip(message);
    return cut.length >= 200 && cut.length < b.length && b.startsWith(cut);
}

// Engine steps that are not the agent's speech: the checker's verdict and a counter-evidence challenge.
const SYSTEM_STEPS = new Set(['check', 'challenge']);

function argsObject(e) {
    if (e.args && typeof e.args === 'object' && !Array.isArray(e.args)) return e.args;
    if (typeof e.input === 'string') {
        try { const p = JSON.parse(e.input); if (p && typeof p === 'object' && !Array.isArray(p)) return p; } catch { /* summarized text */ }
        return { _input: e.input };
    }
    if (e.input && typeof e.input === 'object') return e.input;
    return {};
}

/** A result's content: the stored safe observation (full_output, '[redacted]' for a secret) when the emitter kept one, else the shown text. */
function resultContent(e) {
    if (typeof e.full_output === 'string') return e.full_output;
    return String(e.text == null ? '' : e.text);
}

function buildTrajectory(task, events, { agentVersion } = {}) {
    const steps = [];
    const push = (step) => { const stored = { step_id: steps.length + 1, ...step }; steps.push(stored); return stored; };
    // call_id -> { step, exportId } for calls still waiting for their result. A restart can journal the same call id
    // again: the newest call takes the id (its result follows it), an earlier unanswered call stays without one, and
    // every exported tool_call_id is unique.
    const pending = new Map();
    const exported = new Set();
    const uniqueId = (id) => {
        if (!exported.has(id)) { exported.add(id); return id; }
        let n = 2;
        while (exported.has(`${id}#${n}`)) n += 1;
        exported.add(`${id}#${n}`);
        return `${id}#${n}`;
    };

    push({ timestamp: task.created_at, source: 'user', message: task.task });

    for (const e of events || []) {
        if (!e) continue;
        const at = e.at ? { timestamp: e.at } : {};
        if (e.step === 'tool_result') {
            const key = e.call_id != null && e.call_id !== '' ? String(e.call_id) : null;
            const target = key ? pending.get(key) : null;
            if (target) {
                (target.step.observation = target.step.observation || { results: [] }).results.push({ source_call_id: target.exportId, content: resultContent(e) });
                pending.delete(key);
            }
            // No recorded call (legacy journal, hosted web search) or no call waiting for it: unidentifiable. Left
            // out entirely — never guessed onto a call and never presented as something the agent said.
        } else if (e.step === 'tool_call') {
            const key = e.call_id != null && e.call_id !== '' ? String(e.call_id) : null;
            const exportId = uniqueId(key || `seq_${e.seq}`);
            const stored = push({
                ...at,
                source: 'agent',
                message: typeof e.input === 'string' && e.input ? e.input : `Calling ${e.tool || 'a tool'}`,
                tool_calls: [{ tool_call_id: exportId, function_name: String(e.tool || 'tool'), arguments: argsObject(e) }],
            });
            if (key) pending.set(key, { step: stored, exportId });
        } else if (e.step === 'person' || e.step === 'answer') {
            // The teach recorder's person steps and the engine's human answers to an ask: the person's words.
            if (e.text) push({ ...at, source: 'user', message: String(e.text), kind: e.step });
        } else if (typeof e.text === 'string' && e.text) {
            if (e.text.startsWith('You: ')) push({ ...at, source: 'user', message: e.text.slice(5), kind: 'steer' });
            else if (SYSTEM_STEPS.has(e.step)) push({ ...at, source: 'system', message: e.text, kind: e.step });
            else push({ ...at, source: 'agent', message: e.text, kind: e.step });
        }
    }

    const finalText = task.result && typeof task.result.answer === 'string' ? task.result.answer : '';
    if (finalText.trim()) {
        // Exactly one accepted final closes the trajectory, the exact stored answer (citations included). The
        // journal's own copies of it after the last piece of work (its emission, a repeat, a clipped copy) fold into
        // that closing step; checker verdicts and status lines after it never end the trajectory. Everything before
        // the last piece of work stays as it was — human answers and rejected drafts included, even when a draft's
        // words match the final — and a draft a failed check rejected is work, so it is never folded.
        const isCopy = (s) => s.source === 'agent' && !s.tool_calls && sameAsFinal(s.message, finalText);
        let lastWork = 0;
        for (let i = 1; i < steps.length; i++) {
            const s = steps[i];
            if (isCopy(s)) continue;
            if (s.source === 'system' && !/^Check failed/.test(s.message)) continue;
            if (s.source === 'agent' && !s.tool_calls && s.kind !== 'text') continue;
            lastWork = i;
        }
        for (let i = steps.length - 1; i > lastWork; i--) {
            const next = steps[i + 1];
            const rejected = next && next.source === 'system' && /^Check failed/.test(next.message);
            if (isCopy(steps[i]) && !rejected) steps.splice(i, 1);
        }
        push({ ...(task.finished_at ? { timestamp: task.finished_at } : {}), source: 'agent', message: finalText });
    }
    for (const s of steps) delete s.kind;
    steps.forEach((s, i) => { s.step_id = i + 1; });
    const finalMetrics = { total_steps: steps.length };
    if (task.cost_usd != null) finalMetrics.total_cost_usd = Number(task.cost_usd);

    return {
        // ATIF-v1.0 core shape only: trajectory_id is a v1.7 field and v1.0 validators reject it.
        schema_version: 'ATIF-v1.0',
        session_id: task.id,
        agent: { name: task.agent || 'openvibe-actor', version: String(agentVersion || '1.0.0') },
        steps,
        final_metrics: finalMetrics,
        notes: 'Exported from Actor task_events (actor.task-event@1). Tool-call arguments are the recorded (emit-time redacted) args when the journal kept them, else the summarized input stored at emit time; results are the stored safe observation (secret results redacted) and attach by call id, unidentifiable ones are left out rather than guessed; drafts and human answers are preserved and the exact accepted final answer closes the trajectory once.',
    };
}

module.exports = { buildTrajectory };
