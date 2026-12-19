'use strict';

// A read-only, deliberately lossy ATIF projection. Do not reuse the visual replay's captions:
// they may contain page names, positions or the person's words. Do not load event bodies or stills.
const { version } = require('../../package.json');
const tools = ['computer_browser', 'computer_input', 'computer_screen', 'computer_desk'];
const actions = new Map([
    ['click', 'Click'], ['double_click', 'Double click'], ['right_click', 'Secondary click'],
    ['move', 'Pointer move'], ['scroll', 'Scroll'], ['key', 'Key input'], ['press', 'Key input'],
    ['type', 'Text input'], ['fill', 'Text input'], ['open', 'Open page'], ['read', 'Read page'],
    ['back', 'Go back'], ['start', 'Start desk'], ['stop', 'Stop desk'],
]);

async function actionTrajectory(s, taskId) {
    const rows = await s.db.many(`
        SELECT body->>'step' AS step, CASE WHEN body->>'tool' = ANY($2::text[]) THEN body->>'tool' END AS tool,
               CASE WHEN ui_detail#>>'{args,action}' = ANY($3::text[]) THEN ui_detail#>>'{args,action}' END AS action
          FROM task_events WHERE task_id = $1 AND body->>'kind' = 'output'
           AND (body->>'step' = 'person' OR (body->>'step' = 'tool_call' AND body->>'tool' = ANY($2::text[])))
         ORDER BY seq DESC LIMIT 200`, [taskId, tools, [...actions.keys()]]);
    if (!rows.length) return null; // ATIF requires at least one real step.
    return {
        schema_version: 'ATIF-v1.7', agent: { name: 'OpenVibe.Actor', version },
        notes: 'Action categories only, for up to the last 200 recorded computer steps. Not execution receipts or an executable procedure.',
        steps: rows.reverse().map((r, i) => ({
            step_id: i + 1, source: r.step === 'person' ? 'user' : 'agent',
            message: r.tool === 'computer_screen' && r.step !== 'person' ? 'Screen observation' : (actions.get(r.action) || 'Computer action'),
        })),
    };
}
module.exports = { actionTrajectory };
