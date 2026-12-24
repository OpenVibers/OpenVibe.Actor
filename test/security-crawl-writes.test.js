'use strict';
// The write half of the crawler, on its own: a write request that never reached the app is not coverage, and
// every write request carries the app's own Origin - as every person, with a broken body and with a well-formed
// one - so the routes that answer an origin differently are really reached.
const assert = require('assert');
const { crawlWrites, BROKEN } = require('./security-crawl');

/** The app's own origin: the write half sends it, or the crawl refuses to run. */
const ORIGIN = 'https://openvibe.actor';
/** A body the parser refuses, and one the route itself has to answer. */
const WELL_FORMED = JSON.stringify({ title: 'x', body: 'x', visibility: 'public' });

/** An app with one route that has a parameter: the crawler needs its router stack. */
const APP = { _router: { stack: [{ route: { path: '/thing/:id', methods: { get: true, post: true } } }] } };

(async () => {
    // A write request that never reached the app is not coverage.
    const dead = { get: async () => { throw new Error('the socket died before the answer'); } };
    const missed = await crawlWrites(dead, APP, () => ['x'], { anonymous: null, dev: 'D' }, {}, { origin: ORIGIN });
    assert.equal(missed.asked, 2, 'both requests were asked');
    assert.equal(missed.answered, 0, 'neither one got an answer');
    assert.equal(missed.missed.length, 2, 'both are listed as missed');

    // A write request that got an answer is coverage.
    const alive = { get: async () => ({ status: 200, text: 'ok', headers: {} }) };
    const answered = await crawlWrites(alive, APP, () => ['x'], { anonymous: null, dev: 'D' }, {}, { origin: ORIGIN });
    assert.equal(answered.answered, answered.expected, 'every request got an answer');
    assert.deepStrictEqual(answered.missed, [], 'none of them is missed');

    // Every write request carries the app origin and the browser's same-site marker, as every person
    // and with both bodies. The marker is what lets the write reach the route's own authorization:
    // the share router's CSRF guard answers 403 `share.csrf` without it, so the route is never reached.
    const sent = [];
    const t = { get: async (path, o = {}) => { sent.push({ who: o.as ? 'author' : 'anonymous', body: o.body, origin: (o.headers || {}).origin, marker: (o.headers || {})['sec-fetch-site'] }); return { status: 200, text: 'ok', headers: {} }; } };
    for (const body of [BROKEN, WELL_FORMED]) {
        await crawlWrites(t, APP, () => ['x'], { anonymous: null, author: 'A' }, {}, { body, origin: ORIGIN });
    }
    assert.equal(sent.length, 4, 'the write route and path, as two people, with two bodies');
    for (const who of ['anonymous', 'author']) {
        for (const body of [BROKEN, WELL_FORMED]) {
            const one = sent.find((s) => s.who === who && s.body === body);
            assert.ok(one, `the request as ${who} with ${body === BROKEN ? 'a broken' : 'a well-formed'} body was made`);
            assert.equal(one.origin, ORIGIN, 'and it carries the app origin');
            assert.equal(one.marker, 'same-origin', 'and the same-site marker a browser sends, so the write reaches the route\'s own authorization instead of the CSRF guard\'s 403 `share.csrf`');
        }
    }

    // A write crawl without the app origin does not run at all.
    let thrown = null;
    try { await crawlWrites(alive, APP, () => ['x'], { anonymous: null }, {}, {}); } catch (e) { thrown = e; }
    assert.ok(thrown, 'the crawl refused to run without the origin');
    assert.ok(/origin/i.test(String(thrown.message)), 'and it says why');

    console.log('security-crawl-writes: the write half asks, counts and carries the origin');
})().catch((e) => { console.error(e); process.exit(1); });
