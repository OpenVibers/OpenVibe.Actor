'use strict';
const { createHash } = require('node:crypto');
const { assert, text } = require('./policy');
const key = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
// Sources whose requests only the owner may take further (engine.js REVIEW_KINDS): they keep no cursor.
const REVIEW_ONLY = Object.freeze(['feed', 'comments', 'notifications']);
const TOPICS = ['chat.message.created', 'chat.dm.created', 'mail.agent_inbox.received', 'community.comment.created', 'network.notification.created'];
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
    // A Community comment is a request to review, never an order. The Events payload carries ids, visibility, the
    // author and the public URL, never the comment body; the owner reviews it from the linked thread. Scope is
    // comments:<service> (the service whose item the thread belongs to), and the site must be taken in (receive_all).
    comments(event, source) {
        if (event.event_type !== 'community.comment.created') return null;
        const p = event.payload || {}, ref = p.ref || {}, scope = `comments:${ref.service}`;
        if (!/^[a-z][a-z0-9-]{1,39}$/.test(String(ref.service || '')) || !source.scopes.includes(scope) || !(source.receive_all || []).includes(scope)) return null;
        if (!['public', 'locked'].includes(p.visibility) || !/^\d{1,15}$/.test(String(p.comment_id == null ? '' : p.comment_id))) return null;
        if (typeof p.thread_access_id !== 'string' || !/^cth_[A-Za-z0-9_-]{22}$/.test(p.thread_access_id)) return null;
        const author = p.author && p.author.type === 'user' ? p.author.id : null;
        if (!/^usr_[A-Za-z0-9]{6,40}$/.test(author || '')) return null;
        const where = [ref.service, ref.type, String(ref.id || '').slice(0, 100)].filter(Boolean).join(' ');
        const url = typeof p.url === 'string' && /^https:\/\//.test(p.url) ? p.url : `https://openvibe.community/c/${encodeURIComponent(p.thread_access_id)}`;
        return { event_id: `comment:${p.comment_id}`, scope, thread: p.thread_access_id, actor: author, kind: 'person', address: 'none',
            text: `A new comment on ${where || 'an OpenVibe item'}. Open the comment to read it.`, pointer: url };
    },
    // A Network notification is a request to review for its recipient, never an order. The event carries only badge
    // facts (id, type, category, service), never the notification's title, message or link, so the Trigger holds those
    // facts and the recipient's notifications page. Scope is notifications:<category>; the recipient must be the Source's
    // owner (stamped by service.js from the signed-in owner), so one person's notifications never become another's request.
    notifications(event, source) {
        if (event.event_type !== 'network.notification.created') return null;
        const p = event.payload || {}, who = event.subject && event.subject.type === 'user' ? event.subject.id : null;
        if (!/^usr_[A-Za-z0-9]{6,40}$/.test(who || '') || who !== source.owner_subject) return null;
        const category = String(p.category || ''), scope = `notifications:${category}`;
        if (!/^[a-z][a-z0-9_]{1,31}$/.test(category) || !source.scopes.includes(scope) || !(source.receive_all || []).includes(scope)) return null;
        if (typeof p.notification_id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(p.notification_id)) return null;
        const type = /^[A-Z][A-Z0-9_]{1,63}$/.test(String(p.type || '')) ? String(p.type) : 'GENERIC';
        const service = /^[a-z][a-z0-9-]{1,39}$/.test(String(p.service || '')) ? String(p.service) : '';
        return { event_id: `notification:${p.notification_id}`, scope, thread: p.notification_id, actor: who, kind: 'person', address: 'none',
            text: `A ${type} notification${service ? ` from ${service}` : ''} (${category}). Open your notifications to read it.`,
            pointer: `https://openvibe.network/notifications#${encodeURIComponent(p.notification_id)}` };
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
            // A review-only Source (Feed, comments, notifications) keeps no cursor: an event or card id names the post,
            // comment or notification, so nothing of a held request outlives its Trigger in the Source.
            if (!REVIEW_ONLY.includes(source.kind)) source.cursor = event.event_id || event.id || t.id;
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
