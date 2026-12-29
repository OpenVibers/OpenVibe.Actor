'use strict';

/**
 * Who is calling /api/v1 — req.principal:
 *
 *   { kind: 'user', requester: 'user:usr_…', project: null, viaSession }    a person: their Network token as a Bearer,
 *                                                                           or this site's session cookie
 *   { kind: 'app', requester: 'app:app_…' | 'agent:agt_…' | 'service:x', project: 'prj_…' | null, claims }
 *                                                                           a Network app, agent or service token for
 *                                                                           audience openvibe.actor; each route names
 *                                                                           ONE capability it needs (actor.task.*)
 *   { kind: 'app', requester: 'user:usr_…', via: 'service:x', project: null, claims }
 *                                                                           a first-party service acting for a person
 *                                                                           who asked it to (X-OV-Subject: their watch's
 *                                                                           actor-task action): the task is the
 *                                                                           person's (their allowance, their list) and
 *                                                                           records the service; the service still needs
 *                                                                           the route's capability and sees only the
 *                                                                           tasks it started
 *   { kind: 'anonymous' }
 *
 * A request that presents a token is judged on that token alone: a bad one is refused, never downgraded to the
 * session or to anonymous. A write made with the session cookie must come from this site (Sec-Fetch-Site
 * same-origin, or an Origin equal to ours): another site cannot make a signed-in visitor spend their allowance.
 * A person acting for themself needs no capability; an app, agent or service needs the one the route names.
 */
const { serviceAuth, capabilities, http, ids } = require('openvibe-contracts');
const { sameSecret } = require('../auth/local');
const subject = require('./subject');

const PRINCIPAL_SUB = /^(svc|app|mod|agent):/;
const PROJECT_RE = /^prj_[0-9A-HJKMNP-TV-Z]{26}$/;
const CAPABILITIES = ['actor.task.create', 'actor.skill.run', 'actor.task.read', 'actor.task.list', 'actor.task.view_ticket', 'actor.agent.read', 'actor.agent.manage', 'actor.agent.run', 'actor.resource.read', 'actor.resource.control', 'actor.actions.read', 'actor.approval.decide', 'actor.a2a.task', 'actor.model.manage', 'actor.config.manage', 'actor.timeline.read', 'actor.assignment.read', 'actor.assignment.cancel'];

function decodePayload(token) {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return null;
    try { return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); } catch { return null; }
}

function requesterOfSub(sub) {
    if (sub.startsWith('svc:')) return `service:${sub.slice(4)}`;
    return sub;   // app:app_…, agent:agt_…, mod:mod_…
}

function sameOrigin(req, baseUrl) {
    const site = String(req.get('sec-fetch-site') || '');
    if (site) return site === 'same-origin';
    const origin = req.get('origin');
    if (origin) return origin === baseUrl || origin === `${req.protocol}://${req.get('host')}`;
    return false;
}

function createPrincipal({ config, keys }) {
    const sh = config.selfHosted || {};
    async function resolve(req) {
        const header = String(req.headers.authorization || '');
        // A self-hosted Actor (auth/local.js) has one owner and no Network: its API token is the only Bearer it takes.
        if (sh.on && header.startsWith('Bearer ')) {
            if (!sameSecret(header.slice(7).trim(), sh.ownerToken)) return { error: [401, 'token.invalid', 'this Actor takes its owner\'s token (ACTOR_OWNER_TOKEN) only'] };
            return { principal: { kind: 'user', requester: `user:${sh.ownerSubject}`, project: null, viaSession: false } };
        }
        if (header.startsWith('Bearer ')) {
            const token = header.slice(7).trim();
            const payload = decodePayload(token);
            if (payload && payload.iss === `${config.networkIssuer.replace(/\/+$/, '')}/dock`) {
                const v = await keys.verifyUser(token, { issuer: payload.iss, audience: 'openvibe.network' });
                if (!v.ok) return { error: [401, 'token.invalid', v.reason] };
                const c = v.claims;
                if (c.client_id !== 'companion' || c.typ !== undefined || c.purpose !== undefined || c.actor_type !== undefined || c.role !== undefined || c.staff_caps !== undefined || !/^fam_[0-9a-f]{24}$/.test(c.fam || '') || !ids.isSubjectId('user', c.subject_id)) return { error: [401, 'token.invalid', 'Not a Dock sign-in.'] };
                return { principal: { kind: 'dock', requester: `user:${c.subject_id}`, claims: c, viaSession: false } };
            }
            if (payload && typeof payload.sub === 'string' && PRINCIPAL_SUB.test(payload.sub)) {
                const publicKey = await keys.pemForToken(token);
                if (!publicKey) return { error: [503, 'identity.unavailable', 'the Network signing key is not loaded yet'] };
                const r = serviceAuth.verifyServiceToken(token, { publicKey, issuer: config.networkIssuer, audience: config.audience });
                if (!r.ok) return { error: [401, r.code || 'token.invalid', r.reason || 'the token does not verify'] };
                const project = typeof r.claims.project_id === 'string' && PROJECT_RE.test(r.claims.project_id) ? r.claims.project_id : null;
                const named = req.get('x-ov-subject');
                if (named !== undefined) {
                    // A person acts for a person only when the token says so: a token that names the person itself
                    // (on_behalf_of) acts for that person only, a token whose grant lists them (on_behalf_of_any) may
                    // act for those, and a first-party service may act for a person it was asked to help. A developer
                    // app or an agent otherwise acts as itself (an app's person is its token's on_behalf_of, never a
                    // header).
                    const sub = String(r.claims.sub);
                    if (!ids.isSubjectId('user', named)) return { error: [400, 'subject.invalid', 'X-OV-Subject must be a usr_… subject id'] };
                    const named2 = subject.claimPerson(r.claims);
                    if (named2) {
                        if (named2 !== named) return { error: [403, 'subject.mismatch', 'this token acts for another person'] };
                    } else if (!subject.grantPeople(r.claims).includes(named)) {
                        if (!sub.startsWith('svc:') || r.claims.actor_type !== 'service') return { error: [403, 'subject.not_delegated', 'this token may not act for that person (X-OV-Subject)'] };
                    }
                    return { principal: { kind: 'app', requester: `user:${named}`, via: requesterOfSub(sub), project: null, claims: r.claims } };
                }
                return { principal: { kind: 'app', requester: requesterOfSub(r.claims.sub), project, claims: r.claims } };
            }
            // A person's own Network token (the same kind this site's session holds).
            const v = await keys.verifyUser(token, { issuer: config.networkIssuer, audience: config.oauth.sessionAudience });
            if (!v.ok) return { error: [401, v.expired ? 'token.expired' : 'token.invalid', v.reason] };
            if (v.claims.typ === 'fedcm' || v.claims.actor_type !== undefined) return { error: [401, 'token.invalid', 'not a person\'s token'] };
            if (!ids.isSubjectId('user', v.claims.subject_id)) return { error: [403, 'identity.no_subject', 'this account has no canonical subject yet; sign in again'] };
            return { principal: { kind: 'user', requester: `user:${v.claims.subject_id}`, project: null, viaSession: false, claims: v.claims } };
        }
        const viewer = req.viewer;
        if (viewer && viewer.kind === 'user' && ids.isSubjectId('user', viewer.subject)) {
            return { principal: { kind: 'user', requester: `user:${viewer.subject}`, project: null, viaSession: true } };
        }
        return { principal: { kind: 'anonymous' } };
    }

    async function middleware(req, res, next) {
        const r = await resolve(req);
        if (r.error) return http.sendProblem(res, r.error[0], r.error[1], { detail: r.error[2], ctx: req.ov });
        req.principal = r.principal;
        return next();
    }

    /** One route's guard: a person needs nothing more (writes by cookie must be same-origin); an app the capability. */
    function require_(cap) {
        if (!CAPABILITIES.includes(cap)) throw new Error(`requireCapability(${cap}): not one of Actor's capabilities`);
        return function guard(req, res, next) {
            const p = req.principal;
            if (p.kind === 'anonymous') return http.sendProblem(res, 401, 'token.required', { detail: 'Sign in at openvibe.actor, or send a Network token (a person\'s, or an app\'s with this capability for openvibe.actor).', ctx: req.ov });
            if (p.kind === 'user') {
                if (p.viaSession && req.method !== 'GET' && !sameOrigin(req, config.baseUrl)) return http.sendProblem(res, 403, 'request.cross_site', { detail: 'A signed-in request that changes something must come from openvibe.actor itself.', ctx: req.ov });
                return next();
            }
            if (p.kind === 'dock') return http.sendProblem(res, 403, 'scope.denied', { detail: 'This Dock sign-in only grants access to your Actor.', ctx: req.ov });
            const decision = capabilities.check(p.claims, cap);
            if (decision.allowed) return next();
            // These v1 ids are enforced here until the matching Contracts manifests are released.
            if (['actor.agent.manage', 'actor.agent.run', 'actor.skill.run'].includes(cap) && Array.isArray(p.claims.cap) && p.claims.cap.includes(cap)) return next();
            return http.sendProblem(res, 403, decision.code || 'capability.denied', { detail: decision.reason || `${cap} not granted`, ctx: req.ov });
        };
    }

    return { middleware, resolve, requireCapability: require_ };
}

/**
 * The person's own Network sign-in, for a call another OpenVibe service takes from the person alone (giving a Run desk
 * back): the Network user token this request was verified with, or the one this site's session holds. Never a Dock
 * token, an app's or a service's, and never a self-hosted Actor's owner token: ACTOR_OWNER_TOKEN is that Actor's own
 * secret, not a Network sign-in, and it must not leave it (a person principal from it carries no Network claims).
 */
function ownNetworkToken(req) {
    const p = req && req.principal;
    if (!p || p.kind !== 'user') return null;
    if (p.viaSession) return req.token || (req.viewer && req.viewer.token) || null;
    if (!p.claims) return null;
    const h = String(req.headers.authorization || '');
    return (h.startsWith('Bearer ') && h.slice(7).trim()) || null;
}

module.exports = { createPrincipal, CAPABILITIES, decodePayload, sameOrigin, ownNetworkToken };
