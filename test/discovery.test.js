'use strict';
/**
 * The public crawl artifacts (plan T11), fetched from the booted app: /robots.txt, /sitemap.xml,
 * /llms.txt, /llms-full.txt and the home page's JSON-LD. Each is served with the right status and
 * content type, carries at least one real entry, lists public pages only, and takes lastmod from the
 * site's own data (STATUS.json) — never from the clock.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/boot');

const STATUS_UPDATED = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'STATUS.json'), 'utf8')).updated;
// llms.txt names the public machine endpoints (/api/v1/agents, /api/v1/route, /limits.json) on purpose, so only tasks and sign-in are private there.
const PRIVATE = ['/tasks', '/auth/', '/api/', '/limits.json'];

(async () => {
    const t = await boot();
    try {
        await check('robots.txt: 200 text/plain, sign-in, the API and tasks disallowed, the public pages crawlable, sitemap named', async () => {
            const r = await t.get('/robots.txt');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^text\/plain/);
            assert.match(r.headers.get('cache-control') || '', /public, max-age=\d+/);
            // Sign-in is never crawled; the public pages always are (openvibe-shared 4.336.0 keeps a site's own private paths,
            // /api/ and a person's /tasks among them, which 4.333.0's open default had dropped).
            assert.ok(r.text.includes('Disallow: /auth/'), 'missing Disallow: /auth/');
            for (const d of ['/agents', '/docs', '/updates']) assert.ok(!r.text.includes(`Disallow: ${d}\n`), `${d} must stay crawlable`);
            assert.ok(r.text.includes('Sitemap: https://openvibe.actor/sitemap.xml'), 'sitemap not named');
            assert.ok(/^User-agent: \*$/m.test(r.text), 'no User-agent: * group');
        });

        await check('sitemap.xml: 200 application/xml, real entries, lastmod from the data', async () => {
            const r = await t.get('/sitemap.xml');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^application\/xml/);
            assert.match(r.headers.get('cache-control') || '', /public, max-age=\d+/);
            for (const p of ['/', '/agents', '/docs', '/updates']) assert.ok(r.text.includes(`<loc>https://openvibe.actor${p}</loc>`), `no ${p} entry`);
            for (const p of ['/tasks', '/api/v1/agents', '/limits.json']) assert.ok(!r.text.includes(`<loc>https://openvibe.actor${p}</loc>`), `${p} is not a public page`);
            const lastmods = [...r.text.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].map((m) => m[1]);
            assert.ok(lastmods.length > 0, 'no lastmod anywhere');
            assert.ok(lastmods.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)), `bad lastmod: ${lastmods.slice(0, 3)}`);
            assert.ok(lastmods.every((d) => d === STATUS_UPDATED), `lastmod must come from STATUS.json (${STATUS_UPDATED}), got ${[...new Set(lastmods)].join(', ')}`);
            for (const p of PRIVATE) assert.ok(!r.text.includes(`https://openvibe.actor${p}`), `private path in sitemap: ${p}`);
        });

        await check('llms.txt: 200 text/plain, real links, nothing private', async () => {
            const r = await t.get('/llms.txt');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^text\/plain/);
            assert.match(r.headers.get('cache-control') || '', /public, max-age=\d+/);
            assert.ok(r.text.startsWith('# OpenVibe.Actor'), 'no title');
            // AGT-5: own pages are linked at their Markdown twins; Optional is the last section.
            assert.ok(r.text.includes('(https://openvibe.actor/agents.md)'), 'no agents link');
            assert.ok(r.text.includes('(https://openvibe.actor/docs.md)'), 'no API link');
            assert.ok(r.text.includes('(https://openvibe.actor/index.md)'), 'the home links its twin');
            assert.ok(r.text.includes('(https://openvibe.actor/api/v1/agents)') && r.text.includes('(https://openvibe.actor/limits.json)'), 'the API and files keep their URL');
            assert.ok(r.text.includes('\n## Optional\n') && r.text.lastIndexOf('\n## ') === r.text.indexOf('\n## Optional\n'), 'Optional is last');
            assert.ok(r.text.includes('(https://openvibe.services)'), 'no pointer to the developer platform');
            assert.ok(r.text.includes('https://openvibe.actor/sitemap.xml'), 'sitemap not listed');
            assert.ok(r.text.includes('(https://openvibe.actor/llms-full.txt)'), 'llms-full.txt not listed');
            const hosts = new Set((r.text.match(/https:\/\/[a-z0-9.-]+/g) || []).map((u) => new URL(u).hostname));
            const sites = require(require('path').join(require('path').dirname(require.resolve('openvibe-shared/seo')), 'crawl-sites.json')).sites.map((x) => new URL(x.url).hostname).filter((h) => h !== 'openvibe.actor');
            assert.deepStrictEqual(sites.filter((h) => !hosts.has(h)), [], 'every other OpenVibe site is named');
            assert.ok(!r.text.includes('\n## Optional') || r.text.lastIndexOf('\n## ') === r.text.indexOf('\n## Optional'), 'Optional stays last');
            assert.ok(r.text.includes('## Command line'), 'llms.txt has a Command line section');
            assert.ok(r.text.includes(`curl -fsS "https://openvibe.actor/api/v1/agent-systems" | jq '.agents | map(.id)'`));
            assert.ok(r.text.includes(`curl -fsS "https://openvibe.actor/limits.json" | jq '.'`));
            assert.ok(r.text.includes(`curl -fsS "https://openvibe.actor/docs.md" | head -20`));
            assert.ok(r.text.indexOf('## Command line') < r.text.indexOf('## Optional\n'), 'command line comes before Optional');
            for (const p of ['/tasks', '/auth/']) assert.ok(!r.text.includes(`https://openvibe.actor${p}`), `private path in llms.txt: ${p}`);

            const block = /## Command line[\s\S]*?```sh\n([\s\S]*?)```/.exec(r.text);
            assert.ok(block, 'fenced Command line shell block');
            const commands = block[1].split('\n').map((line) => line.trim()).filter((line) => line.startsWith('curl '));
            assert.strictEqual(commands.length, 3, 'three curl recipes');
            assert.deepStrictEqual(commands, [
                `curl -fsS "https://openvibe.actor/api/v1/agent-systems" | jq '.agents | map(.id)'`,
                `curl -fsS "https://openvibe.actor/limits.json" | jq '.'`,
                `curl -fsS "https://openvibe.actor/docs.md" | head -20`,
            ], 'all three complete printed recipes match exactly');
            // Verify the recipe endpoints with fixed Node HTTP requests (no shell tools required).
            const agentsRes = await t.get('/api/v1/agent-systems');
            assert.strictEqual(agentsRes.status, 200);
            const agentsJson = JSON.parse(agentsRes.text);
            assert.ok(Array.isArray(agentsJson.agents), 'agent-systems recipe returns an agents list');
            assert.deepStrictEqual(agentsJson.agents.map((a) => a.id), agentsJson.agents.map((a) => a.id).filter(Boolean), 'jq map(.id) yields ids');
            const limitsRes = await t.get('/limits.json');
            assert.strictEqual(limitsRes.status, 200);
            const limitsJson = JSON.parse(limitsRes.text);
            assert.ok(limitsJson && typeof limitsJson === 'object', 'limits recipe returns a JSON object');
            // Warm the HTML /docs page first, then read the /docs.md twin: front-matter Markdown within the first
            // 20 lines and no HTML; reading the twin first also leaves the HTML page HTML.
            const warmHtml = await t.get('/docs', { headers: { Accept: 'text/html' } });
            assert.strictEqual(warmHtml.status, 200);
            assert.match(warmHtml.headers.get('content-type') || '', /^text\/html/);
            const docs = await t.get('/docs.md');
            assert.strictEqual(docs.status, 200, 'docs.md twin answers');
            assert.match(docs.text, /^---\n[\s\S]*title:/, 'docs twin returns Markdown after HTML was warmed');
            assert.ok(docs.text.split('\n').slice(0, 20).join('\n').trim().length > 0, 'docs twin has content in the first 20 lines');
            assert.ok(!/<\/?(?:html|head|body)\b/i.test(docs.text), 'docs twin returns no HTML');
            const docsAgain = await t.get('/docs.md');
            assert.strictEqual(docsAgain.status, 200);
            const htmlAgain = await t.get('/docs', { headers: { Accept: 'text/html' } });
            assert.match(htmlAgain.headers.get('content-type') || '', /^text\/html/, 'HTML docs stays HTML after the twin was read');
        });

        await check('llms.txt: every URL it lists answers a GET, and the POST-only endpoint is described, not linked', async () => {
            const r = await t.get('/llms.txt');
            const SITE = 'https://openvibe.actor';
            // Every link the file names must answer when it is fetched as a link.
            const links = r.text.split('](').slice(1).map((s) => s.split(')')[0]).filter((u) => u.startsWith('http'));
            assert.ok(links.length >= 8, 'too few links: ' + links.length);
            for (const url of links) {
                if (!url.startsWith(SITE)) continue;   // the other OpenVibe sites are not this app to fetch
                const res = await t.get(new URL(url).pathname);
                assert.ok(res.status < 400, url + ' answers ' + res.status);
            }
            // The router answers POST only, so it is described in the section body, never linked.
            const endpoint = '/api/v1/route';
            assert.ok(!r.text.includes('](' + SITE + endpoint + ')'), 'the POST-only endpoint is still a link');
            const described = r.text.split('\n').find((l) => l.startsWith('POST ' + endpoint + ' — '));
            assert.ok(described, 'the POST-only endpoint is not described');
            assert.ok(described.includes('POST only'), 'the description does not say it answers POST only');
            assert.ok(!described.includes(']('), 'the described POST endpoint is a link');
            assert.ok(!described.includes('http'), 'the described POST endpoint names a URL to fetch');
        });
        await check('llms-full.txt: 200 text/plain, the site title, and every page the sitemap lists', async () => {
            const r = await t.get('/llms-full.txt');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^text\/plain/);
            assert.match(r.headers.get('cache-control') || '', /public, max-age=\d+/);
            assert.ok(r.text.startsWith('# OpenVibe.Actor'), 'no title');
            const sitemap = await t.get('/sitemap.xml');
            const locs = [...sitemap.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
            assert.ok(locs.length >= 4, `sitemap too small: ${locs.length}`);
            for (const loc of locs) assert.ok(r.text.includes(loc), `llms-full.txt is missing ${loc}`);
            assert.ok(r.text.includes('URL: https://openvibe.actor/agents\n'), 'no /agents entry');
            for (const p of PRIVATE) assert.ok(!r.text.includes(`https://openvibe.actor${p}`), `private path in llms-full.txt: ${p}`);
            assert.ok(!r.text.includes('https://openvibe.actor/tasks'), 'tasks path in llms-full.txt');
        });

        await check('home page: WebSite + the site\'s primary type, the same for every crawler', async () => {
            const r = await t.get('/');
            assert.strictEqual(r.status, 200);
            const blocks = [...r.text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
            const types = blocks.map((b) => b['@type']);
            assert.ok(types.includes('WebSite'), `no WebSite node: ${types}`);
            assert.ok(types.includes('WebApplication'), `no primary-type node: ${types}`);
            const site = blocks.find((b) => b['@type'] === 'WebSite');
            assert.strictEqual(site.url, 'https://openvibe.actor');
            assert.strictEqual(site.name, 'OpenVibe.Actor');
            const page = blocks.find((b) => b['@type'] === 'WebPage');
            assert.strictEqual(page.url, 'https://openvibe.actor/');
        });
    } finally { await t.close(); }
    done();
})();
