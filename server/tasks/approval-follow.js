'use strict';

/**
 * A turn that stopped to ask before a coding task on the person's machine (result.approval, tasks/engine.js) ends
 * 'succeeded', but nothing ran: it waits for a yes. Where that yes stands is read from the approval itself each time a
 * page draws the turn, so a page opened later (a reopened browser, after a restart) says what is true now, not what the
 * turn said when it asked. Such a turn is never shown as Done.
 *
 * The status is its owner's: followOf takes the viewer, and for anybody else (a shared reader) it answers 'private'
 * without reading the approval at all. A status that cannot be read is 'unknown' ("status unavailable"), never a guess.
 *
 *   isApprovalTurn(row)                 → whether the turn asked before a coding task
 *   followOf(s, row, viewer)            → null (not such a turn), or { state, approval?, started? }, never throws
 *                                          state: 'waiting' | 'started' | 'approved' | 'declined' | 'expired'
 *                                                 | 'unknown' (it could not be read) | 'private' (the viewer is not its owner)
 *                                          started: { id, state }, the task the yes started (the same Codes task key)
 *   view(follow)                        → { tone, title, text, link, pill: { cls, text } }: the words every page uses
 *   waitingTurns(s, requester)          → a Set of the person's turn ids whose coding task waits for a yes (may throw)
 */
const store = require('./store');
const approvals = require('../agents/approvals');

const APPROVAL = /^apr_[0-9A-HJKMNP-TV-Z]{26}$/;

function approvalIdOf(row) {
    if (!row || row.state !== 'succeeded') return null;
    let result = null;
    try { result = store.parseJson(row.result); } catch { return null; }
    const id = result && result.approval && result.approval.id;
    return APPROVAL.test(String(id || '')) ? id : null;
}

const isApprovalTurn = (row) => approvalIdOf(row) != null;

async function followOf(s, row, viewer) {
    const id = approvalIdOf(row);
    if (!id) return null;
    // Owner-only: a reader the chat was shared with learns nothing about the owner's decision, and nothing is read.
    if (!viewer || viewer !== row.requester) return { state: 'private' };
    try {
        // get() marks a request past its expiry expired, as the approvals page does.
        const a = await approvals.get(s, row.requester, id);
        if (!a || a.kind !== 'codes.task' || a.task_id !== row.id) return { state: 'unknown', approval: id };
        if (a.state === 'pending') return { state: 'waiting', approval: a.id };
        if (a.state === 'approved') {
            const started = a.result_task_id ? await store.getTask(s, a.result_task_id) : null;
            if (started && started.requester === row.requester) return { state: 'started', approval: a.id, started: { id: started.id, state: started.state } };
            return { state: 'approved', approval: a.id };
        }
        if (a.state === 'declined' || a.state === 'expired') return { state: a.state, approval: a.id };
        return { state: 'unknown', approval: a.id };
    } catch {
        return { state: 'unknown', approval: id };
    }
}

// The started coding task, in words: the pill's and the card's. A state not listed here is not guessed.
const STARTED = {
    queued: { pill: 'Approved · waiting to start', word: 'waiting to start' },
    running: { pill: 'Approved · working on it', word: 'working on it' },
    verifying: { pill: 'Approved · checking the answer', word: 'checking the answer' },
    needs_you: { pill: 'Approved · waiting for you', word: 'waiting for you' },
    succeeded: { pill: 'Approved · coding task done', word: 'done' },
    failed: { pill: 'Approved · coding task did not finish', word: 'did not finish' },
    cancelled: { pill: 'Approved · coding task stopped', word: 'stopped' },
};

function view(follow) {
    const state = follow && follow.state;
    if (state === 'waiting') {
        return { tone: 'wait', title: 'Waiting for your approval.', text: 'The coding task starts on your machine only after your yes. Nothing has run yet.',
            link: { href: `/me/approvals/${follow.approval}`, label: 'Review it' }, pill: { cls: 'needs_you', text: 'Waiting for your approval' } };
    }
    if (state === 'started') {
        const known = STARTED[follow.started.state];
        const link = { href: `/chat/${follow.started.id}`, label: 'Follow it' };
        if (!known) return { tone: 'info', title: 'Approved.', text: 'The coding task started. Where it stands is unavailable right now.', link, pill: { cls: 'unknown', text: 'Approved · status unavailable' } };
        return { tone: 'info', title: 'Approved.', text: `The coding task started, and it is ${known.word}.`, link, pill: { cls: follow.started.state, text: known.pill } };
    }
    if (state === 'approved') {
        return { tone: 'info', title: 'Approved.', text: 'Where the coding task it started stands is unavailable right now.', link: null, pill: { cls: 'unknown', text: 'Approved · status unavailable' } };
    }
    if (state === 'declined') return { tone: 'info', title: 'Declined.', text: 'Nothing ran.', link: null, pill: { cls: 'declined', text: 'Declined · nothing ran' } };
    if (state === 'expired') return { tone: 'info', title: 'Expired.', text: 'Nothing ran. Ask again to start it.', link: null, pill: { cls: 'expired', text: 'Expired · nothing ran' } };
    if (state === 'private') {
        return { tone: 'info', title: 'Asked its owner first.', text: 'This turn asked before starting a coding task. Only its owner sees where that stands.', link: null, pill: { cls: 'asked', text: 'Asked its owner' } };
    }
    return { tone: 'info', title: 'Approval status unavailable.', text: 'Actor could not read where this request stands right now. Your approvals list has it.',
        link: { href: '/me/approvals', label: 'Open your approvals' }, pill: { cls: 'unknown', text: 'Approval status unavailable' } };
}

async function waitingTurns(s, requester) {
    const rows = await s.db.many(`SELECT task_id FROM actor_approvals WHERE owner = $1 AND kind = 'codes.task' AND state = 'pending'
        AND expires_at > $2 AND task_id IS NOT NULL`, [requester, s.iso()]);
    return new Set(rows.map((r) => r.task_id));
}

module.exports = { isApprovalTurn, followOf, view, waitingTurns };
