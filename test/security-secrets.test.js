'use strict';
/**
 * Codes' own secrets never leave in a response, an event or a log line (roadmap WS-R task 5, the
 * internal-secret class). Codes' environment holds one: its Network OAuth client secret, a sentinel here. Every route
 * the booted app has (listed from Express's router stack) is requested as anonymous, a signed-in person and a Network
 * admin with real and nonsense ids, plus the sign-in callback with a forged code (it posts the client secret to
 * Network), the developer console's old addresses (now redirects), unknown paths and every write route with a broken
 * body. No body or header may carry it, nor may the database or the captured log lines.
 *
 *   node test/security-secrets.test.js
 */
const assert = require('assert');
const appModule = require('../server/app');
let capturedApp = null;
const realCreate = appModule.createApp;
appModule.createApp = async (...a) => { const built = await realCreate(...a); capturedApp = built.app; return built; };
const { boot, check, done } = require('./helpers/boot');
const { crawlWrites, getPaths, crawl, listRoutes, expand, leaks, nextAddress } = require('./security-crawl');

const SECRETS = { OV_OAUTH_CLIENT_SECRET: 'sentinel-not-a-secret-codes-oauth-client' };

/** The app's own origin: the write half sends it, or the crawl refuses to run. */
const ORIGIN = 'https://openvibe.actor';

(async () => {
    const t = await boot({ env: SECRETS });
    const dev = t.network.addUser('dev');
    const staff = t.network.addUser('root', { role: 'admin' });

    await check('every GET route, as three people, with real and nonsense ids: no sentinel', async () => {
        const nonsense = ['nope', "'\"<x>", 'x'.repeat(300)];
        const values = () => ['claude-code', ...nonsense];
        const paths = getPaths(capturedApp, values, {
            query: 'q=x&code=forged&state=forged&next=%2F',
            extra: ['/api/health', '/api/ready', '/metrics', '/release.json', '/auth/callback?code=forged&state=forged', '/callback?code=forged&state=forged', '/api/nope', '/nope', '/.env', '/api/%',
                '/projects', '/docs/api', '/oauth/test-callback?code=x', '/api/v1/releases/rel_x', '/docs/harnesses'],
        });
        const r = await crawl(t, paths, { anonymous: null, dev, staff }, () => SECRETS);
        const matrix = paths.length * Object.keys({ anonymous: null, dev, staff }).length;
        assert.equal(r.asked, matrix, "every path was asked as every person (" + r.asked + " of " + matrix + ")");
        assert.equal(r.answered, matrix, "every request got a response (" + r.answered + " of " + matrix + ")");
        assert.deepStrictEqual(r.missed, [], "every request reached the app and its answer could be read: " + r.missed.join(", "));
        process.stdout.write("  " + matrix + " requests: " + paths.length + " paths as " + Object.keys({ anonymous: null, dev, staff }).length + " people\n");
        assert.ok(r.answered >= paths.length * 2, `${r.answered} answers`);
        assert.deepStrictEqual(r.found, []);
    });

    await check('every write route with a broken body, anonymous and as the developer: no sentinel', async () => {
        const people = { anonymous: null, dev };
        const r = await crawlWrites(t, capturedApp, () => ['x'], people, SECRETS, { origin: ORIGIN });
        // The matrix is counted, not assumed: every write route and path of the app was asked, as every
        // person, each request with its own address, and each one must have reached the app.
        const writePairs = [];
        for (const route of listRoutes(capturedApp)) {
            for (const method of route.methods.filter((m) => ["post", "put", "patch", "delete"].includes(m))) {
                for (const p of expand(route.path, () => ['x'])) writePairs.push(method + " " + p);
            }
        }
        assert.equal(r.expected, writePairs.length * Object.keys(people).length, "every write route and path of the app is in the matrix (" + r.expected + " of " + writePairs.length + " x " + Object.keys(people).length + ")");
        assert.equal(r.asked, r.expected, "every write route and path was asked as every person (" + r.asked + " of " + r.expected + ")");
        assert.equal(r.answered, r.expected, "every write request got a response (" + r.answered + " of " + r.expected + ")");
        assert.deepStrictEqual(r.missed, [], "every write request reached the app and its answer could be read: " + r.missed.join(", "));
        process.stdout.write("  " + r.asked + " write requests: " + writePairs.length + " write routes and paths as " + Object.keys(people).length + " people\n");
        assert.deepStrictEqual(r.found, []);
    });

    await check('the database and the captured log lines carry no sentinel', async () => {
        const text = await t.dbDump() + t.logs();
        for (const [k, v] of Object.entries(SECRETS)) assert.ok(!text.includes(v), `${k} in the database or the logs`);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
