'use strict';

/**
 * A read-only look at an existing session of an outside agent (plan 252): the person names a session of an A2A agent
 * they connected on /connections, and Actor shows its state in that agent's own words, under that agent's own name and
 * session id. Behind ACTOR_HARNESS_SESSION_VIEW, off by default.
 *
 * What it is not: Actor does not take the session over. It asks `tasks/get` once and never sends, stops or changes
 * anything there (no message/send, no tasks/cancel, no write to Actor's own tables either), so the view carries no
 * actions. Only the person's own switched-on A2A connection is asked, with their own sealed key; when that key is stored
 * but cannot be opened, the agent is not asked at all (never without it).
 *
 * An answer is never read as more than it says: an agent that cannot be reached is "not connected", one without
 * tasks/get is "not supported", a refusal is "could not read it", and a state the agent names that A2A does not is
 * "state not known". A connection removed or switched off while Actor asked shows as not connected and the answer is
 * dropped.
 */
const a2a = require('./a2a');
const store = require('./store');

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:~-]{0,199}$/;
const TIMEOUT_MS = 15_000;
const TASK_NOT_FOUND = -32001;   // A2A 0.3 TaskNotFoundError
// A2A 0.3 TaskState → what the page says. Anything else is 'unknown', never a finish.
const STATE = {
    submitted: 'working', working: 'working', 'input-required': 'waiting', 'auth-required': 'needs_sign_in',
    completed: 'done', failed: 'failed', canceled: 'stopped', rejected: 'stopped',
};
const LABEL = {
    working: 'Working', waiting: 'Waiting for an answer there', needs_sign_in: 'Waiting for a sign-in there',
    done: 'Finished', failed: 'Failed', stopped: 'Stopped there', unknown: 'State not known',
    disconnected: 'Not connected', unsupported: 'Not supported', not_found: 'No such session', unreadable: 'Could not read it',
};

const clip = (v, n) => (typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim().slice(0, n) : null);
const isoOf = (v) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null);
const sameConnection = (a, b) => !!(a && b && a.enabled && b.enabled && a.kind === b.kind && a.url === b.url);

/** The view of one session: always read-only, with no actions. */
function viewOf({ conn, sessionId, card = null, state, nativeState = null, contextId = null, updatedAt = null, detail = null }) {
    return {
        read_only: true,
        actions: [],
        connection: { id: conn.id, name: conn.name },
        runtime: { name: clip(card && card.name, 80) || conn.name, version: clip(card && card.version, 40), protocol: clip(card && card.protocolVersion, 20) },
        session: { id: sessionId, context_id: contextId },
        state,
        label: LABEL[state],
        native_state: nativeState,
        updated_at: updatedAt,
        detail,
    };
}

/** The agent's answer about the session → its view. An answer about another session is not this one's. */
function fromTask(conn, sessionId, card, task) {
    if (!task || typeof task !== 'object' || String(task.id) !== sessionId) {
        return viewOf({ conn, sessionId, card, state: 'unreadable', detail: 'The agent answered about a different session.' });
    }
    const native = clip(task.status && task.status.state, 40);
    return viewOf({
        conn, sessionId, card, state: (native && Object.hasOwn(STATE, native) && STATE[native]) || 'unknown', nativeState: native,
        contextId: clip(task.contextId, 200), updatedAt: isoOf(task.status && task.status.timestamp),
    });
}

/**
 * createSessionViewer({ store: s, connectors, config }) → { enabled, read(owner, connectionId, sessionId) }
 *   read → null when the switch is off or the connection is not this person's A2A agent (the page answers 404),
 *          { error } for a session id that is not one, else the view.
 */
function createSessionViewer({ store: s, connectors, config = {} }) {
    const enabled = !!(config.connectors && config.connectors.sessionView);

    async function read(owner, connectionId, sessionId) {
        if (!enabled || !String(owner || '').startsWith('user:')) return null;
        const conn = await store.get(s, owner, String(connectionId || ''));
        if (!conn || conn.kind !== 'a2a') return null;
        const id = String(sessionId == null ? '' : sessionId).trim();
        if (!SESSION_ID.test(id)) return { error: 'A session id is letters, digits and . _ : ~ -, up to 200 of them.' };
        if (!conn.enabled) return viewOf({ conn, sessionId: id, state: 'disconnected', detail: 'This connection is switched off.' });
        // The person's key for this agent. One that is stored but cannot be opened (ACTOR_CONNECTOR_KEY changed or
        // unset) is not "no key": asking without it would show what the agent tells anyone, as if it were their session.
        const sealed = await store.tokenOf(s, owner, conn.id);
        let token = null;
        if (sealed) {
            try { token = connectors.sealer.open(sealed, conn.id); } catch { token = null; }
            if (!token) return viewOf({ conn, sessionId: id, state: 'unreadable', detail: 'Actor could not open the key you gave for this agent, so it did not ask. Add the agent again with its key.' });
        }
        let view;
        try {
            const out = await a2a.sessionStatus(conn.url, { sessionId: id, token, headerName: conn.headerName, timeoutMs: TIMEOUT_MS, ...connectors.guardOpts() });
            view = out.unsupported
                ? viewOf({ conn, sessionId: id, card: out.card, state: 'unsupported', detail: 'This agent does not let others read a session\u2019s state.' })
                : fromTask(conn, id, out.card, out.task);
        } catch (err) {
            const why = clip(err && err.message, 200);
            if (err && err.rpcCode === TASK_NOT_FOUND) view = viewOf({ conn, sessionId: id, state: 'not_found', detail: 'The agent has no session with this id.' });
            else if (err && err.code === 'actor.a2a.rpc_error') view = viewOf({ conn, sessionId: id, state: 'unreadable', detail: why });
            else view = viewOf({ conn, sessionId: id, state: 'disconnected', detail: why ? `The agent did not answer: ${why}` : 'The agent did not answer.' });
        }
        // Removed, switched off or moved while Actor asked: the answer no longer belongs on this page.
        const now = await store.get(s, owner, conn.id);
        if (!sameConnection(conn, now)) return viewOf({ conn, sessionId: id, state: 'disconnected', detail: 'This connection was removed or switched off while Actor asked.' });
        return view;
    }

    return { enabled, read };
}

module.exports = { createSessionViewer, viewOf, fromTask, STATE, LABEL, SESSION_ID };
