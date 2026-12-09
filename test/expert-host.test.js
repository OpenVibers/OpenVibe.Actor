'use strict';
/**
 * openvibe.expert from Actor (plan §D item 6): with the expert client's secret, a request for openvibe.expert gets the
 * gallery at /, an Expert at /<bp_id>, its own sign-in (Network's `expert` client, openvibe.expert's callback), and
 * openvibe.actor for everything that lives there; openvibe.actor is unchanged. Without the secret, nothing changes.
 */
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');

const EXPERT = { host: 'openvibe.expert', 'x-forwarded-host': 'openvibe.expert' };   // fetch drops Host; nginx sends both

(async () => {
    const t = await boot({ env: { EXPERT_OAUTH_CLIENT_SECRET: 'expert-secret' } });
    const off = await boot();
    try {
        await check('openvibe.expert/ is the gallery; openvibe.actor/ is still Actor', async () => {
            const gallery = await t.get('/', { headers: EXPERT });
            assert.equal(gallery.status, 200, gallery.text.slice(0, 200));
            assert.match(gallery.text, /Agents with a personality and a job/);
            const actorHome = await t.get('/');
            assert.doesNotMatch(actorHome.text, /Agents with a personality and a job/, 'Actor\'s own home is not the gallery');
            assert.match(gallery.text, /<link rel="canonical" href="https:\/\/openvibe\.expert\/">/, 'its own address, not Actor\'s home');
            assert.doesNotMatch(gallery.text, /OpenVibe\.Actor<\/title>/);
            assert.match((await t.get('/experts')).text, /<link rel="canonical" href="https:\/\/openvibe\.expert\/">/, 'Actor\'s gallery names openvibe.expert as its home');
            assert.match(actorHome.text, /<link rel="canonical" href="https:\/\/openvibe\.actor\/">/, 'Actor\'s own pages keep theirs');
            const www = await t.get('/', { headers: { host: 'www.openvibe.expert', 'x-forwarded-host': 'www.openvibe.expert' } });
            assert.match(www.text, /Agents with a personality and a job/, 'www. is the same site');
            // Its cards link the address each Expert is served at, never /experts/<bp> (a 301 there; plan-crawl-1206 d).
            assert.doesNotMatch(gallery.text, /href="\/experts\/bp_/, 'no card links the redirecting address');
            assert.match(gallery.text, /class="ex-card" href="\/bp_[a-z0-9_]+"/, 'cards link /<bp>');
            assert.match((await t.get('/experts')).text, /class="ex-card" href="\/experts\/bp_/, 'on Actor the gallery keeps its /experts links');
        });

        await check('an Expert and the make pages at short addresses; Actor-only pages go to openvibe.actor', async () => {
            const list = await t.get('/', { headers: EXPERT });
            const id = (/href="\/experts\/(bp_[a-z0-9_]+)"/.exec(list.text) || [])[1];
            if (id) {
                const one = await t.get(`/${id}`, { headers: EXPERT });
                assert.equal(one.status, 200, `/${id}`);
                assert.match(one.text, /<title>[^<]*· OpenVibe Expert<\/title>/, 'named for its own site');
                assert.match(one.text, new RegExp(`<link rel="canonical" href="https://openvibe\\.expert/${id}">`));
                // One address per Expert: both answered and each named itself, so Google chose for 8 of them (2026-12-06).
                const long = await t.get(`/experts/${id}?from=x`, { headers: EXPERT });
                assert.deepEqual([long.status, long.headers.get('location')], [301, `/${id}?from=x`], 'the pages\' own links lead to it');
                assert.equal((await t.get(`/experts/${id}`)).status, 200, 'on openvibe.actor the long one is the page');
            }
            for (const p of ['/experts', '/experts/']) assert.deepEqual([(await t.get(p, { headers: EXPERT })).status, (await t.get(p, { headers: EXPERT })).headers.get('location')], [301, '/'], p);
            const make = await t.get('/new', { headers: EXPERT });
            assert.ok([200, 302, 303].includes(make.status), `/new answers (${make.status})`);
            const away = await t.get('/tasks?x=1', { headers: EXPERT });
            assert.equal(away.status, 302);
            assert.equal(away.headers.get('location'), 'https://openvibe.actor/tasks?x=1');
        });

        await check('openvibe.expert has its own robots.txt, sitemap and llms.txt: its gallery and Experts at its own address', async () => {
            const robots = await t.get('/robots.txt', { headers: EXPERT });
            assert.equal(robots.status, 200);
            assert.match(robots.text, /Sitemap: https:\/\/openvibe\.expert\/sitemap\.xml/);
            assert.doesNotMatch(robots.text, /openvibe\.actor\/sitemap/);
            const map = await t.get('/sitemap.xml', { headers: EXPERT });
            assert.equal(map.status, 200);
            assert.match(map.headers.get('content-type'), /xml/);
            assert.match(map.text, /<loc>https:\/\/openvibe\.expert\/<\/loc>/);
            assert.doesNotMatch(map.text, /openvibe\.actor/, 'nothing at another host');
            const list = await t.get('/', { headers: EXPERT });
            const ids = [...list.text.matchAll(/class="ex-card" href="\/(bp_[a-z0-9_]+)"/g)].map((m) => m[1]);
            assert.ok(ids.length > 0, 'the gallery has Experts to list (OpenVibe\'s own are seeded)');
            for (const id of new Set(ids)) assert.ok(map.text.includes(`<loc>https://openvibe.expert/${id}</loc>`), `${id} is in the sitemap`);
            const llms = await t.get('/llms.txt', { headers: EXPERT });
            assert.equal(llms.status, 200);
            assert.match(llms.text, /^# OpenVibe Expert/);
            for (const id of new Set(ids)) assert.ok(llms.text.includes(`https://openvibe.expert/${id})`), `${id} is in llms.txt`);
            // openvibe.actor keeps its own, and the expert files are not pages there.
            assert.match((await t.get('/robots.txt')).text, /openvibe\.actor/);
            assert.equal((await t.get('/experts/sitemap.xml')).status, 404);
        });

        await check('signing in on openvibe.expert uses its own client and callback', async () => {
            const login = await t.get('/auth/login?next=%2F', { headers: EXPERT });
            assert.ok([302, 303].includes(login.status), `login redirects (${login.status})`);
            const to = new URL(login.headers.get('location'));
            assert.equal(to.searchParams.get('client_id'), 'expert');
            assert.equal(to.searchParams.get('redirect_uri'), 'https://openvibe.expert/auth/callback');
            const actorLogin = new URL((await t.get('/auth/login?next=%2F')).headers.get('location'));
            assert.equal(actorLogin.searchParams.get('client_id'), 'actor', 'openvibe.actor keeps its own');
        });

        await check('without the expert secret nothing changes: openvibe.expert/ is not rewritten', async () => {
            const r = await off.get('/', { headers: EXPERT });
            assert.doesNotMatch(r.text, /Agents with a personality and a job/);
            assert.equal(new URL((await off.get('/auth/login?next=%2F', { headers: EXPERT })).headers.get('location')).searchParams.get('client_id'), 'actor');
        });
    } finally {
        await t.close();
        await off.close();
    }
    done();
})();
