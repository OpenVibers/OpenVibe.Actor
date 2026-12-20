'use strict';
/**
 * Server request analytics (plan-analytics-1219 P1): Actor's requests counted by openvibe-sdk/analytics and
 * delivered to Network's P1 ingest (POST /api/v1/analytics/ingest, the network.analytics.ingest cap), like the
 * other services that already do this: env-gated and created once at boot. Unset ANALYTICS_INGEST_URL (tests,
 * drills, not yet turned on) -> null and nothing is mounted. Configured but half-set (no 32-byte
 * ANALYTICS_VISITOR_KEY, no service token, or an SDK that does not carry the collector yet) -> null with one
 * warning: a service must never fail to boot over counting. The collector itself never throws into a request,
 * hashes visitors with the daily-rotating key (never a raw address) and names no account on its own. Turning it
 * on for real is the operator's step: the ingest grant for Actor's principal in Network's deployment config, then
 * the env here.
 */
const { serviceAuth } = require('openvibe-contracts');

const VISITOR_KEY = /^[A-Za-z0-9_-]{43}$/;   // a 32-byte key, base64url

/** The collector, when the installed SDK carries it. */
function loadCollector() {
    try {
        const mod = require('openvibe-sdk/analytics');
        return typeof mod?.collect === 'function' ? mod.collect : null;
    } catch {
        return null;
    }
}

/**
 * The route template of a request, with the mount in front of it: a route of the /api/v1/fabric router is
 * "/api/v1/fabric/..." and not "/...", so the ingest does not merge two unrelated routes into one. A route
 * that is a pattern (a regular expression) is not a template and is left to the collector.
 */
function routeTemplateOf(req) {
    const path = req?.route?.path;
    if (path == null) return null;
    const one = Array.isArray(path) ? path[0] : path;
    if (one instanceof RegExp) return null;
    const base = typeof req?.baseUrl === 'string' ? req.baseUrl : '';
    return base + String(one);
}

/** The site the events are counted for: this service's own host. */
function siteOf(config) {
    try {
        const host = new URL(config?.baseUrl || '').hostname;
        return host || 'openvibe.actor';
    } catch {
        return 'openvibe.actor';
    }
}

function createAnalyticsCollector({ config, fetchImpl = globalThis.fetch, log = console, env = process.env, collect = null } = {}) {
    const ingestUrl = env.ANALYTICS_INGEST_URL || '';
    if (!ingestUrl) return null;
    const visitorKey = env.ANALYTICS_VISITOR_KEY || '';
    if (!VISITOR_KEY.test(visitorKey)) {
        log.warn('[Actor] analytics collector off: ANALYTICS_VISITOR_KEY is not a 32-byte key');
        return null;
    }
    // Without a service secret there is no bearer to send the events with: the collector would drop every
    // batch on the floor without a word. The collection is off instead, and it says so once.
    if (!config?.oauth?.clientSecret || !config?.networkInternalUrl) {
        log.warn('[Actor] analytics collector off: no service credentials (OV_OAUTH_CLIENT_SECRET and the Network internal url)');
        return null;
    }
    const collector = collect || loadCollector();
    if (!collector) {
        log.warn('[Actor] analytics collector off: the installed openvibe-sdk has no analytics collector yet');
        return null;
    }
    try {
        const tokens = config?.oauth?.clientSecret && config?.networkInternalUrl
            ? serviceAuth.createTokenClient({
                tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: config.oauth.clientId,
                clientSecret: config.oauth.clientSecret, audience: 'openvibe.network',
                scope: 'network.analytics.ingest', fetchImpl,
            })
            : null;
        return collector({
            ingestUrl, site: siteOf(config), fetch: fetchImpl, visitorKey,
            // The client's own address, as the trusted proxy reports it (app.set('trust proxy')): behind the proxy
            // every visitor shares one socket address, and two visitors must not become one.
            clientIp: (req) => req?.ip || req?.socket?.remoteAddress || null,
            // The route template with its mount in front of it: a route of the /api/v1/fabric router is
            // "/api/v1/fabric/...", not "/...", so the ingest does not merge two unrelated routes into one.
            describeRequest: (req) => ({ route: routeTemplateOf(req) }),
            getServiceToken: async () => {
                if (!tokens) throw new Error('Actor has no service token (OV_OAUTH_CLIENT_SECRET / Network internal URL), so analytics cannot be sent');
                const headers = await tokens.authHeaders();
                const m = /^Bearer (.+)$/.exec(headers.Authorization || '');
                if (!m) throw new Error('analytics service token unavailable');
                return m[1];
            },
        });
    } catch (e) {
        log.warn(`[Actor] analytics collector off: ${e.message} (set ANALYTICS_INGEST_URL and a 32-byte ANALYTICS_VISITOR_KEY to turn it on)`);
        return null;
    }
}

module.exports = { createAnalyticsCollector, siteOf, VISITOR_KEY };
