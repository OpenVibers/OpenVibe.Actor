'use strict';
const { createHash } = require('node:crypto');
const { assert, text } = require('./policy');
const key = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const TOPICS = ['chat.message.created', 'chat.dm.created', 'mail.agent_inbox.received'];
// Plugins consume verified Events envelopes only. Source instance bindings are owner configuration, never
// inferred from arbitrary event text. The cursor and resulting Trigger commit in the same transaction.
// A Feed card's link as a Trigger can carry it: feed.item@1 allows any ^https?:// text, agent.trigger@1 a strict URI,
// so an https link is percent-encoded (a non-ASCII slug, a space) and anything else carries no link.
function feedLink(url) {
    try { const u = new URL(String(url || '')); return u.protocol === 'https:' ? u.href : null; } catch { return null; }
}
const plugins = {
    chat(event, source) {
        const p = event.payload || {}, dm = event.event_type === 'chat.dm.created';
        if (!['chat.message.created', 'chat.dm.created'].includes(event.event_type) || p.source_platform || !p.message_id) return null;
        const scope = dm ? `dm:${p.conversation_id}` : p.room?.type === 'global' ? 'global' : `channel:${p.room?.channel_user_id}`;
        if (!source.scopes.includes(scope)) return null;
        const actor = dm ? p.sender_subject : p.user_subject;
        if (!text(actor)) return null;
        // An explicitly bound DM is a Source; it must include the agent's Chat identity as a participant.
        if (dm && (!(p.participants || []).some(x => x.subject === source.self) || !(p.participants || []).some(x => x.subject === source.owner_subject))) return null;
        const mentioned = typeof p.text === 'string' && (source.mentions || []).some(name => p.text.split(/\s+/).some(word => word.replace(/[,:!?]+$/, '') === `@${name}`));
        if (!dm && !mentioned && !(source.receive_all || []).includes(scope)) return null;
        return { event_id: `${event.event_type}:${p.message_id}`, scope, thread: dm ? scope : source.message_threads?.[`message_${p.reply_to_id}`] || `message_${p.reply_to_id || p.message_id}`, actor, kind: p.message_type === 'bot' || p.message_type === 'ai' ? 'bot' : 'person', address: dm ? 'direct' : mentioned ? 'mention' : 'none',
            // DM events intentionally carry identifiers, not private message bodies. Preserve those source facts;
            // an executor reads the message through Chat with its own authorized connection.
            text: dm ? JSON.stringify(p) : p.text, pointer: `https://openvibe.chat/${dm ? `dm/${p.conversation_id}` : `messages/${p.message_id}`}` };
    },
    mail(event, source, letter) {
        if (event.event_type !== 'mail.agent_inbox.received') return null;
        const p = event.payload || {}, scope = `inbox:${p.inbox_id}`;
        if (!source.scopes.includes(scope) || p.owner !== source.owner_subject || p.agent_id !== source.mail_agent || !text(p.message_id) || !text(p.from)) return null;
        if (!letter || !Array.isArray(letter.from) || letter.from.length !== 1 || letter.from[0].trim().toLowerCase() !== p.from.trim().toLowerCase() || letter.spam || letter.owner !== source.owner_subject || letter.agent_id !== source.mail_agent || letter.inbox !== p.inbox) return null;
        return { event_id: p.message_id, scope, thread: letter.references?.[0] || letter.in_reply_to || letter.message_id, actor: p.from.trim().toLowerCase(), kind: 'person', address: 'direct', text: letter.text || JSON.stringify({ message_id: p.message_id, subject: letter.subject || '' }), pointer: `https://openvibe.email/inbox/${encodeURIComponent(p.inbox_id)}/message/${encodeURIComponent(p.message_id)}` };
    },
    // A Feed card (feed.item@1, Network's one feed) is a request to review, never an order: it is never addressed to the
    // agent, so it can only be inferred, and the engine holds every Feed evaluation for the owner before any model reads
    // it (engine.js start). Public posts by a person only, in a site the owner takes in (its scope in receive_all), and
    // posted after the owner last turned that site on (since, set by service.js): never the backlog, never a post from
    // a time the Source was off.
    feed(event, source) {
        if (event.event_type !== 'feed.item') return null;
        const c = event.payload || {}, scope = `feed:${c.site}`;
        if (c.kind !== 'post' || c.visibility || !source.scopes.includes(scope) || !(source.receive_all || []).includes(scope) || !/^usr_[A-Za-z0-9]{6,40}$/.test(c.subject || '') || !text(c.at)) return null;
        const since = source.since && typeof source.since === 'object' && Object.hasOwn(source.since, scope) ? source.since[scope] : null;
        if (!text(since) || !(Date.parse(c.at) > Date.parse(since))) return null;
        const words = [c.title, c.text].map(x => String(x || '').trim()).filter(Boolean).join('\n');
        return { event_id: c.id, scope, thread: c.id, actor: c.subject, kind: 'person', address: 'none', text: words, ...(feedLink(c.url) ? { pointer: feedLink(c.url) } : {}) };
    },
    time(event, source) {
        if (event.event_type !== 'actor.fabric.time' || !source.scopes.includes(event.payload.scope)) return null;
        const p = event.payload;
        return { event_id: `${p.schedule_id}:${p.due}`, scope: p.scope, actor: 'clock', kind: 'system', address: 'none', text: p.text };
    },
};
/**
 * When each site of a Feed Source started taking posts in: a site the owner keeps on keeps its time, a site turned on
 * now (first set-up, back on after the Source or the site was off, or newly in receive_all) starts now, and a site
 * that is off has none. Only the server sets this; a caller's value is never used.
 */
function feedSince(old, next, now) {
    const on = (src, scope) => !!src && src.kind === 'feed' && src.enabled === true && Array.isArray(src.scopes) && src.scopes.includes(scope)
        && Array.isArray(src.receive_all) && src.receive_all.includes(scope);
    const out = {};
    for (const scope of Array.isArray(next.scopes) ? next.scopes : []) {
        if (typeof scope !== 'string' || !on(next, scope)) continue;
        const kept = on(old, scope) && old.since && typeof old.since === 'object' && Object.hasOwn(old.since, scope) ? old.since[scope] : null;
        out[scope] = text(kept) ? kept : now;
    }
    return out;
}
function translate(event, id, source, now, letter) {
    const raw = plugins[source.kind]?.(event, source, letter);
    if (!raw || !text(raw.text) || raw.actor === source.self || !source.enabled) return null;
    return { id: `trigger_${key(id, raw.event_id)}`, source: id, actor: { source: id, id: raw.actor, kind: raw.kind }, source_scope: raw.scope,
        threads: [`thread_${key(id, raw.scope, raw.thread || raw.scope)}`], occurred_at: new Date(event.occurred_at || event.created_at || now).toISOString(), text: raw.text, addresses_agent: raw.address, ...(raw.pointer ? { read_pointer: raw.pointer } : {}) };
}
function receiveEvent(engine, event, letter) {
    const results = [];
    for (const [id, source] of Object.entries(engine.s.sources)) {
        if (source.kind === 'time') continue; // only the local time Source may produce clock events
        const t = translate(event, id, source, engine.now, letter);
        if (t) {
            results.push(engine.receive(t));
            // A Feed Source keeps no cursor: a card id names the post, and its site's start time (since) already
            // says what was taken in, so nothing of a post outlives its Trigger in the Source.
            if (source.kind !== 'feed') source.cursor = event.event_id || event.id || t.id;
            if (source.kind === 'chat' && event.event_type === 'chat.message.created') {
                source.message_threads ||= {};
                const p = event.payload;
                source.message_threads[`message_${p.message_id}`] = source.message_threads[`message_${p.reply_to_id}`] || `message_${p.reply_to_id || p.message_id}`;
            }
        }
    }
    return results;
}
function schedule(engine, spec) {
    const source = engine.s.sources[spec.source];
    assert(source?.kind === 'time' && source.scopes.includes(spec.scope), 'Unknown time Source scope');
    assert(text(spec.id) && !['__proto__', 'constructor', 'prototype'].includes(spec.id) && text(spec.text) && Number.isFinite(spec.due) && spec.due >= engine.now && (spec.interval_ms == null || Number.isSafeInteger(spec.interval_ms) && spec.interval_ms >= 1000), 'Invalid schedule');
    assert(!Object.hasOwn(engine.s.schedules, spec.id), 'Schedules are immutable; cancel and create a new id');
    if (spec.quiet_thread) assert(engine.s.threads[spec.quiet_thread]?.last_trigger_id === spec.since_trigger, 'Quiet condition needs the latest Trigger on its Thread');
    engine.s.schedules[spec.id] = structuredClone(spec); return spec;
}
function tick(engine) {
    for (const s of Object.values(engine.s.schedules)) {
        const source = engine.s.sources[s.source];
        if (s.cancelled || s.finished || s.due > engine.now || !source?.enabled) continue;
        if (s.quiet_thread && engine.s.threads[s.quiet_thread]?.last_trigger_id !== s.since_trigger) { s.cancelled = true; s.reason = 'conversation_changed'; continue; }
        const event = { event_type: 'actor.fabric.time', occurred_at: new Date(s.due).toISOString(), payload: { schedule_id: s.id, due: s.due, scope: s.scope, text: s.text } };
        const trigger = translate(event, s.source, source, engine.now);
        if (trigger) engine.receive(trigger);
        source.cursor = trigger?.id;
        // One occurrence per pass. Catch-up is ordered and bounded; no waiting inside Eval.
        if (s.interval_ms) s.due += s.interval_ms; else s.finished = true;
    }
    // A held Feed request never outlives its review window (engine.js dropLapsedReview): this pass is its clock.
    engine.dropLapsedReview();
    engine.expire();
    for (const thread of Object.keys(engine.s.threads)) engine.start({ thread });
}
module.exports = { plugins, translate, receiveEvent, schedule, tick, feedSince, TOPICS };
