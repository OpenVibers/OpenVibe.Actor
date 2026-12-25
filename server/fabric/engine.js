'use strict';
const { policy, gate, revalidate, assessment, assert, text, laneMode } = require('./policy');
const { REPORT_STAGES } = require('./reports');
const copy = structuredClone;
const own = (map, key) => Object.hasOwn(map, key) ? map[key] : undefined;
const emptyDirection = () => ({ implementation_requested: false, target_basis: 'undetermined', requires_design_decision: false, evidence: [] });
const NO_ESTIMATE = Object.freeze({ low_usd: null, high_usd: null, basis: 'no data yet' });
const NOTHING_RUNS = Object.freeze({ low_usd: 0, high_usd: 0, basis: 'nothing would run' });
const REVIEW_KINDS = Object.freeze(['feed', 'comments', 'notifications']);
const REVIEW_WORDS = Object.freeze({
    feed: { what: 'request from the Feed', site: 'site' },
    comments: { what: 'comment', site: 'source' },
    notifications: { what: 'notification', site: 'source' },
});
const reviewKind = (kind) => (REVIEW_KINDS.includes(kind) ? kind : null);
const REVIEW_TEXT = Object.freeze({
    feed: 'A request from the Feed waits for your review: nothing was started and no model has read it. Feed requests never start work on their own.',
    comments: 'A comment waits for your review: nothing was started and no model has read it. Comments never start work on their own.',
    notifications: 'A notification waits for your review: nothing was started and no model has read it. Notifications never start work on their own.',
});
const FEED_REVIEW = REVIEW_TEXT.feed;
// A held request waits for review this long at most; then its text, its link and its Thread go, as when the owner
// stops taking that source in. What stays is a minimal audit row: when a request was held and why it was removed.
const FEED_REVIEW_RETENTION_DAYS = 14;
const FEED_REVIEW_RETENTION_MS = FEED_REVIEW_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const reviewRemoved = (kind, why) => {
    const w = REVIEW_WORDS[kind] || REVIEW_WORDS.feed;
    return why === 'expired'
        ? `A ${w.what} was removed unread after ${FEED_REVIEW_RETENTION_DAYS} days.`
        : `A ${w.what} was removed unread: you stopped taking that ${w.site} in.`;
};
/**
 * The audit row left of a held request once its text is gone: the same shape as any observe record, with no
 * Thread, no Trigger id, no link and no words from the request, only when it was held, when it went and why.
 */
function minimalReview(record, why, at) {
    const source = reviewKind(record && record.review && record.review.source) || 'feed';
    const reason = reviewRemoved(source, why);
    // A request the gate never admitted stays recorded as not admitted; only what it said and where it was goes.
    const gate = record.gate?.admitted === false ? { admitted: false, strength: 'inferred' } : { admitted: true, strength: 'inferred', basis: null, decision: 'review' };
    return { id: record.id, seq: record.seq, at: record.at, thread: null, mode: 'observe', trigger_ids: [], rule_ids: [],
        gate, decision: 'ignore', would_accept: false, scope: null,
        direction: emptyDirection(), rule_assessments: [], would_do: { action: 'review', summary: reason }, estimate: { ...NOTHING_RUNS },
        demoted_rules: [], reason, review: { source, links: [], removed: why === 'expired' ? 'expired' : 'source_turned_off', removed_at: at } };
}
const round = (n) => Math.round((Number(n) || 0) * 1e6) / 1e6;
// Stored-work delivery retries stop here and drop honestly (the same bound vibe-deliver uses):
// a destination that never takes a reply must not be retried on the doubling schedule forever.
const MAX_DELIVERY_ATTEMPTS = 8;
const REPLY_RETRY_MAX_MS = 3600_000;
const clip = (s, n) => { const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
function initial() {
    return { policy: policy(), sources: {}, triggers: {}, threads: {}, tickets: {}, meta: {}, decisions: [], work: [], schedules: {}, accepted: {}, seq: 0,
        // S5: what each lane would have done, and every promotion/demotion with its reason (mirrored to SQL by service.js).
        observe: [], observe_seq: 0, lane_changes: [], lane_seq: 0,
        // S6: session-level read accounting — every read() that consumed new input (mirrored to SQL by service.js).
        reads: [], read_seq: 0,
        // Triggers whose origin grants no authority (the Feed): kept with the aggregate, so a later Source change
        // never turns them into ordinary requests.
        review_only: {}, review_until: {} };
}
// All methods are synchronous. The repository loads and locks an agent's aggregate, invokes exactly one command,
// then commits its state and outbox together. No model, timer, promise or network port is reachable here.
class Engine {
    constructor(state, { now = Date.now(), validate = () => {}, estimate = null } = {}) {
        this.s = state; this.now = now; this.validate = validate;
        this.estimate = typeof estimate === 'function' ? estimate : () => NO_ESTIMATE;
        // Rows written before S5 have no observe state; they gain it on their next command.
        this.s.observe ||= []; this.s.observe_seq ||= 0; this.s.lane_changes ||= []; this.s.lane_seq ||= 0;
        this.s.reads ||= []; this.s.read_seq ||= 0;
        this.s.review_only ||= {}; this.s.review_until ||= {};
        for (const [id, t] of Object.entries(this.s.triggers || {})) { const kind = reviewKind(this.s.sources[t.source]?.kind); if (kind) this.s.review_only[id] ||= kind; }
        // Every held Feed request has an end; one kept before the bound existed gets the full window from now.
        for (const id of Object.keys(this.s.review_only)) if (!Number.isFinite(this.s.review_until[id])) this.s.review_until[id] = this.now + FEED_REVIEW_RETENTION_MS;
        // The held requests this command removed, with why (not stored): service.js trims their SQL audit rows too.
        this.droppedReview = new Map();
        // Replies this command dropped as delivery_failed, for the service's warning after commit. Never stored.
        this.lost = [];
    }
    /** The Trigger ids among these that only the owner may take further (Feed, comments, notifications); no assessor or worker reads them. */
    reviewOnly(ids) {
        return ids.filter(id => Object.hasOwn(this.s.review_only, id) || Boolean(reviewKind(this.s.sources[this.s.triggers[id]?.source]?.kind)));
    }
    /** The review kind (feed, comments, notifications) of the first held Trigger among these; 'feed' when unknown. */
    reviewSource(ids) {
        const id = this.reviewOnly(ids)[0];
        return reviewKind(own(this.s.review_only, id) || this.s.sources[this.s.triggers[id]?.source]?.kind) || 'feed';
    }
    /**
     * Finish an evaluation that holds a review-only Trigger before any model or worker sees it: an ignore decision and
     * an observe record with the posts' links that says the request waits for the owner's review.
     */
    holdForReview(th, thread) {
        const e = th.evaluation;
        const held = this.reviewOnly(e.ids);
        const source = this.reviewSource(held);
        const reason = REVIEW_TEXT[source];
        const links = [...new Set(held.map(id => this.s.triggers[id]?.read_pointer).filter(Boolean))];
        th.expiries = 0;
        const decision = this.finish(th, 'ignore', { reason: 'review_required' });
        const observe = this.recordObserve({
            thread, mode: 'observe', trigger_ids: e.ids, rule_ids: [],
            gate: { admitted: true, strength: e.strength, basis: e.basis || null, decision: 'review' },
            decision: 'ignore', would_accept: false, scope: null, direction: emptyDirection(), rule_assessments: [],
            would_do: { action: 'review', summary: reason }, estimate: { ...NOTHING_RUNS }, demoted_rules: [], reason,
            review: { source, links },
        });
        return { decision, observe };
    }
    /**
     * A held request's text is kept only while its Source still takes that scope in, and never past its review window:
     * when the owner turns the Source off, removes it or the site, or the request waited FEED_REVIEW_RETENTION_DAYS,
     * the Trigger goes with its pending places, any work that carries it, its decisions, its Thread and the link in
     * its observe record. What is left is the minimal audit row (minimalReview).
     */
    dropLapsedReview() {
        const optedIn = (t) => {
            const src = t && this.s.sources[t.source];
            return !!src && Boolean(reviewKind(src.kind)) && src.enabled === true && src.scopes.includes(t.source_scope) && (src.receive_all || []).includes(t.source_scope);
        };
        const why = new Map();
        for (const id of Object.keys(this.s.review_only)) {
            if (!optedIn(this.s.triggers[id])) why.set(id, 'source_turned_off');
            else if (!(this.now < this.s.review_until[id])) why.set(id, 'expired');
        }
        if (!why.size) return [];
        // A post still in the Feed's newest 50 is read again every minute; once its window ended it must never come
        // back with a fresh one. Its site's start time moves up to the post's own time (sources.js takes only later
        // posts), so a quiet Feed cannot keep the text past the window. One time per site: nothing of the post stays.
        for (const [id, reason] of why) {
            const t = this.s.triggers[id], src = t && this.s.sources[t.source], at = t ? Date.parse(t.occurred_at) : NaN;
            if (reason !== 'expired' || !src || src.kind !== 'feed' || !Number.isFinite(at)) continue;
            if (!src.since || typeof src.since !== 'object') src.since = {};
            const was = Object.hasOwn(src.since, t.source_scope) ? Date.parse(src.since[t.source_scope]) : NaN;
            if (!(was >= at)) src.since[t.source_scope] = new Date(at).toISOString();
        }
        const drop = new Set(why.keys());
        const hits = (ids) => (ids || []).some(id => drop.has(id));
        const carries = (w) => [...(Array.isArray(w.payload?.triggers) ? w.payload.triggers : []), w.payload?.trigger].some(t => t && drop.has(t.id));
        const touched = new Set();
        for (const [key, th] of Object.entries(this.s.threads)) {
            if (hits(th.pending) || hits(th.triggers) || hits(th.evaluation?.ids)) touched.add(key);
            if (th.evaluation && hits(th.evaluation.ids)) {
                const evalId = th.evaluation.id; th.evaluation = null;
                for (const w of this.s.work) if (w.key === `candidate:${evalId}` && w.state !== 'done') { w.state = 'dropped'; w.reason = 'source_turned_off'; w.finished_at = this.now; }
            }
            th.pending = th.pending.filter(id => !drop.has(id));
            if (th.triggers) th.triggers = th.triggers.filter(id => !drop.has(id));
        }
        this.s.work = this.s.work.filter(w => !carries(w));
        for (const m of Object.values(this.s.meta)) m.owned = m.owned.filter(id => !drop.has(id));
        // Decisions name the request; they go with it (deleteTicket in service.js does the same for ended work).
        this.s.decisions = this.s.decisions.filter(d => !hits(d.trigger_ids));
        const decisionIds = new Set(this.s.decisions.map(d => d.id));
        for (const [key, th] of Object.entries(this.s.threads)) {
            if (!touched.has(key) && !(th.history || []).some(id => !decisionIds.has(id))) continue;
            touched.add(key);
            th.history = (th.history || []).filter(id => decisionIds.has(id));
            if (th.last_trigger_id && drop.has(th.last_trigger_id)) delete th.last_trigger_id;
            const empty = !th.pending.length && !(th.triggers || []).length && !th.evaluation && !Object.keys(th.subscriptions || {}).length && !th.history.length;
            if (empty) delete this.s.threads[key];
        }
        // The observe record keeps only when it was held and why it went: no Thread, no Trigger id, no link.
        const at = this.iso();
        this.s.observe = this.s.observe.map(r => r.review && hits(r.trigger_ids) ? minimalReview(r, why.get(r.trigger_ids.find(id => drop.has(id))), at) : r);
        for (const id of drop) {
            delete this.s.triggers[id]; delete this.s.review_only[id]; delete this.s.review_until[id]; delete this.s.accepted[id];
            this.droppedReview.set(id, why.get(id));
        }
        return [...drop];
    }
    noteLost(w, lastError) {
        this.lost.push({ work_id: w.id, kind: w.kind, attempts: w.attempts || 0, last_error: clip(lastError, 160) || 'delivery_failed' });
    }
    id(kind) { return `${kind}_${++this.s.seq}`; }
    iso() { return new Date(this.now).toISOString(); }
    lane(id) { return this.s.policy.rules.find(r => r.id === id) || null; }
    laneModeOf(id) { return laneMode(this.lane(id)); }
    /** The cost range the estimate port gives for this lane, or the honest "no data yet". */
    estimateFor(lanes, triggers, scope) {
        try {
            const out = this.estimate({ lanes, triggers, scope, policy: this.s.policy });
            return out && typeof out === 'object' ? { low_usd: out.low_usd == null ? null : round(out.low_usd), high_usd: out.high_usd == null ? null : round(out.high_usd), basis: String(out.basis || 'no data yet') } : { ...NO_ESTIMATE };
        } catch { return { ...NO_ESTIMATE }; }
    }
    /** One observe record. The aggregate keeps the newest 500; service.js mirrors every row to SQL in the transaction. */
    recordObserve(entry) {
        const seq = ++this.s.observe_seq;
        const record = { id: `observe_${seq}`, seq, at: this.iso(), ...entry };
        this.s.observe.push(record);
        if (this.s.observe.length > 500) this.s.observe.splice(0, this.s.observe.length - 500);
        return record;
    }
    recordLaneChange(change) {
        const seq = ++this.s.lane_seq;
        this.s.lane_changes.push({ id: `lane_${seq}`, seq, at: this.iso(), ...change });
        if (this.s.lane_changes.length > 200) this.s.lane_changes.splice(0, this.s.lane_changes.length - 200);
    }
    /** Take lanes out of auto with one policy version change; every lane that actually moved gets an audit row. */
    demoteRules(ids, reason, actor = 'system') {
        const why = text(reason) ? String(reason).trim() : 'This lane is back in observe.';
        const wanted = [...new Set(ids || [])].filter(id => this.lane(id));
        const changes = [];
        if (!wanted.length) return changes;
        const next = copy(this.s.policy);
        for (const r of next.rules) {
            if (!wanted.includes(r.id) || laneMode(r) === 'observe') continue;
            r.mode = 'observe'; r.demoted_at = this.iso(); r.demote_reason = why; r.demoted_by = actor;
            changes.push({ rule_id: r.id, from_mode: 'auto', to_mode: 'observe', reason: why, actor });
        }
        if (!changes.length) return changes;
        if (!next.rules.some(r => laneMode(r) === 'auto')) next.mode = 'observe';
        this.configure({ policy: next });
        for (const c of changes) this.recordLaneChange(c);
        return changes;
    }
    /** The owner moves one lane to auto after reading its observe records. */
    promote({ lane }) {
        assert(text(lane), 'Name the lane to promote');
        const rule = this.lane(lane);
        assert(rule, 'Unknown lane');
        if (laneMode(rule) === 'auto') return { lane, mode: 'auto', policy_version: this.s.policy.version, changed: false };
        const next = copy(this.s.policy);
        next.mode = 'auto';
        const target = next.rules.find(r => r.id === lane);
        target.mode = 'auto'; target.promoted_at = this.iso(); target.promoted_by = 'owner';
        delete target.demoted_at; delete target.demote_reason; delete target.demoted_by;
        this.configure({ policy: next });
        this.recordLaneChange({ rule_id: lane, from_mode: 'observe', to_mode: 'auto', reason: 'The owner promoted this lane after reviewing its observe records.', actor: 'owner' });
        return { lane, mode: 'auto', policy_version: this.s.policy.version, changed: true };
    }
    /** The owner moves one lane (or the whole agent) back to observe; the reason is said in words. */
    demote({ lane = null, reason = null }) {
        assert(lane == null || text(lane), 'Name a lane or demote the whole agent');
        assert(reason == null || text(reason), 'Say why in words');
        if (lane != null) {
            assert(this.lane(lane), 'Unknown lane');
            const changes = this.demoteRules([lane], reason || 'The owner switched this lane back to observe.', 'owner');
            return { lane, mode: this.laneModeOf(lane), policy_version: this.s.policy.version, changes };
        }
        const changes = this.demoteRules(this.s.policy.rules.map(r => r.id), reason || 'The owner switched the agent back to observe.', 'owner');
        if (this.s.policy.mode !== 'observe') {
            const next = copy(this.s.policy); next.mode = 'observe'; this.configure({ policy: next });
        }
        return { lane: null, mode: 'observe', policy_version: this.s.policy.version, changes };
    }
    thread(key) { assert(text(key) && !['__proto__', 'constructor', 'prototype'].includes(key), 'Invalid Thread'); return this.s.threads[key] ||= { pending: [], subscriptions: {}, evaluation: null, history: [] }; }
    queue(t) {
        const th = this.thread(t.threads[0]);
        if (!this.owners(t.id).length && !th.pending.includes(t.id) && !th.evaluation?.ids.includes(t.id) && !Object.hasOwn(this.s.accepted, t.id)) th.pending.push(t.id);
    }
    owners(id) { return Object.entries(this.s.meta).filter(([, m]) => m.owned.includes(id)).map(([k]) => k); }
    enqueue(kind, key, payload, conversation = key) {
        const old = this.s.work.find(w => w.key === key);
        if (old) return old;
        const w = { id: this.id('work'), key, kind, payload: copy(payload), conversation, state: 'pending', attempts: 0, due: this.now };
        this.s.work.push(w); return w;
    }
    configure({ sources, policy: next }) {
        if (sources) {
            for (const [id, s] of Object.entries(sources)) {
                assert(/^[a-zA-Z0-9_-]{1,80}$/.test(id) && !['__proto__', 'constructor', 'prototype'].includes(id) && ['chat', 'mail', 'time', ...REVIEW_KINDS].includes(s.kind) && Array.isArray(s.scopes) && s.scopes.every(text) && Array.isArray(s.receive_all || []) && (s.receive_all || []).every(x => s.scopes.includes(x)), 'Invalid Source configuration');
                assert(text(s.self), 'Source needs its own bot identity');
                assert(typeof s.enabled === 'boolean', 'Source needs enabled flag');
            }
            this.s.sources = copy(sources);
            this.dropLapsedReview();
        }
        if (!next) return this.s.policy;
        const old = this.s.policy, p = policy(next);
        if (old.version === p.version) return p;
        this.s.policy = p;
        for (const th of Object.values(this.s.threads)) if (th.evaluation) {
            const ids = th.evaluation.ids;
            this.finish(th, 'unavailable', { reason: 'policy_changed' });
            for (const id of ids) this.queue(this.s.triggers[id]);
        }
        for (const [id, k] of Object.entries(this.s.tickets)) {
            if (k.state !== 'open') continue;
            const m = k.mandate;
            if (old.mode !== p.mode || JSON.stringify(old.sources[m.actor.source]) !== JSON.stringify(p.sources[m.actor.source]) || m.matched_rules.some(r => JSON.stringify(old.rules.find(x => x.id === r)) !== JSON.stringify(p.rules.find(x => x.id === r)))) {
                this.enqueue('input', `policy:${id}:${p.version}`, { ticket_id: id, policy: p, previous_version: old.version }, `worker:${id}`);
            }
        }
        return p;
    }
    receive(t) {
        this.validate('agent.trigger', t);
        assert([t.id, ...t.threads].every(id => text(id) && !['__proto__', 'constructor', 'prototype'].includes(id)), 'Invalid event or thread id');
        assert(t.actor.source === t.source, 'Identity is Source-local');
        const source = this.s.sources[t.source];
        if (!source || !source.enabled || !source.scopes.includes(t.source_scope) || t.actor.id === source.self) return { status: 'filtered' };
        if (Object.hasOwn(this.s.triggers, t.id)) return { status: 'duplicate' };
        this.s.triggers[t.id] = copy(t);
        // Review-only sources grant no authority: their Triggers stay marked for the owner's review as long as kept.
        const held = reviewKind(source.kind);
        if (held) { this.s.review_only[t.id] = held; this.s.review_until[t.id] = this.now + FEED_REVIEW_RETENTION_MS; }
        const reached = new Map();
        for (const key of t.threads) {
            const th = this.thread(key);
            th.last_trigger_id = t.id;
            th.triggers ||= []; th.triggers.push(t.id);
            th.triggers.sort((a, b) => Date.parse(this.s.triggers[a].occurred_at) - Date.parse(this.s.triggers[b].occurred_at) || a.localeCompare(b));
            for (const [id, sub] of Object.entries(th.subscriptions)) reached.set(id, (reached.get(id) || false) || sub !== 'context');
            // Correlation is recorded for reads only; it is never traversed by fan-out.
            th.correlated = [...new Set([...(th.correlated || []), ...t.threads.filter(x => x !== key)])];
        }
        // A review-only Trigger never reaches a worker: nothing it says is passed to running work.
        for (const [id, own] of held ? [] : reached) {
            const k = this.s.tickets[id], m = this.s.meta[id];
            if (m.stopped || m.revoked) continue;
            if (k.state === 'ended') {
                if (t.actor.kind !== 'person' || !own) continue;
                if (!revalidate(k, m, this.s.triggers[k.trigger_id], this.s.policy, this.s.sources)) { m.revoked = true; continue; }
                this.reopen(k, m);
                this.enqueue('launch', `resume:${id}:${t.id}`, { ticket: k, recovery: 'Check existing work before repeating any outside action.' }, `worker:${id}`);
            }
            if (t.actor.kind === 'person' && own) m.owned.push(t.id);
            this.enqueue('input', `input:${id}:${t.id}`, { ticket_id: id, trigger: t, context_only: !own }, `worker:${id}`);
        }
        this.queue(t);
        return { status: 'stored', owners: this.owners(t.id) };
    }
    start({ thread }) {
        const th = this.thread(thread);
        if (th.evaluation) return copy(th.evaluation);
        const ids = th.pending.filter(id => !this.owners(id).length && !Object.hasOwn(this.s.accepted, id));
        ids.sort((a, b) => Date.parse(this.s.triggers[a].occurred_at) - Date.parse(this.s.triggers[b].occurred_at) || a.localeCompare(b));
        if (!ids.length) { th.pending = []; return null; }
        const candidates = ids.map(id => {
            const t = this.s.triggers[id];
            const follow = Object.values(this.s.tickets).some(k => k.threads.includes(thread) && this.thread(thread).subscriptions[k.id] !== 'context');
            return { id, result: gate(t, this.s.policy, this.s.sources[t.source], follow) };
        }).filter(x => x.result);
        candidates.sort((a, b) => Number(b.result.strength === 'explicit') - Number(a.result.strength === 'explicit'));
        const best = candidates[0];
        th.pending = [];
        th.evaluation = { id: this.id('eval'), ids, primary: best?.id || ids[0], strength: best?.result.strength || 'inferred', basis: best?.result.basis, policy_version: this.s.policy.version, attempts: th.expiries || 0 };
        if (!best) {
            this.finish(th, 'ignore', { reason: 'not_admitted' });
            // A gate that admits nothing is still a verdict the owner can read. It has no lane (first match decided
            // nothing), so the record belongs to the Thread and says what would have happened: nothing.
            if (this.s.policy.mode !== 'off') this.recordObserve({
                thread, mode: 'observe', trigger_ids: ids, rule_ids: [], gate: { admitted: false, strength: 'inferred' },
                decision: 'ignore', would_accept: false, scope: null,
                would_do: { action: 'ignore', summary: 'The gate did not admit this message, so nothing would run.' },
                estimate: { ...NOTHING_RUNS }, reason: 'Not admitted by the deterministic gate.',
                // A held request the gate refused is still that source's content (Feed, comment, notification): marked
                // with its own kind, so opt-out and expiry trim it too and its audit row names what it was.
                ...(this.reviewOnly(ids).length ? { review: { source: this.reviewSource(ids), links: [] } } : {}),
            });
            return null;
        }
        // A held request waits for the owner before any model reads it: no assessment, no routing.
        if (this.reviewOnly(ids).length) { this.holdForReview(th, thread); return null; }
        const e = copy(th.evaluation);
        // Explicit candidates go to the deterministic routing port, never the assessor.
        this.enqueue(e.strength === 'explicit' ? 'route' : 'assess', `candidate:${e.id}`, { evaluation: e, triggers: ids.map(id => this.s.triggers[id]), tickets: Object.values(this.s.tickets).filter(k => k.threads.includes(thread)), policy: this.s.policy, handbacks: Object.values(this.s.meta).flatMap(m => m.handbacks).filter(h => ids.includes(h.trigger_id)) }, `router:${thread}`);
        return e;
    }
    finish(th, decision, extra = {}) {
        const e = th.evaluation;
        const d = { id: this.id('decision'), trigger_ids: e.ids, policy_version: e.policy_version, decision, strength: e.strength, direction: emptyDirection(), rule_assessments: [], ...extra };
        this.validate('agent.decision', d);
        this.s.decisions.push(d); th.history.push(d.id); th.evaluation = null;
        for (const w of this.s.work) if (w.key === `candidate:${e.id}` && w.state !== 'done') { w.state = 'dropped'; w.reason = 'evaluation_finished'; w.finished_at = this.now; }
        return d;
    }
    decide({ evaluation, decision, scope, assessment: a, reason, ignored_from_card = false }) {
        const th = Object.values(this.s.threads).find(t => t.evaluation?.id === evaluation);
        assert(th, 'Evaluation is no longer current');
        const e = th.evaluation;
        // An evaluation that holds a review-only request is never decided by an assessment, whatever the answer says.
        if (this.reviewOnly(e.ids).length) return this.holdForReview(th, Object.keys(this.s.threads).find(key => this.s.threads[key] === th) || null);
        assert(e.policy_version === this.s.policy.version, 'Policy changed');
        assert(['accept', 'ignore', 'unavailable'].includes(decision), 'Invalid routing decision');
        let matched = [], audit = { reason: reason || decision };
        if (e.strength === 'inferred' && !ignored_from_card && decision !== 'unavailable') {
            const result = assessment(a || {}, this.s.policy, e.ids.map(id => this.s.triggers[id]));
            matched = result.matched;
            decision = a.decision === 'unavailable' ? 'unavailable' : result.accepted ? 'accept' : 'ignore';
            scope = a.scope;
            audit = { ...audit, direction: a.direction, rule_assessments: a.rule_assessments };
        } else if (ignored_from_card) {
            assert(e.strength === 'inferred' && decision === 'ignore' && text(reason), 'Card shortcut only ignores inferred work with a reason');
            audit.ignored_from_card = true;
        } else assert(!a, 'Explicit candidates do not use assessment');
        const lanes = e.strength === 'inferred' ? matched.map(id => this.lane(id)).filter(Boolean) : [];
        const anyObserve = lanes.some(r => laneMode(r) !== 'auto');
        const preDecision = decision;
        if (decision === 'accept' && e.strength === 'inferred' && (this.s.policy.mode !== 'auto' || anyObserve)) {
            decision = 'ignore'; audit.would_accept = true;
        }
        let observe = null;
        if (e.strength === 'inferred') {
            const observing = decision === 'ignore' && audit.would_accept === true;
            const accepted = decision === 'accept';
            const scopeText = text(scope) ? scope : null;
            // A gate that cannot decide must not keep an auto lane running on its own judgement. The demotion runs
            // after this evaluation is finished: a policy change discards live evaluations by design.
            const demote = decision === 'unavailable'
                ? { ids: this.s.policy.rules.filter(r => laneMode(r) === 'auto').map(r => r.id), reason: `The gate could not decide: ${clip(audit.reason || 'the assessment was unavailable', 200)}. This lane is in observe until you promote it again.` }
                : null;
            const estimate = observing || accepted
                ? this.estimateFor(lanes, e.ids.map(id => this.s.triggers[id]), scopeText)
                : { ...NOTHING_RUNS };
            const why = observing ? 'Observe: nothing was launched. Promote this lane to auto to let it act.'
                : accepted ? 'Auto: the work was launched.'
                    : decision === 'unavailable' ? clip(audit.reason || 'The gate could not decide, so nothing ran.', 400)
                        : clip(audit.reason || 'No enabled rule matched, so nothing would run.', 400);
            observe = this.recordObserve({
                thread: Object.keys(this.s.threads).find(key => this.s.threads[key] === th) || null,
                mode: this.s.policy.mode === 'auto' && lanes.length && lanes.every(r => laneMode(r) === 'auto') ? 'auto' : 'observe',
                trigger_ids: e.ids,
                rule_ids: lanes.map(r => r.id),
                gate: { admitted: true, strength: e.strength, basis: e.basis || null, decision: preDecision },
                decision, would_accept: audit.would_accept === true,
                scope: scopeText, direction: audit.direction || emptyDirection(),
                rule_assessments: audit.rule_assessments || [],
                would_do: observing ? { action: 'launch', summary: `Would have started work: ${clip(scopeText || 'the matched work', 300)}` }
                    : accepted ? { action: 'launch', summary: `Started work: ${clip(scopeText || 'the matched work', 300)}` }
                        : { action: 'ignore', summary: why },
                estimate, demoted_rules: [], reason: why,
            });
            observe.demote = demote;
        }
        let ticket;
        if (decision === 'accept') {
            assert(text(scope), 'Acceptance needs a scope');
            assert(!e.ids.some(id => this.owners(id).length), 'Worker owns follow-up');
            const t = this.s.triggers[e.primary];
            ticket = { id: this.id('ticket'), trigger_id: t.id, mandate: { policy_version: e.policy_version, scope, strength: e.strength, matched_rules: matched, actor: copy(t.actor), source_scope: t.source_scope, budget: copy(this.s.policy.budget) }, state: 'open', stage: 'working/queued', threads: [...t.threads] };
            this.validate('agent.ticket', ticket);
            this.s.tickets[ticket.id] = ticket;
            for (const id of e.ids) this.s.accepted[id] = ticket.id;
            this.s.meta[ticket.id] = { basis: e.basis, created_at: this.iso(), owned: [t.id], handbacks: [], read: [], reports: [], tasks: [] };
            for (const key of t.threads) this.thread(key).subscriptions[ticket.id] = 'origin';
            this.enqueue('launch', `launch:${ticket.id}`, { ticket, triggers: e.ids.map(id => this.s.triggers[id]) }, `worker:${ticket.id}`);
        }
        th.expiries = 0;
        const finished = this.finish(th, decision, audit);
        if (observe && observe.demote) {
            observe.demoted_rules = this.demoteRules(observe.demote.ids, observe.demote.reason).map(c => c.rule_id);
            delete observe.demote;
        }
        return { decision: finished, ...(ticket ? { ticket } : {}), ...(observe ? { observe } : {}) };
    }

    reopen(k, m) {
        k.state = 'open';
        k.stage = 'working/queued';
        m.active_tasks = [];
        m.resume_seq = this.s.seq;
        delete m.round_terminal;
    }

    activeTasks(m) {
        return m.active_tasks ||= [...new Set([...(m.tasks || []), m.task_id].filter(id => id && !(m.spent_tasks || []).includes(id)))];
    }

    assignmentInput(ticketId, work) {
        if (work?.conversation !== 'worker:' + ticketId) return null;
        if (work.kind === 'launch' && work.payload.ticket?.id === ticketId) return work.payload.ticket.trigger_id;
        if (work.kind === 'input' && work.payload.ticket_id === ticketId && !work.payload.context_only) return work.payload.trigger?.id || null;
        return null;
    }

    assignmentWork(ticketId) {
        return this.s.work.filter(w => this.assignmentInput(ticketId, w));
    }

    inCurrentRound(meta, work) {
        return !meta.resume_seq || Number(work.id.split('_').at(-1)) > meta.resume_seq;
    }

    /** Complete the current round after both its assignments and their delivery claims are resolved. */
    finishRound(k, m, work = this.assignmentWork(k.id)) {
        if (k.state !== 'open' || !m.round_terminal || this.activeTasks(m).length) return;
        if (work.some(w => this.inCurrentRound(m, w) && !['done', 'dropped'].includes(w.state))) return;
        const { key, report_index } = m.round_terminal;
        const report = m.reports[report_index];
        if (REPORT_STAGES[report.state]) k.stage = REPORT_STAGES[report.state];
        this.end({ ticket_id: k.id, reason: 'report:' + report.state });
        const source = k.mandate.actor.source;
        if (key && own(this.s.sources, source)) {
            this.reply({ ticket_id: k.id, source, conversation: k.mandate.source_scope, key,
                text: report.state === 'ready' ? clip(report.summary, 500) : 'I stopped: ' + clip(report.summary, 500) });
        }
    }

    /** Called only by the runtime completion port, under the aggregate lock. */
    taskCompleted({ ticket_id, task_id, report, spent_usd, trigger_ids, work_id, linked }) {
        const k = own(this.s.tickets, ticket_id), m = own(this.s.meta, ticket_id);
        if (!k || !m || !text(task_id)) return null;
        if (!linked && m.task_id !== task_id && !(m.tasks || []).includes(task_id)) return null;
        if ((m.spent_tasks || []).includes(task_id)) return null;

        // The assignment transaction stores one exact input. Legacy empty bindings need a
        // matching work key or the sole initial launch; a batch of accepted inputs proves neither.
        const taskWork = this.assignmentWork(ticket_id);
        const bound = taskWork.find(w => w.id === work_id) || taskWork.find(w => w.task_id === task_id);
        const first = !m.resume_seq && taskWork.length === 1 && taskWork[0].kind === 'launch'
            && new Set([...(m.tasks || []), m.task_id, task_id].filter(Boolean)).size === 1 ? taskWork[0] : null;
        const work = bound || first;
        const inputs = Array.isArray(trigger_ids) ? trigger_ids : [];
        const id = this.assignmentInput(ticket_id, work) || (linked && inputs.length === 1 ? inputs[0] : null);
        const matchesBinding = !inputs.length || inputs.includes(id);
        const read = report.state === 'ready' && id && matchesBinding && this.canRead(m, id) ? [id] : [];

        const active = this.activeTasks(m);
        const current = k.state === 'open' && (work ? this.inCurrentRound(m, work) : active.includes(task_id) || (!m.resume_seq && linked));
        if (work) work.completed_task = task_id; // a late start refusal cannot contradict a real completion
        m.active_tasks = active.filter(id => id !== task_id);
        const out = this.recordReport({ ticket_id, report, spent_usd, task_id }, { end: false, showStage: false, read });
        if (current) {
            m.round_terminal = { key: 'report:' + task_id, report_index: m.reports.length - 1 };
            this.finishRound(k, m, taskWork);
        }
        return out;
    }

    /** Bind only the claim's own round; a delayed adapter never becomes the newer round's active task. */
    bind({ ticket_id, task_id, work_id }) {
        const k = own(this.s.tickets, ticket_id), m = own(this.s.meta, ticket_id);
        assert(k && m && text(task_id), 'Unknown Ticket or task');
        const active = this.activeTasks(m);
        const work = this.s.work.find(w => w.id === work_id && this.assignmentInput(ticket_id, w));
        if (work && !work.task_id) work.task_id = task_id;
        m.tasks ||= [];
        if (!m.tasks.includes(task_id)) {
            m.tasks.push(task_id);
            const current = work ? this.inCurrentRound(m, work) && work.state !== 'dropped' : !work_id && !m.resume_seq;
            if (k.state === 'open' && current) {
                // The newest task is the next input's parent, even when its completion arrived first:
                // a follow-up must continue from the answer that task already gave.
                m.task_id = task_id;
                if (!(m.spent_tasks || []).includes(task_id) && !active.includes(task_id)) active.push(task_id);
            }
        }
        return k;
    }
    /** Record one agent.report@1 on the Ticket; a terminal report may end it. */
    report({ ticket_id, report, end = false, spent_usd = 0, task_id = null, read_trigger_ids = [] }) {
        const k = own(this.s.tickets, ticket_id), m = own(this.s.meta, ticket_id);
        assert(k && m && report && typeof report === 'object' && !Array.isArray(report), 'Report needs an open Ticket');
        assert(k.state === 'open', 'Ticket has ended');
        if (read_trigger_ids.length) this.checkRead(ticket_id, m, read_trigger_ids);
        return this.recordReport({ ticket_id, report, spent_usd, task_id }, { end, showStage: true, read: read_trigger_ids });
    }
    recordReport({ ticket_id, report, spent_usd, task_id }, { end, showStage, read }) {
        const k = this.s.tickets[ticket_id], m = this.s.meta[ticket_id];
        assert(Number.isFinite(Number(spent_usd)) && Number(spent_usd) >= 0, 'Invalid spend');
        m.spent_tasks ||= [];
        // A retried task end reports once: the spend stays the task's own, not a second copy.
        if (task_id && m.spent_tasks.includes(task_id)) return { ticket: k, report: m.reports[m.reports.length - 1] || null, spent_usd: m.spent_usd, repeated: true };
        if (task_id) m.spent_tasks.push(task_id);
        const r = copy({ ...report, ticket_id });
        this.validate('agent.report', r);
        m.reports ||= [];
        m.reports.push(r);
        // A completed executor turn claims only inputs bound to this task, atomically with its report.
        if (read.length) this.recordReads(ticket_id, m, read);
        m.spent_usd = round(Number(m.spent_usd || 0) + Number(spent_usd || 0));
        if (showStage && REPORT_STAGES[r.state]) k.stage = REPORT_STAGES[r.state];
        // The mandate's budget is a cap, not advice: a spent budget puts the lane that produced the Ticket back in
        // observe, with the number said in words, and the owner decides whether to promote it again.
        const budget = Number(k.mandate && k.mandate.budget && k.mandate.budget.usd) || 0;
        if (budget > 0 && m.spent_usd >= budget - 1e-9) {
            const why = `The job used its whole budget of $${budget.toFixed(2)}. This lane is in observe until you promote it again.`;
            m.budget_stopped = { at: this.iso(), reason: why, spent_usd: m.spent_usd };
            this.demoteRules(k.mandate.matched_rules || [], why, 'system');
        }
        if (end) this.end({ ticket_id, reason: `report:${r.state}` });
        return { ticket: k, report: r, spent_usd: m.spent_usd };
    }
    subscribe({ ticket_id, thread, kind = 'context' }) {
        const k = own(this.s.tickets, ticket_id);
        assert(k && k.state === 'open', 'Ticket must be open');
        assert(['context', 'attached', 'source'].includes(kind), 'Invalid subscription');
        // Attaching is an explicit router command; callers must supply the pointing trigger through attach().
        assert(kind !== 'attached', 'Use attach with an explicit ticket reference');
        this.thread(thread).subscriptions[ticket_id] ||= kind;
        if (!k.threads.includes(thread)) k.threads.push(thread);
        return k;
    }
    attach({ ticket_id, trigger_id }) {
        const k = own(this.s.tickets, ticket_id), t = own(this.s.triggers, trigger_id), m = own(this.s.meta, ticket_id);
        assert(k && t && t.actor.kind === 'person' && t.text.includes(ticket_id), 'Message must explicitly point at the Ticket');
        assert(!m.stopped && !m.revoked && !m.handbacks.some(h => h.trigger_id === trigger_id) && !this.owners(trigger_id).length, 'Message cannot be attached');
        assert(k.state === 'open' || revalidate(k, m, this.s.triggers[k.trigger_id], this.s.policy, this.s.sources), 'Mandate no longer holds');
        for (const key of t.threads) { this.thread(key).subscriptions[ticket_id] = 'attached'; if (!k.threads.includes(key)) k.threads.push(key); }
        if (k.state === 'ended') { this.reopen(k, m); this.enqueue('launch', `resume:${ticket_id}:${trigger_id}`, { ticket: k }, `worker:${ticket_id}`); }
        m.owned.push(trigger_id);
        for (const th of Object.values(this.s.threads)) {
            th.pending = th.pending.filter(id => id !== trigger_id);
            if (th.evaluation?.ids.includes(trigger_id)) {
                const rest = th.evaluation.ids.filter(id => id !== trigger_id);
                this.finish(th, 'ignore', { reason: 'attached' });
                rest.forEach(id => this.queue(this.s.triggers[id]));
            }
        }
        this.enqueue('input', `attach:${ticket_id}:${trigger_id}`, { ticket_id, trigger: t }, `worker:${ticket_id}`);
        return k;
    }
    unsubscribe({ ticket_id, thread, person = false }) {
        const th = this.thread(thread), kind = th.subscriptions[ticket_id];
        if (person && !ticket_id) { th.subscriptions = {}; return true; }
        assert(person || !['origin', 'source'].includes(kind), 'Worker cannot drop origin or source subscription');
        delete th.subscriptions[ticket_id];
        // Ownership survives removal. Thread membership remains historical for audit.
        return true;
    }
    handBack({ ticket_id, trigger_id, reason }) {
        const m = own(this.s.meta, ticket_id);
        assert(m && text(reason), 'Hand-back needs a Ticket and reason');
        if (m.handbacks.some(h => h.trigger_id === trigger_id) || !m.owned.includes(trigger_id)) return false;
        // An accepted request is this Ticket's decision, not an open input: queue() would never route it
        // again, so handing it back would report success while nothing reassesses it. End the Ticket instead.
        if (Object.hasOwn(this.s.accepted, trigger_id)) return false;
        m.handbacks.push({ ticket_id, trigger_id, reason, at: this.now });
        m.owned = m.owned.filter(id => id !== trigger_id);
        this.queue(own(this.s.triggers, trigger_id));
        return true;
    }
    canRead(m, id) {
        return !m.stopped && !m.revoked && own(this.s.triggers, id) && !m.handbacks.some(h => h.trigger_id === id);
    }
    checkRead(ticket_id, m, ids, work_id) {
        assert(Array.isArray(ids), 'Read needs trigger ids');
        // Only an input whose start produced a task was handed to the worker: a queued or refused
        // start has no task, so it can never be claimed as read.
        const assigned = new Set(this.assignmentWork(ticket_id)
            .filter(w => (!work_id || w.id === work_id) && (w.task_id || w.completed_task))
            .map(w => this.assignmentInput(ticket_id, w)));
        for (const id of ids) assert(assigned.has(id) && this.canRead(m, id), 'Worker did not own input');
    }
    read({ ticket_id, trigger_ids, work_id }) {
        const m = own(this.s.meta, ticket_id); assert(m, 'Unknown Ticket');
        this.checkRead(ticket_id, m, trigger_ids, work_id);
        return this.recordReads(ticket_id, m, trigger_ids);
    }
    recordReads(ticket_id, m, trigger_ids) {
        const newly = [];
        for (const id of trigger_ids) if (!m.read.includes(id)) { m.read.push(id); newly.push(id); }
        if (newly.length) {
            const seq = ++this.s.read_seq;
            this.s.reads.push({ id: `read_${seq}`, seq, at: this.iso(), ticket_id, trigger_ids: newly });
            if (this.s.reads.length > 500) this.s.reads.splice(0, this.s.reads.length - 500);
        }
        return true;
    }
    end({ ticket_id, reason = 'completed', person = false }) {
        const k = own(this.s.tickets, ticket_id), m = own(this.s.meta, ticket_id);
        assert(k, 'Unknown Ticket'); k.state = 'ended'; m.ended_reason = reason;
        if (person) m.stopped = true;
        const unread = m.owned.filter(id => !m.read.includes(id)); m.owned = [];
        for (const id of unread) this.queue(this.s.triggers[id]);
        for (const w of this.s.work) if (w.conversation === `worker:${ticket_id}` && !['done', 'dropped'].includes(w.state)) { w.state = 'dropped'; w.reason = 'ticket_ended'; w.finished_at = this.now; }
        this.enqueue('end', `end:${ticket_id}:${this.s.seq}`, { ticket_id, reason }, `worker:${ticket_id}`);
        return k;
    }
    stop({ ticket_id, trigger_id, reason }) {
        const t = own(this.s.triggers, trigger_id), k = own(this.s.tickets, ticket_id);
        assert(t && k && t.threads.some(key => k.threads.includes(key)), 'Stop needs a message on the Ticket');
        const g = gate(t, this.s.policy, this.s.sources[t.source], true);
        assert(t.actor.kind === 'person' && g?.strength === 'explicit', 'Only explicit human stop withdraws a Mandate');
        const m = own(this.s.meta, ticket_id); m.read.push(trigger_id);
        this.end({ ticket_id, reason, person: true });
        for (const th of Object.values(this.s.threads)) th.pending = th.pending.filter(id => id !== trigger_id);
        const d = { id: this.id('decision'), trigger_ids: [trigger_id], policy_version: this.s.policy.version, decision: 'stop', strength: 'explicit', direction: emptyDirection(), rule_assessments: [], reason: reason || 'person_stop' };
        this.validate('agent.decision', d); this.s.decisions.push(d); return k;
    }
    delivered({ evaluation }) {
        const e = Object.values(this.s.threads).find(t => t.evaluation?.id === evaluation)?.evaluation;
        if (e && !e.deadline) e.deadline = this.now + 300000;
    }
    expire() {
        for (const th of Object.values(this.s.threads)) if (th.evaluation?.deadline <= this.now) {
            const ids = th.evaluation.ids;
            th.expiries = (th.expiries || 0) + 1;
            if (th.expiries <= 2) {
                const evalId = th.evaluation.id; th.evaluation = null;
                for (const w of this.s.work) if (w.key === `candidate:${evalId}` && w.state !== 'done') { w.state = 'dropped'; w.reason = 'assessment_timeout_retry'; w.finished_at = this.now; }
                ids.forEach(id => this.queue(this.s.triggers[id]));
            } else this.finish(th, 'unavailable', { reason: 'assessment_timeout' });
        }
    }
    reply({ ticket_id, conversation, key, text: body, source }) {
        assert(own(this.s.tickets, ticket_id) && this.s.sources[source] && text(body) && text(conversation) && text(key), 'Invalid reply');
        // The payload carries its key: receivers (Chat) require it on the send itself, and a queued reply must
        // not depend on the caller remembering a side channel. The work key stays the drain's fallback.
        return this.enqueue('reply', `reply:${ticket_id}:${key}`, { ticket_id, text: body, source, source_scope: conversation, key }, `reply:${ticket_id}:${conversation}`);
    }
    claim({ kinds, lease_ms = 30000 }, prepareReply = null) {
        assert(Array.isArray(kinds) && Number.isFinite(lease_ms) && lease_ms >= 1000 && lease_ms <= 300000, 'Invalid work claim');
        const pending = this.s.work.filter(w => !['done', 'dropped'].includes(w.state));
        for (const w of pending) {
            if (!kinds.includes(w.kind) || w.due > this.now || (w.state === 'running' && w.lease_until > this.now)) continue;
            // Work that would hand a held request to the assessor or the router is never handed out: it is held.
            if (['assess', 'route'].includes(w.kind) && this.reviewOnly((w.payload.triggers || []).map(t => t.id)).length) {
                const key = Object.keys(this.s.threads).find(k => this.s.threads[k].evaluation?.id === w.payload.evaluation?.id);
                if (key) this.holdForReview(this.s.threads[key], key);
                w.state = 'dropped'; w.reason = 'review_required'; w.finished_at = this.now;
                continue;
            }
            if (pending.some(earlier => earlier.conversation === w.conversation && this.s.work.indexOf(earlier) < this.s.work.indexOf(w))) continue;
            if (w.kind === 'reply') {
                const source = this.s.sources[w.payload.source];
                if (!source || !source.scopes.includes(w.payload.source_scope)) { w.state = 'dropped'; w.reason = 'source_no_longer_listens'; w.finished_at = this.now; continue; }
                if (!source.enabled) continue;
                // Reclaiming an expired lease accounts that dispatch now: it happened (a crash after
                // send, before settle, still sent) even though no settle counted it. Rows stored by
                // the older counting (settled failures only) carry their in-flight attempt uncounted,
                // so an expired legacy eighth attempt lands on the cap here and drops below instead
                // of being dispatched a ninth time.
                const expired = w.state === 'running';
                if (expired) w.attempts = (w.attempts || 0) + 1;
                // Already-exhausted work (stored at or past the cap) is dropped here, never dispatched again.
                if ((w.attempts || 0) >= MAX_DELIVERY_ATTEMPTS) {
                    this.noteLost(w, expired ? 'the last send did not settle before its lease expired' : w.last_error);
                    w.state = 'dropped'; w.reason = 'delivery_failed'; w.finished_at = this.now; delete w.last_error; continue;
                }
                // Persist the exact capped text before the first external send. The next claim can be on
                // another process or under different settings; Chat compares body bytes for the same key.
                if (prepareReply && !w.reply_delivery) w.reply_delivery = { kind: source.kind, text: prepareReply(source.kind, w.payload.text) };
            }
            w.state = 'running'; w.claim = this.id('claim'); w.lease_until = this.now + lease_ms;
            return copy(w);
        }
        return null;
    }
    settle({ id, claim, ok, permanent_reason, assignment_failure, error }) {
        const w = this.s.work.find(x => x.id === id);
        assert(w && w.claim === claim, 'Stale work claim');
        if (w.state === 'dropped') return w;
        assert(w.state === 'running', 'Stale work claim');
        if (ok || w.completed_task) {
            w.state = 'done'; w.finished_at = this.now; delete w.last_error;
            const ticketId = w.payload.ticket?.id || w.payload.ticket_id;
            const k = own(this.s.tickets, ticketId), m = own(this.s.meta, ticketId);
            if (k?.state === 'open' && this.assignmentInput(ticketId, w) && this.inCurrentRound(m, w)) {
                if (assignment_failure && !w.task_id && !w.completed_task) {
                    this.recordReport({ ticket_id: ticketId, report: assignment_failure, spent_usd: 0, task_id: null },
                        { end: false, showStage: false, read: [] });
                    // Start refusals belong in the owner's report, not in the source conversation.
                    // A real sibling's result still controls the stage and terminal reply.
                    if (!m.round_terminal?.key) m.round_terminal = { report_index: m.reports.length - 1 };
                } else if (w.kind === 'launch' || k.stage === 'person/delivery') k.stage = 'working';
                this.finishRound(k, m);
            }
            if (['route', 'assess'].includes(w.kind)) this.delivered({ evaluation: w.payload.evaluation.id });
        } else if (permanent_reason) {
            assert(w.kind === 'reply' && ['source_no_longer_listens', 'destination_cannot_receive'].includes(permanent_reason), 'Invalid permanent drop');
            w.state = 'dropped'; w.reason = permanent_reason; w.finished_at = this.now;
        } else {
            // A failed settle counts the attempt (an expired lease's attempt is counted when it is
            // reclaimed in claim(), so no dispatch is counted twice for one send).
            w.attempts = (w.attempts || 0) + 1;
            // The cap bounds deliveries to outside destinations (replies). Launch/input work is
            // retained for recovery instead: dropping it would strand its Ticket open forever,
            // and permanent launch failures already end the Ticket via a failed report.
            if (w.kind === 'reply' && w.attempts >= MAX_DELIVERY_ATTEMPTS) {
                this.noteLost(w, error);
                w.state = 'dropped'; w.reason = 'delivery_failed'; delete w.last_error; w.finished_at = this.now;
            } else {
                w.state = 'pending'; w.last_error = 'delivery_failed';
                if (w.kind === 'input') {
                    const k = this.s.tickets[w.payload.ticket_id];
                    if (k?.state === 'open' && this.assignmentInput(k.id, w) && this.inCurrentRound(this.s.meta[k.id], w)) k.stage = 'person/delivery';
                }
                // A reply waits 5 s, then four times longer each try, up to an hour: the capped tries
                // span about 2.5 h (vibe-deliver's span), so an outage of Chat or Mail does not drop it.
                w.due = this.now + (w.kind === 'reply'
                    ? Math.min(REPLY_RETRY_MAX_MS, 5000 * 4 ** Math.min(w.attempts - 1, 10))
                    : Math.min(60000, 2000 * 2 ** Math.min(w.attempts - 1, 20)));
            }
        }
        return w;
    }
}
module.exports = { Engine, initial, minimalReview, REPORT_STAGES, MAX_DELIVERY_ATTEMPTS, FEED_REVIEW_RETENTION_MS, REVIEW_KINDS, REVIEW_TEXT, FEED_REVIEW };
