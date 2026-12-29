'use strict';
// Plan 129, "deliberately transfer a selected file between placements": computer_copy_file hands one file from one of
// the person's computers to another through Bot's fs read and write. It is off unless ACTOR_COMPUTER_FILE_COPY=1; the
// bytes never reach the model; nothing is written after a failed or short read, a file that changed while it was
// read, or a stop; the copy is written in create mode, so a second call never replaces it.
const assert = require('assert');
const crypto = require('crypto');
const { createRegistry } = require('../server/runtime/tools');
const { stepFor } = require('../server/agents/actions');
const { load: loadConfig } = require('../server/config');
const { check, done } = require('./helpers/boot');

const ME = 'usr_01M4W5JBFEG3QG9ER8W1A2K0RX';
const LAPTOP = 'dev_01M4W5JBFDG2TJ8C4FRDMCWBZ9';
const DESKTOP = 'dev_01M4W5JBFDG2TJ8C4FRDMCWBZA';
const SES = 'ses_01M4W5JBFDG2TJ8C4FRDMCWBZ9';
const registry = createRegistry({ strict: true, log: { warn() {}, log() {} } });
const quiet = { warn() {}, log() {}, info() {}, error() {} };

/** A fresh config each time: serviceFor keeps one client per config object. */
const configOf = (on) => ({
    networkInternalUrl: 'http://network.test', oauth: { clientId: 'actor', clientSecret: 'actor-secret' },
    services: { botUrl: 'http://bot.test', toolsUrl: '', searchUrl: '' }, computerFileCopy: on,
});

/**
 * A fake Bot with two machines and their files. `onRead(value, n)` may change what a read answers (n counts reads);
 * a write in create mode is refused when the file is there, as Link's fs write does.
 */
function fakeBot({ files = {}, onRead = null, writeAnswer = null, writeReply = null } = {}) {
    const calls = [];
    const disk = { [LAPTOP]: new Map(Object.entries(files)), [DESKTOP]: new Map() };
    let reads = 0;
    const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const fetchImpl = async (url, init = {}) => {
        const u = new URL(url);
        if (u.pathname === '/oauth/token') return reply(200, { access_token: 'fixture-jwt', token_type: 'Bearer', expires_in: 3600 });
        const body = init.body ? JSON.parse(init.body) : null;
        const m = /^\/api\/v1\/machines\/(dev_[0-9A-Z]{26})\/commands$/.exec(u.pathname);
        calls.push({ path: u.pathname, subject: (init.headers || {})['X-OV-Subject'], body });
        if (!m || !disk[m[1]] || body.kind !== 'fs') return reply(404, { code: 'bot.device_not_found', detail: 'no such machine of yours' });
        const v = body.value;
        const here = disk[m[1]];
        if (v.op === 'read') {
            reads += 1;
            const custom = onRead && onRead(v, reads);
            if (custom) return reply(200, custom);
            const f = here.get(v.path);
            if (!f) return reply(200, { result: 'nack', reason: 'no such file' });
            const piece = f.subarray(v.offset, v.offset + v.length);
            return reply(200, { result: 'ack', data: { path: v.path, size: f.length, offset: v.offset, length: piece.length, truncated: v.offset + piece.length < f.length, content_b64: piece.toString('base64') } });
        }
        if (v.op === 'write') {
            if (writeReply) return writeReply(v);
            if (writeAnswer) return reply(200, writeAnswer(v));
            if (v.mode === 'create' && here.has(v.path)) return reply(200, { result: 'nack', reason: 'the file exists' });
            const bytes = Buffer.from(v.content_b64, 'base64');
            here.set(v.path, bytes);
            return reply(200, { result: 'ack', data: { path: v.path, written: bytes.length } });
        }
        return reply(200, { result: 'nack', reason: 'not here' });
    };
    return { calls, disk, fetchImpl, writes: () => calls.filter((c) => c.body && c.body.value && c.body.value.op === 'write') };
}

const ctxFor = (bot, { on = true, signal } = {}) => ({ requester: `user:${ME}`, config: configOf(on), fetch: bot.fetchImpl, log: quiet, ...(signal ? { signal } : {}) });
const copyArgs = (extra = {}) => ({ from: LAPTOP, from_path: '/home/me/report.pdf', to: DESKTOP, to_path: '/home/me/Desktop/report.pdf', ...extra });
const run = async (bot, args, opts) => {
    const out = await registry.run('computer_copy_file', args, ctxFor(bot, opts));
    return { ...out, body: JSON.parse(out.text) };
};

(async () => {
    await check('the switch is off by default: the tool is not offered and a call that names it sends nothing', async () => {
        assert.strictEqual(loadConfig({}).computerFileCopy, false);
        assert.strictEqual(loadConfig({ ACTOR_COMPUTER_FILE_COPY: '1' }).computerFileCopy, true);
        const bot = fakeBot({ files: { '/home/me/report.pdf': Buffer.from('x') } });
        const names = (on) => registry.definitions(ctxFor(bot, { on })).map((d) => d.function.name);
        assert.ok(!names(false).includes('computer_copy_file'));
        assert.ok(names(true).includes('computer_copy_file'));
        // Only a signed-in person's task gets it.
        assert.ok(!registry.definitions({ ...ctxFor(bot), requester: 'app:app_x' }).map((d) => d.function.name).includes('computer_copy_file'));
        const off = await run(bot, copyArgs(), { on: false });
        assert.strictEqual(off.isError, true);
        assert.match(off.body.error, /off on this site/);
        assert.strictEqual(bot.calls.length, 0, 'nothing reached Bot');
    });

    await check('a 150 KB file that is not text is copied whole, once, in create mode, and the model never sees its bytes', async () => {
        const file = crypto.randomBytes(150 * 1024);
        const bot = fakeBot({ files: { '/home/me/report.pdf': file } });
        const out = await run(bot, copyArgs());
        assert.ok(!out.isError, out.text);
        assert.deepStrictEqual(out.body, { copied: true, from: { machine: LAPTOP, path: '/home/me/report.pdf' }, to: { machine: DESKTOP, path: '/home/me/Desktop/report.pdf' }, bytes: file.length });
        assert.ok(bot.disk[DESKTOP].get('/home/me/Desktop/report.pdf').equals(file), 'the other computer has the same bytes');
        const reads = bot.calls.filter((c) => c.body.value.op === 'read');
        assert.deepStrictEqual(reads.map((c) => c.body.value.offset), [0, 65536, 131072]);
        assert.ok(reads.every((c) => c.path.includes(LAPTOP) && c.subject === ME));
        const writes = bot.writes();
        assert.strictEqual(writes.length, 1);
        assert.ok(writes[0].path.includes(DESKTOP) && writes[0].subject === ME);
        assert.strictEqual(writes[0].body.value.mode, 'create');
        assert.ok(!out.text.includes(file.subarray(0, 48).toString('base64')), 'no content in the answer');
    });

    await check('the same copy asked twice never replaces the first copy', async () => {
        const bot = fakeBot({ files: { '/home/me/report.pdf': Buffer.from('first') } });
        assert.ok(!(await run(bot, copyArgs())).isError);
        bot.disk[LAPTOP].set('/home/me/report.pdf', Buffer.from('second, longer'));
        const again = await run(bot, copyArgs());
        assert.strictEqual(again.isError, true);
        assert.match(again.body.error, /not written: the file exists/);
        assert.strictEqual(bot.disk[DESKTOP].get('/home/me/Desktop/report.pdf').toString(), 'first');
    });

    await check('a file over 256 KB is refused before anything is written', async () => {
        const bot = fakeBot({ files: { '/home/me/report.pdf': Buffer.alloc(256 * 1024 + 1) } });
        const out = await run(bot, copyArgs());
        assert.match(out.body.error, /nothing was copied: the file is 262145 bytes/);
        assert.strictEqual(bot.calls.filter((c) => c.body.value.op === 'read').length, 1, 'it stops after the first read');
        assert.strictEqual(bot.writes().length, 0);
    });

    await check('a file that changed size while it was read is not written', async () => {
        const file = Buffer.alloc(100 * 1024, 7);
        const bot = fakeBot({ files: { '/home/me/report.pdf': file }, onRead: (v, n) => (n === 2 ? { result: 'ack', data: { path: v.path, size: file.length + 10, offset: v.offset, content_b64: file.subarray(v.offset).toString('base64') } } : null) });
        const out = await run(bot, copyArgs());
        assert.match(out.body.error, /changed while it was read/);
        assert.strictEqual(bot.writes().length, 0);
    });

    await check('a failed, empty or unsized read is never taken for the whole file', async () => {
        const file = Buffer.alloc(100 * 1024, 1);
        const cases = [
            [(v, n) => (n === 2 ? { result: 'nack', reason: 'the owner denied it on the machine' } : null), /nothing was copied: the owner denied it/],
            [(v, n) => (n === 2 ? { result: 'expired' } : null), /nothing was copied: the machine did not answer in time/],
            [(v, n) => (n === 2 ? { result: 'ack', data: { path: v.path, size: file.length, offset: v.offset, content_b64: '' } } : null), /less of the file than its size/],
            [(v) => ({ result: 'ack', data: { path: v.path, content_b64: '' } }), /did not say how big/],
            [(v) => ({ result: 'ack', data: { path: v.path, size: 3, content_b64: Buffer.from('four').toString('base64') } }), /more of the file than its size/],
        ];
        for (const [onRead, why] of cases) {
            const bot = fakeBot({ files: { '/home/me/report.pdf': file }, onRead });
            const out = await run(bot, copyArgs());
            assert.strictEqual(out.isError, true);
            assert.match(out.body.error, why);
            assert.strictEqual(bot.writes().length, 0, String(why));
        }
    });

    await check('Stop pressed while the file is read: nothing is written', async () => {
        const stop = new AbortController();
        const file = Buffer.alloc(100 * 1024, 2);
        const bot = fakeBot({ files: { '/home/me/report.pdf': file }, onRead: (v, n) => { if (n === 2) stop.abort(); return null; } });
        const out = await run(bot, copyArgs(), { signal: stop.signal });
        assert.match(out.body.error, /the task was stopped/);
        assert.strictEqual(bot.writes().length, 0);
    });

    await check('a short or refused write says the copy is not there', async () => {
        const short = fakeBot({ files: { '/home/me/report.pdf': Buffer.alloc(1000) }, writeAnswer: (v) => ({ result: 'ack', data: { path: v.path, written: 10 } }) });
        assert.match((await run(short, copyArgs())).body.error, /not whole: the other computer wrote 10 of 1000 bytes/);
        // The machine's own no and Bot's refusal before sending are the only answers that say nothing was written.
        const no = fakeBot({ files: { '/home/me/report.pdf': Buffer.alloc(10) }, writeAnswer: () => ({ result: 'nack', reason: 'the owner denied it on the machine', delivery: 'delivered' }) });
        const denied = await run(no, copyArgs());
        assert.match(denied.body.error, /not written: the owner denied it/);
        assert.strictEqual(denied.body.uncertain, undefined);
    });

    await check('a read whose size is not a number is never taken for an empty file', async () => {
        for (const size of [null, '', false, [], '10']) {
            const bot = fakeBot({ files: { '/home/me/report.pdf': Buffer.alloc(10) }, onRead: (v) => ({ result: 'ack', data: { path: v.path, size, content_b64: '' } }) });
            const out = await run(bot, copyArgs());
            assert.strictEqual(out.isError, true, JSON.stringify(size));
            assert.match(out.body.error, /nothing was copied: the machine did not say how big/, JSON.stringify(size));
            assert.strictEqual(bot.writes().length, 0, `size ${JSON.stringify(size)}: nothing written`);
        }
    });

    await check('a write Bot cannot vouch for is reported as perhaps there, never as not written', async () => {
        // bot.command-result@1: only not_delivered is safe to repeat; an expired, pending or lost answer may come after
        // the machine wrote the file (OpenVibe.Bot server/command-delivery.js marks them uncertain).
        const raw = (status, text) => () => new Response(text, { status, headers: { 'content-type': 'text/html' } });
        const json = (status, body) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
        const cases = [
            ['expired', { writeAnswer: () => ({ result: 'expired', delivery: 'uncertain', retry: { safe: false } }) }, /did not answer in time/],
            ['an ack with no count', { writeAnswer: (v) => ({ result: 'ack', data: { path: v.path } }) }, /did not say how much it wrote/],
            ['a 502 page', { writeReply: raw(502, '<html>Bad Gateway</html>') }, /Bot answered 502/],
            ['a 503 problem', { writeReply: json(503, { code: 'bot.unavailable', detail: 'Bot is restarting' }) }, /Bot is restarting/],
            ['a pending refusal', { writeReply: json(409, { code: 'bot.command_pending', detail: 'the same id is in flight', delivery: 'uncertain' }) }, /in flight/],
            ['a 200 that is not Bot\'s', { writeReply: raw(200, 'oops') }, /no result/],
            ['a lost reply', { writeReply: () => { throw new TypeError('fetch failed'); } }, /fetch failed/],
        ];
        for (const [what, opts, why] of cases) {
            const bot = fakeBot({ files: { '/home/me/report.pdf': Buffer.alloc(10) }, ...opts });
            const out = await run(bot, copyArgs());
            assert.strictEqual(out.isError, true, what);
            assert.strictEqual(out.body.uncertain, true, what);
            assert.match(out.body.error, /^the copy may be on the other computer/, what);
            assert.doesNotMatch(out.body.error, /not written/, what);
            assert.match(out.body.error, why, what);
            assert.match(out.body.error, /\/home\/me\/Desktop\/report\.pdf/, `${what}: it says where to look`);
            assert.strictEqual(bot.writes().length, 1, `${what}: one write, never a second`);
        }
        // Refused before it was sent: nothing is there.
        const refusals = [
            json(409, { code: 'bot.device_offline', detail: 'the machine is offline', delivery: 'not_delivered', retry: { safe: true } }),
            json(404, { code: 'bot.device_not_found', detail: 'no such machine of yours' }),
        ];
        for (const writeReply of refusals) {
            const out = await run(fakeBot({ files: { '/home/me/report.pdf': Buffer.alloc(10) }, writeReply }), copyArgs());
            assert.match(out.body.error, /^the copy was not written: (the machine is offline|no such machine of yours)/);
            assert.strictEqual(out.body.uncertain, undefined);
        }
    });

    await check('Stop pressed while the write waits: the task stops, and no answer claims the copy', async () => {
        const stop = new AbortController();
        const bot = fakeBot({ files: { '/home/me/report.pdf': Buffer.alloc(10) }, writeReply: () => { stop.abort(); throw Object.assign(new Error('aborted'), { name: 'AbortError' }); } });
        await assert.rejects(() => registry.run('computer_copy_file', copyArgs(), ctxFor(bot, { signal: stop.signal })), /aborted/);
    });

    await check('a desk host, a machine that is not an id and the same file in the same place are refused before Bot', async () => {
        const bot = fakeBot({ files: { '/home/me/report.pdf': Buffer.from('x') } });
        assert.match((await run(bot, copyArgs({ to: `run:${SES}` }))).body.error, /desk host has no files/);
        assert.match((await run(bot, copyArgs({ from: '../admin' }))).body.error, /machine id/);
        assert.match((await run(bot, copyArgs({ to: LAPTOP, to_path: '/home/me/report.pdf' }))).body.error, /there already/);
        assert.strictEqual(bot.calls.length, 0);
        // A copy to another place on the same computer is a plain copy.
        assert.ok(!(await run(bot, copyArgs({ to: LAPTOP, to_path: '/home/me/copy.pdf' }))).isError);
    });

    await check('it is approved as a write on the other computer, with one exact target', async () => {
        const step = stepFor('computer_copy_file', copyArgs());
        assert.strictEqual(step.kind, 'computer.write');
        assert.strictEqual(step.act, 'edit');
        assert.strictEqual(step.summary, 'Copy "/home/me/report.pdf" to "/home/me/Desktop/report.pdf" on another of your computers');
        assert.strictEqual(step.target, `copy /home/me/report.pdf on ${LAPTOP} to /home/me/Desktop/report.pdf on ${DESKTOP}`);
        assert.strictEqual(stepFor('computer_copy_file', { from: LAPTOP, to: DESKTOP }).target, null, 'no paths, no standing permission');
    });

    await check('with compact desk tools on (plan 255), it is one short line and tool_details tells its approval and what is kept', async () => {
        const bot = fakeBot({ files: { '/home/me/report.pdf': Buffer.from('x') } });
        const ctx = { ...ctxFor(bot), config: { ...configOf(true), loop: { compactDeskTools: true } } };
        const short = registry.definitions(ctx).find((d) => d.function.name === 'computer_copy_file');
        assert.deepStrictEqual(short.function.parameters, { type: 'object', properties: {}, additionalProperties: true });
        assert.match(short.function.description, /^Copy one file \(at most 256 KB\) from one of the person's computers to another, never replacing a file\. Call tool_details first/);
        const out = await registry.run('tool_details', { tool: 'computer_copy_file' }, ctx);
        assert.ok(!out.isError, out.text);
        const data = JSON.parse(out.text);
        assert.deepStrictEqual(data.input, registry.get('computer_copy_file').input);
        assert.deepStrictEqual(data.permission.approval, [{ asks: true, what: data.permission.approval[0].what, always_allow: true }], 'one exact copy may be allowed for good, as the gate says');
        assert.match(data.kept, /never reaches a model/);
        assert.match(data.kept, /stays on the other computer/);
        // The switch off: tool_details does not describe it either.
        const offCtx = { ...ctx, config: { ...configOf(false), loop: { compactDeskTools: true } } };
        assert.strictEqual((await registry.run('tool_details', { tool: 'computer_copy_file' }, offCtx)).isError, true);
    });

    done();
})();
