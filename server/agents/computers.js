'use strict';

/**
 * The person's own computers on OpenVibe.Bot, as runtime tools (plan T14/T17): OpenVibe Link's computer plugin, reached
 * only through Bot. Actor calls Bot's public API with its own service token (audience openvibe.bot,
 * bot.computer.control) and X-OV-Subject naming the person the task is for. Bot answers only for the machine's owner,
 * and only where that owner turned on "Let my agent use this computer"; the level the owner set on the machine itself
 * decides what may happen there (observe, ask — which waits for their approval on the machine — trusted, full).
 *
 *   createComputers({ config, fetchImpl, tokens? }) → { enabled, mine(subject), list, read, run, write }
 *     mine  → [{ id, name, online, level, can: [terminal|files|screen], folders, waiting }] or { error }
 *     list  → { path, entries: [{ name, type, size }], truncated }      (a folder)
 *     read  → { path, size, text | bytes, truncated }                   (a file, as text when it is UTF-8)
 *     run   → { exit_code, stdout, stderr, truncated, timed_out }       (a program and its arguments, never a shell line)
 *     write → { path, written }                                          (create, overwrite or append)
 *     copy  → { from, to, bytes }                                        (one file to another computer, never replacing)
 *     screen → { format, width, height, content_b64 }                    (the screen now, scaled to max_width)
 *     input → { done, action, x?, y? }                                  (mouse, scroll, typing or a key, as the person)
 *     desk  → { running, kind?, display?, width?, height? }             (a desk: start, stop, status; kind browser|desktop)
 *   screen, input and browser take desk: "private" to act on the private desk (contracts 0.214.0, Link v0.15.0 on Linux),
 *   or a named desk "desk-<name>" (contracts 0.215.0, Link v0.19.0: several desks per machine; agents/tools.js gives each
 *   task one, the model only ever says "private"),
 *   a screen of its own where the agent works without touching the person's; Bot refuses it on a machine without one.
 *
 * Off (enabled false) without ACTOR_BOT_URL or without Actor's client secret.
 */
const contracts = require('openvibe-contracts');
const driving = require('./driving');

const { serviceAuth } = contracts;

const MACHINE_ID = /^dev_[0-9A-HJKMNP-TV-Z]{26}$/;
const SESSION_ID = /^ses_[0-9A-HJKMNP-TV-Z]{26}$/;
// A desk on a desk host, through an OpenVibe.Run session (Desks plan D6): the task's "machine" is then run:<session id>.
const SESSION_MACHINE = /^run:(ses_[0-9A-HJKMNP-TV-Z]{26})$/;
const SESSION_KINDS = new Set(['screen', 'input', 'browser']);
// What the machine says the agent is looking at (Link watching, item 16): clamped, and kept under a symbol key that
// no JSON carries, so it reaches only the owner's journal (runtime/watching.js).
const { withWatching } = require('../runtime/watching');
const USER_SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
// A command waits on the machine for its owner's approval at level "ask", then runs: two minutes, inside a task's three.
const ACT_WINDOW_MS = 120_000;
const READ_WINDOW_MS = 30_000;
const MAX_READ = 64 * 1024;
// computer_copy_file: one file, at most one write's worth (bot.command@1 fs write: 256 KB).
const MAX_COPY = 256 * 1024;
// Wide enough to read a window's text, small enough that one look stays a few cents.
const SCREEN_WIDTH = 1280;
const INPUT_ACTIONS = new Set(['move', 'click', 'double_click', 'right_click', 'scroll', 'type', 'key']);
const POINT_ACTIONS = new Set(['move', 'click', 'double_click', 'right_click']);
// check (plan §AD.25): Link's page_check, the page drawn as a phone and a desktop, dark and light (computer_page_check).
const BROWSER_ACTIONS = new Set(['open', 'click', 'fill', 'press', 'back', 'read', 'close', 'check']);
const PAGE_TEXT = 3500;
const PAGE_LINKS = 25;
// With the page's elements as refs (Link v0.21.0) the links are among them, so the text gets less room and the links
// none: one tool result stays whole (tools.js clips results at 6000 characters).
const PAGE_TEXT_WITH_ELEMENTS = 2200;
const PAGE_ELEMENTS = 60;
const REF = /^e[0-9]{1,5}$/;
const DESK_ACTIONS = new Set(['start', 'stop', 'status']);
const DESK_KINDS = new Set(['desktop', 'browser']);
const DESK_NAME = /^desk-[a-z0-9][a-z0-9-]{0,23}$/;
const onDesk = (a) => (a && (a.desk === 'private' || DESK_NAME.test(String(a.desk || ''))) ? { desk: a.desk } : {});
// desk.v1 (link.desk-receipt@1, contracts 0.490.0): what one input did, in the receipt every desk caller shares. Actor
// says only what it knows. Link's input ack is dispatch only, so it is unverifiable until a look checks it. A refusal
// that never reached the machine did nothing. A late, lost or failed answer gets no receipt: the input may have happened.
const RECEIPT = 'link.desk-receipt@1';
const REFUSALS = {
    'bot.person_driving': ['user_control', 'The person is using this screen: wait until they give it back, then look again.'],
    'actor.desk.person_driving': ['user_control', 'The person took your desk over: wait until they give it back, then look again.'],
    'bot.desk_leased': ['session_owned_by_other', 'That desk belongs to another session: use your own desk.'],
    'run.session.host_lost': ['session_ended', 'Your desk has ended: start a new one with computer_desk start and machine "any".'],
    'actor.desk.session_ended': ['session_ended', 'Your desk has ended: start a new one with computer_desk start and machine "any".'],
    'bot.device_offline': ['no_route', 'The machine is offline: tell the person, or use another machine.'],
    'bot.device_not_found': ['no_route', 'No such machine of the person\'s: pick one from list_my_computers.'],
    'bot.computer_off': ['control_denied', 'The person has not let their agent use this computer for that.'],
    'bot.agent_not_allowed': ['control_denied', 'The person has not let their agent use this computer for that.'],
    'bot.forbidden': ['control_denied', 'This computer does not take that from the agent.'],
    'capability.denied': ['control_denied', 'This computer does not take that from the agent.'],
};
/** A receipt only when it is a valid link.desk-receipt@1; otherwise none (never a claim off the contract). */
const deskReceipt = (r) => (contracts.validate(RECEIPT, r).valid ? r : undefined);
/** The person took the task's desk over (Take over): nothing is sent, so nothing happened. The one answer of every path. */
const personDriving = (ms = 0) => ({ error: 'The person is using the desk right now (they took it over): wait until they give it back, then look again before you act.', code: 'actor.desk.person_driving',
    receipt: deskReceipt({ outcome: 'refused', verified: false, refusal: { code: REFUSALS['actor.desk.person_driving'][0], hint: REFUSALS['actor.desk.person_driving'][1] }, duration_ms: ms }) });
/** Whether a command reached the machine: Bot's and Run's own word, else what the answer proves (never a guess of none). */
const deliveryOf = (status, data) => (data && ['delivered', 'not_delivered', 'uncertain'].includes(data.delivery) ? data.delivery
    : status >= 500 || (data && data.code === 'bot.command_pending') ? 'uncertain'
        : status >= 400 ? 'not_delivered' : data && data.result === 'nack' ? 'delivered' : 'uncertain');
// A guided takeover (plan item 24, Link's guide.py): one field outlined for the person, with why, and how far they got.
const GUIDE_ACTIONS = new Set(['guide', 'guide_check', 'guide_end']);
const GUIDE_STATES = new Set(['waiting', 'checking', 'ready', 'wrong_crop', 'not_image', 'unreadable', 'other_slot', 'gone']);
const GUIDE_WHY = 160;
const ASPECT = /^[1-9][0-9]{0,3}:[1-9][0-9]{0,3}$/;
const pixels = (v) => Number.isInteger(v) && v >= 1 && v <= 20000;

/** The field a hand-off guides the person to, checked as Link checks it; { error } when it is not one. */
function guideField(field) {
    const f = field && typeof field === 'object' && !Array.isArray(field) ? field : null;
    if (!f) return { error: 'field is { selector, why, expect? }' };
    if (typeof f.selector !== 'string' || !f.selector.trim() || f.selector.length > 500) return { error: 'field.selector is the CSS selector of the one field the person should use' };
    const why = typeof f.why === 'string' ? f.why.replace(/\s+/g, ' ').trim() : '';
    if (!why || why.length > GUIDE_WHY) return { error: `field.why is one sentence of at most ${GUIDE_WHY} characters` };
    if (f.expect == null) return { selector: f.selector, why };
    const e = f.expect;
    if (typeof e !== 'object' || Array.isArray(e) || Object.keys(e).some((k) => !['image', 'aspect', 'min_width', 'min_height'].includes(k))) return { error: 'field.expect has image, aspect, min_width and min_height only' };
    if (e.image != null && typeof e.image !== 'boolean') return { error: 'field.expect.image is true or false' };
    if (e.aspect != null && !(typeof e.aspect === 'string' && ASPECT.test(e.aspect))) return { error: 'field.expect.aspect is a shape such as "1:1" or "16:9"' };
    for (const k of ['min_width', 'min_height']) if (e[k] != null && !pixels(e[k])) return { error: `field.expect.${k} is a whole number of pixels from 1 to 20000` };
    if (e.image === false && (e.aspect != null || e.min_width != null || e.min_height != null)) return { error: 'a shape or a size is for an image slot: leave field.expect.image true' };
    const expect = {};
    for (const k of ['image', 'aspect', 'min_width', 'min_height']) if (e[k] != null) expect[k] = e[k];
    return { selector: f.selector, why, expect };
}

const BROWSER_KEYS = new Set(['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', 'Space']);

function createComputers({ config, fetchImpl = globalThis.fetch, tokens: tokensOverride = null }) {
    const base = config.services.botUrl;
    const pages = config.services.linkPublicUrl || 'https://openvibe.link';
    const enabled = !!(base && (tokensOverride || config.oauth.clientSecret));
    const tokens = !enabled ? null : tokensOverride || serviceAuth.createTokenClient({
        tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.bot', scope: 'bot.computer.control', fetchImpl,
    });

    // OpenVibe.Run's sessions (contracts 0.223.0): a browser desk on a desk host for the person, when none of their own
    // machines has one. Run's own service token (audience openvibe.run), naming the person in X-OV-Subject.
    const runBase = config.services.runUrl;
    const sessionsOn = !!(runBase && (tokensOverride || config.oauth.clientSecret));
    const runTokens = !sessionsOn ? null : (tokensOverride || serviceAuth.createTokenClient({
        tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.run', scope: 'run.session.create run.session.read run.session.control', fetchImpl,
    }));
    async function runCall(method, path, subject, { body, signal, timeoutMs = 15_000 } = {}) {
        const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
        const res = await fetchImpl(`${runBase}/api/v1${path}`, {
            method,
            headers: { Accept: 'application/json', 'X-OV-Subject': subject, ...(body ? { 'Content-Type': 'application/json' } : {}), ...(await runTokens.authHeaders()) },
            body: body ? JSON.stringify(body) : undefined, signal: sig,
        });
        const data = await res.json().catch(() => null);
        return { status: res.status, ok: res.ok, data };
    }
    const runProblem = (r, what) => ({ error: (r.data && (r.data.detail || r.data.title)) || `Run answered ${r.status} for ${what}`, code: (r.data && r.data.code) || null });
    const pause = (ms, signal) => new Promise((resolve) => { const t = setTimeout(resolve, ms); if (signal) signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true }); });
    /**
     * A browser session for the person on a desk host (Desks plan D6), started and waited for until its desk runs (at
     * most 45 s). → { machine: 'run:ses_…', session } or { error }
     */
    async function openSession(subject, { taskId = null, actorId = null, ttlS = 3600, width, height, signal } = {}) {
        if (!sessionsOn) return { error: 'no desk host is reachable from here (OpenVibe.Run sessions are off)' };
        if (!USER_SUBJECT.test(subject)) return { error: 'a session is only for a signed-in person' };
        const body = { kind: 'browser', ttl_s: Math.min(14400, Math.max(60, Math.round(ttlS))), idle_s: 900,
            ...(Number.isInteger(width) ? { width } : {}), ...(Number.isInteger(height) ? { height } : {}),
            // The session carries the task back (contracts 0.327.0): one id across Surf, the Computer and Actor.
            ...(taskId ? { idempotency_key: `actor:${taskId}`, task_id: taskId } : {}) };
        if (actorId) {
            const existing = await runCall('GET', '/sessions', subject, { signal });
            const found = existing.ok && existing.data.sessions && existing.data.sessions.find(s => s.task_id === taskId && s.state === 'running');
            if (found) return { machine: `run:${found.id}`, session: found };
            body.idempotency_key = `actor:${taskId}:${require('crypto').randomUUID()}`;
        }
        const made = await runCall('POST', actorId ? `/sessions?template=kept-browser&actor=${encodeURIComponent(actorId)}` : '/sessions', subject, { body, signal });
        if (!made.ok) return runProblem(made, 'a browser session');
        let s = made.data;
        const until = Date.now() + 45_000;
        while (s && s.state !== 'running' && s.state !== 'ended' && Date.now() < until && !(signal && signal.aborted)) {
            await pause(1000, signal);
            const r = await runCall('GET', `/sessions/${s.id}`, subject, { signal });
            if (r.ok) s = r.data;
        }
        if (!s || s.state !== 'running') {
            if (s && s.state !== 'ended') await runCall('POST', `/sessions/${s.id}/end`, subject, { signal }).catch(() => null);
            return { error: s && s.end ? `no desk host could take a browser desk now (${s.end.reason})` : 'no desk host took a browser desk in time' };
        }
        // Run gives a new session's control to its person for the first minute, then to nobody; the agent that opened it
        // is the one about to drive it, so it takes control now (11-20: every first command was refused as
        // run.session.control_held). The person takes it back with Take over, as before.
        try { await grantToAgent(subject, s.id); }
        catch (err) {
            if (actorId) { await runCall('POST', `/sessions/${s.id}/end`, subject, { signal }).catch(() => null); return { error: err.message }; }
        }
        return { machine: `run:${s.id}`, session: s };
    }
    async function endSession(subject, machine, { signal } = {}) {
        const m = SESSION_MACHINE.exec(String(machine || ''));
        if (!m || !sessionsOn) return { error: 'not a session desk' };
        const r = await runCall('POST', `/sessions/${m[1]}/end`, subject, { signal });
        return r.ok ? { running: false, stopped: true } : runProblem(r, 'ending the session');
    }
    // Run authenticates the named owner. Its persisted task binding and current state,
    // not a model-supplied session-shaped string, establish the live attachment.
    async function attachedSession(subject, id, taskId, { signal } = {}) {
        if (!sessionsOn || !USER_SUBJECT.test(subject) || !SESSION_MACHINE.test(`run:${id}`)) return false;
        try {
            const r = await runCall('GET', `/sessions/${id}`, subject, { signal });
            return Boolean(r.ok && r.data?.id === id && r.data.task_id === taskId && r.data.state === 'running');
        } catch { return false; }
    }
    async function sessionList(subject) {
        const r = await runCall('GET', '/sessions?state=all&limit=100', subject, {});
        if (!r.ok) throw Object.assign(new Error('The computer history could not be loaded.'), {status:r.status || 502});
        return r.data.sessions || [];
    }
    async function profileSites(subject, actorId, site) {
        const r = await runCall(site ? 'DELETE' : 'GET', `/actor-profiles/${encodeURIComponent(actorId)}/sites${site ? '/' + encodeURIComponent(site) : ''}`, subject, {});
        if (!r.ok) throw Object.assign(new Error('The saved sign-ins are unavailable right now.'), { status: 502 });
        return r.data;
    }
    const AGENT_HOLDER = Object.freeze({ kind: 'ai', subject: 'svc:actor' });
    const sessionStepFailed = (r) => Object.assign(new Error('The computer could not complete that step. Please try again.'), { status: r.status || 502 });
    // The opening step only: Actor's service token hands the new desk to the agent that opened it.
    async function grantToAgent(subject, id) {
        const r = await runCall('POST', `/sessions/${id}/control/grant`, subject, { body: { holder: AGENT_HOLDER } });
        if (!r.ok) throw sessionStepFailed(r);
        return r.data;
    }
    // One of the person's Run sessions as Run sees it now ({ id, state, task_id, … }), or null when Run has none of theirs
    // by that id. Anything else Run answers throws, so a caller can say plainly that it may be retried: a reply that is
    // not this session (no state, another id, a proxy's page) is not read as a closed screen.
    async function sessionOf(subject, id) {
        if (!sessionsOn || !/^ses_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(id || ''))) return null;
        const r = await runCall('GET', `/sessions/${id}`, subject, {});
        if (r.status === 404) return null;
        if (!r.ok || !r.data || r.data.id !== id || typeof r.data.state !== 'string') throw Object.assign(new Error('The session could not be checked.'), { status: 502 });
        return r.data;
    }
    /**
     * The person's own steps on a Run desk. Giving it back ('back') is the person's own act, so it reaches Run with their
     * own sign-in (opts.token, a Network user token) and never Actor's service token: Run then records the person, not
     * svc:actor, as the one who handed the desk over, and an AI can never grant itself a desk its person took back
     * (Run's RUN_SESSION_GRANT_OWNER_ONLY). Without their token the give back is refused, never sent as the service.
     */
    async function personSession(subject, id, action, body = {}, { token = null, signal } = {}) {
        const paths = { take: ['POST', '/control/take'], back: ['POST', '/control/grant'], input: ['POST', '/person-commands'], history: ['GET', '/timeline'], save: ['POST', '/profile/save'] };
        const spec = paths[action];
        if (!spec || !/^ses_[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) throw Object.assign(new Error('Choose the Actor’s open screen.'), { status: 422 });
        if (action === 'back') {
            if (!sessionsOn) throw Object.assign(new Error('No desk host is reachable from here.'), { status: 503 });
            if (typeof token !== 'string' || !token) throw Object.assign(new Error('Sign in again: your own sign-in is needed to give the desk back.'), { status: 401, code: 'actor.session.sign_in' });
            const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000);
            let res;
            try {
                res = await fetchImpl(`${runBase}/api/v1/sessions/${id}/control/grant`, {
                    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                    body: JSON.stringify({ holder: AGENT_HOLDER }), signal: sig,
                });
            } catch { throw sessionStepFailed({ status: 502 }); }
            const data = await res.json().catch(() => null);
            if (!res.ok) throw sessionStepFailed(res);
            return data;
        }
        const r = await runCall(spec[0], `/sessions/${id}${spec[1]}`, subject, { body: spec[0] === 'POST' ? body : undefined });
        if (!r.ok) throw sessionStepFailed(r);
        return r.data;
    }
    async function fillLogin(subject, machine, origin, { signal, timeoutMs = 125_000 } = {}) {
        const m = SESSION_MACHINE.exec(String(machine || ''));
        if (!m || !sessionsOn) return { ok: false, reason: 'no_private_browser_session' };
        if (typeof origin !== 'string') return { ok: false, reason: 'origin_required' };
        const created = await runCall('POST', `/sessions/${m[1]}/fill-requests`, subject, { body: { origin }, signal });
        if (!created.ok || !created.data || !created.data.request_id || created.data.status !== 'pending') return { ok: false, reason: 'request_refused' };
        const until = Date.now() + timeoutMs;
        while (Date.now() < until && !(signal && signal.aborted)) {
            await pause(1000, signal);
            const r = await runCall('GET', `/sessions/${m[1]}/fill-requests/${created.data.request_id}`, subject, { signal, timeoutMs: 8000 });
            if (!r.ok) return { ok: false, reason: 'request_unavailable' };
            if (['ok', 'failed', 'expired'].includes(r.data.state)) return { ok: r.data.outcome === 'ok', reason: r.data.reason || null };
        }
        return { ok: false, reason: signal && signal.aborted ? 'cancelled' : 'approval_timeout' };
    }

    /**
     * The session's newest frame (plan 2026-11-07): Run's still, as Actor's service token acting for the person
     * (run.session.read, X-OV-Subject). Run itself accepts only the session's person or a capable service, answers
     * the curtain picture while Curtain now is up, and captures at most once a second. → { bytes, type } or { error }.
     */
    async function still(subject, sessionId, { signal } = {}) {
        if (!sessionsOn) return { error: 'no session service is reachable from here' };
        if (!USER_SUBJECT.test(subject) || !SESSION_ID.test(String(sessionId || ''))) return { error: 'not a session of the person\'s' };
        const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(12_000)]) : AbortSignal.timeout(12_000);
        let res;
        try {
            res = await fetchImpl(`${runBase}/api/v1/sessions/${sessionId}/still`, {
                headers: { Accept: 'image/jpeg, image/png', 'X-OV-Subject': subject, ...(await runTokens.authHeaders()) }, signal: sig,
            });
        } catch {
            return { error: 'the session service did not answer' };
        }
        if (!res.ok) return { status: res.status, error: 'the session has no picture' };
        // Only a picture is ever passed on: a broken or hostile upstream cannot serve HTML from openvibe.actor.
        const type = String(res.headers.get('content-type') || '').split(';')[0].trim();
        if (!/^image\/(jpeg|png|webp)$/.test(type)) return { status: 502, code: 'still.bad_type', error: 'the session sent a picture that is not an image' };
        const bytes = Buffer.from(await res.arrayBuffer());
        if (!bytes.length || bytes.length > 4 * 1024 * 1024) return { status: 502, error: 'the session service sent no picture' };
        return { bytes, type };
    }

    async function call(method, path, subject, { body, signal, timeoutMs = 15_000 } = {}) {
        const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
        const res = await fetchImpl(`${base}/api/v1${path}`, {
            method,
            headers: { Accept: 'application/json', 'X-OV-Subject': subject, ...(body ? { 'Content-Type': 'application/json' } : {}), ...(await tokens.authHeaders()) },
            body: body ? JSON.stringify(body) : undefined, signal: sig,
        });
        const data = await res.json().catch(() => null);
        return { status: res.status, ok: res.ok, data };
    }
    const problem = (r, what) => ({ error: (r.data && (r.data.detail || r.data.title)) || `Bot answered ${r.status} for ${what}`, code: (r.data && r.data.code) || null });
    const guard = (subject, machine) => {
        if (!USER_SUBJECT.test(subject)) return { error: 'computers are only for a signed-in person' };
        if (SESSION_MACHINE.test(String(machine || ''))) return null;   // the task's desk on a desk host (command() checks the kind)
        if (!MACHINE_ID.test(String(machine || ''))) return { error: 'machine must be a machine id from list_my_computers (dev_…)' };
        return null;
    };
    /** One command through Bot; the machine's answer, or its refusal (a nack's reason), as an error. */
    async function command(subject, machine, kind, value, { signal, windowMs, settled = false }) {
        const ses = SESSION_MACHINE.exec(String(machine || ''));
        if (ses) {
            // A desk on a desk host: only its page (screen, input, browser), through Run, which names the desk itself.
            if (!SESSION_KINDS.has(kind)) return { error: 'your desk is on a desk host, which runs a browser only: no programs or files there' };
            const { desk: _desk, ...rest } = value || {};
            const send = () => runCall('POST', `/sessions/${ses[1]}/commands`, subject, { body: { kind, value: rest }, signal, timeoutMs: windowMs + 10_000 });
            let r = await send();
            if (!r.ok && r.data && r.data.code === 'run.session.control_held') {
                // The lease lapses after a quiet spell (nobody holds it then): ask for it once and send again. While the
                // person drives (Take over) the request changes nothing and the refusal stands.
                const asked = await runCall('POST', `/sessions/${ses[1]}/control/request`, subject, { body: {}, signal }).catch(() => null);
                const holder = asked && asked.ok && asked.data && asked.data.lease && asked.data.lease.holder;
                if (holder && holder.kind === 'ai') r = await send();
                else if (holder && holder.kind === 'person') return { error: 'the person is using your desk right now (they took it over): wait until they give it back', code: 'actor.desk.person_driving', delivery: 'not_delivered' };
            }
            if (!r.ok && r.status === 409 && r.data && r.data.code === 'run.session.not_running') {
                // Run refuses a desk that is not running before it sends anything, and says only "not running": ask Run
                // which. An ended desk is session_ended with its restart hint; one still starting, or a check that
                // failed, stays Run's own refusal (never a guess that the desk is gone).
                const now = await sessionOf(subject, ses[1]).catch(() => null);
                if (now && now.state === 'ended') return { error: 'your desk on the desk host has ended (its time ran out or its host went away): start a new one with computer_desk start and machine "any"', code: 'actor.desk.session_ended', delivery: 'not_delivered' };
            }
            if (!r.ok) return { ...runProblem(r, `the ${kind} command`), delivery: deliveryOf(r.status, r.data) };
            if (r.data.result === 'ack') return { data: r.data.data || {} };
            const delivery = deliveryOf(r.status, r.data);
            if (r.data.state === 'ended') return { error: 'your desk on the desk host has ended (its time ran out or its host went away): start a new one with computer_desk start and machine "any"', code: delivery === 'not_delivered' ? 'actor.desk.session_ended' : r.data.code || null, delivery };
            if (r.data.result === 'expired') return { error: 'the desk host did not answer in time: it may still have run it, so look before you send it again', delivery };
            return { error: r.data.reason || `the desk host refused it (${r.data.result})`, code: r.data.code || null, delivery };
        }
        const r = await call('POST', `/machines/${machine}/commands`, subject, { body: { kind, value, ms: windowMs }, signal, timeoutMs: windowMs + 10_000 });
        if (settled) {
            // `settled`: the caller must know whether the machine may have run it (copy's write). Only Bot's refusal
            // before sending (delivery not_delivered, or a 4xx that names no delivery: auth, ownership, input) and the
            // machine's own nack are sure; everything else is marked uncertain.
            const d = r.data && typeof r.data === 'object' ? r.data : null;
            const delivery = d && typeof d.delivery === 'string' ? d.delivery : null;
            if (!r.ok) {
                const sure = r.status < 500 && d && (delivery === 'not_delivered' || (!delivery && d.code !== 'bot.command_pending'));
                return sure ? problem(r, `the ${kind} command`) : { ...problem(r, `the ${kind} command`), uncertain: true };
            }
            if (!d) return { error: `Bot answered ${r.status} with no result for the ${kind} command`, uncertain: true };
            if (d.result === 'ack') return { data: d.data || {} };
            if (d.result === 'nack') return { error: d.reason || 'the machine refused it (nack)' };
            if (d.result === 'refused' && delivery !== 'uncertain' && d.code !== 'bot.command_pending') return { error: d.reason || 'Bot refused it' };
            return { error: d.result === 'expired' ? 'the machine did not answer in time' : (d.reason || `the machine's answer was ${d.result}`), uncertain: true };
        }
        if (!r.ok) return { ...problem(r, `the ${kind} command`), delivery: deliveryOf(r.status, r.data) };
        if (r.data.result === 'ack') return { data: r.data.data || {} };
        const delivery = deliveryOf(r.status, r.data);
        if (r.data.result === 'expired') return { error: 'the machine did not answer in time (at level "ask", nobody approved it there yet): it may still run it, so look before you send it again', delivery };
        return { error: r.data.reason || `the machine refused it (${r.data.result})`, delivery };
    }

    async function mine(subject, { signal } = {}) {
        if (!USER_SUBJECT.test(subject)) return { error: 'computers are only for a signed-in person' };
        const r = await call('GET', '/machines', subject, { signal });
        if (!r.ok) return problem(r, 'your computers');
        const machines = ((r.data && r.data.machines) || []).filter((m) => m.computer).map((m) => ({
            id: m.id, name: m.name, online: m.online, level: m.computer.level,
            can: ['terminal', 'files', 'screen', 'input', 'browser', 'desk'].filter((k) => m.computer[k]),
            // Several desks at once (Link v0.19.0): each task then works on a desk of its own there.
            ...(m.computer.desk && m.computer.desk.named === true ? { desks_at_once: Number(m.computer.desk.max_desks) || 1 } : {}),
            ...(Number.isInteger(m.computer.desks_running) ? { desks_running: m.computer.desks_running } : {}),
            // The kinds of desk it runs (Link v0.23.0, Desks plan D2): browser (a browser alone) and desktop (a whole screen).
            ...(m.computer.desk && Array.isArray(m.computer.desk.kinds) ? { desk_kinds: m.computer.desk.kinds.filter((k) => DESK_KINDS.has(k)) } : {}),
            // It keeps the person's browser profile from desk to desk (Link v0.24.0): sign in once.
            ...(m.computer.desk && m.computer.desk.profiles === true ? { keeps_sign_ins: true } : {}),
            // It runs programs on a desk (Link v0.26.0): computer_run with desk "private", and detach for an app.
            ...(m.computer.terminal && m.computer.terminal.desks === true ? { apps_on_desk: true } : {}),
            folders: (m.computer.files && m.computer.files.roots) || [],
            ...(m.computer.waiting ? { waiting_for_approval: m.computer.waiting } : {}),
        }));
        // What the person does about it, for the agent to pass on as steps (adapters.js ANSWER_STYLE).
        if (!machines.length) return { computers: [], note: `None of the person's computers is open to their agent yet. Steps for them: 1) open ${pages}/machines; 2) pick a computer already paired there, or add one with the one-line installer that page gives (--computer ask for a computer they use themselves, --desk-host for a spare machine that only runs agent desks); 3) on that computer's card turn on "Let my agent use this computer"; 4) send the task again. Levels: observe (the agent only looks and reads), ask (each program it runs or file it changes waits for the person's approval on that computer), trusted (it acts without asking). A browser task can also run on a desk host, with no access to the person's own files.` };
        return { computers: machines, note: 'At level "observe" only reading works; at "ask" each run or write waits for the person to approve it on that machine.' };
    }

    async function list(subject, machine, path, { signal } = {}) {
        const bad = guard(subject, machine);
        if (bad) return bad;
        const r = await command(subject, machine, 'fs', { op: 'list', path: String(path || '') }, { signal, windowMs: READ_WINDOW_MS });
        if (r.error) return r;
        return { path: r.data.path, entries: (r.data.entries || []).slice(0, 300).map((e) => ({ name: e.name, type: e.type, size: e.size })), truncated: !!r.data.truncated || (r.data.entries || []).length > 300 };
    }

    async function read(subject, machine, path, { offset = 0, signal } = {}) {
        const bad = guard(subject, machine);
        if (bad) return bad;
        const off = Number.isInteger(offset) && offset > 0 ? offset : 0;
        const r = await command(subject, machine, 'fs', { op: 'read', path: String(path || ''), offset: off, length: MAX_READ }, { signal, windowMs: READ_WINDOW_MS });
        if (r.error) return r;
        const bytes = Buffer.from(String(r.data.content_b64 || ''), 'base64');
        const text = bytes.toString('utf8');
        const binary = text.includes('�') || /[\u0000-\u0008\u000e-\u001f]/.test(text);
        return withWatching({ path: r.data.path, size: r.data.size, offset: off, ...(binary ? { bytes: bytes.length, note: 'not text' } : { text }), truncated: !!r.data.truncated }, r.data.watching);
    }

    async function run(subject, machine, argv, { cwd = null, timeoutS = null, desk = null, detach = false, signal } = {}) {
        const bad = guard(subject, machine);
        if (bad) return bad;
        if (!Array.isArray(argv) || !argv.length || argv.length > 64 || !argv.every((a) => typeof a === 'string' && a.length && a.length <= 4096)) {
            return { error: 'argv is a program and its arguments, for example ["git", "status"]: never a shell line' };
        }
        const value = { argv };
        if (cwd) value.cwd = String(cwd);
        if (Number.isInteger(timeoutS) && timeoutS > 0) value.timeout_s = Math.min(timeoutS, 600);
        // On a desk (Link v0.26.0): its session, so a program's windows open there; detach keeps an app running there.
        if (desk && desk !== 'main') value.desk = desk;
        if (detach) {
            if (!value.desk) return { error: 'detach is for your own desk only (desk "private"): an app is never left running on the person\'s screen' };
            value.detach = true;
        }
        const r = await command(subject, machine, 'exec', value, { signal, windowMs: ACT_WINDOW_MS });
        if (r.error) return r;
        const d = r.data;
        if (d.started) return { started: true, pid: d.pid, note: 'It runs on your desk until the desk stops: look with computer_screen (desk "private") and use it with computer_input.' };
        return { exit_code: d.exit_code, stdout: d.stdout, stderr: d.stderr, truncated: !!d.truncated, timed_out: !!d.timed_out };
    }

    async function write(subject, machine, path, text, { mode = 'create', signal } = {}) {
        const bad = guard(subject, machine);
        if (bad) return bad;
        if (typeof text !== 'string') return { error: 'text is the file\'s content' };
        const content = Buffer.from(text, 'utf8');
        if (content.length > 256 * 1024) return { error: 'at most 256 KB per write' };
        if (!['create', 'overwrite', 'append'].includes(mode)) return { error: 'mode is create, overwrite or append' };
        const r = await command(subject, machine, 'fs', { op: 'write', path: String(path || ''), content_b64: content.toString('base64'), mode }, { signal, windowMs: ACT_WINDOW_MS });
        if (r.error) return r;
        return { path: r.data.path, written: r.data.written };
    }

    /**
     * One file handed from one of the person's computers to another (plan 129: deliberately transfer a selected file
     * between placements): read in 64 KB pieces with the machine's own `fs` read, then written once on the other machine
     * in create mode, so an existing file is never replaced. The bytes go Bot → Actor → Bot and nowhere else: they are
     * never in the answer, so the model never sees them. At most 256 KB (the contract's one write). Nothing is written
     * when any read fails, comes back short, or the file changes size while it is read; a stop before the write sends
     * nothing. A write whose outcome is not known (expired, a 5xx, a lost reply) is { error, uncertain: true }: the
     * file may be there. → { from, to, bytes } or { error, uncertain? }
     */
    async function copy(subject, from, fromPath, to, toPath, { signal } = {}) {
        for (const m of [from, to]) {
            const bad = guard(subject, m);
            if (bad) return bad;
            if (SESSION_MACHINE.test(String(m))) return { error: 'a desk on a desk host has no files: copy between your own computers (dev_…)' };
        }
        if (typeof fromPath !== 'string' || !fromPath || typeof toPath !== 'string' || !toPath) return { error: 'from_path and to_path are the file\'s full paths' };
        if (from === to && fromPath === toPath) return { error: 'the file is there already: pick another computer or path' };
        const parts = [];
        let size = null;
        let got = 0;
        do {
            const r = await command(subject, from, 'fs', { op: 'read', path: fromPath, offset: got, length: MAX_READ }, { signal, windowMs: READ_WINDOW_MS });
            if (r.error) return { error: `nothing was copied: ${r.error}` };
            // Only a number is a size: Number(null), Number('') and Number(false) are 0, and would copy an empty file.
            const n = r.data.size;
            if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) return { error: 'nothing was copied: the machine did not say how big the file is' };
            if (n > MAX_COPY) return { error: `nothing was copied: the file is ${n} bytes, and at most ${MAX_COPY} (256 KB) can be copied` };
            if (size != null && n !== size) return { error: 'nothing was copied: the file changed while it was read' };
            size = n;
            const piece = Buffer.from(String(r.data.content_b64 || ''), 'base64');
            if (!piece.length && got < size) return { error: 'nothing was copied: the machine sent less of the file than its size' };
            parts.push(piece);
            got += piece.length;
        } while (got < size);
        if (got !== size) return { error: 'nothing was copied: the machine sent more of the file than its size' };
        // The person may have pressed Stop while the file was read: nothing is written after that.
        if (signal && signal.aborted) return { error: 'nothing was copied: the task was stopped' };
        const content = Buffer.concat(parts);
        // Bot says whether a command reached the machine (bot.command-result@1 delivery): only a refusal before sending
        // or the machine's own no means nothing was written. A timeout, a 5xx, an answer that is not Bot's or a lost
        // reply may come after the machine wrote the file, so the copy is then reported as perhaps there, never as not.
        let w;
        try {
            w = await command(subject, to, 'fs', { op: 'write', path: toPath, content_b64: content.toString('base64'), mode: 'create' }, { signal, windowMs: ACT_WINDOW_MS, settled: true });
        } catch (err) {
            if (signal && signal.aborted) throw err;
            w = { error: (err && err.message) || String(err), uncertain: true };
        }
        if (w.error && w.uncertain) {
            return { error: `the copy may be on the other computer already: ${w.error}. Look for ${toPath} there with computer_list before you copy it again, and do not copy it to another path instead`, uncertain: true };
        }
        if (w.error) return { error: `the copy was not written: ${w.error}` };
        if (typeof w.data.written !== 'number') {
            return { error: `the copy may be on the other computer: it took the write but did not say how much it wrote. Look at ${toPath} there with computer_list before you copy it again`, uncertain: true };
        }
        if (Number(w.data.written) !== content.length) return { error: `the copy is not whole: the other computer wrote ${Number(w.data.written) || 0} of ${content.length} bytes` };
        return { from: { machine: from, path: fromPath }, to: { machine: to, path: w.data.path || toPath }, bytes: content.length };
    }

    /** The machine's screen now, as an image (JPEG when the machine has Pillow, else PNG), at most `maxWidth` wide. */
    async function screen(subject, machine, { maxWidth = SCREEN_WIDTH, signal, desk = 'main' } = {}) {
        const bad = guard(subject, machine);
        if (bad) return bad;
        const r = await command(subject, machine, 'screen', { max_width: maxWidth, ...onDesk({ desk }) }, { signal, windowMs: READ_WINDOW_MS });
        if (r.error) return r;
        const d = r.data;
        if (!d.content_b64 || !/^(jpeg|png)$/.test(String(d.format || ''))) return { error: 'the machine sent no picture of its screen' };
        return withWatching({ format: d.format, width: d.width, height: d.height, content_b64: d.content_b64 }, d.watching);
    }

    /**
     * Mouse, scroll, typing or one key on the machine (contracts 0.171.0 `input`): an acting command, so at level "ask"
     * it waits for the owner's approval there. x, y are measured in a screen picture of width × height (computer_screen's).
     */
    /** A validated `input` value for a person's own mouse and keyboard, or { error }. */
    function inputValue(args) {
        const a = args && typeof args === 'object' ? args : {};
        if (!INPUT_ACTIONS.has(a.action)) return { error: `action is one of ${[...INPUT_ACTIONS].join(', ')}` };
        const value = { action: a.action, ...onDesk(a) };
        const int = (v) => Number.isInteger(v) ? v : (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);
        if (POINT_ACTIONS.has(a.action) || (a.action === 'scroll' && a.x != null)) {
            const x = int(a.x), y = int(a.y);
            if (x == null || y == null || x < 0 || y < 0) return { error: `${a.action} needs x and y (pixels in the screen picture)` };
            Object.assign(value, { x, y });
            const w = int(a.width), h = int(a.height);
            if (w && h) Object.assign(value, { width: w, height: h });
        }
        if (a.action === 'scroll') {
            const dy = int(a.dy);
            if (!dy || Math.abs(dy) > 20) return { error: 'scroll needs dy: clicks, -20 (up) to 20 (down), not 0' };
            value.dy = dy;
        }
        if (a.action === 'type') {
            if (typeof a.text !== 'string' || !a.text || a.text.length > 2000) return { error: 'type needs text (1 to 2000 characters)' };
            value.text = a.text;
        }
        if (a.action === 'key') {
            if (typeof a.keys !== 'string' || !/^[A-Za-z0-9_+-]{1,64}$/.test(a.keys) || a.keys.startsWith('-')) return { error: 'key needs keys: one key or chord, for example Return, Escape, ctrl+s' };
            value.keys = a.keys;
        }
        return { value };
    }
    async function input(subject, machine, args, { signal, taskId = null } = {}) {
        const bad = guard(subject, machine);
        if (bad) return bad;
        const made = inputValue(args);
        if (made.error) return made;
        // The person's take-over beats everything, on every path (the agents' tool and the runtime's): asked right
        // before the send, so a take-over while the desk was being readied still holds the click back.
        if (taskId && driving.is(taskId)) return personDriving();
        const started = Date.now();
        let r;
        try {
            r = await command(subject, machine, 'input', made.value, { signal, windowMs: ACT_WINDOW_MS });
        } catch (err) {
            // The task was stopped (Stop, its end, a shutdown: a reason of the engine's own): its caller is gone. A tool's
            // own time limit (the runtime's registry folds a TimeoutError into this signal, 40 s for computer_input) is
            // only a lost answer: the input may still run on the machine.
            if (signal && signal.aborted && !(signal.reason && signal.reason.name === 'TimeoutError')) throw err;
            r = { error: 'no answer came back from the machine', delivery: 'uncertain' };
        }
        const ms = Math.max(0, Date.now() - started);
        if (r.error) {
            const { delivery, ...out } = r;
            const known = delivery === 'not_delivered' && Object.hasOwn(REFUSALS, out.code) ? REFUSALS[out.code] : null;
            if (known) return { ...out, receipt: deskReceipt({ outcome: 'refused', verified: false, refusal: { code: known[0], hint: known[1] }, duration_ms: ms }) };
            if (delivery === 'uncertain') return { ...out, error: /look before you send it again$/.test(out.error) ? out.error : `${out.error}: it may still have happened, so look before you send it again`, uncertain: true };
            return out;
        }
        // Sent, not checked: Link's ack says the input went out, never that the screen changed (desk.v1: unverifiable).
        return { done: !!r.data.done, action: r.data.action || made.value.action, ...(r.data.x != null ? { x: r.data.x, y: r.data.y } : {}),
            receipt: deskReceipt({ outcome: 'unverifiable', verified: false, duration_ms: ms }) };
    }

    /**
     * The person's own mouse and keyboard on their Link desk (See it work, W1: "their taps and keys on the picture map
     * to desk coordinates"). Actor passes the person's own Network token to Bot, never its service token: it is their
     * input, at their own level, so Bot's "ask" does not ask them to approve themselves. A Run desk uses the session's
     * person-commands route instead.
     */
    async function personInput(subject, token, machine, args, { signal } = {}) {
        const bad = guard(subject, machine);
        if (bad) return bad;
        if (SESSION_MACHINE.test(String(machine || ''))) return { error: 'a Run desk takes the person\'s input through its own session' };
        if (!token) return { error: 'sign in again: your own session is needed to use the desk' };
        const made = inputValue(args);
        if (made.error) return made;
        const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(ACT_WINDOW_MS + 10_000)]) : AbortSignal.timeout(ACT_WINDOW_MS + 10_000);
        let res;
        try {
            res = await fetchImpl(`${base}/api/v1/machines/${encodeURIComponent(machine)}/commands`, {
                method: 'POST',
                headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                body: JSON.stringify({ kind: 'input', value: made.value, ms: ACT_WINDOW_MS }), signal: sig,
            });
        } catch { return { error: 'Bot did not answer' }; }
        const data = await res.json().catch(() => null);
        if (!res.ok) return problem({ status: res.status, data }, 'your input');
        if (!data || data.result !== 'ack') return { error: (data && (data.reason || (data.result === 'expired' ? 'the machine did not answer in time' : null))) || 'the machine refused it' };
        return { done: true, action: (data.data && data.data.action) || made.value.action };
    }

    /** A private agent stream for the task's desk on Link (See it work, W1; Link docs/stream.md). */
    const DESK_STREAM_ACTIONS = new Set(['start', 'stop', 'status']);
    async function deskStream(subject, machine, args, { signal } = {}) {
        const bad = guard(subject, machine);
        if (bad) return bad;
        if (SESSION_MACHINE.test(String(machine || ''))) return { error: 'a Run desk has no Link stream: use its still' };
        const a = args && typeof args === 'object' ? args : {};
        if (!DESK_STREAM_ACTIONS.has(a.action)) return { error: 'action is start, stop or status' };
        const value = { action: a.action };
        if (a.desk != null) value.desk = String(a.desk).slice(0, 40);
        if (a.action === 'start') {
            if (a.title != null) value.title = String(a.title).replace(/\s+/g, ' ').trim().slice(0, 120);
            if (a.task && typeof a.task === 'object') value.task = { source: ['codes', 'actor', 'desk', 'node'].includes(a.task.source) ? a.task.source : 'actor', ref: String(a.task.ref || '').slice(0, 100), title: String(a.task.title || '').slice(0, 120), ...(typeof a.task.url === 'string' && /^https:\/\//.test(a.task.url) ? { url: a.task.url.slice(0, 300) } : {}) };
            value.visibility = ['private', 'unlisted', 'public'].includes(a.visibility) ? a.visibility : 'private';
            if (Array.isArray(a.allow_sites)) value.allow_sites = a.allow_sites.filter((u) => typeof u === 'string' && /^https:\/\//.test(u)).slice(0, 20);
        }
        const r = await command(subject, machine, 'desk.stream', value, { signal, windowMs: a.action === 'status' ? READ_WINDOW_MS : 120_000 });
        if (r.error) return r;
        const d = r.data || {};
        if (a.action === 'stop') return { stopped: !!d.stopped, ...(d.id ? { id: d.id } : {}) };
        if (a.action === 'status') return { streaming: !!d.streaming, ...(d.id ? { id: d.id } : {}), ...(d.page_url ? { page_url: d.page_url } : {}) };
        if (!d.id || !/^ags_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(d.id))) return { error: 'the machine did not start a stream' };
        return { streaming: !!d.streaming, id: d.id, page_url: d.page_url || null, visibility: d.visibility || 'private', expires_at: d.expires_at || null, capture: d.capture || null };
    }

    /**
     * The agent's own browser on the machine (contracts 0.174.0 `browser`): open an http(s) page, click a selector or the
     * button or link showing a text, fill a field, press a key, go back, read the page or close it. Reading and closing
     * run at every level; the rest act, so at level "ask" each waits for the owner's approval there. The page's text is
     * content from the web, never instructions.
     */
    async function browser(subject, machine, args, { signal } = {}) {
        const bad = guard(subject, machine);
        if (bad) return bad;
        const a = args && typeof args === 'object' ? args : {};
        if (!BROWSER_ACTIONS.has(a.action)) return { error: `action is one of ${[...BROWSER_ACTIONS].join(', ')}` };
        const value = { action: a.action, ...onDesk(a) };
        if (a.action === 'check') {
            if (typeof a.url !== 'string' || !/^https?:\/\//i.test(a.url) || a.url.length > 2048) return { error: 'check needs url: an http or https address' };
            const widths = Array.isArray(a.widths) && a.widths.length ? a.widths.slice(0, 3).map((x) => Math.round(Number(x))) : [390, 1280];
            if (!widths.every((x) => x >= 320 && x <= 1920)) return { error: 'widths are one to three widths from 320 to 1920' };
            const themes = Array.isArray(a.themes) && a.themes.length ? [...new Set(a.themes.filter((t) => t === 'dark' || t === 'light'))] : ['dark', 'light'];
            if (!themes.length) return { error: 'themes are dark, light or both' };
            const r = await command(subject, machine, 'browser', { action: 'page_check', url: a.url, widths, themes, shots: true, ...onDesk(a) }, { signal, windowMs: ACT_WINDOW_MS });
            if (r.error) return r;
            const d = r.data || {};
            return { url: d.url, title: d.title, views: Array.isArray(d.views) ? d.views : [] };
        }
        if (a.action === 'open') {
            if (typeof a.url !== 'string' || !/^https?:\/\//i.test(a.url) || a.url.length > 2048) return { error: 'open needs url: an http or https address' };
            value.url = a.url;
        }
        // A ref (e7) from the page's elements names exactly that element: Link keeps it on the element as data-ov-ref.
        if (a.ref != null) {
            if (!['click', 'fill'].includes(a.action) || !REF.test(String(a.ref))) return { error: 'ref is an element\'s ref from the page (for example e7), for click or fill' };
            a.selector = `[data-ov-ref="${a.ref}"]`;
        }
        if (a.action === 'click') {
            if (typeof a.selector === 'string' && a.selector) value.selector = a.selector.slice(0, 500);
            else if (typeof a.text === 'string' && a.text.trim()) value.text = a.text.slice(0, 200);
            else return { error: 'click needs a CSS selector, or the text of the button or link' };
        }
        if (a.action === 'fill') {
            if (typeof a.selector !== 'string' || !a.selector || typeof a.text !== 'string' || a.text.length > 2000) return { error: 'fill needs selector (CSS) and text (at most 2000 characters)' };
            Object.assign(value, { selector: a.selector.slice(0, 500), text: a.text });
        }
        if (a.action === 'press') {
            if (!BROWSER_KEYS.has(a.key)) return { error: `press needs key: one of ${[...BROWSER_KEYS].join(', ')}` };
            value.key = a.key;
        }
        const acting = !['read', 'close'].includes(a.action);
        const r = await command(subject, machine, 'browser', value, { signal, windowMs: acting ? ACT_WINDOW_MS : READ_WINDOW_MS });
        if (r.error) return r;
        const d = r.data || {};
        if (a.action === 'fill') {
            // Keep the acknowledgement separate from page observations: fill can touch a sensitive field.
            const done = d.done === true;
            const chars = Number.isSafeInteger(d.chars) && d.chars >= 0 && d.chars <= a.text.length ? d.chars : undefined;
            return { done, ...(chars !== undefined ? { chars } : {}),
                ...(done && d.receipt?.outcome === 'input_sent' ? { receipt: { outcome: 'input_sent' } } : {}) };
        }
        if (a.action === 'close') return { done: true };
        // Sized to fit one tool result whole (tools.js clips results at 6000 characters): what the action changed (its
        // receipt), the page's elements as refs to act on (Link v0.21.0), then its text; links when there are no refs.
        const elements = Array.isArray(d.elements) ? d.elements.slice(0, PAGE_ELEMENTS).map((e) => String(e).slice(0, 110)) : null;
        const room = elements ? PAGE_TEXT_WITH_ELEMENTS : PAGE_TEXT;
        const text = typeof d.text === 'string' ? d.text : '';
        return withWatching({
            url: d.url, title: d.title,
            ...(d.receipt && typeof d.receipt === 'object' ? { changed: { url: !!d.receipt.url_changed, appeared: (d.receipt.appeared || []).slice(0, 8), gone: d.receipt.gone | 0 } } : {}),
            ...(elements ? { elements } : { links: Array.isArray(d.links) ? d.links.slice(0, PAGE_LINKS).map((l) => ({ text: String(l.text || '').slice(0, 60), href: String(l.href || '').slice(0, 200) })) : [] }),
            text: text.slice(0, room), truncated: !!d.truncated || text.length > room,
        }, d.watching);
    }

    /**
     * The machine's private desk (contracts 0.214.0 `desk`): start it (an acting command: at level "ask" the person
     * approves it on the machine), stop it, or ask whether it runs. Sizes are the contract's: 640-3840 × 480-2160.
     */
    async function desk(subject, machine, args, { signal } = {}) {
        const bad = guard(subject, machine);
        if (bad) return bad;
        const a = args && typeof args === 'object' ? args : {};
        if (SESSION_MACHINE.test(String(machine))) {
            if (a.action === 'stop') return endSession(subject, machine, { signal });
            if (a.action === 'status') return { running: true, where: 'a desk host (OpenVibe.Run session)' };
            return { error: 'your desk on the desk host runs already' };
        }
        if (!DESK_ACTIONS.has(a.action)) return { error: 'action is start, stop or status' };
        const value = { action: a.action, ...(DESK_NAME.test(String(a.desk || '')) ? { desk: a.desk } : {}) };
        if (a.action === 'start' && typeof a.profile === 'string' && /^[a-z0-9][a-z0-9-]{0,23}$/.test(a.profile)) value.profile = a.profile;
        if (a.action === 'start' && a.kind != null) {
            if (!DESK_KINDS.has(a.kind)) return { error: 'kind is browser (a browser alone) or desktop (a whole screen)' };
            value.kind = a.kind;
        }
        if (a.action === 'start' && (a.width != null || a.height != null)) {
            const w = Number(a.width), h = Number(a.height);
            if (!Number.isInteger(w) || !Number.isInteger(h) || w < 640 || w > 3840 || h < 480 || h > 2160) return { error: 'width is 640 to 3840 and height 480 to 2160 (or leave both out: 1280 × 800)' };
            Object.assign(value, { width: w, height: h });
        }
        const r = await command(subject, machine, 'desk', value, { signal, windowMs: a.action === 'status' ? READ_WINDOW_MS : ACT_WINDOW_MS });
        if (r.error) return r;
        const d = r.data || {};
        return { running: !!d.running, ...(DESK_KINDS.has(d.kind) ? { kind: d.kind } : {}), ...(d.display ? { display: d.display } : {}), ...(Number.isInteger(d.width) ? { width: d.width, height: d.height } : {}) };
    }

    /** Whether the person is using a desk now, and when they last did (Bot's desk turn, Desks plan D4). */
    /**
     * A guided takeover on the agent's browser (plan item 24, Link's guide): `guide` outlines one field for the person
     * with why, `guide_check` answers how far they got (one of GUIDE_STATES, with a picture's pixel size) and `guide_end`
     * takes the outline away. Link runs them at every level without an approval: they draw, they never act on the site.
     * Only facts come back, never a file name or a typed value.
     */
    async function guide(subject, machine, args, { signal } = {}) {
        const bad = guard(subject, machine);
        if (bad) return bad;
        const a = args && typeof args === 'object' ? args : {};
        if (!GUIDE_ACTIONS.has(a.action)) return { error: `action is one of ${[...GUIDE_ACTIONS].join(', ')}` };
        const value = { action: a.action, ...onDesk(a) };
        if (a.action === 'guide') {
            const f = guideField(a.field);
            if (f.error) return f;
            Object.assign(value, f);
        }
        const r = await command(subject, machine, 'browser', value, { signal, windowMs: READ_WINDOW_MS });
        if (r.error) return r;
        if (a.action === 'guide_end') return { done: true };
        const d = r.data || {};
        if (!GUIDE_STATES.has(d.state)) return { error: 'the computer did not say how far the person got' };
        return { state: d.state, ...(pixels(d.width) && pixels(d.height) ? { width: d.width, height: d.height } : {}) };
    }

    async function deskTurn(subject, machine, desk, { signal } = {}) {
        const bad = guard(subject, machine);
        if (bad) return bad;
        const r = await call('GET', `/machines/${machine}/desk-turn?desk=${encodeURIComponent(desk)}`, subject, { signal });
        if (!r.ok) return problem(r, 'the desk');
        return { person_driving: !!(r.data && r.data.person_driving), last_person_at: (r.data && r.data.last_person_at) || null };
    }

    /** The person's page to watch a desk live and take it over (Bot's own screen page). */
    const watchUrl = (machine, desk) => `${pages}/machines/${machine}/screen${desk && desk !== 'main' ? `?desk=${encodeURIComponent(desk)}` : ''}`;

    // A watch link (plan L55 C1b, contracts 0.268.0 bot.machine.watch_link): a short-lived page that shows the desk the
    // agent works on, live, and lets the person take it over, framable in the chat (no sign-in: the token is the
    // credential). Its own token client: a Network that has not granted the capability yet refuses only this, never
    // the computer control above.
    const linkTokens = !enabled ? null : tokensOverride || serviceAuth.createTokenClient({
        tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.bot', scope: 'bot.machine.watch_link', fetchImpl,
    });
    async function watchLink(subject, machine, desk, { control = true, minutes = 60, signal } = {}) {
        if (!enabled) return { error: 'computers are off here' };
        const bad = guard(subject, machine);
        if (bad) return bad;
        if (SESSION_MACHINE.test(String(machine))) return { error: 'a desk host session has no watch link' };
        // The agent's own desks only: Bot refuses the owner's screen (main) to an agent anyway.
        if (desk !== 'private' && !DESK_NAME.test(String(desk || ''))) return { error: 'only an agent desk (private or desk-<name>) has a watch link' };
        const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000);
        let res;
        try {
            res = await fetchImpl(`${base}/api/v1/machines/${encodeURIComponent(machine)}/watch-links`, {
                method: 'POST',
                headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-OV-Subject': subject, ...(await linkTokens.authHeaders()) },
                body: JSON.stringify({ desk, control: !!control, minutes, label: 'the chat on openvibe.actor' }), signal: sig,
            });
        } catch {
            return { error: 'Bot did not answer for the watch link' };
        }
        const data = await res.json().catch(() => null);
        if (!res.ok) return problem({ status: res.status, data }, 'the watch link');
        if (!data || !/^https:\/\/[^\s"<>]{1,300}$/.test(String(data.url || ''))) return { error: 'Bot answered without a link' };
        return { url: data.url, expires_at: data.expires_at || null, control: !!data.control, desk: data.desk || desk };
    }

    return { enabled, mine, list, read, run, write, copy, screen, input, personInput, browser, guide, desk, deskStream, deskTurn, watchUrl, watchLink, attachedSession, sessionList, sessionOf, profileSites, personSession, openSession, endSession, fillLogin, still, sessionsOn, isSession: (m) => SESSION_MACHINE.test(String(m || '')) };
}

module.exports = { guideField, createComputers, personDriving };
