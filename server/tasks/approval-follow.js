'use strict';

/**
 * A turn that stopped to ask before a coding task on the person's machine (result.approval, tasks/engine.js) ends
 * 'succeeded', but nothing ran: it waits for a yes. Where that yes stands is read from the approval itself each time a
 * page draws the turn, so a page opened later (a reopened browser, after a restart) says what is true now, not what the
 * turn said when it asked.
 *
 *   followOf(s, row)            → null, or { state, approval, started? }
 *                                  state: 'waiting' | 'started' | 'approved' | 'declined' | 'expired'
 *                                  started: { id, state }, the task the yes started (the same Codes task key)
 *   waitingTurns(s, requester)  → a Set of the person's turn ids whose coding task waits for a yes
 */
const store = require('./store');
const approvals = require('../agents/approvals');

const APPROVAL = /^apr_[0-9A-HJKMNP-TV-Z]{26}$/;

async function followOf(s, row) {
    if (!row || row.state !== 'succeeded') return null;
    const result = store.parseJson(row.result);
    const id = result && result.approval && result.approval.id;
    if (!APPROVAL.test(String(id || ''))) return null;
    // get() marks a request past its expiry expired, as the approvals page does.
    const a = await approvals.get(s, row.requester, id);
    if (!a || a.kind !== 'codes.task' || a.task_id !== row.id) return null;
    if (a.state === 'pending') return { state: 'waiting', approval: a.id };
    if (a.state === 'approved') {
        const started = a.result_task_id ? await store.getTask(s, a.result_task_id) : null;
        if (started && started.requester === row.requester) return { state: 'started', approval: a.id, started: { id: started.id, state: started.state } };
        return { state: 'approved', approval: a.id };
    }
    return { state: a.state === 'declined' ? 'declined' : 'expired', approval: a.id };
}

async function waitingTurns(s, requester) {
    const rows = await s.db.many(`SELECT task_id FROM actor_approvals WHERE owner = $1 AND kind = 'codes.task' AND state = 'pending'
        AND expires_at > $2 AND task_id IS NOT NULL`, [requester, s.iso()]);
    return new Set(rows.map((r) => r.task_id));
}

module.exports = { followOf, waitingTurns };
