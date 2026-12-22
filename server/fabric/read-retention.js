'use strict';

const WORK_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const readCutoff = (now = Date.now()) => new Date(now - WORK_RETENTION_MS).toISOString();
const recentReads = (rows, cutoff) => (rows || []).filter(r => typeof r?.at === 'string' && r.at >= cutoff);

// Use the aggregate's row lock before pruning the mirror, the same order as a normal completion.
async function expireReadCopies(db, owner, agent = null, cutoff = readCutoff()) {
    const bind = agent == null ? [owner] : [owner, agent];
    const scope = agent == null ? 'owner = $1' : 'owner = $1 AND agent_id = $2';
    return db.tx(async t => {
        const rows = await t.many('SELECT agent_id, state FROM actor_work_fabric WHERE ' + scope + ' ORDER BY agent_id FOR UPDATE', bind);
        let changed = false;
        for (const row of rows) {
            const state = row.state;
            const retained = recentReads(state.reads, cutoff);
            if (retained.length === (state.reads || []).length) continue;
            await t.query('UPDATE actor_work_fabric SET state = jsonb_set(state, \'{reads}\', $3::jsonb), revision = revision + 1 WHERE agent_id = $1 AND owner = $2',
                [row.agent_id, owner, JSON.stringify(retained)]);
            changed = true;
        }
        const gone = await t.query('DELETE FROM actor_fabric_reads WHERE ' + scope + ' AND created_at < $' + (bind.length + 1), [...bind, cutoff]);
        return changed || Number(gone?.rowCount || 0) > 0;
    });
}

module.exports = { WORK_RETENTION_MS, readCutoff, recentReads, expireReadCopies };
