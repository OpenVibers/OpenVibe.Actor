'use strict';
/**
 * Receiver contracts for fabric replies (Actor#857 FIX): Chat dedupes by service principal — Actor posts as
 * one principal for every agent — so the transport key must carry the agent's scope or two agents' same-named
 * work falsely replays (or 409s) there. Keys stay stable across retries, ASCII, and within Chat's 160 / Mail's
 * 200 limits. Channel rooms name Chat's channel_user_id as a positive integer, never the scope's raw string.
 */
const assert = require('node:assert/strict');
const { createFabricAdapters } = require('../server/fabric/adapters');
const { createChatClient } = require('../server/chat/client');
const { Engine, initial } = require('../server/fabric/engine');

const OWNER = 'user:usr_01JZ0000000000000000000AAA';

function fakeFabric(state) {
    return {
        enabled: true,
        async snapshot() { return { state }; },
        async command() { return null; },
        async drain() { return false; },
    };
}

function fabricState({ source = { kind: 'chat', enabled: true, scopes: ['global', 'channel:4242'] }, ticket = null } = {}) {
    const e = new Engine(initial(), { now: 1000 });
    e.configure({ sources: { chat: { kind: 'chat', self: 'agent', enabled: true, scopes: ['global', 'channel:4242'], receive_all: ['global', 'channel:4242'] } }, policy: { mode: 'auto', rules: [{ id: 'fix', enabled: true, instruction: 'Fix requested defects' }], sources: { chat: { allowed: [], bots: [], admission: {} } } } });
    const trigger = { id: 'trigger_a', source: 'chat', actor: { source: 'chat', id: 'usr_person', kind: 'person' }, source_scope: 'global', threads: ['thread_a'], occurred_at: '2026-11-09T12:00:00.000Z', text: 'Fix the broken test', addresses_agent: 'mention', read_pointer: 'https://openvibe.chat/messages/1' };
    e.s.triggers[trigger.id] = trigger;
    e.s.sources.chat = source;
    if (ticket) { e.s.tickets[ticket.id] = ticket; e.s.meta[ticket.id] = { basis: 'addressed', owned: [], handbacks: [], read: [], reports: [], tasks: [] }; }
    return e.s;
}

const ticket = () => ({ id: 'ticket_1', trigger_id: 'trigger_a', mandate: { policy_version: 'v', scope: 'Fix the broken test', strength: 'explicit', matched_rules: [], actor: { source: 'chat', id: 'usr_person', kind: 'person' }, source_scope: 'global', budget: { usd: 1, tokens: 1000, wall_minutes: 10 } }, state: 'open', stage: 'working/queued', threads: ['thread_a'] });

function adaptersWith(state, { chat = null, mail = null } = {}) {
    return createFabricAdapters({ s: {}, config: { mail: { addresses: { base: 'example.test' } } }, fabric: fakeFabric(state), models: {}, chat, mail });
}

let count = 0;
function test(name, fn) { return Promise.resolve(fn()).then(() => { count++; console.log(`ok ${name}`); }); }

(async () => {
    await test('chat global: the transport key is scoped per agent and stable across retries', async () => {
        const posts = [];
        const chat = { post: async (args) => { posts.push(args); return { ok: true }; } };
        const a = adaptersWith(fabricState({ ticket: ticket() }), { chat });
        const b = adaptersWith(fabricState({ ticket: ticket() }), { chat });
        const payload = { ticket_id: 'ticket_1', source: 'chat', source_scope: 'global', text: 'Done' };
        await a.handlers(OWNER, 'agt_a').reply(payload, { idempotency_key: 'reply:ticket_1:ack' });
        await a.handlers(OWNER, 'agt_a').reply(payload, { idempotency_key: 'reply:ticket_1:ack' });
        await b.handlers(OWNER, 'agt_b').reply(payload, { idempotency_key: 'reply:ticket_1:ack' });
        assert.equal(posts.length, 3);
        assert.equal(posts[0].key, posts[1].key, 'a retry reuses the same key');
        assert.notEqual(posts[0].key, posts[2].key, 'two agents never share a transport key');
        assert.equal(posts[0].key, 'agt_a:reply:ticket_1:ack');
        assert.equal(posts[2].key, 'agt_b:reply:ticket_1:ack');
    });

    await test('mail: the idempotency key is agent-scoped and within the 200 limit', async () => {
        const sent = [];
        const state = fabricState({ ticket: ticket(), source: { kind: 'mail', enabled: true, scopes: ['global'] } });
        state.sources.mail = { kind: 'mail', enabled: true, mail_agent: 'helper', scopes: ['inbox:1'] };
        state.triggers.trigger_a.actor.id = 'own@example.test';
        const a = adaptersWith(state, { mail: {
            ownsSender: async () => ({ ok: true, data: { owned: true } }),
            reply: async (args) => { sent.push(args); return { ok: true, data: { sent: true } }; },
        } });
        await a.handlers(OWNER, 'agt_a').reply({ ticket_id: 'ticket_1', source: 'mail', source_scope: 'inbox:1', text: 'Done' }, { idempotency_key: 'reply:ticket_1:ack' });
        assert.equal(sent.length, 1);
        assert.equal(sent[0].idempotencyKey, 'agt_a:reply:ticket_1:ack');
        assert.ok(sent[0].idempotencyKey.length <= 200);
    });

    await test('keys that break the receiver limits are hashed down deterministically, still per agent', async () => {
        const posts = [];
        const chat = { post: async (args) => { posts.push(args); return { ok: true }; } };
        const a = adaptersWith(fabricState({ ticket: ticket() }), { chat });
        const b = adaptersWith(fabricState({ ticket: ticket() }), { chat });
        const payload = { ticket_id: 'ticket_1', source: 'chat', source_scope: 'global', text: 'Done' };
        const longKey = `reply:ticket_1:${'x'.repeat(300)}`;
        const unicodeKey = 'reply:ticket_1:réponse-✓';
        await a.handlers(OWNER, 'agt_a').reply(payload, { idempotency_key: longKey });
        await a.handlers(OWNER, 'agt_a').reply(payload, { idempotency_key: longKey });
        await b.handlers(OWNER, 'agt_b').reply(payload, { idempotency_key: longKey });
        await a.handlers(OWNER, 'agt_a').reply(payload, { idempotency_key: unicodeKey });
        for (const p of posts) {
            assert.ok(p.key.length <= 160, `key within Chat's 160: ${p.key.length}`);
            assert.match(p.key, /^[\x20-\x7E]*$/, 'key is ASCII');
        }
        assert.equal(posts[0].key, posts[1].key, 'the hashed key is stable across retries');
        assert.notEqual(posts[0].key, posts[2].key, 'hashed keys stay scoped per agent');
    });

    await test('channel replies name a positive-integer channel_user_id, on the wire too', async () => {
        const posts = [];
        const chat = { post: async (args) => { posts.push(args); return { ok: true }; } };
        const a = adaptersWith(fabricState({ ticket: ticket() }), { chat });
        await a.handlers(OWNER, 'agt_a').reply({ ticket_id: 'ticket_1', source: 'chat', source_scope: 'channel:4242', text: 'Done' }, { idempotency_key: 'reply:ticket_1:ack' });
        assert.deepEqual(posts[0].room, { type: 'channel', channel_user_id: 4242 });
        assert.strictEqual(typeof posts[0].room.channel_user_id, 'number');

        // The wire body the Chat client builds from that room.
        const bodies = [];
        const client = createChatClient({
            config: { chat: { url: 'https://chat.test' }, networkInternalUrl: 'https://network.test', oauth: { clientId: 'actor', clientSecret: 'x' } },
            tokens: { authHeaders: async () => ({}) },
            fetchImpl: async (_url, opts) => { bodies.push(JSON.parse(opts.body)); return { ok: true, status: 201, json: async () => ({ id: 9 }) }; },
        });
        const out = await client.post({ key: posts[0].key, room: posts[0].room, text: 'Done' });
        assert.equal(out.ok, true);
        assert.strictEqual(bodies[0].channel_user_id, 4242);
        assert.strictEqual(typeof bodies[0].channel_user_id, 'number');
        const global = await client.post({ key: posts[0].key, room: { type: 'global' }, text: 'Done' });
        assert.equal(global.ok, true);
        assert.strictEqual(bodies[1].is_global, true);
    });

    await test('a work key with a space is hashed into Chat’s reply-key alphabet, stable and per agent', async () => {
        const posts = [];
        const chat = { post: async (args) => { posts.push(args); return { ok: true }; } };
        const a = adaptersWith(fabricState({ ticket: ticket() }), { chat });
        const b = adaptersWith(fabricState({ ticket: ticket() }), { chat });
        const payload = { ticket_id: 'ticket_1', source: 'chat', source_scope: 'global', text: 'Done' };
        // The engine accepts an ordinary key like 'first reply'; Chat accepts only letters, digits and :._-
        // in a reply key, so the transport key must be hashed into that alphabet, not passed through.
        await a.handlers(OWNER, 'agt_a').reply({ ...payload, key: 'first reply' });
        await a.handlers(OWNER, 'agt_a').reply({ ...payload, key: 'first reply' });
        await b.handlers(OWNER, 'agt_b').reply({ ...payload, key: 'first reply' });
        for (const p of posts) {
            assert.match(p.key, /^[A-Za-z0-9:._-]+$/, `key is inside Chat's alphabet: ${p.key}`);
            assert.ok(p.key.length <= 160);
        }
        assert.equal(posts[0].key, posts[1].key, 'a retry reuses the same hashed key');
        assert.notEqual(posts[0].key, posts[2].key, 'two agents never share a hashed key');
    });

    console.log(`fabric-reply-keys: ${count} focused tests passed`);
})().catch((err) => { console.error(err); process.exit(1); });
