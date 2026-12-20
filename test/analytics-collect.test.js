'use strict';
// Server request analytics (plan-analytics-1219 P1): Actor's requests are counted for Network's P1 ingest, and
// the service never fails to boot over counting - without the env, or half-set, the collector is simply off.
const assert = require('assert');
const { createAnalyticsCollector, siteOf } = require('../server/analytics');

const KEY = 'A'.repeat(43);
const config = { baseUrl: 'https://openvibe.actor', networkInternalUrl: 'http://127.0.0.1:4000', oauth: { clientId: 'actor', clientSecret: 'secret' } };

const warnings = () => {
    const lines = [];
    return { log: { warn: (m) => lines.push(String(m)), error: () => {}, info: () => {} }, lines };
};

(async () => {
    // ── off, without saying anything ──────────────────────────────────────
    const off = createAnalyticsCollector({ config, env: {}, collect: () => ({ middleware: true }) });
    assert.equal(off, null, 'no ingest url means no collector');
    assert.equal(createAnalyticsCollector({ config, env: { ANALYTICS_INGEST_URL: 'https://openvibe.network/api/v1/analytics/ingest' }, collect: () => ({}) }), null,
        'no visitor key means no collector');

    // ── on, with the ingest url and a key ─────────────────────────────────
    let seen = null;
    const tokenFetch = async (url) => {
        assert.match(String(url), /oauth\/token$/, 'the token comes from Network\'s token endpoint');
        return { ok: true, status: 200, json: async () => ({ access_token: 'the-token', token_type: 'Bearer', expires_in: 3600 }) };
    };
    const collector = createAnalyticsCollector({
        config,
        fetchImpl: tokenFetch,
        env: { ANALYTICS_INGEST_URL: 'https://openvibe.network/api/v1/analytics/ingest', ANALYTICS_VISITOR_KEY: KEY },
        collect: (options) => { seen = options; return { middleware: 'the collector' }; },
    });
    assert.ok(collector, 'the collector is created');
    assert.equal(seen.ingestUrl, 'https://openvibe.network/api/v1/analytics/ingest', 'the events go to the P1 ingest');
    assert.equal(seen.site, 'openvibe.actor', 'the events are counted for Actor');
    assert.equal(seen.visitorKey, KEY, 'the visitor key is the daily-rotating one');
    assert.equal(typeof seen.getServiceToken, 'function', 'the service token is asked for when it is sent');
    assert.equal(siteOf({ baseUrl: 'https://openvibe.actor' }), 'openvibe.actor', 'the site is this host');
    assert.equal(siteOf({}), 'openvibe.actor', 'without a base url the site is the canonical one');

    // ── the service token comes from Network ──────────────────────────────
    const token = await seen.getServiceToken();
    assert.equal(token, 'the-token', 'the bearer token is what Network answered');

    // ── without a service secret there is no token, and it says so ────────
    const { log: log0, lines: lines0 } = warnings();
    let seen0 = null;
    createAnalyticsCollector({
        config: { baseUrl: 'https://openvibe.actor' },
        env: { ANALYTICS_INGEST_URL: 'https://openvibe.network/x', ANALYTICS_VISITOR_KEY: KEY },
        log: log0,
        collect: (options) => { seen0 = options; return { middleware: true }; },
    });
    await assert.rejects(() => seen0.getServiceToken(), /service token/, 'without a secret there is no token');

    // ── half-set: one warning, no collector, no throw ─────────────────────
    const { log, lines } = warnings();
    assert.equal(createAnalyticsCollector({ config, env: { ANALYTICS_INGEST_URL: 'https://openvibe.network/x', ANALYTICS_VISITOR_KEY: 'short' }, log, collect: () => ({}) }), null,
        'a key that is not a key means no collector');
    assert.equal(lines.length, 1, 'and it says so once');

    // ── a collector that refuses is not the service's problem ─────────────
    const { log: log2, lines: lines2 } = warnings();
    assert.equal(createAnalyticsCollector({
        config,
        env: { ANALYTICS_INGEST_URL: 'https://openvibe.network/x', ANALYTICS_VISITOR_KEY: KEY },
        log: log2,
        collect: () => { throw new Error('the SDK is broken'); },
    }), null, 'a collector that cannot start means no collector');
    assert.equal(lines2.length, 1, 'and it says so once');

    // ── an SDK without the collector is off, not a crash ───────────────────
    const { log: log3, lines: lines3 } = warnings();
    const real = createAnalyticsCollector({
        config,
        env: { ANALYTICS_INGEST_URL: 'https://openvibe.network/x', ANALYTICS_VISITOR_KEY: KEY },
        log: log3,
    });
    if (real === null) assert.equal(lines3.length, 1, 'the missing collector is said once');
    else assert.ok(real, 'when the SDK carries the collector, it is created');

    console.log('actor analytics collector: all checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
