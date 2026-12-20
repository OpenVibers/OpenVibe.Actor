'use strict';

/**
 * ATIF export for one Actor task (backlog item 90, learning and reuse), in the ATIF-v1.0 core shape the
 * reviewers validate against: required agent.version, a message on every step, tool-call arguments as an
 * object, and observation results carrying source_call_id. The task's stored actor.task-event@1 journal
 * (task_events, seq-ordered) is the source; no model/system fields the format does not define.
 *
 * Mapping rules, honestly bounded by what the journal holds:
 *   - the task text is the opening user step; 'person' steps (teach recorder) and the loop's `You: …` steer
 *     echoes are user steps, never agent output;
 *   - 'text' steps are agent messages, except a superseded draft: after the last tool step, only the
 *     accepted final answer (task.result.answer) closes the trajectory — earlier trailing drafts drop, and
 *     the final answer is appended when the journal never emitted it as its own step;
 *   - 'tool_call' steps carry one call: tool_call_id is the recorded call_id when the emitter kept one
 *     (the runtime loop and adapters now do), else a synthesized seq id; arguments are the recorded args
 *     object when present, else the stored summarized input wrapped as {_input} (or parsed when it is JSON);
 *   - a 'tool_result' joins the observation of the step whose call it answers (matched by call_id, including
 *     out-of-order parallel calls); a result with no recorded call is left unmatched — kept visible as a
 *     plain agent message, never guessed onto a call;
 *   - control steps without text are not trajectory steps; timestamps ride from each event's `at`.
 */

const stripCit = (s) => String(s).replace(/\s*\[E\d{1,3}(?:\s*,\s*E\d{1,3})*\]/g, '').trim();

function argsObject(e) {
    if (e.args && typeof e.args === 'object' && !Array.isArray(e.args)) return e.args;
    if (typeof e.input === 'string') {
        try { const p = JSON.parse(e.input); if (p && typeof p === 'object' && !Array.isArray(p)) return p; } catch { /* summarized text */ }
        return { _input: e.input };
    }
    if (e.input && typeof e.input === 'object') return e.input;
    return {};
}

function buildTrajectory(task, events, { agentVersion } = {}) {
    const steps = [];
    const push = (step) => { const stored = { step_id: steps.length + 1, ...step }; steps.push(stored); return stored; };
    const byCall = new Map();

    push({ timestamp: task.created_at, source: 'user', message: task.task });

    for (const e of events || []) {
        const at = e && e.at ? { timestamp: e.at } : {};
        if (e.step === 'tool_result') {
            const content = String(e.text || '');
            const target = e.call_id ? byCall.get(String(e.call_id)) : null;
            if (target) {
                (target.observation = target.observation || { results: [] }).results.push({ source_call_id: String(e.call_id), content });
                byCall.delete(String(e.call_id));
            } else {
                push({ ...at, source: 'agent', message: content, _unmatched: true });
            }
        } else if (e.step === 'tool_call') {
            const id = e.call_id ? String(e.call_id) : `seq_${e.seq}`;
            const step = {
                ...at,
                source: 'agent',
                message: typeof e.input === 'string' && e.input ? e.input : `Calling ${e.tool || 'a tool'}`,
                tool_calls: [{ tool_call_id: id, function_name: String(e.tool || 'tool'), arguments: argsObject(e) }],
            };
            const stored = push(step);
            if (!byCall.has(id)) byCall.set(id, stored);
        } else if (e.step === 'person') {
            if (e.text) push({ ...at, source: 'user', message: String(e.text) });
        } else if (typeof e.text === 'string' && e.text) {
            if (e.text.startsWith('You: ')) push({ ...at, source: 'user', message: e.text.slice(5) });
            else push({ ...at, source: 'agent', message: e.text });
        }
    }

    const finalText = task.result && task.result.answer ? String(task.result.answer).trim() : '';
    if (finalText) {
        let lastTool = -1;
        steps.forEach((s, i) => { if (s.tool_calls) lastTool = i; });
        for (let i = steps.length - 1; i > lastTool; i--) {
            const s = steps[i];
            if (s.source === 'agent' && !s.tool_calls && !s._unmatched && stripCit(s.message) !== stripCit(finalText)) steps.splice(i, 1);
        }
        if (!steps.some((s) => s.source === 'agent' && stripCit(s.message) === stripCit(finalText))) {
            push({ source: 'agent', message: finalText });
        }
        steps.forEach((s, i) => { s.step_id = i + 1; });
    }

    for (const s of steps) delete s._unmatched;
    const finalMetrics = { total_steps: steps.length };
    if (task.cost_usd != null) finalMetrics.total_cost_usd = Number(task.cost_usd);

    return {
        schema_version: 'ATIF-v1.0',
        trajectory_id: task.id,
        session_id: task.id,
        agent: { name: task.agent || 'openvibe-actor', version: String(agentVersion || '1.0.0') },
        steps,
        final_metrics: finalMetrics,
        notes: 'Exported from Actor task_events (actor.task-event@1). Tool-call arguments are the recorded args when the journal kept them, else the summarized input stored at emit time; results without a recorded call are unmatched agent messages; superseded drafts are omitted in favour of the accepted final answer.',
    };
}

module.exports = { buildTrajectory };
