'use strict';

/**
 * ATIF (Agent Trajectory Interchange Format) export for one Actor task (backlog item 90, learning and reuse):
 * the task's stored actor.task-event@1 journal (task_events, seq-ordered) maps onto an ATIF-v1.0 trajectory
 * so Compare and training handoffs can consume a run without learning Actor's event shapes.
 *
 * Mapping, honestly bounded by what the journal holds:
 *   - the task text is the opening user step; 'person' steps (teach recorder) are user steps too;
 *   - 'text' steps are agent messages; 'tool_call' steps carry one tool call whose arguments are the
 *     summarized input stored at emit time (adapters summarize/truncate before emit — the export does not
 *     invent the fuller args);
 *   - a 'tool_result' joins the observation of the preceding unmatched tool-call step, else stands alone as a
 *     system observation step;
 *   - control steps without text (progress, end markers) are not trajectory steps;
 *   - timestamps ride from each event's `at` when the journal stored one; costs come from the task row.
 */

const textOf = (v) => (typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v));

function buildTrajectory(task, events) {
    const steps = [];
    const push = (step) => { steps.push({ step_id: steps.length + 1, ...step }); };

    push({ timestamp: task.created_at, source: 'user', message: task.task });

    for (const e of events || []) {
        const at = e && e.at ? { timestamp: e.at } : {};
        if (e.step === 'tool_result') {
            const result = { content: String(e.text || '') };
            if (e.is_error) result.error = true;
            const last = steps[steps.length - 1];
            if (last.tool_calls && !last.observation) last.observation = { results: [result] };
            else push({ ...at, source: 'system', observation: { results: [result] } });
        } else if (e.step === 'tool_call') {
            push({
                ...at,
                source: 'agent',
                tool_calls: [{
                    tool_call_id: `seq_${e.seq}`,
                    function_name: String(e.tool || 'tool'),
                    arguments: textOf(e.input != null ? e.input : (e.args != null ? e.args : '')),
                }],
            });
        } else if (e.step === 'person') {
            if (e.text) push({ ...at, source: 'user', message: String(e.text) });
        } else if (typeof e.text === 'string' && e.text) {
            push({ ...at, source: 'agent', message: e.text });
        }
    }

    const agent = { name: task.agent || 'openvibe-actor' };
    if (task.model) agent.model = task.model;
    const finalMetrics = { total_steps: steps.length };
    if (task.cost_usd != null) finalMetrics.total_cost_usd = Number(task.cost_usd);

    return {
        schema_version: 'ATIF-v1.0',
        trajectory_id: task.id,
        session_id: task.id,
        agent,
        steps,
        final_metrics: finalMetrics,
        notes: 'Exported from Actor task_events (actor.task-event@1). Tool-call arguments are the summarized inputs stored at emit time; control events without text are not trajectory steps.',
    };
}

module.exports = { buildTrajectory };
