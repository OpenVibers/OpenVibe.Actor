'use strict';
/**
 * Item 34 (agent streams): the Actor side of the public/private stream flow. Actor starts a desk stream only
 * through the person's own machine (Bot's desk.stream command, private by default, unlisted/public only when
 * named), never on a Run desk-host session, and watch links are agent-desk-only. Live's ticket/visibility
 * behaviour is pinned in Live's own suite; this is the Actor boundary of the same flow.
 *
 *   node test/computers-streams.test.js
 */
const assert = require('assert');
const { createComputers } = require('../server/agents/computers');
const { check, done } = require('./helpers/boot');

const ME = 'usr_01M4W5JBFEG3QG9ER8W1A2K0RX';
const PC = 'dev_01M4W5JBFDG2TJ8C4FRDMCWBZ9';
const MAC = 'dev_01M4W5JBFDG2TJ8C4FRDMCWBZA';
const AGS = 'ags_01M4W5JBFEG3QG9ER8W1A2K0RX';
const SES = 'run:ses_01JD2C3D4E5F6G7H8J9K0MNPQR';
const config = {
    networkInternalUrl: 'http://network.test', oauth: { clientId: 'actor', clientSecret: 'actor-secret' },
    services: { searchUrl: 'http://search.test', toolsUrl: 'http://tools.test', botUrl: 'http://bot.test', botPublicUrl: 'https://openvibe.bot' },
};

function fakeBot() {
    const calls = [];
    const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const fetchImpl = async (url, init = {}) => {
        const u = new URL(url);
        const body = init.body ? JSON.parse(init.body) : null;
        calls.push({ method: init.method || 'GET', path: u.pathname + u.search, body });
        if (u.host === 'tools.test') return reply(200, { tools: [] });
        if (u.pathname === '/api/v1/machines') {
            return reply(200, { machines: [
                { id: PC, name: 'desk-pc', online: true, agent_computer: true, computer: { level: 'ask', terminal: { level: 'ask' }, files: { level: 'ask', roots: ['/home/me'] }, screen: null, waiting: 0 } },
                { id: MAC, name: 'mac', online: true, agent_computer: true, computer: { level: 'ask', terminal: { level: 'ask' }, files: { level: 'ask', roots: ['/home/me'] }, screen: null, waiting: 0 } },
            ] });
        }
        if (body && body.kind === 'desk.stream') {
            const v = body.value;
            if (u.pathname === `/api/v1/machines/${MAC}/commands`) return reply(200, { machine_id: MAC, id: 'op', result: 'ack', data: { streaming: true, id: 'not-an-agent-stream' } });
            if (v.action === 'stop') return reply(200, { machine_id: PC, id: 'op', result: 'ack', data: { stopped: true, id: AGS } });
            if (v.action === 'status') return reply(200, { machine_id: PC, id: 'op', result: 'ack', data: { streaming: true, id: AGS, page_url: `https://live.test/@me/agents/${AGS}` } });
            return reply(200, { machine_id: PC, id: 'op', result: 'ack', data: { streaming: true, id: AGS, page_url: `https://live.test/@me/agents/${AGS}`, visibility: v.visibility, expires_at: '2026-12-20T01:00:00Z' } });
        }
        const wl = /^\/api\/v1\/machines\/([^/]+)\/watch-links$/.exec(u.pathname);
        if (wl) return reply(200, wl[1] === MAC
            ? { url: 'http://insecure.test/w', expires_at: null, control: false, desk: body.desk }
            : { url: 'https://bot.test/w/abc', expires_at: '2026-12-20T01:00:00Z', control: body.control, desk: body.desk });
        if (u.pathname.startsWith('/api/v1/machines/')) return reply(404, { code: 'bot.device_not_found', detail: 'no such machine of yours' });
        return reply(404, { code: 'not_found' });
    };
    return { calls, fetchImpl };
}
const tokens = { authHeaders: async () => ({ Authorization: 'Bearer [REDACTED]' }) };
const subject = ME; // computers.js takes the bare usr_ id (the tools layer strips the user: prefix)

(async () => {
    await check('desk stream visibility: private by default, unlisted/public only when named, anything else private', async () => {
        const bot = fakeBot();
        const c = createComputers({ config, fetchImpl: bot.fetchImpl, tokens });
        const started = async (args) => {
            const before = bot.calls.length;
            const r = await c.deskStream(subject, PC, { action: 'start', ...args });
            return { r, sent: bot.calls[before].body.value };
        };
        let { r, sent } = await started({});
        assert.strictEqual(sent.visibility, 'private', 'omitted visibility is private');
        assert.strictEqual(r.visibility, 'private');
        assert.strictEqual(r.id, AGS);
        ({ sent } = await started({ visibility: 'unlisted' }));
        assert.strictEqual(sent.visibility, 'unlisted');
        ({ sent } = await started({ visibility: 'public' }));
        assert.strictEqual(sent.visibility, 'public');
        ({ sent } = await started({ visibility: 'everyone' }));
        assert.strictEqual(sent.visibility, 'private', 'an unknown visibility falls back to private');
    });
    await check('desk stream start cleans its title, task ref and sites before they leave Actor', async () => {
        const bot = fakeBot();
        const c = createComputers({ config, fetchImpl: bot.fetchImpl, tokens });
        await c.deskStream(subject, PC, { action: 'start', title: '  My   desk\n stream ', desk: 'private',
            task: { source: 'evil', ref: 'r1', title: 'T', url: 'http://insecure.test/x' },
            allow_sites: ['https://ok.test', 'http://no.test', 'notaurl'] });
        const v = bot.calls.find((x) => x.body && x.body.kind === 'desk.stream').body.value;
        assert.strictEqual(v.title, 'My desk stream');
        assert.deepStrictEqual(v.task, { source: 'actor', ref: 'r1', title: 'T' }, 'unknown source becomes actor; a non-https task url is dropped');
        assert.deepStrictEqual(v.allow_sites, ['https://ok.test'], 'only https sites are offered');
    });
    await check('a Run desk-host session has no Link stream and receives no stream command', async () => {
        const bot = fakeBot();
        const c = createComputers({ config: { ...config, services: { ...config.services, runUrl: 'http://run.test' } }, fetchImpl: bot.fetchImpl, tokens });
        const before = bot.calls.length;
        const r = await c.deskStream(subject, SES, { action: 'start' });
        assert.match(r.error, /no Link stream/);
        assert.ok(!bot.calls.slice(before).some((x) => x.body && x.body.kind === 'desk.stream'), 'nothing reached Bot');
        const stopped = await c.deskStream(subject, SES, { action: 'stop' });
        assert.match(stopped.error, /no Link stream/);
    });
    await check('a stream answer without a real agent-stream id is an error, not a stream', async () => {
        const bot = fakeBot();
        const c = createComputers({ config, fetchImpl: bot.fetchImpl, tokens });
        const r = await c.deskStream(subject, MAC, { action: 'start' });
        assert.match(r.error, /did not start a stream/);
    });
    await check('stream status and stop map through', async () => {
        const bot = fakeBot();
        const c = createComputers({ config, fetchImpl: bot.fetchImpl, tokens });
        assert.deepStrictEqual(await c.deskStream(subject, PC, { action: 'status' }), { streaming: true, id: AGS, page_url: `https://live.test/@me/agents/${AGS}` });
        assert.deepStrictEqual(await c.deskStream(subject, PC, { action: 'stop' }), { stopped: true, id: AGS });
    });
    await check('watch links are agent-desk only, https only, and never for a Run session', async () => {
        const bot = fakeBot();
        const c = createComputers({ config: { ...config, services: { ...config.services, runUrl: 'http://run.test' } }, fetchImpl: bot.fetchImpl, tokens });
        assert.match((await c.watchLink(subject, PC, 'main')).error, /only an agent desk/);
        assert.match((await c.watchLink(subject, SES, 'private')).error, /no watch link/);
        const ok = await c.watchLink(subject, PC, 'private', { minutes: 30 });
        assert.deepStrictEqual([ok.url, ok.control, ok.desk], ['https://bot.test/w/abc', true, 'private']);
        assert.match((await c.watchLink(subject, MAC, 'private')).error, /without a link/, 'a non-https Bot answer is refused');
    });
    done();
})().catch((e) => { console.error(e); process.exit(1); });
