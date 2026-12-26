'use strict';
/**
 * A held Feed request's window (engine.js dropLapsedReview) in both copies: the aggregate and the stored observe rows.
 * The fabric's own commands apply it through service.js; an account export applies it too, before anything is read,
 * so an export never carries a Feed post's words or link past its window, even with the fabric switch off and before
 * any tick (the same rule read-retention.js keeps for reads).
 */
const { Engine, minimalReview } = require('./engine');

/** The stored observe rows of the Feed requests a command removed keep only the minimal audit row. */
async function trimReviewCopies(db, agent, owner, dropped, at) {
    if (!dropped || !dropped.size) return;
    const ids = [...dropped.keys()];
    const rows = await db.many(`SELECT id, record FROM actor_fabric_observe WHERE agent_id = $1 AND owner = $2
        AND jsonb_exists(record, 'review') AND jsonb_exists_any(record->'trigger_ids', $3::text[])`, [agent, owner, ids]);
    for (const r of rows) {
        const record = typeof r.record === 'string' ? JSON.parse(r.record) : r.record;
        const why = dropped.get((record.trigger_ids || []).find(id => dropped.has(id)));
        await db.query('UPDATE actor_fabric_observe SET thread = NULL, record = $3::jsonb WHERE agent_id = $1 AND id = $2',
            [agent, r.id, JSON.stringify(minimalReview(record, why, at))]);
    }
}

/** Apply the window to every fabric of this owner under the aggregate's row lock; true when anything was removed. */
async function expireReviewCopies(db, owner, now = Date.now()) {
    return db.tx(async t => {
        const rows = await t.many('SELECT agent_id, state FROM actor_work_fabric WHERE owner = $1 ORDER BY agent_id FOR UPDATE', [owner]);
        let changed = false;
        for (const row of rows) {
            const state = typeof row.state === 'string' ? JSON.parse(row.state) : row.state;
            if (!state || !state.review_only || !Object.keys(state.review_only).length) continue;
            const engine = new Engine(state, { now });
            if (!engine.dropLapsedReview().length) continue;
            await trimReviewCopies(t, row.agent_id, owner, engine.droppedReview, engine.iso());
            await t.query('UPDATE actor_work_fabric SET state = $3::jsonb, revision = revision + 1, updated_at = $4 WHERE agent_id = $1 AND owner = $2',
                [row.agent_id, owner, JSON.stringify(engine.s), engine.iso()]);
            changed = true;
        }
        return changed;
    });
}

module.exports = { trimReviewCopies, expireReviewCopies };
