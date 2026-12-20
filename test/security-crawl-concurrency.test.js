'use strict';
/**
 * The crawler behind the security suite asks a fixed number of requests at a time, and that number is
 * written next to the code that runs it (GET_CONCURRENCY and WRITE_CONCURRENCY in
 * test/security-crawl.js). This file measures the requests really in flight and says they are the ones the
 * code claims: a claim that drifts from the code fails here instead of in a review.
 *
 *   node test/security-crawl-concurrency.test.js
 */
const assert = require('assert');
const { check, done } = require('./helpers/boot');
const { crawl, crawlWrites, GET_CONCURRENCY, WRITE_CONCURRENCY } = require('./security-crawl');

/** A client that counts the requests it has in flight and answers every one of them. */
function countingClient() {
    const state = { inFlight: 0, most: 0, calls: 0 };
    return {
        state,
        t: {
            get: async () => {
                state.calls++;
                state.inFlight++;
                if (state.inFlight > state.most) state.most = state.inFlight;
                await new Promise((r) => setTimeout(r, 2));
                state.inFlight--;
                return { status: 200, text: 'ok', headers: {} };
            },
        },
    };
}

/** An app with that many write routes, so the write half has more work than it has workers. */
function appWithWrites(writes) {
    const stack = [];
    for (let i = 0; i < writes; i++) stack.push({ route: { path: '/thing/' + i, methods: { post: true } } });
    return { _router: { stack } };
}

/** The app's own origin: the write half sends it, or the crawl refuses to run. */
const ORIGIN = 'https://openvibe.actor';

(async () => {
    await check('the GET crawl asks exactly the requests it claims at a time', async () => {
        const { t, state } = countingClient();
        const paths = Array.from({ length: GET_CONCURRENCY * 3 }, (_, i) => '/path/' + i);
        const r = await crawl(t, paths, { anonymous: null, dev: 'D' }, () => ({}));
        assert.equal(state.most, GET_CONCURRENCY, 'the most requests in flight at once was ' + state.most + ', the code claims ' + GET_CONCURRENCY);
        assert.equal(r.asked, paths.length * 2, 'every path was asked as every person');
        assert.equal(r.answered, paths.length * 2, 'every request got an answer');
    });

    await check('the write half asks exactly the requests it claims at a time', async () => {
        const { t, state } = countingClient();
        const app = appWithWrites(WRITE_CONCURRENCY * 2);
        const r = await crawlWrites(t, app, () => ['x'], { anonymous: null }, {}, { origin: ORIGIN });
        assert.equal(state.most, WRITE_CONCURRENCY, 'the most requests in flight at once was ' + state.most + ', the code claims ' + WRITE_CONCURRENCY);
        assert.equal(r.asked, r.expected, 'every write route and path was asked');
        assert.equal(r.answered, r.expected, 'every write request got an answer');
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });