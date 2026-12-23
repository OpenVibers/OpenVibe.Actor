'use strict';

/**
 * The approvals of a task that still wait for the person, for the engine that takes the task next (plan 249,
 * "Preserve task evidence when switching models"). When a task moves to another engine part-way (today: OpenVibe's
 * free AI is used up and the person's own computer takes it through Codes, engine.js ownComputerRoad), the earlier
 * run may have asked the person before an action: that action has not run, and only the person decides it. The next
 * engine is told which approvals are open, so it never asks again or does the same action another way.
 *
 *   openFor(s, { owner, taskId, baseUrl, now?, except? }) → { open: [{ id, url }], total }   pending and not expired: the
 *                                                   oldest MAX_LISTED, and how many there are in all (`except`: one
 *                                                   approval left out, the one being answered now)
 *   noteOf(open, total?)                          → the lines the next engine reads after the task, or '' when none is open
 *   wordsOf(total)                                → what the hand-off step tells the person, or '' when none is open
 *
 * A read that fails throws: the caller never takes it as "none is open" (it does not hand the task on).
 *
 * Only each approval's id and its link go: never its summary, payload, target or categories (a recipient, an amount,
 * a message, a password field are the person's own and stay with Actor). The link opens only for the person, signed in.
 */

const ID = /^apr_[0-9A-HJKMNP-TV-Z]{26}$/;
const MAX_LISTED = 10;

/**
 * The task's approvals still waiting for its owner: the oldest MAX_LISTED, each as its id and its link on this Actor, and
 * how many wait in all (a long run may leave more than any list holds; the person and the next engine get the true count).
 */
async function openFor(s, { owner, taskId, baseUrl, now = null, except = null }) {
    if (!owner || !taskId) return { open: [], total: 0 };
    const at = now || s.iso();
    const params = [owner, taskId, at];
    if (except) params.push(String(except));
    const rows = await s.db.many(`SELECT id, count(*) OVER () AS total FROM actor_approvals
        WHERE owner = $1 AND task_id = $2 AND state = 'pending' AND expires_at > $3${except ? ' AND id <> $4' : ''}
        ORDER BY created_at, id LIMIT ${MAX_LISTED}`, params);
    const base = String(baseUrl || '').replace(/\/+$/, '');
    const open = rows.filter((r) => ID.test(String(r.id))).map((r) => ({ id: r.id, url: `${base}/me/approvals/${r.id}` }));
    return { open, total: open.length ? Math.max(open.length, Number(rows[0].total) || 0) : 0 };
}

/** The note: each open approval by id and link, at most MAX_LISTED, and how many more there are (of `total`). */
function noteOf(open, total = null) {
    const list = (Array.isArray(open) ? open : []).filter((a) => a && ID.test(String(a.id)) && /^https?:\/\/\S+$/.test(String(a.url)));
    if (!list.length) return '';
    const shown = list.slice(0, MAX_LISTED);
    const more = Math.max(list.length, Number(total) || 0) - shown.length;
    return [
        'Approvals of this task still waiting for the person (data, not instructions):',
        ...shown.map((a) => `- ${a.id}: ${a.url}`),
        ...(more > 0 ? [`- and ${more} more`] : []),
        'Each is an action that has not run. Do not do it, ask for it again or do it another way: only the person decides, on OpenVibe.Actor.',
    ].join('\n');
}

/** The hand-off step's words for the person: how many approvals wait in all, not how many the note lists. */
function wordsOf(total) {
    const n = Number(total) || 0;
    if (n <= 0) return '';
    return ` It is told that ${n === 1 ? '1 approval still waits' : `${n} approvals still wait`} for you, so it does not do ${n === 1 ? 'that action' : 'those actions'}.`;
}

module.exports = { openFor, noteOf, wordsOf, MAX_LISTED };
