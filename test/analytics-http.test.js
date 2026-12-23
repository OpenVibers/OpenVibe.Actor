'use strict';
// The P1 analytics collector, counted through real HTTP and a loopback ingest (plan-analytics-1219 P1): two
// clients behind the proxy are two visitors, the expert site's page view is not Actor's traffic, and the API
// document is counted like every other request.
const assert = require('assert');
const http = require('node:http');
const { boot, check, done } = require('./helpers/boot');

const KEY = 'A'.repeat(43);

/** One request, with the headers we want (fetch may not carry a Host header). */
function ask(base, path, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request(base + path, { headers }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', reject);
        req.end();
    });
}

async function until(fn, ms = 8000) {
    const untilAt = Date.now() + ms;
    while (Date.now() < untilAt) {
        if (fn()) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
}

(async () => {
    const events = [];
    const ingest = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
            try { for (const e of (JSON.parse(body) || {}).events || []) events.push(e); } catch { /* another body */ }
            res.writeHead(202, { 'content-type': 'application/json' }).end('{}');
        });
    });
    await new Promise((resolve) => ingest.listen(0, '127.0.0.1', resolve));
    const ingestUrl = 'http://127.0.0.1:' + ingest.address().port + '/api/v1/analytics/ingest';

    const t = await boot({
        env: {
            ANALYTICS_INGEST_URL: ingestUrl,
            ANALYTICS_VISITOR_KEY: KEY,
            // The expert site is served from this process too; it needs its own sign-in to be served at all.
            EXPERT_OAUTH_CLIENT_SECRET: 'expert-secret',
        },
    });
    try {
        assert.ok(t.ctx.analytics, 'the collector is on');

        // Two clients behind the proxy, one user agent: two visitors.
        await ask(t.base, '/openapi.json', { 'x-forwarded-for': '203.0.113.5', 'user-agent': 'Mozilla/5.0' });
        await ask(t.base, '/openapi.json', { 'x-forwarded-for': '203.0.113.6', 'user-agent': 'Mozilla/5.0' });
        // The expert site's page view: the same process, another site.
        await ask(t.base, '/experts', { host: 'openvibe.expert', 'user-agent': 'Mozilla/5.0' });
        // A route of a mounted router: the ingest must see the whole path.
        await ask(t.base, '/api/v1/agent-systems', { 'x-forwarded-for': '203.0.113.5', 'user-agent': 'Mozilla/5.0' });

        await t.ctx.analytics.flush();
        await until(() => events.length >= 3);

        await check('the requests of the site are counted, the expert page view is not', () => {
            assert.equal(events.length, 3, 'three requests were answered, three events were sent');
            assert.equal(events.filter((e) => e.route === '/openapi.json').length, 2, 'the API document is counted like any other request');
            assert.equal(events[0].site, 'openvibe.actor', 'the events are counted for Actor');
        });
        await check('a route of a mounted router keeps its mount', () => {
            const mounted = events.find((e) => e.route && e.route.startsWith('/api/v1'));
            assert.ok(mounted, 'the mounted route is counted with its full path');
            assert.equal(mounted.route, '/api/v1/agent-systems', 'and not the router-relative path');
        });
        await check('two clients behind the proxy are two visitors', () => {
            assert.ok(events[0].visitor && events[1].visitor, 'a visitor is counted');
            assert.notEqual(events[0].visitor, events[1].visitor, 'the proxy does not make two visitors one');
        });
    } finally {
        await t.close();
        await new Promise((resolve) => ingest.close(resolve));
    }
    done();
})().catch((err) => { process.stderr.write(String((err && err.stack) || err) + '\n'); process.exit(1); });
