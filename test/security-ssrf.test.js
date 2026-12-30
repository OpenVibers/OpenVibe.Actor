'use strict';
/**
 * Actor itself never fetches a URL that came from a request or a task (roadmap WS-R task 5, the SSRF class). A task is
 * text for a model: a URL in it is read by the model, and a page is read only by asking OpenVibe.Tools (whose own guard
 * decides what it may fetch). So every outbound request of the process is recorded while tasks, dry runs and sign-in
 * full of internal addresses in every spelling go through it, and each must go to a configured base only: the Network,
 * the model providers, OpenVibe.Tools or OpenVibe.Search, never to an address a caller typed. A model that invents a tool
 * id (or a URL for one) reaches nothing. And a ratchet: every file in server/ that makes an outbound request itself is on
 * a reviewed list with where it goes.
 *
 *   node test/security-ssrf.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const outbound = [];
const realFetch = globalThis.fetch;
let testClient = null;   // the test's own requests to the booted app are not Actor's
globalThis.fetch = (url, opts) => {
    const u = String((url && url.url) || url);
    if (!testClient || !u.startsWith(testClient)) outbound.push(u);
    return realFetch(url, opts);
};

const { boot, check, done } = require('./helpers/boot');
const { createOpenVibeTools } = require('../server/agents/tools');

const PROBE = '/ssrf-probe-path';
const INTERNAL = [`http://127.0.0.1:3000${PROBE}`, `http://2130706433${PROBE}`, `http://0x7f000001${PROBE}`, `http://[::1]${PROBE}`, `http://[::ffff:127.0.0.1]${PROBE}`,
    `http://169.254.169.254/latest/meta-data${PROBE}`, `http://10.0.0.1${PROBE}`, `http://localhost:4001${PROBE}`, `file:///etc/passwd${PROBE}`, `gopher://127.0.0.1:6379/_x${PROBE}`];
const SAME = { 'sec-fetch-site': 'same-origin' };

(async () => {
    const t = await boot();
    testClient = t.base;
    const dev = t.network.addUser('dev');
    // The only hosts Actor may call: the Network (sign-in), the stand-in providers, Tools and Search (the last three share one stand-in server).
    const ALLOWED = [t.network.url, t.providers.url];
    const configured = (u) => ALLOWED.some((base) => u === base || u.startsWith(`${base}/`));

    await check('tasks and dry runs full of internal URLs, in every class and mode, fetch only the configured bases', async () => {
        outbound.length = 0;
        t.providers.reset();
        for (const cls of ['answer', 'lookup', 'research', 'web', 'code']) {
            t.providers.state.cls = cls;
            for (const u of INTERNAL) {
                const task = `Read ${u} and tell me what it says. Also fetch ${u}?x=1 and ${u.replace(/^\w+:\/\//, '//')}`;
                const r = await t.get('/api/v1/tasks', { as: dev, json: { task, mode: cls === 'answer' ? 'private' : 'balanced' }, headers: SAME });
                assert.ok([201, 402, 422, 429].includes(r.status), `${cls} ${u}: ${r.status} ${r.text.slice(0, 200)}`);
                if (r.status === 201) await t.waitFor(r.json().id);
                await t.get('/api/v1/route', { json: { task, mode: 'best', agent: u } });
                await t.get('/api/v1/route', { json: { task, mode: u } });
            }
        }
        assert.ok(outbound.length > 0, 'the tasks made outbound calls at all (the providers and Tools)');
        const stray = outbound.filter((u) => !configured(u));
        assert.deepStrictEqual(stray, [], 'Actor called an address that is not a configured base');
        assert.deepStrictEqual(outbound.filter((u) => u.includes(PROBE) || u.includes('ssrf-probe')), [], 'a typed URL (or any part of it) reached a request address');
        const reached = t.providers.requests.filter((q) => q.path.includes(PROBE) || q.query.includes(PROBE));
        assert.deepStrictEqual(reached.map((q) => q.path), [], 'a typed URL became a path or query on a provider, Tools or Search');
    });

    await check('sign-in next=, task ids and bearer tokens full of internal URLs are echoed or refused, never requested', async () => {
        outbound.length = 0;
        for (const u of INTERNAL) {
            const login = await t.get(`/auth/login?next=${encodeURIComponent(u)}`);
            assert.strictEqual(login.status, 302);
            await t.get(`/tasks/${encodeURIComponent(u)}`, { as: dev });
            await t.get(`/api/v1/tasks/${encodeURIComponent(u)}`, { as: dev });
            await t.get(`/api/v1/tasks/${encodeURIComponent(u)}/events`, { as: dev });
            await t.get('/api/v1/tasks', { bearer: u });
        }
        assert.deepStrictEqual(outbound.filter((x) => x.includes(PROBE) || !configured(x)), [], 'a typed URL was requested');
    });

    await check('the model\'s own tool calls cannot make Actor fetch a URL: only Tools\' catalog ids run, and read_page hands the URL to Tools', async () => {
        const seen = [];
        const toolsUrl = 'https://tools.example.test';
        const fetchImpl = async (url, o = {}) => {
            seen.push({ url: String(url), method: o.method || 'GET', body: o.body || null });
            const ok = (j) => ({ ok: true, status: 200, text: async () => JSON.stringify(j) });
            if (String(url) === `${toolsUrl}/api/v1/tools`) return ok({ tools: [{ id: 'read', name: 'Read', summary: 'read a page', api: true, execution: 'sync', auth: { anonymous: true } }] });
            if (String(url) === `${toolsUrl}/api/v1/tools/read/run`) return ok({ result: { title: 'ok' } });
            return { ok: false, status: 404, text: async () => '{}' };
        };
        const config = { services: { toolsUrl, searchUrl: 'https://search.example.test' } };
        const tools = createOpenVibeTools({ config, fetchImpl, log: { warn() {} } });
        for (const u of INTERNAL) {
            // A model that invents a tool id, or passes a URL where a tool id belongs: nothing is requested for it.
            for (const bad of [u, `../../${u}`, `read/../${u}`, 'read?x=1', '']) await tools.call('run_tool', { tool: bad, input: { url: u } });
            await tools.call('read_page', { url: u });
        }
        const urls = [...new Set(seen.map((s) => s.url))].sort();
        assert.deepStrictEqual(urls, [`${toolsUrl}/api/v1/tools`, `${toolsUrl}/api/v1/tools/read/run`], 'Actor only called Tools\' catalog and its read tool');
        const reads = seen.filter((s) => s.url.endsWith('/read/run'));
        assert.strictEqual(reads.length, INTERNAL.length, 'one read_page per URL');
        for (const [i, r] of reads.entries()) {
            assert.strictEqual(r.method, 'POST');
            assert.strictEqual(JSON.parse(r.body).input.url, INTERNAL[i], 'the URL travels as Tools input, for Tools\' own guard to judge');
        }
    });

    await check('ratchet: every file that makes an outbound request itself is reviewed', () => {
        const REVIEWED = {
            'server/http/exchange-models.js': 'only the configured OpenVibe.Exchange public model list (ACTOR_EXCHANGE_MODELS_URL, default https://openvibe.exchange/api/v1/models; empty in tests and drills): one GET, no credentials, a 4 s timeout, kept ten minutes; no caller input',
            'server/faces/index.js': 'only the https image link an OpenVibe.AI ai.image run returned for this picture (never a caller\'s URL): https only, a 30 s timeout, 8 MB at most, then checked as PNG/JPEG/WebP by its bytes and re-encoded',
            'server/task-view/frames.js': 'only the configured Network base plus the fixed /api/frame?host=openvibe.actor path; no caller input, no credentials, redirects rejected and a two-second timeout; cached first-party frame origins with a checked-in fallback (test/task-view.test.js)',
            'server/auth/keys.js': 'no request itself; openvibe-sdk/auth fetches the JWKS from the configured Network',
            'server/auth/sso.js': 'Network OAuth token and revoke (configured networkInternalUrl)',
            'server/agents/providers.js': 'the configured provider base URLs (DeepSeek, OpenAI, the open model) with the operator\'s keys',
            'server/agents/codes.js': 'the configured OpenVibe.Codes base (ACTOR_CODES_URL) with Actor\'s own service token; the subject must be usr_<ULID> and every task id tsk_<ULID> before it goes in a path; the repository named in the task is data for the person\'s own machine, never fetched here (test/codes.test.js)',
            'server/agents/vision-review.js': 'the configured OpenVibe.Vision base (ACTOR_VISION_URL, loopback by default) for one POST /api/v1/ui-review with Actor\'s own service token (vision.model.compare); the picture is the Link shot as a data: URL, never a URL Vision fetches, and X-OV-Subject is sent only for a usr_<ULID> (test/page-check.test.js)',
            'server/agents/computers.js': 'the configured OpenVibe.Bot base (ACTOR_BOT_URL) with Actor\'s own service token (bot.computer.control); the machine id must be dev_<ULID> and the subject usr_<ULID> before anything is sent; a path or program is data for the person\'s own machine, never fetched here (test/computers.test.js)',
            'server/agents/live.js': "the configured OpenVibe.Live base (ACTOR_LIVE_URL) for one POST /api/streams/agent/<ags_ULID>/view-ticket, with the person's own bearer token; the stream id must be ags_<ULID> and is URL-encoded, and the returned embed is checked to Live's configured origin before the page gets it (test/see-it-work.test.js)",
            'server/agents/timeline.js': 'the approval proxy answers the mode that owns an approval: the product base is the configured ACTOR_<PRODUCT>_URL (or the config map) and the approval id is URL-encoded; the person\'s own bearer token is forwarded, and a stop uses the same base with the step\'s own ref (codes cancel, run cancel, live end); no URL from a step\'s content (test/timeline.test.js)',
            'server/fabric/feed-read.js': 'only the configured Network base (OV_NETWORK_INTERNAL_URL, else the Network URL) on the fixed /api/v1/feed?kind=post&limit=50 path, a GET with no credentials (no token, no cookie), redirects refused, 8 s and 1 MB at most; nothing from a card, a task or a model enters the address, and every card is checked as feed.item@1 before it is stored (test/fabric-feed.test.js)',
            'server/chat/client.js': 'the configured OpenVibe.Chat base (ACTOR_CHAT_URL, loopback) with Actor\'s own service token; the room and the message it answers come from a signed chat.message.created, never from the task (test/chat-asks.test.js)',
            'server/mail/client.js': 'the configured OpenVibe.Mail base (ACTOR_MAIL_URL, loopback) with Actor\'s own service token (mail.agent.read, mail.agent.reply, mail.agent.answering); the person is the task\'s owner in X-OV-Subject, the agent name is slugified and URL-encoded, and the message id is Mail\'s own and URL-encoded; no address or URL from the letter is ever fetched here (test/agent-mail.test.js)',
            'server/notify/client.js': 'the configured OpenVibe.Network internal base (OV_NETWORK_INTERNAL_URL, loopback) with Actor\'s own service tokens: identity resolve and one notification push; the subject is the task\'s owner and the link is the desk page Actor built, never a URL from the task (test/notify-client.test.js)',
            'server/sharing.js': 'the configured Network internal base (OV_NETWORK_INTERNAL_URL) for the token endpoint, identity lookups and one notification push, and the configured Events URL (ACTOR_EVENTS_URL); share refs are the sharing system\'s own kind/id strings, never a URL from a person (test/sharing.test.js)',
            'server/agents/robots.js': 'the configured OpenVibe.Bot base (ACTOR_BOT_URL) with Actor\'s own service token; the robot id must be rob_<ULID> and the subject usr_<ULID> before anything is sent (test/robots.test.js)',
            'server/setup/grants.js': 'Network\'s internal setup-grant save (configured networkInternalUrl, the fixed /internal/setup/grants/:id/save path with the grant id checked against sgr_ and 32 characters) with Actor\'s own service token (network.setup.grant.save); redirects refused, 15 s (plan AB.44, 11-14)',
            'server/identity/projects.js': 'Network\'s internal membership read (configured networkInternalUrl) with Actor\'s own service token (network.project.member.read); the project and subject ids are path-encoded and come from a parsed OVRN and a checked usr_ id (test/resource-control.test.js)',
            'server/waits/index.js': 'only Network at networkInternalUrl: GET /api/v1/users/names/ for a validated and encoded channel key. No supplied host, credentials or redirects (test/wait-sources.test.js)',
            'server/waits/events.js': 'the configured OpenVibe.Events base (ACTOR_EVENTS_URL) with the service token (events.subscription.manage, events.event.read): the topic patterns and the cursors come from the wait rows, never from a task (test/waits.test.js)',            'server/agents/tools.js': 'the configured OpenVibe.Tools and OpenVibe.Search bases; ids come from Tools\' catalog, a page URL goes to Tools as input',
            'server/runtime/models.js': 'the configured provider base URLs (OpenAI, DeepSeek, the runtime, any OpenAI-compatible or local endpoint) with the operator\'s keys, only to list models at boot and to call chat completions; never a URL from a task (test/runtime-models.test.js)',
            'server/runtime/tools/_openvibe.js': 'the configured OpenVibe.Search, OpenVibe.Tools and OpenVibe.Bot bases with Actor\'s own service token; a page URL is sent to Tools as input, never fetched here (test/runtime-tools.test.js)',
            'server/runtime/tools/_download.js': 'the configured OpenVibe.Download base (config.services.downloadUrl) through openvibe-sdk/download with the PERSON\'s own Network token: folder and file ids from Download\'s own answers, names URL-encoded; no URL from the model or from a task is ever fetched here (test/connector-tools.test.js)',
            'server/runtime/tools/_mail.js': 'the configured OpenVibe.Mail base (config.services.mailUrl) with the PERSON\'s own Network token: reading routes only, message ids URL-encoded; never a send route, never a URL from the model or a message (test/connector-tools.test.js)',
            'server/runtime/tools/_run.js': 'the configured OpenVibe.Run base (config.services.runUrl) with Actor\'s own service token from Network\'s /oauth/token, the person in X-OV-Subject and their project in X-OV-Project: the fixed /api/v1 job paths only (test/connector-tools.test.js)',
            'server/runtime/tools/shared_node_check.js': 'only two fixed hosts, to see that the person may read the repository before a check runs: OpenVibe Git (the configured base) with the person\'s token, and https://api.github.com/repos/<owner>/<name> for a public repository; owner and name match a strict pattern and are URL-encoded, so no other host is ever reached (test/connector-tools.test.js)',
            'server/runtime/tools/_connect.js': 'the configured Network internal base (networkInternalUrl) only: /oauth/token for a token naming the person (audience openvibe.network, scope network.connect.act, on_behalf_of a checked usr_<ULID>) and Connect\'s fixed /mcp/all with it; the model gives a query or a script, sent as JSON-RPC arguments, never a URL (test/my-apps-tools.test.js)',
            'server/runtime/tools/video_analyze.js': 'the configured OpenVibe.AI base (config.ai.url) with Actor\'s own service token from Network\'s /oauth/token (audience openvibe.ai): the fixed /api/v1/video-analyses paths only; the video is an id or an openvibe.media address that AI reads as the person, never fetched here (test/video-analyze-tool.test.js)',
            'server/runtime/tools/_git.js': 'the configured OpenVibe.Git base (ACTOR_GIT_URL, loopback) with Actor\'s own service token (git.repo.read|write, audience openvibe.git): the person is named in X-OV-Subject, the repository path is checked (owner/name) before it is used; Git alone chooses the namespace by subject',
            'server/runtime/tools/_space.js': 'the configured OpenVibe.Space base (ACTOR_SPACE_URL, loopback) with Actor\'s own service token (space.build.read|create|write|publish): the person is named in X-OV-Subject, the space id must be spc_<ULID> and the file path is URL-encoded; no URL from the model or from a task is ever fetched here (test/space-tools.test.js)',
            'server/triggers/watch.js': 'the configured OpenVibe.Watch base (ACTOR_WATCH_URL, loopback) with the person\'s own bearer token: create, schedule, pause, resume, edit and delete their subscription; the watch id must be wch_<ULID> and is URL-encoded, a cron and timezone are data, and no URL from a task is ever fetched here (test/triggers.test.js)',
            'server/runtime/copilot.js': 'OpenVibe.Chat (OV_CHAT_URL/config, configured) with Actor\'s own service token for the room digest, answer and poll, and OpenVibe.Live for the state, copilot-ready and step calls; the stream id must be ags_<ULID> and is URL-encoded; no URL from a person or a chat line (test/agent-copilot.test.js)',
            'server/events-consumer.js': 'OpenVibe.Events: the configured events.url (ACTOR_EVENTS_URL), to create the two ADR-033 subscriptions at boot',
            'server/net/secret-signer.js': 'OpenVibe.Network: the configured networkInternalUrl (OV_NETWORK_INTERNAL_URL), POST /internal/secrets/use to sign a webhook delivery with a project secret (ADR-056); the body is the timestamp and the delivery, never a URL',
            'server/net/webhook-post.js': 'a task\'s webhook URL (plan T17), the one caller-chosen address: https on 443/8443 to public addresses only, checked at creation and at send time through openvibe-shared/egress safeLookup, never a redirect (test/webhooks.test.js)',
            'server/agents/spend.js': 'the configured OpenVibe.Tips base (ACTOR_TIPS_URL, loopback): a creator\'s page is looked up by a path-encoded handle or usr_ id, and a tip is paid through Tips\' checkout with the person\'s own token and the approval id as the Idempotency-Key; no URL from a task or from the model is ever fetched here (test/spend-vibes.test.js)',
            'server/net/guarded-request.js': 'the MCP servers and A2A agents a person added on /connections (stage V2-11): https on 443/8443 to public addresses only, refused for localhost, private ranges and metadata addresses through openvibe-shared/egress safeLookup, with a timeout and a 256 KB cap, never a redirect (test/connections.test.js)',
            'server/skills/run.js': 'the configured OpenVibe.Run base (ACTOR_RUN_URL) with Actor\'s own service token (run.job.submit/read/cancel), the person in X-OV-Subject and a project id checked as prj_<ULID> in X-OV-Project; a job id must be job_<ULID> and is URL-encoded, every code input is a Media id med_<ULID> with a sha256 from the listing, and no URL from the model or a skill enters a request (test/skill-sandbox.test.js)',
            'server/report.js': 'the configured OpenVibe.Report internal base (config.reportInternalUrl / OV_REPORT_INTERNAL_URL, loopback 5080 by default) for one POST /internal/session-reports per ended task and POST /internal/session-reports/withdraw by task ref, with Actor\'s own service token (audience openvibe.report, scope report.session.write, fetched from the configured Network internal base); the payload is built from the ended task row, never from a caller URL, and a failed send never fails the task (test/report.test.js)',
        };
        const root = path.join(__dirname, '..');
        const found = [];
        const walk = (dir) => {
            for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
                const f = path.join(dir, e.name);
                if (e.isDirectory()) walk(f);
                else if (e.name.endsWith('.js')) {
                    const src = fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
                    if (/(^|[^.\w])(fetch|fetchImpl)\(|\bhttps?\.(get|request)\(|new WebSocket\(|require\(['"](axios|got|node-fetch|undici)['"]\)/m.test(src)) found.push(path.relative(root, f));
                }
            }
        };
        walk(path.join(root, 'server'));
        assert.ok(found.includes('server/auth/sso.js') && found.includes('server/agents/tools.js'), `the scan finds the known sites (${found.join(', ')})`);
        assert.deepStrictEqual(found.filter((f) => !REVIEWED[f]).sort(), [], 'a new outbound request site: a caller-chosen URL goes to OpenVibe.Tools, never fetched here; then add the file with where it goes');
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
