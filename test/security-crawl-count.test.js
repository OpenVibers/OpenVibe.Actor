'use strict';
/**
 * The crawler behind the security suite counts the requests it made, and the test that uses it says that every
 * path was asked as every person and that every request got an answer that could be read. This file proves
 * the second half on its own: a request that never reached the app (a transport failure) is not coverage, so a
 * broken socket cannot pass the security suite as if the app had answered.
 *
 *   node test/security-crawl-count.test.js
 */
const assert = require('assert');
const { check, done } = require('./helpers/boot');
const { crawlWrites } = require('./security-crawl');

/** A booted app with one route that has a parameter: the crawler needs its router stack. */
const APP = {
    _router: {
        stack: [
            { route: { path: '/thing/:id', methods: { get: true, post: true } } },
        ],
    },
};

/** The app's own origin: the write half sends it, or the crawl refuses to run. */
const ORIGIN = 'https://openvibe.actor';

(async () => {
    await check('a write request that never reached the app is not coverage', async () => {
        const asked = [];
        const t = {
            get: async (path) => { asked.push(path); throw new Error('the socket died before the answer'); },
        };
        const r = await crawlWrites(t, APP, () => ['x'], { anonymous: null, dev: 'D' }, { SENTINEL: 'sentinel-not-a-secret' }, { origin: ORIGIN });
        assert.equal(r.expected, 2, 'the write route and path of the app, as two people');
        assert.equal(r.asked, 2, 'both requests were asked');
        assert.equal(r.answered, 0, 'neither one got an answer');
        assert.equal(r.missed.length, 2, 'both are listed as missed');
    });

    await check('a write request that got an answer is coverage', async () => {
        const t = {
            get: async () => ({ status: 200, text: 'ok', headers: {} }),
        };
        const r = await crawlWrites(t, APP, () => ['x'], { anonymous: null, dev: 'D' }, { SENTINEL: 'sentinel-not-a-secret' }, { origin: ORIGIN });
        assert.equal(r.answered, r.expected, 'every request got an answer');
        assert.deepStrictEqual(r.missed, [], 'none of them is missed');
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });