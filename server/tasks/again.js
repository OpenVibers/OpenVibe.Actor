'use strict';
/**
 * Trying a stopped task again starts it once (plan 127). The new task carries `retry:<stopped task id>` as its per-person
 * idempotency key (tasks_idempotency), whichever way it was asked for: the retry route (the Dock's Retry, through
 * Network), the conversation's Try again or the task page's Try again in Best mode. A second press, a repeat after a
 * timeout or a press on another of those answers the first new task, and nothing more is started or charged.
 */
const store = require('./store');

const STOPPED = ['failed', 'cancelled', 'succeeded'];
const TASK_ID = /^tsk_[0-9A-HJKMNP-TV-Z]{26}$/;

const retryKey = (id) => `retry:${id}`;
const words = (text) => String(text == null ? '' : text).replace(/\r\n?/g, '\n').trim();

/** The first new task a stopped task was tried again as, for this person, or null. */
const firstRetry = (s, requester, id) => store.byIdempotency(s, requester, retryKey(id));

/** The ids among `ids` this person has already tried again (the list then offers no Retry for them). */
async function retriedIds(s, requester, ids) {
    if (!ids.length) return new Set();
    const rows = await s.db.many('SELECT idem_key FROM tasks WHERE requester = $1 AND idem_key = ANY($2)', [requester, ids.map(retryKey)]);
    return new Set(rows.map((r) => String(r.idem_key).slice('retry:'.length)));
}

/**
 * The stopped task a page's Try again names (`again`), when it is this person's and these are its words: → its retry
 * key, or null (the form then starts a task as any other would).
 */
async function namedAgain(s, requester, again, text) {
    if (!TASK_ID.test(String(again || ''))) return null;
    const row = await store.getTask(s, String(again));
    if (!row || row.requester !== requester || !STOPPED.includes(row.state) || words(row.task) !== words(text)) return null;
    return { id: row.id, key: retryKey(row.id) };
}

module.exports = { retryKey, firstRetry, retriedIds, namedAgain };
