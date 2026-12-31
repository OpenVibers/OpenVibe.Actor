'use strict';
/**
 * The fabric's executor and model adapters (S4, plan W2/W3), without a model or a network: the fabric's commands are
 * recorded, the model is a fixture, and the Actor runtime's task runner is a stand-in.
 */
const assert = require('node:assert/strict');
const contracts = require('openvibe-contracts');
const { createFabricAdapters, reportFor, REPLY_MAX_WORDS, CHAT_REPLY_MAX_CHARS, MAIL_REPLY_MAX_CHARS, capReplyWords, capReplyChars, capReply } = require('../server/fabric/adapters');
const { Engine, initial } = require('../server/fabric/engine');
const { policy } = require('../server/fabric/policy');
const { createChatClient } = require('../server/chat/client');
const { createMailClient } = require('../server/mail/client');
const { load: loadConfig } = require('../server/config');

/** The real Chat/Mail clients over a captured fetch: what they would POST is what the receivers validate. */
function fakeHttp() {
    const calls = [];
    const fetchImpl = async (url, opts) => {
        calls.push({ url, body: opts && opts.body ? JSON.parse(opts.body) : null });
        const data = url.includes('/own-sender?') ? { owned: true } : { id: 7, sent: true };
        return { ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) };
    };
    return { calls, fetchImpl };
}
const localMail = { addresses: { base: 'example.test' } };
const owned = async () => ({ ok: true, data: { owned: true } });
const fakeTokens = { authHeaders: async () => ({ Authorization: 'Bearer test' }) };
const realChat = (fetchImpl) => createChatClient({ config: { chat: { url: 'http://chat.test' }, oauth: { clientSecret: 'x' }, networkInternalUrl: 'http://network.test' }, fetchImpl, tokens: fakeTokens });
const realMail = (fetchImpl) => createMailClient({ config: { services: { mailUrl: 'http://mail.test/' }, oauth: { clientSecret: 'x' }, networkInternalUrl: 'http://network.test' }, fetchImpl, tokens: fakeTokens });

const OWNER = 'user:usr_01JZ0000000000000000000AAA';
const AGENT = 'agt_01JZ0000000000000000000AAA';

function fakeFabric(state) {
    const commands = [];
    return {
        enabled: true,
        commands,
        async snapshot() { return { state }; },
        async command(owner, agent, name, args) { commands.push({ owner, agent, name, args }); return null; },
        async completeTask(owner, agent, args) {
            commands.push({ owner, agent, name: 'completeTask', args });
            return new Engine(state, { now: 1000 }).taskCompleted(args);
        },
        async drain() { return false; },
    };
}
function fabricState({ ticket = null, source = { kind: 'chat', enabled: true, scopes: ['global'] } } = {}) {
    const e = new Engine(initial(), { now: 1000 });
    e.configure({ sources: { chat: { kind: 'chat', self: 'agent', enabled: true, scopes: ['global'], receive_all: ['global'] } }, policy: { mode: 'auto', rules: [{ id: 'fix', enabled: true, instruction: 'Fix requested defects' }], sources: { chat: { allowed: [], bots: [], admission: {} } } } });
    const trigger = { id: 'trigger_a', source: 'chat', actor: { source: 'chat', id: 'usr_person', kind: 'person' }, source_scope: 'global', threads: ['thread_a'], occurred_at: '2026-11-09T12:00:00.000Z', text: 'Fix the broken test', addresses_agent: 'mention', read_pointer: 'https://openvibe.chat/messages/1' };
    if (source.kind === 'mail') trigger.actor.id = 'own@example.test';
    e.s.triggers[trigger.id] = trigger;
    e.s.sources.chat = source;
    if (ticket) { e.s.tickets[ticket.id] = ticket; e.s.meta[ticket.id] = { basis: 'addressed', owned: [], handbacks: [], read: [], reports: [], tasks: [] }; }
    return e.s;
}
const ticket = () => ({ id: 'ticket_1', trigger_id: 'trigger_a', mandate: { policy_version: 'v', scope: 'Fix the broken test', strength: 'explicit', matched_rules: [], actor: { source: 'chat', id: 'usr_person', kind: 'person' }, source_scope: 'global', budget: { usd: 1, tokens: 1000, wall_minutes: 10 } }, state: 'open', stage: 'working/queued', threads: ['thread_a'] });

let count = 0;
function test(name, fn) { return Promise.resolve(fn()).then(() => { count++; console.log(`ok ${name}`); }); }
(async () => {
    await test('route: an explicit human ask becomes one Ticket without a model call', async () => {
        const fabric = fakeFabric(fabricState());
        let called = 0;
        const a = createFabricAdapters({ s: {}, config: {}, fabric, models: { chat: async () => { called++; return { text: '{}' }; } }, runAgent: async () => null });
        await a.handlers(OWNER, AGENT).route({ evaluation: { id: 'eval_1', primary: 'trigger_a' }, triggers: [{ id: 'trigger_a', text: 'Fix the broken test' }] });
        assert.equal(called, 0);
        const decide = fabric.commands.find((c) => c.name === 'decide');
        assert.equal(decide.args.decision, 'accept'); assert.equal(decide.args.scope, 'Fix the broken test'); assert(!decide.args.assessment);
    });

    await test('assess: one cheap model call carries every enabled rule and the trigger text', async () => {
        const fabric = fakeFabric(fabricState());
        const seen = [];
        const assessment = { decision: 'accept', scope: 'Fix one test', direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: [{ trigger_id: 'trigger_a', quote: 'broken test' }] }, rule_assessments: [{ rule_id: 'fix', matched: true, reason: 'a defect is named' }] };
        const a = createFabricAdapters({ s: {}, config: {}, fabric, models: { chat: async (args) => { seen.push(args); return { text: '```json\n' + JSON.stringify(assessment) + '\n```' }; } }, runAgent: async () => null });
        await a.handlers(OWNER, AGENT).assess({ evaluation: { id: 'eval_1', primary: 'trigger_a' }, triggers: [{ id: 'trigger_a', actor: { kind: 'person' }, text: 'The broken test fails' }], policy: { rules: [{ id: 'fix', enabled: true, instruction: 'Fix defects' }, { id: 'off', enabled: false, instruction: 'Ignore me' }] } });
        assert.equal(seen.length, 1); assert.equal(seen[0].tier, 'check');
        const prompt = seen[0].messages.map((m) => m.content).join('\n');
        assert.match(prompt, /fix: Fix defects/); assert.doesNotMatch(prompt, /off: Ignore me/);
        const decide = fabric.commands.find((c) => c.name === 'decide');
        assert.equal(decide.args.assessment.decision, 'accept');
    });

    await test('assess: a model that cannot answer records unavailable and runs nothing', async () => {
        const fabric = fakeFabric(fabricState());
        const a = createFabricAdapters({ s: {}, config: {}, fabric, models: { chat: async () => ({ text: 'not json' }) }, runAgent: async () => null });
        await a.handlers(OWNER, AGENT).assess({ evaluation: { id: 'eval_1', primary: 'trigger_a' }, triggers: [{ id: 'trigger_a', actor: { kind: 'person' }, text: 'Fix it' }], policy: { rules: [{ id: 'fix', enabled: true, instruction: 'Fix defects' }] } });
        const decide = fabric.commands.find((c) => c.name === 'decide');
        assert.equal(decide.args.decision, 'unavailable'); assert.match(decide.args.reason, /nothing ran/);
    });

    await test('launch: the mandate is assigned to the owner\'s agent and the run is bound to the Ticket', async () => {
        const state = fabricState({ ticket: ticket() });
        const fabric = fakeFabric(state);
        const runs = [];
        const a = createFabricAdapters({ s: {}, config: {}, fabric, models: {}, agentFor: async () => ({ id: AGENT, owner: OWNER }), runAgent: async (ctx, agent, input, opts) => { runs.push({ agent, input, opts }); return { status: 201, task: { id: 'tsk_1' } }; } });
        await a.handlers(OWNER, AGENT).launch({ ticket: state.tickets.ticket_1 });
        assert.equal(runs.length, 1); assert.match(runs[0].input, /Fix the broken test/); assert.match(runs[0].input, /1 USD/);
        assert.equal(runs[0].opts.origin, 'person'); assert.equal(runs[0].opts.budgetUsd, 1);
        const bind = fabric.commands.find((c) => c.name === 'bind');
        assert.equal(bind.args.ticket_id, 'ticket_1'); assert.equal(bind.args.task_id, 'tsk_1');
    });

    await test('input: a context subscription is acknowledged without a run; a person\'s follow-up runs as a child', async () => {
        const state = fabricState({ ticket: ticket() }); state.meta.ticket_1.task_id = 'tsk_1';
        const fabric = fakeFabric(state);
        const runs = [];
        const a = createFabricAdapters({ s: {}, config: {}, fabric, models: {}, agentFor: async () => ({ id: AGENT }), runAgent: async (ctx, agent, input, opts) => { runs.push(opts); return { status: 201, task: { id: `tsk_${runs.length + 1}` } }; } });
        await a.handlers(OWNER, AGENT).input({ ticket_id: 'ticket_1', trigger: { id: 'trigger_a', actor: { kind: 'person' }, source: 'chat', source_scope: 'global', text: 'Follow up' }, context_only: true });
        assert.equal(runs.length, 0);
        await a.handlers(OWNER, AGENT).input({ ticket_id: 'ticket_1', trigger: { id: 'trigger_a', actor: { kind: 'person' }, source: 'chat', source_scope: 'global', text: 'Follow up' } });
        assert.equal(runs.length, 1); assert.equal(runs[0].parentId, 'tsk_1');
    });

    await test('reply: a Chat answer goes to the scope\'s room with the stable key', async () => {
        const state = fabricState({ ticket: ticket() });
        const fabric = fakeFabric(state);
        const posts = [];
        const a = createFabricAdapters({ s: {}, config: {}, fabric, models: {}, chat: { post: async (args) => { posts.push(args); return { ok: true }; } } });
        await a.handlers(OWNER, AGENT).reply({ ticket_id: 'ticket_1', source: 'chat', source_scope: 'global', key: 'reply:1', text: 'Done' });
        assert.deepEqual(posts[0], { key: `${AGENT}:reply:1`, room: { type: 'global' }, text: 'Done' }, 'the key is scoped per agent');
    });

    await test('reply discipline: hard word and character caps at the transport exit, on Chat and Mail alike (item 83)', async () => {
        const words = (n) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');
        assert.equal(capReplyWords('short\n\nformatting  kept', 3), 'short\n\nformatting  kept', 'under-cap text is untouched');
        assert.equal(capReplyWords(words(10), 3), 'w0 w1 w2…', 'over-cap cuts at a word boundary');
        // The receivers bound characters, not words: long words and spacer-free CJK text must be cut too.
        assert.equal(capReplyChars('x'.repeat(3000), CHAT_REPLY_MAX_CHARS).length, CHAT_REPLY_MAX_CHARS);
        assert.ok(capReplyChars('x'.repeat(3000), CHAT_REPLY_MAX_CHARS).endsWith('…'));
        assert.equal(capReply('話'.repeat(5000), { maxWords: REPLY_MAX_WORDS, maxChars: CHAT_REPLY_MAX_CHARS }).length, REPLY_MAX_WORDS + 1, 'CJK characters count as words linguistically (500 words + ellipsis), well inside the character cap');
        // Spaceless languages count words linguistically: this Japanese text is ONE whitespace token.
        const ja = 'これはテストです。次の文です。'.repeat(200);
        const jaCapped = capReply(ja, { maxWords: REPLY_MAX_WORDS, maxChars: MAIL_REPLY_MAX_CHARS });
        assert.ok(jaCapped.endsWith('です。…'), `word cap cuts at a Japanese word boundary (${jaCapped.slice(-12)})`);
        assert.ok(jaCapped.length < ja.length, 'the spaceless word cap actually bites');
        // Character cap prefers a sentence boundary over a mid-sentence slice (readable text survives).
        const jaChars = capReply(ja, { maxWords: 100000, maxChars: CHAT_REPLY_MAX_CHARS });
        assert.ok(jaChars.endsWith('。…'), `character cap ends at a sentence boundary (${jaChars.slice(-12)})`);
        assert.ok(jaChars.length <= CHAT_REPLY_MAX_CHARS);
        // Whole characters only: a ZWJ emoji sequence or combining sequence is never split at the cap.
        const family = capReplyChars('👨‍👩‍👧‍👦'.repeat(1000), CHAT_REPLY_MAX_CHARS);
        assert.ok(family.endsWith('👦…'), 'the cut lands between grapheme clusters');
        assert.ok(family.length <= CHAT_REPLY_MAX_CHARS);
        assert.ok(capReplyChars('e\u0301'.repeat(3000), CHAT_REPLY_MAX_CHARS).endsWith('e\u0301…'), 'combining sequences stay whole');
        assert.equal(capReply('short', { maxWords: 3, maxChars: MAIL_REPLY_MAX_CHARS }), 'short', 'under both caps is untouched');
        const state = fabricState({ ticket: ticket() });
        const fabric = fakeFabric(state);
        const posts = [];
        const a = createFabricAdapters({ s: {}, config: {}, fabric, models: {}, chat: { post: async (args) => { posts.push(args); return { ok: true }; } } });
        // Short words: the word cap bites first (999 chars, under Chat's character cap).
        await a.handlers(OWNER, AGENT).reply({ ticket_id: 'ticket_1', source: 'chat', source_scope: 'global', key: 'reply:big', text: Array(REPLY_MAX_WORDS + 100).fill('a').join(' ') });
        assert.equal(posts[0].text.split(/\s+/).length, REPLY_MAX_WORDS, 'Chat receives exactly the word cap');
        assert.ok(posts[0].text.endsWith('a…'), 'cut at the cap word with the marker attached');
        // Long words: 500 of them are ~5,500 characters, over Chat's 2,000 — the character cap must bite.
        await a.handlers(OWNER, AGENT).reply({ ticket_id: 'ticket_1', source: 'chat', source_scope: 'global', key: 'reply:long', text: Array(600).fill('abcdefghij').join(' ') });
        assert.ok(posts[1].text.length <= CHAT_REPLY_MAX_CHARS, `Chat text fits its validator (${posts[1].text.length} chars)`);
        assert.ok(posts[1].text.endsWith('…'));
        // Spacer-free CJK: one whitespace word, over the character cap many times over.
        await a.handlers(OWNER, AGENT).reply({ ticket_id: 'ticket_1', source: 'chat', source_scope: 'global', key: 'reply:cjk', text: '話'.repeat(5000) });
        assert.ok(posts[2].text.length <= CHAT_REPLY_MAX_CHARS && posts[2].text.endsWith('…'), 'CJK reply is cut inside Chat characters');
        // The deployed override loads through config.load, and Mail takes the same discipline at its own limit.
        assert.equal(loadConfig({ NODE_ENV: 'test' }).fabric.replyMaxWords, REPLY_MAX_WORDS, 'default word cap loads');
        assert.equal(loadConfig({ NODE_ENV: 'test', ACTOR_FABRIC_REPLY_MAX_WORDS: '7' }).fabric.replyMaxWords, 7, 'env override loads');
        for (const bad of ['0', '-3', '7.5', 'abc', '']) assert.equal(loadConfig({ NODE_ENV: 'test', ACTOR_FABRIC_REPLY_MAX_WORDS: bad }).fabric.replyMaxWords, REPLY_MAX_WORDS, `invalid cap "${bad}" falls back to the documented default`);
        const mailState = fabricState({ ticket: ticket(), source: { kind: 'mail', enabled: true, mail_agent: 'helper', scopes: ['inbox:1'] } });
        const sent = [];
        const b = createFabricAdapters({ s: {}, config: { ...loadConfig({ NODE_ENV: 'test', ACTOR_FABRIC_REPLY_MAX_WORDS: '3' }), mail: localMail }, fabric: fakeFabric(mailState), models: {}, mail: { ownsSender: owned, reply: async (args) => { sent.push(args); return { ok: true, data: { sent: true } }; } } });
        await b.handlers(OWNER, AGENT).reply({ ticket_id: 'ticket_1', source: 'chat', source_scope: 'inbox:1', key: 'reply:mail', text: words(10) });
        assert.equal(sent[0].body, 'w0 w1 w2…', 'Mail receives the same capped text');
        await b.handlers(OWNER, AGENT).reply({ ticket_id: 'ticket_1', source: 'chat', source_scope: 'inbox:1', key: 'reply:mail-cjk', text: '話'.repeat(15000) });
        assert.ok(sent[1].body.length <= MAIL_REPLY_MAX_CHARS && sent[1].body.endsWith('…'), 'CJK mail body is cut inside Mail characters');
    });

    await test('reply delivery: the real queue payload reaches Chat with its stable key and a numeric channel id, contract-valid (item 83)', async () => {
        const e = new Engine(initial(), { now: 1000 });
        e.configure({ sources: { chat: { kind: 'chat', self: 'agent', enabled: true, scopes: ['global', 'channel:42'], receive_all: ['channel:42'] } }, policy: { mode: 'auto', rules: [{ id: 'fix', enabled: true, instruction: 'Fix defects' }], sources: { chat: { allowed: ['alice'], bots: [], admission: {} } } } });
        e.receive({ id: 'a', source: 'chat', actor: { source: 'chat', id: 'alice', kind: 'person' }, source_scope: 'channel:42', threads: ['channel:42'], occurred_at: '2026-11-09T12:00:00.000Z', text: 'Fix it', addresses_agent: 'mention' });
        const ev = e.start({ thread: 'channel:42' });
        const k = e.decide({ evaluation: ev.id, decision: 'accept', scope: 'Fix it' }).ticket;
        const work = e.reply({ ticket_id: k.id, conversation: 'channel:42', key: 'report:tsk_9', source: 'chat', text: Array(600).fill('abcdefghij').join(' ') });
        assert.equal(work.payload.key, 'report:tsk_9', 'the queued payload carries its key');
        const { calls, fetchImpl } = fakeHttp();
        const a = createFabricAdapters({ s: {}, config: {}, fabric: fakeFabric(e.s), models: {}, chat: realChat(fetchImpl) });
        // Exactly what service.drain hands the handler: the claimed payload plus the work's idempotency key.
        await a.handlers(OWNER, AGENT).reply(work.payload, { idempotency_key: work.key });
        assert.equal(calls.length, 1);
        assert.equal(calls[0].url, 'http://chat.test/internal/chat/messages');
        contracts.assertValid('chat.send-request@1', calls[0].body);
        assert.equal(calls[0].body.key, `${AGENT}:${work.key}`, 'Chat receives the stable key, scoped per agent');
        assert.equal(calls[0].body.channel_user_id, 42, 'the channel id is the integer Chat requires');
        assert.ok(calls[0].body.message.length <= CHAT_REPLY_MAX_CHARS);
        // A payload queued before keys rode along still delivers: the drain's work key is the fallback.
        const legacy = { ...work.payload }; delete legacy.key;
        await a.handlers(OWNER, AGENT).reply(legacy, { idempotency_key: work.key });
        contracts.assertValid('chat.send-request@1', calls[1].body);
        assert.equal(calls[1].body.key, `${AGENT}:${work.key}`, 'legacy payload falls back to the work key');
        assert.equal(calls[1].body.key, calls[0].body.key, 'a retry reuses the same key (Chat applies it once)');
        // An independent agent replying under the same work key gets its own key space.
        const AGENT2 = 'agt_01JZ0000000000000000000BBB';
        await a.handlers(OWNER, AGENT2).reply(legacy, { idempotency_key: work.key });
        assert.equal(calls[2].body.key, `${AGENT2}:${work.key}`, 'the second agent is scoped separately');
        assert.notEqual(calls[2].body.key, calls[0].body.key, 'independent agents do not collide');
        // Only the canonical channel id form is honoured; spellings Number() would forgive are dropped, for good and
        // with a reason (so the drain drops and logs them): not listened to, or listened to but naming no room.
        const before = calls.length;
        for (const scope of ['channel:042', 'channel:4.2e1', 'channel:+42', 'channel:0', 'channel: 42']) {
            await assert.rejects(a.handlers(OWNER, AGENT).reply({ ...work.payload, source_scope: scope }, { idempotency_key: work.key }),
                err => err.permanent === true && err.reason === 'source_no_longer_listens', scope);
            assert.equal(calls.length, before, `non-canonical scope "${scope}" sends nothing`);
            e.s.sources.chat.scopes.push(scope);
            await assert.rejects(a.handlers(OWNER, AGENT).reply({ ...work.payload, source_scope: scope }, { idempotency_key: work.key }),
                err => err.permanent === true && err.reason === undefined, scope);
            e.s.sources.chat.scopes.pop();
            assert.equal(calls.length, before, `listened non-canonical scope "${scope}" sends nothing`);
        }
        // And Mail, through its real client, validates against its own contract.
        const mailHttp = fakeHttp();
        const mailState = fabricState({ ticket: ticket(), source: { kind: 'mail', enabled: true, mail_agent: 'helper', scopes: ['inbox:1'] } });
        const m = createFabricAdapters({ s: {}, config: { mail: localMail }, fabric: fakeFabric(mailState), models: {}, mail: realMail(mailHttp.fetchImpl) });
        await m.handlers(OWNER, AGENT).reply({ ticket_id: 'ticket_1', source: 'chat', source_scope: 'inbox:1', text: '話'.repeat(15000) }, { idempotency_key: 'reply:ticket_1:report:tsk_9' });
        // The optional wire key accepted by Mail #286 is not in the pinned Contracts schema yet.
        const { idempotency_key: key, ...request } = mailHttp.calls[1].body;
        contracts.assertValid('mail.agent-reply-request@1', request);
        assert.equal(key, `${AGENT}:reply:ticket_1:report:tsk_9`);
        assert.equal(request.to, 'own@example.test');
        assert.ok(mailHttp.calls[1].url.endsWith('/agents/helper/reply'));
        assert.ok(request.body.length <= MAIL_REPLY_MAX_CHARS);
        await m.handlers(OWNER, AGENT).reply({ ticket_id: 'ticket_1', source: 'chat', source_scope: 'inbox:1', text: 'Old direct reply' });
        assert.deepEqual(mailHttp.calls[3].body, { message_id: request.message_id, to: request.to, body: 'Old direct reply' });
    });

    await test('Mail retries carry the stored draft, inbox slug and existing key to the approval gate', async () => {
        const state = fabricState({ ticket: ticket(), source: { kind: 'mail', enabled: true, mail_agent: 'helper', scopes: ['inbox:1'] } });
        state.triggers.trigger_a.actor.id = 'other@example.test';
        const gated = [];
        const a = createFabricAdapters({ s: {}, config: { mail: localMail }, fabric: fakeFabric(state), models: {},
            mail: { reply: async () => assert.fail('unapproved mail') },
            ctx: { agentMail: { fabricReply: async args => { gated.push(args); return { awaiting: true, approvalId: 'fixture' }; } } } });
        const payload = { ticket_id: 'ticket_1', source: 'chat', source_scope: 'inbox:1', text: 'Uncapped value' };
        const delivery = { idempotency_key: 'reply:ticket_1:ack', reply_delivery: { kind: 'mail', text: 'Frozen exact draft' } };
        await a.handlers(OWNER, AGENT).reply(payload, delivery);
        await a.handlers(OWNER, AGENT).reply(payload, delivery);
        assert.deepEqual(gated[0], gated[1]);
        assert.equal(gated[0].key, `${AGENT}:reply:ticket_1:ack`);
        assert.equal(gated[0].text, 'Frozen exact draft');
        assert.equal(gated[0].agentName, 'helper');
        assert.equal(gated[0].peer, 'other@example.test');
        assert.equal(gated[0].messageId, '1');
        assert.equal(gated[0].inboxId, '1');
    });

    await test('permanent replies drop; missing acknowledgement, lookup and rate/server failures retry', async () => {
        const payload = { ticket_id: 'ticket_1', source: 'chat', source_scope: 'global', key: 'reply:2', text: 'Done' };
        const runChat = (out) => createFabricAdapters({ s: {}, config: {}, fabric: fakeFabric(fabricState({ ticket: ticket() })), models: {}, chat: { post: async () => out } })
            .handlers(OWNER, AGENT).reply(payload);
        for (const status of [403, 404]) await assert.rejects(() => runChat({ status, ok: false }), e => e.permanent === true);
        for (const out of [null, ...[200, 408, 429, 503].map(status => ({ status, ok: false }))]) {
            await assert.rejects(() => runChat(out), e => !e.permanent);
        }
        const state = fabricState({ ticket: ticket(), source: { kind: 'mail', enabled: true, mail_agent: 'helper', scopes: ['inbox:1'] } });
        const runMail = (out, check = owned) => createFabricAdapters({ s: {}, config: { mail: localMail }, fabric: fakeFabric(state), models: {},
            mail: { ownsSender: check, reply: async () => out } }).handlers(OWNER, AGENT).reply({ ...payload, source_scope: 'inbox:1' });
        for (const out of [{ status: 404 }, { status: 409, code: 'mail.outbound_closed' }, { status: 503 }, { status: 200, ok: true, data: { sent: false } }]) {
            await assert.rejects(() => runMail(out), e => !e.permanent);
        }
        await assert.rejects(() => runMail({ status: 403 }), e => e.permanent === true);
        await assert.rejects(() => runMail(null, async () => ({ ok: true, data: { owned: false } })), e => e.permanent === true);
    });

    await test('task end: ready becomes an agent.report@1 on the Ticket, ends it and queues one reply', async () => {
        const state = fabricState({ ticket: ticket() }); state.meta.ticket_1.task_id = 'tsk_1';
        state.meta.ticket_1.owned = ['follow_1'];
        state.triggers.follow_1 = { ...state.triggers.trigger_a, id: 'follow_1' };
        const fabric = fakeFabric(state);
        const s = { db: { maybe: async (sql) => sql.includes('actor_fabric_tasks')
            ? { agent_id: AGENT, owner: OWNER, ticket_id: 'ticket_1', trigger_ids: ['follow_1'] }
            : { state } } };
        const a = createFabricAdapters({ s, config: {}, fabric, models: {} });
        await a.onTaskState({ id: 'tsk_1', via: `agent:${AGENT}`, requester: OWNER, state: 'succeeded', assignment_id: 'asg_1', result: { answer: 'The test is fixed.' } });
        const receipt = fabric.commands.find((c) => c.name === 'completeTask');
        assert.deepEqual(receipt.args.trigger_ids, ['follow_1']);
        assert.equal(receipt.args.report.state, 'ready');
        assert.equal(receipt.args.report.summary, 'The test is fixed.');
        assert.deepEqual(state.reads[0].trigger_ids, ['follow_1']);
        assert.equal(state.tickets.ticket_1.state, 'ended');
        const reply = state.work.find(w => w.kind === 'reply');
        assert.match(reply.payload.text, /The test is fixed/); assert.equal(reply.payload.key, 'report:tsk_1');
    });

    await test('task end: initial and recovery runs claim the bound origin trigger as read', async () => {
        const accepted = () => {
            const e = new Engine(initial(), { now: 1000 });
            e.configure({ sources: { chat: { kind: 'chat', self: 'agent', enabled: true, scopes: ['global'] } }, policy: { mode: 'auto', rules: [{ id: 'fix', enabled: true, instruction: 'Fix defects' }], sources: { chat: { allowed: ['alice'], bots: [], admission: {} } } } });
            const t = { id: 'a', source: 'chat', actor: { source: 'chat', id: 'alice', kind: 'person' }, source_scope: 'global', threads: ['global'], occurred_at: '2026-11-09T12:00:00.000Z', text: 'Fix it', addresses_agent: 'mention' };
            e.receive(t); const ev = e.start({ thread: 'global' });
            const k = e.decide({ evaluation: ev.id, decision: 'accept', scope: 'Fix it' }).ticket;
            const launch = e.claim({ kinds: ['launch'] });
            e.settle({ id: launch.id, claim: launch.claim, ok: true });
            return { e, k };
        };
        const endWith = async (state, ticketId, taskId, rowState) => {
            const fabric = fakeFabric(state);
            const s = { db: { maybe: async (sql) => sql.includes('actor_fabric_tasks')
                ? { agent_id: AGENT, owner: OWNER, ticket_id: ticketId, trigger_ids: ['a'] }
                : { state } } };
            const a = createFabricAdapters({ s, config: {}, fabric, models: {} });
            await a.onTaskState({ id: taskId, via: `agent:${AGENT}`, requester: OWNER, state: rowState, assignment_id: 'asg_1', result: { answer: 'Done' }, error_detail: 'boom', cost_usd: 0 });
            return state.reads.flatMap(r => r.trigger_ids);
        };
        const firstRun = accepted();
        assert.deepEqual(firstRun.e.s.meta[firstRun.k.id].owned, ['a'], 'accepting the ticket owns its originating trigger');
        assert.deepEqual(await endWith(firstRun.e.s, firstRun.k.id, 'tsk_1', 'succeeded'), ['a'], 'initial run reads the origin');
        const recovery = accepted();
        assert.deepEqual(await endWith(recovery.e.s, recovery.k.id, 'tsk_1', 'failed'), [], 'a failed run claims no read');
        recovery.e.receive({ ...recovery.e.s.triggers.a, id: 'next', text: 'One more detail' });
        const ended = recovery.e.claim({ kinds: ['end'] });
        recovery.e.settle({ id: ended.id, claim: ended.claim, ok: true });
        const launch = recovery.e.claim({ kinds: ['launch'] });
        recovery.e.bind({ ticket_id: recovery.k.id, task_id: 'tsk_2', work_id: launch.id });
        recovery.e.settle({ id: launch.id, claim: launch.claim, ok: true });
        assert.deepEqual(await endWith(recovery.e.s, recovery.k.id, 'tsk_2', 'succeeded'), ['a'], 'recovery reads the bound origin');
        const legacy = accepted();
        legacy.e.s.meta[legacy.k.id].owned = [];
        assert.deepEqual(await endWith(legacy.e.s, legacy.k.id, 'tsk_1', 'succeeded'), ['a'], 'a pre-upgrade ticket claims its origin by acceptance');
    });

    await test('reportFor: failed and dropped are the executor\'s remaining report states', () => {
        assert.equal(reportFor({ id: 'tsk', state: 'failed', error_detail: 'the provider refused' }, { id: 'ticket' }).state, 'failed');
        assert.equal(reportFor({ id: 'tsk', state: 'cancelled' }, { id: 'ticket' }).state, 'dropped');
        assert.deepEqual(Object.keys(reportFor({ id: 'tsk', state: 'succeeded', result: 'ok' }, { id: 'ticket' })),
            ['ticket_id', 'assignment_id', 'state', 'summary', 'pr', 'tests_run', 'risks']);
    });

    await test('engine: bind keeps the last task; report sets the stage and a terminal report ends the Ticket', () => {
        const e = new Engine(initial(), { now: 1000 });
        e.configure({ sources: { chat: { kind: 'chat', self: 'agent', enabled: true, scopes: ['global'], receive_all: ['global'] } }, policy: { mode: 'auto', rules: [{ id: 'fix', enabled: true, instruction: 'Fix defects' }], sources: { chat: { allowed: ['alice'], bots: [], admission: {} } } } });
        const t = { id: 'a', source: 'chat', actor: { source: 'chat', id: 'alice', kind: 'person' }, source_scope: 'global', threads: ['global'], occurred_at: '2026-11-09T12:00:00.000Z', text: 'Fix it', addresses_agent: 'mention' };
        e.receive(t); const ev = e.start({ thread: 'global' }); const k = e.decide({ evaluation: ev.id, decision: 'accept', scope: 'Fix it' }).ticket;
        e.bind({ ticket_id: k.id, task_id: 'tsk_1' }); e.bind({ ticket_id: k.id, task_id: 'tsk_2' });
        assert.deepEqual(e.s.meta[k.id].tasks, ['tsk_1', 'tsk_2']); assert.equal(e.s.meta[k.id].task_id, 'tsk_2');
        const report = { ticket_id: k.id, assignment_id: 'asg_1', state: 'progress', summary: 'Working', pr: null, tests_run: [], risks: [] };
        e.report({ ticket_id: k.id, report }); assert.equal(k.stage, 'working');
        e.report({ ticket_id: k.id, report: { ...report, state: 'ready', summary: 'Done' }, end: true });
        assert.equal(k.state, 'ended'); assert.equal(k.stage, 'person/review'); assert.equal(e.s.meta[k.id].reports.length, 2);
        assert.throws(() => e.report({ ticket_id: k.id, report }), /ended/);
    });

    console.log(`${count} fabric adapter tests passed`);
})().catch((err) => { console.error(err); process.exit(1); });
