'use strict';
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const contracts = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/boot');
const { createFabric } = require('../server/fabric/service');
const { createFabricAdapters } = require('../server/fabric/adapters');
const { createChatClient } = require('../server/chat/client');
const { createMailClient } = require('../server/mail/client');
const { load } = require('../server/config');
const contacts = require('../server/agents/contacts');

const A = 'usr_01JZ0000000000000000000AAA', B = 'usr_01JZ0000000000000000000BBB';
const C = 'usr_01JZ0000000000000000000CCC', D = 'usr_01JZ0000000000000000000DDD';
const auth = { authHeaders: async () => ({ Authorization: 'Bearer inert' }) };
const reply = (kind, status) => ({ ok: status < 400, status, json: async () => ({ id: 10, error: kind }), text: async () => '{}' });

(async () => {
    await check('word-cap settings accept safe decimal integers only, otherwise 500', () => {
        const cap = value => load({ NODE_ENV: 'test', ACTOR_FABRIC_REPLY_MAX_WORDS: value }).fabric.replyMaxWords;
        assert.equal(cap(' 7 '), 7);
        assert.equal(cap('9007199254740991'), Number.MAX_SAFE_INTEGER);
        for (const bad of ['9007199254740992', '9007199254740993', '9'.repeat(400), '0', '-1', '1.5', '2e2', '  ', undefined]) {
            assert.equal(cap(bad), 500, String(bad));
        }
    });
    const open = { sources: { source: { kind: 'chat', enabled: true, self: 'bot', scopes: ['global'], mentions: ['actor'] } } };
    let fixtureMessage = 0;
    const chatBodies = [], mailBodies = [];
    const chatConfig = { chat: { url: 'http://chat.test' }, oauth: { clientSecret: 'inert' }, networkInternalUrl: 'http://network.test' };
    const mailConfig = { services: { mailUrl: 'http://mail.test/' }, oauth: { clientSecret: 'inert' }, networkInternalUrl: 'http://network.test' };
    const received = new Map();
    let loseAcknowledgment = false;
    const chat = createChatClient({ config: chatConfig, tokens: auth, fetchImpl: async (url, opts) => {
        assert.equal(url, 'http://chat.test/internal/chat/messages');
        const body = JSON.parse(opts.body);
        chatBodies.push(body);
        contracts.assertValid('chat.send-request@1', body);
        if (!/^[A-Za-z0-9:._-]{1,160}$/.test(body.key)) return reply('Invalid idempotency key', 400);
        const old = received.get(body.key);
        if (old !== undefined && old !== opts.body) return reply('Idempotency key reused with a different body', 409);
        received.set(body.key, opts.body);
        if (loseAcknowledgment) { loseAcknowledgment = false; return reply('Retry with the same key', 503); }
        return reply(null, 200);
    } });
    const mail = createMailClient({ config: mailConfig, tokens: auth, fetchImpl: async (url, opts) => {
        if (url.includes('/own-sender?')) return { ok: true, status: 200, text: async () => '{"owned":true}' };
        const body = JSON.parse(opts.body);
        // Preserve strict validation of all base fields and check Mail #286's one extension separately.
        const { idempotency_key: key, ...request } = body;
        contracts.assertValid('mail.agent-reply-request@1', request);
        assert.match(key, /^[A-Za-z0-9:._-]{1,200}$/);
        mailBodies.push(body);
        return { ok: true, status: 200, text: async () => '{"sent":true}' };
    } });
    let clock = Date.parse('2026-11-09T12:00:00Z');
    const t = await boot({ env: { ACTOR_WORK_FABRIC: '1' }, now: () => clock, chatClient: chat });
    try {
        const s = t.ctx.s;
        const fabric = () => createFabric({ s, enabled: true, validate: () => {} });
        const adapt = (f, cap = 20) => createFabricAdapters({ s, fabric: f, chat, mail, models: {},
            config: { ...load({ NODE_ENV: 'test', ACTOR_FABRIC_REPLY_MAX_WORDS: String(cap) }), mail: { addresses: { base: 'example.test' } } } });
        const mount = async (subject, name) => {
            const person = t.network.addUser(name); person.subject = subject;
            const owner = 'user:' + subject;
            await contacts.ensureVibe(s, t.config, owner);
            const agent = (await contacts.list(s, t.config, owner))[0].id;
            const f = fabric();
            await f.command(owner, agent, 'configure', { ...open, policy: { sources: { source: { allowed: [subject], bots: [], admission: {} } } } });
            await f.onEvent({ event_id: 'seed-' + name, event_type: 'chat.message.created', payload: {
                message_id: ++fixtureMessage, user_subject: subject, text: '@actor answer a normal request', room: { type: 'global' },
            } });
            const state = (await f.snapshot(owner, agent)).state;
            const thread = Object.keys(state.threads)[0];
            assert.ok(thread, 'ordinary source event created a thread');
            const evaluation = await f.command(owner, agent, 'start', { thread });
            await f.command(owner, agent, 'decide', { evaluation: evaluation.id, decision: 'accept', scope: 'Answer normal request' });
            const ticket = Object.keys((await f.snapshot(owner, agent)).state.tickets)[0];
            // This dedicated test exercises reply, not launch or model execution.
            for (let item; (item = await f.command(owner, agent, 'claim', { kinds: ['route', 'assess', 'launch'] })); ) {
                await f.command(owner, agent, 'settle', { id: item.id, claim: item.claim, ok: true });
            }
            return { owner, agent, person, ticket, f };
        };
        const alice = await mount(A, 'alice');
        const bob = await mount(B, 'bob');
        const cara = await mount(C, 'cara');
        const dave = await mount(D, 'dave');
        const queue = (u, key, text, conversation = 'global') => u.f.worker(u.owner, u.agent, u.ticket)
            .command('reply', { conversation, text, source: 'source', key });
        const pump = (u, cap, service) => adapt(service || u.f, cap).pump(u.owner, u.agent, 1);
        const state = async (u, item) => (await u.f.snapshot(u.owner, u.agent)).state.work.find(w => w.id === item.id);

        for (const [kind, limit] of [['chat', 2000], ['mail', 10000]]) {
            // Direct use of the same actual adapters/clients exercises the two real serialized body contracts.
            const out = kind === 'chat' ? chatBodies : mailBodies;
            const f = { async snapshot() {
                return { state: {
                    sources: { source: { kind, enabled: true, mail_agent: 'helper', scopes: [kind === 'mail' ? 'inbox:1' : 'global'] } }, tickets: { t: { trigger_id: 'r' } },
                    triggers: { r: { read_pointer: 'http://mail.test/messages/message_1', actor: { id: 'own@example.test' } } },
                } };
            } };
            const h = adapt(f, 30).handlers(alice.owner, alice.agent);
            const send = async (key, text) => {
                await h.reply({ ticket_id: 't', source: 'source', source_scope: kind === 'mail' ? 'inbox:1' : 'global', key: kind + ':' + key, text });
                if (kind === 'mail') assert.equal(out.at(-1).idempotency_key, alice.agent + ':mail:' + key);
                return out.at(-1)[kind === 'chat' ? 'message' : 'body'];
            };
            await check(kind + ': excess outer padding preserves the answer and ordinary formatting', async () => {
                assert.equal(await send('padded-leading', ' '.repeat(limit + 20) + 'A useful answer'), 'A useful answer');
                assert.equal(await send('padded-trailing', 'A useful answer' + '\t'.repeat(limit + 20)), 'A useful answer');
                assert.equal(await send('ordinary-format', '  A useful\nanswer.  '), '  A useful\nanswer.  ');
                assert.equal(await send('exact-limit', 'x'.repeat(limit)), 'x'.repeat(limit));
            });
            await check(kind + ': both preferred punctuation and hard clipping keep whole graphemes', async () => {
                for (const [name, mark] of [['combining', '.\u0301'], ['selector', '!\uFE0F'], ['emoji', '👨‍👩‍👦'], ['regional', '🇺🇸']]) {
                    const stem = 'x'.repeat(limit - 2);
                    assert.equal(await send(name, stem + mark + 'tail'), stem + '…', name + ' must not split at the character cap');
                }
                const ending = 'x'.repeat(limit - 5) + '.\u0301';
                assert.equal(await send('prefer-whole', ending + 'abcde'), ending + '…', 'readable punctuation cannot leave its mark behind');
            });
        }
        await check('ordinary Chat queue keys use its real accepted alphabet without merging agent or work identities', async () => {
            const prefix = `${alice.agent}:reply:${alice.ticket}:`;
            const keys = ['plain', 'two words', 'café', 'folder/item', 'folder_item', 'cafe\u0301',
                'x'.repeat(160 - prefix.length), 'x'.repeat(161 - prefix.length), 'x'.repeat(220)];
            const refs = [];
            for (const key of keys) {
                const w = await queue(alice, key, 'A different answer: ' + key);
                await pump(alice);
                refs.push(chatBodies.at(-1).key);
                assert.equal((await state(alice, w)).state, 'done', key);
            }
            assert.equal(new Set(refs).size, keys.length);
            assert.match(refs.join('\n'), /^(?:[A-Za-z0-9:._-]{1,160}\n)*[A-Za-z0-9:._-]{1,160}$/);
            assert.match(refs[0], /:plain$/);
            assert.equal(refs[6].length, 160, 'a valid key at the exact boundary stays unchanged');
            assert.equal(refs[7], createHash('sha256').update(prefix + keys[7]).digest('hex'));
            assert.equal(refs[8], createHash('sha256').update(prefix + keys[8]).digest('hex'));
            await queue(alice, keys[8], 'not another reply');
            assert.equal(await pump(alice), 0, 'same work identity does not dispatch again');
            const b = await queue(bob, 'folder/item', 'Independent agent answer');
            assert.equal((await pump(bob)), 1);
            assert.equal((await state(bob, b)).state, 'done');
            assert(!refs.includes(chatBodies.at(-1).key));
        });
        await check('mounted reply and real drain commit one byte-identical body before retry under another cap', async () => {
            const req = await t.get('/api/v1/fabric/' + cara.agent + '/commands/reply', { as: cara.person,
                headers: { Origin: 'https://openvibe.actor' }, json: { ticket_id: cara.ticket, source: 'source',
                    conversation: 'global', key: 'retry-across-cap', text: 'one two three four five' } });
            assert.equal(req.status, 200, req.text);
            const work = req.json(), n = chatBodies.length;
            loseAcknowledgment = true;
            await pump(cara, 3);
            assert.equal((await state(cara, work)).state, 'pending');
            assert.equal(chatBodies[n].message, 'one two three…');
            clock += 5100;
            await pump(cara, 1, fabric());
            assert.deepEqual(chatBodies[n + 1], chatBodies[n], 'receiver gets an identical key and body after restart/config reduction');
            assert.equal((await state(cara, work)).state, 'done');
            const fresh = await queue(cara, 'fresh-after-change', 'six seven eight');
            await pump(cara, 1);
            assert.equal(chatBodies[n + 2].message, 'six…');
            assert.equal((await state(cara, fresh)).state, 'done');
        });
        await check('legacy payload without embedded key survives lease expiration and changed cap before settle', async () => {
            const w = await queue(dave, 'legacy-safe-key', 'alpha beta gamma delta');
            const snap = (await dave.f.snapshot(dave.owner, dave.agent)).state;
            delete snap.work.find(x => x.id === w.id).payload.key;
            await s.db.query('UPDATE actor_work_fabric SET state=$3::jsonb WHERE owner=$1 AND agent_id=$2', [dave.owner, dave.agent, JSON.stringify(snap)]);
            const crashed = fabric(), command = crashed.command.bind(crashed);
            crashed.command = (...args) => { if (args[2] === 'settle') throw new Error('Synthetic worker exit before settle'); return command(...args); };
            const n = chatBodies.length;
            await pump(dave, 2, crashed);
            assert.equal((await state(dave, w)).state, 'running');
            assert.equal(chatBodies[n].message, 'alpha beta…');
            clock += 30100;
            await pump(dave, 8, fabric());
            assert.deepEqual(chatBodies[n + 1], chatBodies[n], 'expired work lease reuses exactly the previous request');
            assert.equal((await state(dave, w)).state, 'done');
        });
    } finally { await t.close(); }
    done();
})().catch(err => { process.stderr.write((err.stack || String(err)) + '\n'); process.exit(1); });
