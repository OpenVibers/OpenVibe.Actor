'use strict';
/**
 * Searched titles (M6-1): the home fallback title names what people search for (AI agents that do
 * tasks) instead of the vague "your agent for everything"; the fallback description leads with the
 * searched task words; llms-full home title matches the served home title. Per-task and agent pages
 * are signed-in surfaces and unchanged.
 */
delete process.env.NODE_USE_ENV_PROXY;
process.env.NO_PROXY = '127.0.0.1,localhost';
const assert = require('assert');
const http = require('http');
const express = require('express');
const { renderPage } = require('../server/render/layout');
const { createDiscoveryRoutes } = require('../server/http/discovery');

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const titleOf = (html) => decode((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '');
const metaOf = (html, name) => decode((html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`)) || [])[1] || '');

const config = { baseUrl: 'https://openvibe.actor' };
const page = (o) => String(renderPage({ config, index: true, viewer: { kind: 'anonymous' }, path: '/', body: '<p>x</p>', ...o }));
const HOME_TITLE = 'OpenVibe.Actor: AI Agents That Do Your Tasks';

function get(server, path) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: server.address().port, path, agent: false }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (d) => { body += d; });
            res.on('end', () => resolve({ status: res.statusCode, body }));
        }).on('error', reject);
    });
}

(async () => {
    let failed = 0;
    const check = async (name, fn) => {
        try { await fn(); console.log(`  ✓ ${name}`); }
        catch (e) { failed++; console.log(`  ✗ ${name}\n      ${e.message}`); }
    };

    await check('the home fallback title and description carry the searched agent words', () => {
        const html = page({});
        assert.strictEqual(titleOf(html), HOME_TITLE);
        assert.ok(titleOf(html).length <= 60, `home title too long (${titleOf(html).length})`);
        assert.strictEqual(metaOf(html, 'og:title'), titleOf(html));
        assert.strictEqual(metaOf(html, 'twitter:title'), titleOf(html));
        const desc = metaOf(html, 'description');
        assert.ok(desc.startsWith('An AI agent that does your tasks'), desc);
        assert.ok(desc.length <= 160, `fallback description too long (${desc.length})`);
    });

    await check('a short title still carries the site suffix', () => {
        const html = page({ title: 'The agents', path: '/agents' });
        assert.strictEqual(titleOf(html), 'The agents · OpenVibe.Actor');
    });

    const LONG_AGENT = 'Research agent that reads papers and writes summaries';
    assert.ok(LONG_AGENT.length > 43 && LONG_AGENT.length <= 60, `fixture agent title ${LONG_AGENT.length} chars`);
    await check('a long agent title keeps its full text instead of a clipped suffix', () => {
        const html = page({ title: LONG_AGENT, path: '/agents/x' });
        assert.strictEqual(titleOf(html), LONG_AGENT);
        assert.strictEqual(metaOf(html, 'og:title'), LONG_AGENT);
        assert.ok(titleOf(html).length <= 60, 'long title within 60 chars');
    });

    await check('llms-full home title matches the served home title', async () => {
        const app = express();
        app.use(createDiscoveryRoutes({ config, store: {} }));
        const server = app.listen(0, '127.0.0.1');
        await new Promise((r) => server.once('listening', r));
        try {
            const full = await get(server, '/llms-full.txt');
            assert.strictEqual(full.status, 200);
            assert.ok(full.body.includes(HOME_TITLE), 'llms-full home title matches the served title');
            assert.ok(!full.body.includes('OpenVibe.Actor home'), 'no bare home label in llms-full');
        } finally { server.close(); }
    });

    if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
    console.log('\nall passed');
})().catch((e) => { console.error(e); process.exit(1); });
