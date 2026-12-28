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
 *   cancelledOf(x)     → { to: 'codes', state: 'cancelled', task_id, url, stop: true } | null   a Codes task stopped on
 *                        the machine (or by a Stop Codes confirmed), from an error's handoff, an answer's, or the loop's
 *                        last one: Actor's task ends cancelled with the link, never failed, never handed to another agent
 *   startedIn(events)  → { to: 'codes', state: 'unknown', task_id, url } | null   the last Codes task a run's own events
 *                        say Codes took (codes.task.start's answer): what a restarted Actor keeps instead of failing it
 *   isOpen(handoff)    → boolean   the Codes task is not known to have ended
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
    // An end Codes said after Actor stopped following it (engine.js lateEnd): how it ended, never "not known".
    succeeded: 'Your machine finished it.',
    failed: 'It failed on your machine.',
    cancelled: 'It was stopped on your machine.',
    expired: 'No machine of yours took it in time.',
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

/** The newest hand-off as it was answered, ended or not: an answer's or an error's own, else the loop's ledger's last. */
function lastOf(out) {
    if (!out || typeof out !== 'object') return null;
    if (out.handoff) return out.handoff;
    const items = out.state && out.state.ledger && Array.isArray(out.state.ledger.items) ? out.state.ledger.items : [];
    for (let i = items.length - 1; i >= 0; i--) {
        const e = items[i];
        if (e && e.data && typeof e.data === 'object' && e.data.handoff) return e.data.handoff;
    }
    return null;
}

const unfinishedOf = (out) => { const h = lastOf(out); return h ? normal(h) : null; };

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

function cancelledOf(x) {
    const h = lastOf(x);
    if (!h || typeof h !== 'object' || h.state !== 'cancelled') return null;
    return stoppedOf({ handoff: h });
}

/**
 * A run Actor's restart cut (a restart is not a Stop, so codes.js left the work on the machine): its stored events still
 * name the Codes task it was following, so the row keeps that link, not known (Actor no longer follows it), instead of
 * "interrupted, ask again", which would start the same work a second time under a new key.
 */
function startedIn(events) {
    const list = Array.isArray(events) ? events : [];
    for (let i = list.length - 1; i >= 0; i--) {
        const e = list[i];
        if (!e || e.step !== 'tool_result' || e.tool !== 'codes.task.start' || typeof e.text !== 'string') continue;
        const at = e.text.indexOf(': ');
        if (at < 0) continue;
        const url = e.text.slice(at + 2).trim();
        const id = /\/(tsk_[0-9A-HJKMNP-TV-Z]{26})(?:[/?#]|$)/.exec(url);
        return normal({ state: 'unknown', task_id: id ? id[1] : null, url });
    }
    return null;
}

/** A link whose Codes task is not known to have ended (queued, placed, running, unknown). */
const isOpen = (h) => Boolean(h && OPEN.has(h.state));
const isUnfinished = (result) => Boolean(result && result.unfinished === true && result.handoff && result.handoff.url);
// A link a Stop was passed on to: the machine is not said to have stopped until Codes says so.
const STOP_WORDS = 'Actor asked your machine to stop it, but OpenVibe.Codes has not confirmed that it stopped.';
const words = (handoff) => (handoff && handoff.stop === true && handoff.state !== 'cancelled' && OPEN.has(handoff.state) ? STOP_WORDS : WORDS[handoff && handoff.state] || WORDS.unknown);

module.exports = { unfinishedOf, openOf, stoppedOf, cancelledOf, startedIn, isOpen, isUnfinished, words };
