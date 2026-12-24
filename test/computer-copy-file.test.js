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
function fakeBot({ files = {}, onRead = null, writeAnswer = null } = {}) {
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
        const late = fakeBot({ files: { '/home/me/report.pdf': Buffer.alloc(10) }, writeAnswer: () => ({ result: 'expired' }) });
        assert.match((await run(late, copyArgs())).body.error, /not written: the machine did not answer in time/);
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

    done();
})();
