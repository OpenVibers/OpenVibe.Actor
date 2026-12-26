'use strict';
/**
 * A guided hand-off (plan item 24): hand_to_person names the one field the person should use. When they take the desk
 * over, the agent's browser outlines it with why (Link's guide); Link's check follows how far they got; when they hand
 * back the agent goes on only when the field is ready; the outline is taken away however the wait ends. Off by default
 * (ACTOR_GUIDED_HANDOFF): then the model is not offered the field and a field sent anyway is not used.
 *   node test/guided-handoff.test.js
 */
const assert = require('assert');
const { createComputers, guideField } = require('../server/agents/computers');
const { deskRun, handToPerson } = require('../server/runtime/tools/_person');
const { createRegistry } = require('../server/runtime/tools');
const { load } = require('../server/config');

const ME = 'usr_01M4W5JBFEG3QG9ER8W1A2K0RX';
const PC = 'dev_01M4W5JBFDG2TJ8C4FRDMCWBZ9';
const config = { networkInternalUrl: 'http://network.test', services: { botUrl: 'http://bot.test', botPublicUrl: 'https://openvibe.bot' } };
const tokens = { authHeaders: async () => ({ Authorization: 'Bearer svc-token' }) };
const FIELD = { selector: 'input[name="avatar"]', why: 'Add your profile photo here.', expect: { aspect: '1:1', min_width: 400 } };

const results = [];
const ok = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { results.push(e); console.log(`  ✗ ${name}\n      ${(e.stack || e).toString().split('\n').slice(0, 6).join('\n      ')}`); } };
const iso = (ago) => new Date(Date.now() - ago).toISOString();
const IDLE = () => ({ person_driving: false, last_person_at: null });
const DRIVING = () => ({ person_driving: true, last_person_at: iso(0) });
const BACK = () => ({ person_driving: false, last_person_at: iso(100) });

/**
 * A fake computers client: the desk turn and the guide's state each answer the next of their list (the last repeats).
 * Every call is kept in order, so a test can see when the outline came and went.
 */
function fakePcs({ turns, states, refuse = null }) {
    const calls = [];
    const next = (list) => (list.length > 1 ? list.shift() : list[0]);
    const pcs = {
        enabled: true,
        isSession: () => false,
        watchUrl: (machine, desk) => `https://openvibe.link/machines/${machine}/screen?desk=${desk}`,
        deskTurn: async (person, machine, desk) => { calls.push({ turn: desk }); return next(turns)(); },
        guide: async (person, machine, args) => {
            calls.push({ ...args });
            if (args.action === 'guide' && refuse) return { error: refuse };
            if (args.action === 'guide_end') return { done: true };
            return next(states);
        },
    };
    return { pcs, calls };
}
const ctxFor = (desks, said = []) => ({ state: { desks }, emit: async (e) => said.push(e), waitForPerson: () => 2000, personPollMs: 5, personQuietMs: 50 });
const run = () => { const r = deskRun('tsk_1'); r.used.add(PC); return r; };

(async () => {
    await ok('the computers client sends Link the guide, its check and its end, and keeps only the state and size', async () => {
        const sent = [];
        const answers = { guide: { state: 'waiting', say: null, selector: FIELD.selector }, guide_check: { state: 'wrong_crop', width: 1600, height: 900, say: 'This picture is 1600 × 900.' }, guide_end: { done: true, was_shown: true } };
        const fetchImpl = async (url, init = {}) => {
            const body = JSON.parse(init.body);
            sent.push({ path: new URL(url).pathname, subject: init.headers['X-OV-Subject'], body });
            return new Response(JSON.stringify({ result: 'ack', data: answers[body.value.action] }), { status: 200, headers: { 'content-type': 'application/json' } });
        };
        const pcs = createComputers({ config, fetchImpl, tokens });
        assert.deepStrictEqual(await pcs.guide(ME, PC, { action: 'guide', field: FIELD, desk: 'desk-abc' }), { state: 'waiting' });
        assert.deepStrictEqual(sent[0].body, { kind: 'browser', value: { action: 'guide', desk: 'desk-abc', selector: FIELD.selector, why: FIELD.why, expect: FIELD.expect }, ms: 30_000 }, 'a read: no approval window');
        assert.deepStrictEqual([sent[0].path, sent[0].subject], [`/api/v1/machines/${PC}/commands`, ME], 'as the person');
        assert.deepStrictEqual(await pcs.guide(ME, PC, { action: 'guide_check', desk: 'desk-abc' }), { state: 'wrong_crop', width: 1600, height: 900 }, 'facts only');
        assert.deepStrictEqual(await pcs.guide(ME, PC, { action: 'guide_end', desk: 'desk-abc' }), { done: true });
        answers.guide_check = { state: 'something new' };
        assert.match((await pcs.guide(ME, PC, { action: 'guide_check' })).error, /did not say how far/, 'an unknown state is never taken for ready');
        assert.match((await pcs.guide(ME, PC, { action: 'click' })).error, /guide, guide_check, guide_end/);
        assert.strictEqual(sent.length, 4, 'a refused action never reaches the machine');
    });

    await ok('a field is checked as Link checks it, before anything is sent', async () => {
        assert.deepStrictEqual(guideField({ selector: '#a', why: '  Put   it here. ' }), { selector: '#a', why: 'Put it here.' });
        assert.match(guideField(null).error, /selector, why/);
        assert.match(guideField({ selector: '', why: 'x' }).error, /selector/);
        assert.match(guideField({ selector: '#a', why: 'x'.repeat(161) }).error, /160 characters/);
        assert.match(guideField({ selector: '#a', why: 'x', expect: { aspect: 'square' } }).error, /"1:1"/);
        assert.match(guideField({ selector: '#a', why: 'x', expect: { min_width: 0 } }).error, /from 1 to 20000/);
        assert.match(guideField({ selector: '#a', why: 'x', expect: { name: 'me.png' } }).error, /only/);
        assert.match(guideField({ selector: '#a', why: 'x', expect: { image: false, aspect: '1:1' } }).error, /image slot/);
    });

    await ok('the outline comes when the person takes over, follows them, and the agent goes on when the field is ready', async () => {
        const { pcs, calls } = fakePcs({ turns: [IDLE, DRIVING, DRIVING, BACK], states: [{ state: 'waiting' }, { state: 'wrong_crop', width: 1600, height: 900 }, { state: 'ready', width: 800, height: 800 }] });
        const desks = run();
        const said = [];
        const out = await handToPerson(ME, { machine: PC, what: 'Add your photo.', field: FIELD }, ctxFor(desks, said), { pcs });
        assert.strictEqual(out.done, true, JSON.stringify(out));
        assert.deepStrictEqual(out.field, { state: 'ready', width: 800, height: 800 });
        assert.match(out.note, /ready/);
        assert.match(said[0].text, /^Needs you: Add your photo\. Open your agent's desk/, 'the Needs you line is unchanged');
        const order = calls.map((c) => c.action || 'turn');
        assert.deepStrictEqual(order.slice(0, 3), ['turn', 'turn', 'guide'], 'outlined only once the person took the desk');
        assert.strictEqual(order.filter((a) => a === 'guide').length, 1, 'outlined once');
        assert.ok(order.filter((a) => a === 'guide_check').length >= 2, 'checked while they work');
        assert.strictEqual(order.at(-1), 'guide_end', 'the outline goes when they hand back');
        const shown = calls.find((c) => c.action === 'guide');
        assert.deepStrictEqual([shown.desk, shown.field.selector, shown.field.why], [desks.name, FIELD.selector, FIELD.why], 'on the task\'s own desk');
    });

    await ok('handed back with a wrong picture, file or slot: the agent does not go on, and hears what is wrong', async () => {
        for (const [state, words] of [['wrong_crop', /wrong shape or size \(it is 1600 × 900\)/], ['not_image', /not a picture/], ['unreadable', /cannot be opened/], ['other_slot', /different field/]]) {
            const { pcs, calls } = fakePcs({ turns: [DRIVING, BACK], states: [{ state: 'waiting' }, { state, width: 1600, height: 900 }] });
            const out = await handToPerson(ME, { machine: PC, what: 'Add your photo.', field: FIELD }, ctxFor(run()), { pcs });
            assert.strictEqual(out.done, false, state);
            assert.strictEqual(out.field.state, state);
            assert.match(out.note, words);
            assert.match(out.note, /Do not go on/);
            assert.strictEqual(calls.at(-1).action, 'guide_end', `${state}: the outline goes`);
        }
    });

    await ok('handed back with the field still empty: the wait goes on until it is ready', async () => {
        const { pcs, calls } = fakePcs({ turns: [DRIVING, BACK, BACK, BACK, BACK], states: [{ state: 'waiting' }, { state: 'waiting' }, { state: 'checking' }, { state: 'ready', width: 800, height: 800 }] });
        const out = await handToPerson(ME, { machine: PC, what: 'Add your photo.', field: FIELD }, ctxFor(run()), { pcs });
        assert.deepStrictEqual([out.done, out.field.state], [true, 'ready']);
        assert.strictEqual(calls.filter((c) => c.action === 'guide_end').length, 1);
    });

    await ok('the page changed: on only when the field was ready first', async () => {
        const sent = fakePcs({ turns: [DRIVING, DRIVING, BACK], states: [{ state: 'waiting' }, { state: 'ready', width: 800, height: 800 }, { state: 'gone' }] });
        const after = await handToPerson(ME, { machine: PC, what: 'Add your photo.', field: FIELD }, ctxFor(run()), { pcs: sent.pcs });
        assert.deepStrictEqual([after.done, after.field.state], [true, 'gone']);
        assert.match(after.note, /page changed/);
        const early = fakePcs({ turns: [DRIVING, BACK], states: [{ state: 'waiting' }, { state: 'gone' }] });
        const before = await handToPerson(ME, { machine: PC, what: 'Add your photo.', field: FIELD }, ctxFor(run()), { pcs: early.pcs });
        assert.deepStrictEqual([before.done, before.field.state], [false, 'gone']);
    });

    await ok('a field Link or Bot refuses: the agent is told the field was not checked, and it is not done', async () => {
        const { pcs, calls } = fakePcs({ turns: [DRIVING, BACK], states: [{ state: 'waiting' }], refuse: 'a sign-in or code field is not guided here' });
        const out = await handToPerson(ME, { machine: PC, what: 'Add your photo.', field: FIELD }, ctxFor(run()), { pcs });
        assert.strictEqual(out.done, false, JSON.stringify(out));
        assert.deepStrictEqual(out.field, { state: 'unchecked' });
        assert.match(out.note, /could not be outlined or checked \(a sign-in or code field is not guided here\)\. Do not take it as done/);
        assert.ok(!calls.some((c) => c.action === 'guide_check'), 'nothing to check');
        assert.deepStrictEqual(calls.filter((c) => c.action === 'guide_end').length, 1, 'ended once all the same: a refusal may come after Link drew it');
        // No field asked for: the plain hand-off is unchanged.
        const plain = fakePcs({ turns: [DRIVING, BACK], states: [{ state: 'waiting' }] });
        assert.strictEqual((await handToPerson(ME, { machine: PC, what: 'Sign in.' }, ctxFor(run()), { pcs: plain.pcs })).done, true);
    });

    await ok('Bot as pinned today (no guide in its command schema, browser actions but read/close refused while the person drives): not done', async () => {
        const http = require('http');
        const seen = [];
        let driving = false;
        const server = http.createServer((req, res) => {
            let body = '';
            req.on('data', (c) => { body += c; });
            req.on('end', () => {
                res.setHeader('content-type', 'application/json');
                if (req.url.includes('/desk-turn')) { driving = !driving; return res.end(JSON.stringify(driving ? { person_driving: true, last_person_at: new Date().toISOString() } : { person_driving: false, last_person_at: new Date(Date.now() - 100).toISOString() })); }
                const value = JSON.parse(body).value;
                seen.push(value.action);
                const known = ['read', 'close', 'click', 'type'].includes(value.action);
                if (!known) { res.statusCode = 400; return res.end(JSON.stringify({ code: 'bot.command.invalid', detail: 'value.action is not one of the browser actions' })); }
                return res.end(JSON.stringify({ result: 'ack', data: {} }));
            });
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        try {
            const pcs = createComputers({ config: { ...config, services: { ...config.services, botUrl: `http://127.0.0.1:${server.address().port}` } }, fetchImpl: globalThis.fetch, tokens });
            const out = await handToPerson(ME, { machine: PC, what: 'Add your photo.', field: FIELD }, ctxFor(run()), { pcs });
            assert.strictEqual(out.done, false, JSON.stringify(out));
            assert.strictEqual(out.field.state, 'unchecked');
            assert.deepStrictEqual(seen, ['guide', 'guide_end'], 'Bot was asked once and said no; the end is sent anyway, and refused too');
        } finally {
            server.close();
        }
    });

    await ok('nobody takes the desk: nothing is outlined; a bad field is refused before the person is called', async () => {
        const never = fakePcs({ turns: [IDLE], states: [{ state: 'waiting' }] });
        const missed = await handToPerson(ME, { machine: PC, what: 'Add your photo.', field: FIELD }, { ...ctxFor(run()), waitForPerson: () => 40 }, { pcs: never.pcs });
        assert.strictEqual(missed.done, false);
        assert.ok(!never.calls.some((c) => c.action), 'never outlined');
        const said = [];
        const bad = await handToPerson(ME, { machine: PC, what: 'Add your photo.', field: { selector: '#a' } }, ctxFor(run(), said), { pcs: never.pcs });
        assert.match(bad.error, /field\.why/);
        assert.strictEqual(said.length, 0, 'the person was not called');
    });

    await ok('the switch: off by default, the model is not offered the field and a field sent anyway is not used', async () => {
        assert.strictEqual(load({ NODE_ENV: 'test' }).guidedHandoff, false, 'off by default');
        assert.strictEqual(load({ NODE_ENV: 'test', ACTOR_GUIDED_HANDOFF: '1' }).guidedHandoff, true);
        const registry = createRegistry({ strict: true });
        const offered = (on) => registry.definitions({ requester: `user:${ME}`, config: { ...config, guidedHandoff: on } }).find((d) => d.function.name === 'hand_to_person').function.parameters;
        assert.strictEqual(offered(false).properties.field, undefined);
        assert.deepStrictEqual(offered(true).properties.field.required, ['selector', 'why']);

        const opened = require('../server/runtime/tools/_openvibe');
        const real = opened.serviceFor;
        const off = fakePcs({ turns: [DRIVING, BACK], states: [{ state: 'ready' }] });
        let current = off.pcs;
        opened.serviceFor = () => ({ pcs: current });
        delete require.cache[require.resolve('../server/runtime/tools/hand_to_person')];
        const tool = require('../server/runtime/tools/hand_to_person');
        opened.serviceFor = real;
        const ctx = (on) => ({ ...ctxFor(run()), requester: `user:${ME}`, config: { ...config, guidedHandoff: on } });
        const plain = await tool.run({ machine: PC, what: 'Add your photo.', field: FIELD }, ctx(false));
        assert.strictEqual(plain.data.done, true);
        assert.ok(!off.calls.some((c) => c.action), 'switch off: nothing outlined');
        const on = fakePcs({ turns: [DRIVING, BACK], states: [{ state: 'ready', width: 800, height: 800 }] });
        current = on.pcs;
        const guided = await tool.run({ machine: PC, what: 'Add your photo.', field: FIELD }, ctx(true));
        assert.deepStrictEqual([guided.data.done, guided.data.field.state], [true, 'ready']);
        assert.ok(on.calls.some((c) => c.action === 'guide'), 'switch on: outlined');

        // A desk host (an OpenVibe.Run session) has no guide: a field there is refused before the person is called, so a
        // hand-back is never reported done for a field nothing outlined or checked.
        const SES = 'run:ses_01M4W5JBFEG3QG9ER8W1A2K0RX';
        current = { ...fakePcs({ turns: [IDLE], states: [{ state: 'ready' }] }).pcs, isSession: (m) => m === SES };
        const stopped = new AbortController();
        stopped.abort();
        const said = [];
        const host = await tool.run({ machine: SES, what: 'Add your photo.', field: FIELD }, { ...ctx(true), signal: stopped.signal, emit: async (e) => said.push(e) });
        assert.strictEqual(host.isError, true, host.text);
        assert.match(JSON.parse(host.text).error, /desk host cannot outline or check it/);
        assert.strictEqual(said.length, 0, 'the person was not called');
        // Switch off, the field is not used: the desk host's plain hand-off is unchanged.
        const offHost = await tool.run({ machine: SES, what: 'Add your photo.', field: FIELD }, { ...ctx(false), signal: stopped.signal, emit: async (e) => said.push(e) });
        assert.ok(!offHost.isError, offHost.text);
        assert.match(said[0].text, /^Needs you/);
    });

    await ok('the task is cancelled while the person works: the outline is still taken away (a real fetch, the task signal aborted)', async () => {
        const http = require('http');
        const seen = [];
        const ctl = new AbortController();
        const server = http.createServer((req, res) => {
            let body = '';
            req.on('data', (c) => { body += c; });
            req.on('end', () => {
                res.setHeader('content-type', 'application/json');
                if (req.url.includes('/desk-turn')) return res.end(JSON.stringify({ person_driving: true, last_person_at: new Date().toISOString() }));
                const action = JSON.parse(body).value.action;
                seen.push(action);
                // The person is working on the field when the task is cancelled (the Cancel button, or the tool's timeout).
                if (action === 'guide_check') ctl.abort();
                return res.end(JSON.stringify({ result: 'ack', data: action === 'guide_end' ? { done: true, was_shown: true } : { state: 'waiting' } }));
            });
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        try {
            const pcs = createComputers({ config: { ...config, services: { ...config.services, botUrl: `http://127.0.0.1:${server.address().port}` } }, fetchImpl: globalThis.fetch, tokens });
            const out = await handToPerson(ME, { machine: PC, what: 'Add your photo.', field: FIELD }, { ...ctxFor(run()), signal: ctl.signal }, { pcs });
            assert.strictEqual(out.done, false);
            assert.deepStrictEqual(seen, ['guide', 'guide_check', 'guide_end'], 'guide_end reached the machine');
        } finally {
            server.close();
        }
    });

    await ok('the guide\'s answer is lost (the task cancelled while Link draws it, or Bot answers 504): the outline is still taken away', async () => {
        const http = require('http');
        for (const how of ['cancel', '504']) {
            const seen = [];
            const ctl = new AbortController();
            const server = http.createServer((req, res) => {
                let body = '';
                req.on('data', (c) => { body += c; });
                req.on('end', () => {
                    res.setHeader('content-type', 'application/json');
                    if (req.url.includes('/desk-turn')) return res.end(JSON.stringify({ person_driving: true, last_person_at: new Date().toISOString() }));
                    const action = JSON.parse(body).value.action;
                    seen.push(action);
                    if (action === 'guide') {
                        // Link has drawn the outline; its answer never reaches Actor.
                        if (how === 'cancel') { ctl.abort(); return; }
                        res.statusCode = 504;
                        return res.end(JSON.stringify({ code: 'bot.timeout', detail: 'the machine did not answer in time' }));
                    }
                    return res.end(JSON.stringify({ result: 'ack', data: action === 'guide_end' ? { done: true, was_shown: true } : { state: 'waiting' } }));
                });
            });
            await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
            try {
                const pcs = createComputers({ config: { ...config, services: { ...config.services, botUrl: `http://127.0.0.1:${server.address().port}` } }, fetchImpl: globalThis.fetch, tokens });
                const out = await handToPerson(ME, { machine: PC, what: 'Add your photo.', field: FIELD }, { ...ctxFor(run()), waitForPerson: () => 300, signal: ctl.signal }, { pcs });
                assert.strictEqual(out.done, false, `${how}: ${JSON.stringify(out)}`);
                assert.deepStrictEqual(seen, ['guide', 'guide_end'], `${how}: guide_end reached the machine`);
            } finally {
                server.closeAllConnections();
                server.close();
            }
        }
    });

    await ok('the check fails after the field was ready: the hand-back is not taken as ready on that old answer', async () => {
        // Ready once; then the person swaps the photo for a wrong one and every later check fails (Bot answers 5xx).
        const { pcs, calls } = fakePcs({ turns: [DRIVING, BACK], states: [{ state: 'ready', width: 800, height: 800 }] });
        pcs.guide = async (person, machine, args) => {
            calls.push({ ...args });
            if (args.action === 'guide') return { state: 'ready', width: 800, height: 800 };
            if (args.action === 'guide_end') return { done: true };
            return { error: 'Bot answered 503 for the browser command' };
        };
        const out = await handToPerson(ME, { machine: PC, what: 'Add your photo.', field: FIELD }, { ...ctxFor(run()), waitForPerson: () => 200 }, { pcs });
        assert.strictEqual(out.done, false, JSON.stringify(out));
        assert.match(out.note, /could not be checked/);
        assert.strictEqual(calls.at(-1).action, 'guide_end');
    });

    await ok('the check failed just before the page changed: the earlier ready does not count', async () => {
        const { pcs } = fakePcs({ turns: [DRIVING, DRIVING, DRIVING, BACK], states: [{ state: 'ready', width: 800, height: 800 }] });
        const answers = [{ error: 'the machine did not answer in time' }, { state: 'gone' }];
        pcs.guide = async (person, machine, args) => {
            if (args.action === 'guide') return { state: 'ready', width: 800, height: 800 };
            if (args.action === 'guide_end') return { done: true };
            return answers.length > 1 ? answers.shift() : answers[0];
        };
        const out = await handToPerson(ME, { machine: PC, what: 'Add your photo.', field: FIELD }, ctxFor(run()), { pcs });
        assert.deepStrictEqual([out.done, out.field.state], [false, 'gone'], JSON.stringify(out));
    });

    if (results.length) { console.log(`\n${results.length} failed`); process.exit(1); }
    console.log('\nall passed');
})();
