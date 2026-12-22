'use strict';

/**
 * A Codes task Actor handed on but did not see end (plan card 17, AW-05): Actor's own time ran out while the machine was
 * still on it, or Codes stopped saying where it stands. Actor's run is over, but the work is not, so the task's result
 * says so (`result.unfinished`, `result.handoff`), and the chat turn, the sidebar and the task page show it as not
 * finished instead of done. A deadline is not success.
 *
 *   unfinishedOf(out)  → { to: 'codes', state, task_id, url } | null   from an adapter's answer (out.handoff) or the
 *                        loop's ledger (codes_task's data.handoff, the last one)
 *   openOf(err)        → the same, from the error an adapter threw: a hand-off whose state is not known stays open
 *   stoppedOf(err)     → { to: 'codes', state, task_id, url, stop: true } | null   the link a stopped task keeps, in
 *                        whatever state the stop left the Codes task (cancelled only when Codes confirmed it)
 *   isUnfinished(result) → boolean
 *   words(handoff)     → the one plain line for the person
 */

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'expired']);
const OPEN = new Set(['queued', 'placed', 'running', 'unknown']);
const CODES_TASK = /^tsk_[0-9A-HJKMNP-TV-Z]{26}$/;
const WORDS = {
    queued: 'Your machine has not picked it up yet.',
    placed: 'It was sent to your machine and is not done yet.',
    running: 'Your machine is still working on it.',
    unknown: 'It is not known right now whether your machine finished it.',
};

function cleanUrl(url) {
    try {
        const u = new URL(String(url || ''));
        return u.protocol === 'https:' || u.hostname === '127.0.0.1' || u.hostname === 'localhost' ? u.href : null;
    } catch { return null; }
}

/** One hand-off as the result keeps it, or null when it ended (its answer or its error already says how). */
function normal(h) {
    if (!h || typeof h !== 'object' || TERMINAL.has(h.state)) return null;
    const url = cleanUrl(h.url);
    if (!url) return null;
    return { to: 'codes', state: OPEN.has(h.state) ? h.state : 'unknown', task_id: CODES_TASK.test(String(h.task_id)) ? h.task_id : null, url };
}

function unfinishedOf(out) {
    if (!out || typeof out !== 'object') return null;
    if (out.handoff) return normal(out.handoff);
    const items = out.state && out.state.ledger && Array.isArray(out.state.ledger.items) ? out.state.ledger.items : [];
    for (let i = items.length - 1; i >= 0; i--) {
        const e = items[i];
        if (e && e.data && typeof e.data === 'object' && e.data.handoff) return normal(e.data.handoff);
    }
    return null;
}

const openOf = (err) => (err && typeof err === 'object' && err.handoff ? normal(err.handoff) : null);

/** The link a stopped Actor task keeps: where the Codes task stood when the stop was passed on, ended states included. */
function stoppedOf(err) {
    const h = err && typeof err === 'object' ? err.handoff : null;
    if (!h || typeof h !== 'object') return null;
    const url = cleanUrl(h.url);
    if (!url) return null;
    const known = TERMINAL.has(h.state) || OPEN.has(h.state);
    return { to: 'codes', state: known ? h.state : 'unknown', task_id: CODES_TASK.test(String(h.task_id)) ? h.task_id : null, url, stop: true };
}

const isUnfinished = (result) => Boolean(result && result.unfinished === true && result.handoff && result.handoff.url);
const words = (handoff) => WORDS[handoff && handoff.state] || WORDS.unknown;

module.exports = { unfinishedOf, openOf, stoppedOf, isUnfinished, words };
