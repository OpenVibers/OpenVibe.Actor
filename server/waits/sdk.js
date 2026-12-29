'use strict';

/**
 * Time waits on openvibe-sdk/events createPgWaits (plan 377), behind ACTOR_WAITS_SDK=1 (config.waits.sdk; off).
 *
 * The SDK's row (actor_sdk_waits, migration 0112) decides how a time wait ends, once: Wake now, Stop waiting, or its
 * deadline. At or past the deadline only the deadline ends it, whoever asks first. Its continuation (onEnd) keeps the
 * Actor row (actor_waits, same id) in step inside the same transaction, so every reader of actor_waits (the task page,
 * the day, the export) sees the same ending. Event waits stay on the Actor store for now.
 *
 * Each call collects the Actor rows its own transitions ended (an AsyncLocalStorage bucket, so two calls at once never
 * see each other's), and hands them back only once their transaction committed.
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const { createPgWaits } = require('openvibe-sdk/events');

const TABLE = 'actor_sdk_waits';
const RETENTION_MS = 30 * 86_400_000;   // as the tasks the waits belong to

function createSdkTimeWaits({ s, limits: L, now }) {
    const bucket = new AsyncLocalStorage();
    const sdk = createPgWaits(s.db, {
        table: TABLE, now, minMs: 60_000, maxMs: L.deadlineMaxMs,
        // Actor's own count (config.waits.perPerson) is the bound people meet; this is the backstop at its hard cap.
        perOwner: L.perPersonMax,
        async onEnd(wait, t) {
            // The deadline ends a time wait as "woken by time"; to Actor that is its timeout (on_timeout decides).
            const byTime = wait.woken_by && wait.woken_by.by === 'time';
            const status = byTime ? 'timed_out' : wait.status;
            const wokenBy = byTime ? { at: wait.finished_at, why: 'the deadline' } : wait.woken_by;
            const row = await t.maybe(
                `UPDATE actor_waits SET status = $2, woken_by = $3::jsonb, updated_at = $4, finished_at = $4
                 WHERE id = $1 AND status = 'waiting' RETURNING *`,
                [wait.id, status, wokenBy == null ? null : JSON.stringify(wokenBy), wait.finished_at]);
            // No row: the Actor side already ended it (or the task is gone); there is nothing to hand on.
            // Keyed by id: a transaction the db retries (a deadlock) runs this again, and the wait still ends once.
            const mine = bucket.getStore();
            if (mine) { if (row) mine.set(wait.id, row); else mine.delete(wait.id); }
        },
    });

    /**
     * Run one SDK call; → the Actor rows it ended. A failure is thrown after the ended ones are handed to `then`, which
     * runs once they are committed: at once outside a transaction, after the caller's commit inside one.
     */
    async function through(call, then) {
        const ended = new Map();
        let failure = null;
        try { await bucket.run(ended, call); } catch (err) { failure = err; }
        const done = [];
        for (const row of ended.values()) {
            // After a failure, a row's transaction may have rolled back: only a row that reads ended now was.
            if (failure) {
                const now = await s.db.maybe('SELECT status FROM actor_waits WHERE id = $1', [row.id]);
                if (!now || now.status === 'waiting') continue;
            }
            done.push(row);
        }
        // Called inside a caller's own transaction (the day's answer), the rows are ended only once that commits: what
        // follows (a resume, on_timeout's failTask) waits for the commit, and never runs if it rolls back.
        const follow = async () => { for (const row of done) await then(row); };
        if (done.length && s.db.inTransaction && s.db.inTransaction()) s.db.afterCommit(follow);
        else await follow();
        if (failure) throw failure;
        return done;
    }

    return {
        /** A time wait at Events' terms: → the SDK's wait (its id is the Actor row's id). */
        async create({ requester, taskId, deadlineAt, line }) {
            try {
                return await sdk.create({ owner: requester, ref: taskId, until: { at: deadlineAt }, line });
            } catch (err) {
                if (err && err.code === 'events.wait_limit') throw Object.assign(new Error('you already have enough waits open'), { code: 'actor.wait.limit' });
                throw err;
            }
        },
        /** Is this Actor wait one the SDK holds? A wait made before the switch (or with it off) is not. */
        owns: async (w) => Boolean(w && await sdk.get(w.requester, w.id)),
        wake: (w, then) => through(() => sdk.wake(w.requester, w.id), then),
        cancel: (w, then) => through(() => sdk.cancel(w.requester, w.id), then),
        expire: (then) => through(() => sdk.expire({ limit: 50 }), then),
        /** The insert of the Actor row failed: the SDK wait must not stay open. */
        abandon: (requester, id) => through(() => sdk.cancel(requester, id), async () => {}),
    };
}

/**
 * Waits of tasks past the retention window go, as their tasks do (server/tasks/store.js prune). One still marked
 * waiting whose deadline is that far behind (the switch was turned off before the SDK ended it) goes too: its task and
 * its Actor row are gone, and nothing can end it any more.
 */
const prune = (s) => s.db.query(`DELETE FROM ${TABLE} WHERE created_at < $1 AND (status <> 'waiting' OR deadline_ms < $1)`, [s.now() - RETENTION_MS]);

module.exports = { createSdkTimeWaits, prune, TABLE };
