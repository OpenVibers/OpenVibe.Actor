'use strict';

/**
 * Waits (plan A2, Watch mode): a wait is a record, not a running loop.
 *
 * While a task waits, no model runs, its desk is released and its budget clock stops. The task keeps its place
 * (its checkpoint) and its budget; what it loses is time: the wall clock waits with it, and the person sees one
 * quiet line.
 *
 * The three ways a wait ends, and only these three:
 *   woken      a matching event arrived (server/waits/guard.js: the loop guard and the receipt)
 *   timed_out  the deadline fired (server/waits/deadlines.js: once, whatever the process count)
 *   cancelled  the person said so
 *
 * What wakes it is never allowed to widen it. The event's payload is untrusted input: it is matched, it is
 * marked, it is cut to size, and it reaches the model as data — never as an instruction, never as a change to
 * the task's budget, tools or permissions.
 */
const store = require('./store');
const { guard } = require('./guard');
const { topicMatches, personId, isValidPattern } = require('./match');
const { limits } = require('./limits');

/**
 * The sources a wait may name. A2a: a Codes task, a Run job, or just time. A2b (11-02):
 *   watch    one of the person's own OpenVibe.Watch alerts firing (watch.watch.triggered; only their own: the
 *            recipient is the person, and a watch id narrows it to one)
 *   live     a channel going live on OpenVibe.Live (live.stream.started, public: any channel by its name)
 *   release  a new release of an OpenVibe service (host.release.published, public: the service id, as live or chat)
 * A Chat source waits for Chat's payload contract and a room id a person can name (its rooms are stream-keyed objects).
 */
const SOURCES = {
    codes: { topic: 'codes.task.*', states: ['succeeded', 'failed', 'cancelled'] },
    run: { topic: 'run.job.*', states: ['succeeded', 'failed', 'cancelled', 'expired'] },
    watch: { topic: 'watch.watch.triggered', states: null },
    live: { topic: 'live.stream.started', states: null },
    release: { topic: 'host.release.published', states: null },
    time: { topic: null, states: [] },
};

const REPO_RE = /^[^/\s]+\/[^/\s]+$/;
const JOB_RE = /^job_[0-9A-HJKMNP-TV-Z]{26}$/;
const WATCH_RE = /^[A-Za-z0-9_-]{4,64}$/;
const CHANNEL_RE = /^[A-Za-z0-9_.-]{1,40}$/;
const USER_SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const SERVICE_RE = /^[a-z][a-z0-9-]{1,40}$/;

function createWaits({ s, config, log = console, now = () => Date.now(), events = null, engine = null, fetchImpl = globalThis.fetch }) {
    const L = limits(config);
    // Plan 377: with ACTOR_WAITS_SDK=1 a new time wait is held by openvibe-sdk/events createPgWaits too (server/waits/sdk.js).
    const sdk = config && config.waits && config.waits.sdk ? require('./sdk').createSdkTimeWaits({ s, limits: L, now }) : null;
    const iso = (ms) => new Date(ms).toISOString();
    const personOf = (requester) => {
        const r = String(requester || '');
        const i = r.indexOf(':');
        return i < 0 ? r : r.slice(i + 1);
    };

    // Resolve once before parking the task. Subscription filters never follow a mutable label.
    async function liveSubject(name) {
        const base = String(config.networkInternalUrl || '').replace(/\/+$/, '');
        const key = name.toLowerCase();
        const missing = () => Object.assign(new Error('name a current OpenVibe channel, not an old or unknown handle'), { code: 'actor.wait.target' });
        let res, identity;
        try {
            res = await fetchImpl(`${base}/api/v1/users/names/${encodeURIComponent(key)}`, {
                headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(3000),
            });
            if (res.status === 200) identity = await res.json();
        } catch { /* no unverified fallback */ }
        if (res && res.status === 404) throw missing();
        if (!identity || typeof identity.subject_id !== 'string' || !USER_SUBJECT.test(identity.subject_id)) {
            throw Object.assign(new Error('the channel identity could not be confirmed; try again later'), { code: 'actor.wait.identity_unavailable' });
        }
        if (identity.renamed !== false || identity.current !== key) throw missing();
        return identity.subject_id;
    }

    /** The distinct topic patterns the open waits want: one subscription and one cursor each. */
    async function topics() {
        const rows = await store.openWaits(s);
        const set = new Set();
        for (const w of rows) {
            const t = w.until && w.until.topic;
            if (t) set.add(t);
        }
        return [...set];
    }

    /** One subscription per topic pattern, at Events, if it is not there yet. */
    async function ensureSubscription(topic) {
        if (!events || !events.enabled || !isValidPattern(topic)) return false;
        try {
            await events.subscribe(topic);
            return true;
        } catch (err) {
            log.warn && log.warn('[Actor waits] subscription failed:', topic, (err && err.message) || err);
            return false;
        }
    }

    /**
     * A new wait. The tool that asks for it never names the task, the person or the budget: they come from the
     * run that asked (server/runtime/tools/wait_for.js).
     */
    async function create({ taskId, requester, source, target = null, seconds = 900, onTimeout = 'ask', line = null, traceId = null, step = null, selfEvents = false }) {
        const src = SOURCES[source];
        if (!src) throw Object.assign(new Error(`unknown source "${source}"`), { code: 'actor.wait.source' });
        const ms = Math.max(60_000, Math.min(Number(seconds) * 1000 || 0, L.deadlineMs));
        const deadlineAt = iso(now() + ms);
        const me = personOf(requester);
        const until = {};
        const filter = {};
        if (src.topic) {
            until.topic = src.topic;
            until.from = iso(now());
            if (src.states) filter['payload.state'] = src.states;
        } else {
            until.at = deadlineAt;
        }
        if (source === 'codes') {
            const repo = String(target || '').trim();
            if (!REPO_RE.test(repo)) throw Object.assign(new Error('a Codes wait names the repository as owner/name'), { code: 'actor.wait.target' });
            filter['payload.repo'] = repo;
            filter['subject.id'] = me;
        } else if (source === 'run') {
            const job = String(target || '').trim();
            if (!JOB_RE.test(job)) throw Object.assign(new Error('a Run wait names the job id'), { code: 'actor.wait.target' });
            filter['payload.job_id'] = job;
            filter['payload.requester.id'] = me;
        } else if (source === 'watch') {
            // Only the person's own alerts: the event names who is notified. A watch id narrows it to one of them.
            filter['payload.recipient'] = me;
            const id = String(target || '').trim();
            if (id) {
                if (!WATCH_RE.test(id)) throw Object.assign(new Error('a Watch wait names the watch by its id'), { code: 'actor.wait.target' });
                filter['payload.watch_id'] = id;
            }
        } else if (source === 'live') {
            const name = String(target || '').replace(/^@/, '');
            if (!CHANNEL_RE.test(name) || name === '.' || name === '..') throw Object.assign(new Error('a Live wait names the channel by its username'), { code: 'actor.wait.target' });
            filter['payload.channel.subject.id'] = await liveSubject(name);
        } else if (source === 'release') {
            const service = String(target || '').trim().toLowerCase();
            if (!SERVICE_RE.test(service)) throw Object.assign(new Error('a release wait names the service, for example live or chat'), { code: 'actor.wait.target' });
            filter['payload.service'] = service;
        }
        // The bounds: a person may not keep a hundred subscriptions, and a task may not wait on a hundred things.
        const openForPerson = await store.countOpen(s, requester);
        if (openForPerson >= L.perPerson) throw Object.assign(new Error('you already have enough waits open'), { code: 'actor.wait.limit' });
        const openForTask = await store.countOpenTask(s, taskId);
        if (openForTask >= L.perTask) throw Object.assign(new Error('this task is already waiting for something'), { code: 'actor.wait.limit' });
        const forTask = await store.countTask(s, taskId);
        if (forTask >= L.perTaskLifetime) throw Object.assign(new Error('this task has waited enough times'), { code: 'actor.wait.limit' });
        const clauses = Object.keys(filter).length;
        if (clauses > L.filterClauses) throw Object.assign(new Error('the wait needs too many conditions'), { code: 'actor.wait.limit' });
        // One plain line: control characters go too (the SDK's wait refuses a line with one, and a page has no use for them).
        const text = String(line || defaultLine(source, target)).replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, L.lineChars);
        if (!text) throw Object.assign(new Error('a wait needs a line the person can read'), { code: 'actor.wait.line' });
        const fields = {
            taskId, requester, kind: src.topic ? 'event' : 'time', until, filter, deadlineAt,
            onTimeout: ['ask', 'retry', 'fail'].includes(onTimeout) ? onTimeout : 'ask',
            line: text, traceId, step, at: iso(now()),
        };
        let row;
        if (sdk && !src.topic) {
            const held = await sdk.create({ requester, taskId, deadlineAt, line: text });
            try {
                row = await store.createWait(s, { ...fields, id: held.id });
            } catch (err) {
                await sdk.abandon(requester, held.id).catch((e) => log.warn && log.warn('[Actor waits] could not close an SDK wait:', held.id, (e && e.message) || e));
                throw err;
            }
        } else {
            row = await store.createWait(s, fields);
        }
        if (src.topic) await ensureSubscription(src.topic);
        return row;
    }

    function defaultLine(source, target) {
        if (source === 'codes') return `waiting for your Codes task on ${target} to finish`;
        if (source === 'run') return `waiting for your run ${target} to finish`;
        if (source === 'watch') return target ? `waiting for your watch ${target} to fire` : 'waiting for one of your watches to fire';
        if (source === 'live') return `waiting for ${String(target || '').replace(/^@/, '')} to go live`;
        if (source === 'release') return `waiting for a new release of OpenVibe ${target}`;
        return 'waiting for a while';
    }

    /** The wait woke: the row changes once, and the task goes back to the queue. */
    async function wake(wait, wokenBy, opts = {}) {
        const row = await store.markWoken(s, wait.id, wokenBy);
        if (!row) return null;      // another delivery already woke it
        await resumeWoken(wait, opts);
        return row;
    }

    /** The task of a woken wait goes back to the queue, with the event as data. */
    async function resumeWoken(wait, { notice = null, event = null } = {}) {
        if (engine && typeof engine.resumeWithEvent === 'function') {
            // The event's payload goes to the run as untrusted data (the loop marks it); the row keeps only the
            // event's name and id, never its body.
            const payload = event && event.payload ? { event_id: String(event.event_id || ''), event_type: String(event.event_type || ''), at: String(event.at || ''), payload: event.payload } : null;
            // It names the wait that ended: the woken attempt goes on only from the step paused on it (plan 18, AW-06).
            await engine.resumeWithEvent(wait.task_id, { event: payload, notice: notice || `The wait is over: ${wait.line}.`, wait_id: wait.id });
        }
    }

    /** An event arrived: the waits it matches are woken, each event used once. */
    async function onEvent(event) {
        if (!event || !event.event_type) return 'ignored:type';
        const rows = await store.openWaits(s);
        let woken = 0;
        for (const w of rows) {
            const until = w.until || {};
            if (!until.topic || !topicMatches(until.topic, event.event_type)) continue;
            const g = await guard(s, w, event);
            if (!g.ok) continue;
            const row = await wake(w, {
                event_id: String(event.event_id || ''),
                event_type: String(event.event_type || ''),
                at: String(event.at || iso(now())),
                by: 'event',
            }, { notice: `The wait is over: ${w.line}.`, event });
            if (row) woken += 1;
        }
        return woken ? `woken:${woken}` : 'ignored:no-match';
    }

    /** The person says stop: the wait ends, the task carries on without it. */
    async function cancel(id, by = null) {
        const held = await heldBySdk(id);
        if (held) return endBySdk(held, 'cancel', 'cancelled', resumeCancelled);
        const row = await store.cancelWait(s, id);
        if (!row) return null;
        await resumeCancelled(row);
        return row;
    }

    async function resumeCancelled(row) {
        if (engine && typeof engine.resumeWithNotice === 'function') {
            await engine.resumeWithNotice(row.task_id, `The person cancelled the wait: ${row.line}. Continue without it.`, row.id);
        }
    }

    /** The open Actor wait, when the SDK holds it (with the switch on, made after it); else null. */
    async function heldBySdk(id) {
        if (!sdk) return null;
        const w = await store.getWait(s, id);
        return w && w.status === 'waiting' && await sdk.owns(w) ? w : null;
    }

    /**
     * Wake now or Stop waiting through the SDK. At or past the deadline it ends as the deadline says, whoever asked:
     * then on_timeout decides, and the person's move returns null (it did not end the wait).
     */
    async function endBySdk(w, move, want, onEnded) {
        const [row] = await sdk[move](w, (r) => (r.status === 'timed_out' ? handleTimeout(r) : onEnded(r)));
        return row && row.status === want ? row : null;
    }

    /** Stop the open waits of a task that ended (the day's run): no resume, the task is over. */
    async function closeForTask(taskId) {
        if (sdk) {
            for (const w of await store.openWaitsForTask(s, taskId)) {
                if (await sdk.owns(w)) await sdk.cancel(w, async () => {});
            }
        }
        await s.db.query("UPDATE actor_waits SET status='cancelled',finished_at=$2 WHERE task_id=$1 AND status='waiting'", [taskId, iso(now())]);
    }

    /**
     * The day's answered ask wakes its wait, inside the day's own transaction: → the woken Actor row, or null. Past
     * the deadline the SDK ends it as a timeout instead, and on_timeout decides.
     */
    async function wakeForAnswer(id) {
        const held = await heldBySdk(id);
        if (held) return endBySdk(held, 'wake', 'woken', async () => {});
        return store.markWoken(s, id, { by: 'person', at: iso(now()) });
    }

    /** "Wake now" with no event: the step continues, and the model checks for itself. */
    async function wakeByPerson(id, by = null) {
        const resume = async (row) => {
            if (engine && typeof engine.resumeWithEvent === 'function') {
                await engine.resumeWithEvent(row.task_id, { event: null, notice: 'The person woke this task: the wait is over with no event. Check the state yourself (for example read the task status) before you answer.', wait_id: row.id });
            }
        };
        const held = await heldBySdk(id);
        if (held) return endBySdk(held, 'wake', 'woken', resume);
        const w = await store.getWait(s, id);
        if (!w || w.status !== 'waiting') return null;
        const row = await store.markWoken(s, id, { at: iso(now()), by: 'person' });
        if (!row) return null;
        await resume(row);
        return row;
    }

    /** Resume only the run that asked for this device answer. Its payload is untrusted input. */
    async function wakeDevice(approval, result) {
        if (!approval || !approval.device_wait_id || !approval.task_id) return null;
        let w = await store.getWait(s, approval.device_wait_id);
        if (!w || w.status !== 'waiting' || w.task_id !== approval.task_id || w.requester !== approval.owner) return null;
        // A fast tap may arrive between writing the wait and the loop parking. The engine writes remaining_ms only
        // after its checkpoint is saved; resume after that point so the answer cannot race the old run.
        for (let i = 0; i < 50 && w.remaining_ms == null && w.status === 'waiting'; i++) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            w = await store.getWait(s, approval.device_wait_id);
            if (!w) return null;
        }
        const answered = {
            notice: result && result.declined ? 'The person declined the device request.' : 'The person answered the device request.',
            event: { event_id: approval.id, event_type: 'actor.device.answered', at: iso(now()),
                payload: { approval_id: approval.id, kind: approval.kind, result } },
        };
        if (await heldBySdk(w.id)) return endBySdk(w, 'wake', 'woken', (row) => resumeWoken(row, answered));
        return wake(w, { at: iso(now()), by: 'person', approval_id: approval.id }, answered);
    }

    /** The recovery path: the topics with open waits, read from the stored cursor. */
    async function sweep() {
        if (!events || !events.enabled) return 0;
        let seen = 0;
        for (const topic of await topics()) {
            const cur = await store.getCursor(s, topic);
            let page;
            try {
                page = await events.read(topic, cur && cur.cursor, 100);
            } catch (err) {
                log.warn && log.warn('[Actor waits] sweep failed:', topic, (err && err.message) || err);
                continue;
            }
            for (const row of page.events || []) {
                const ev = row && row.event ? row.event : row;
                if (!ev) continue;
                seen += 1;
                await onEvent(ev);
            }
            if (page.next_cursor) await store.setCursor(s, topic, page.next_cursor);
        }
        return seen;
    }

    /**
     * The deadline. It fires once: the row's status changes in one UPDATE, so two Actor processes running the
     * same loop do the work once between them.
     */
    async function runDeadlines() {
        let fired = 0;
        let failure = null;
        if (sdk) {
            // The SDK's deadlines first; a failure is thrown after the Actor ones below have run too.
            try { fired += (await sdk.expire(handleTimeout)).length; } catch (err) { failure = err; }
        }
        // The waits the SDK holds are its to end, never this loop's (a wait made before the switch is this loop's).
        const rows = await s.db.many(
            `SELECT * FROM actor_waits WHERE status = 'waiting' AND deadline_at <= $1
             ${sdk ? 'AND NOT EXISTS (SELECT 1 FROM actor_sdk_waits e WHERE e.id = actor_waits.id)' : ''} ORDER BY deadline_at LIMIT 50`,
            [iso(now())],
        );
        for (const w of rows) {
            const row = await store.markTimedOut(s, w.id, 'the deadline');
            if (!row) continue;      // it already fired
            fired += 1;
            await handleTimeout(w);
        }
        if (failure) throw failure;
        return fired;
    }

    /** A wait timed out (once): on_timeout says what the task does next. */
    async function handleTimeout(w) {
        if (!engine) return;
        if (w.on_timeout === 'fail') {
            await engine.failTask(w.task_id, 'actor.wait.timeout', `The wait for "${w.line}" timed out.`);
            return;
        }
        if (w.on_timeout === 'retry') {
            const retried = await store.bumpRetry(s, w.id);
            if (retried && Number(retried.retries) <= 1) {
                await engine.resumeWithNotice(w.task_id, `The wait for "${w.line}" timed out. Try that step again.`, w.id);
                return;
            }
        }
        // 'ask': the person is told and the run continues; the model may ask them the usual way.
        if (typeof engine.notifyWaitTimeout === 'function') await engine.notifyWaitTimeout(w);
        await engine.resumeWithNotice(w.task_id, `The wait for "${w.line}" timed out. Tell the person what is missing, or finish with what you have.`, w.id);
    }

    /** The wall clock the task had left when it parked (milliseconds), or null when it never parked. */
    async function remaining(taskId) {
        const rows = await store.openWaitsForTask(s, taskId);
        const w = rows[0];
        return w && w.remaining_ms != null ? Number(w.remaining_ms) : null;
    }

    /** The wall clock the task had left when it parked: the wait was not its time to spend. */
    async function setRemaining(waitId, ms) {
        return s.db.query('UPDATE actor_waits SET remaining_ms = $2, updated_at = $3 WHERE id = $1',
            [waitId, Math.max(0, Math.round(Number(ms) || 0)), iso(now())]);
    }

    /** Does this task hold a wait? A waiting task is not an interrupted one. */
    async function hasOpenWait(taskId) {
        const rows = await store.openWaitsForTask(s, taskId);
        return rows.length > 0;
    }

    return {
        limits: L, create, get: (id) => store.getWait(s, id), listForTask: (taskId) => store.waitsForTask(s, taskId),
        listOpen: () => store.openWaits(s), topics, ensureSubscription, onEvent, cancel, wakeByPerson, wakeDevice, sweep, runDeadlines,
        closeForTask, wakeForAnswer,
        remaining, setRemaining, hasOpenWait,
    };
}

module.exports = { createWaits, SOURCES };
