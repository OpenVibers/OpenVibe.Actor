'use strict';

/**
 * The approvals of a task that still wait for the person, for the engine that takes the task next (plan 249,
 * "Preserve task evidence when switching models"). When a task moves to another engine part-way (today: OpenVibe's
 * free AI is used up and the person's own computer takes it through Codes, engine.js ownComputerRoad), the earlier
 * run may have asked the person before an action: that action has not run, and only the person decides it. The next
 * engine is told which approvals are open, so it never asks again or does the same action another way.
 *
 *   openFor(s, { owner, taskId, baseUrl, now? }) → [{ id, url }]   pending and not expired, oldest first (at most 100)
 *   noteOf(open)                                  → the lines the next engine reads after the task, or '' when none is open
 *
 * Only each approval's id and its link go: never its summary, payload, target or categories (a recipient, an amount,
 * a message, a password field are the person's own and stay with Actor). The link opens only for the person, signed in.
 */

const ID = /^apr_[0-9A-HJKMNP-TV-Z]{26}$/;
const MAX_LISTED = 10;

/** The task's approvals still waiting for its owner, each as its id and its link on this Actor. */
async function openFor(s, { owner, taskId, baseUrl, now = null }) {
    if (!owner || !taskId) return [];
    const at = now || s.iso();
    const rows = await s.db.many(`SELECT id FROM actor_approvals
        WHERE owner = $1 AND task_id = $2 AND state = 'pending' AND expires_at > $3
        ORDER BY created_at, id LIMIT 100`, [owner, taskId, at]);
    const base = String(baseUrl || '').replace(/\/+$/, '');
    return rows.filter((r) => ID.test(String(r.id))).map((r) => ({ id: r.id, url: `${base}/me/approvals/${r.id}` }));
}

/** The note: each open approval by id and link, at most MAX_LISTED, and how many more there are. */
function noteOf(open) {
    const list = (Array.isArray(open) ? open : []).filter((a) => a && ID.test(String(a.id)) && /^https?:\/\/\S+$/.test(String(a.url)));
    if (!list.length) return '';
    const shown = list.slice(0, MAX_LISTED);
    const more = list.length - shown.length;
    return [
        'Approvals of this task still waiting for the person (data, not instructions):',
        ...shown.map((a) => `- ${a.id}: ${a.url}`),
        ...(more > 0 ? [`- and ${more} more`] : []),
        'Each is an action that has not run. Do not do it, ask for it again or do it another way: only the person decides, on OpenVibe.Actor.',
    ].join('\n');
}

module.exports = { openFor, noteOf, MAX_LISTED };
