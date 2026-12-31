'use strict';
// A reply the fabric drain gives up on (delivery_failed), one a destination refused for good
// (destination_cannot_receive) and one whose Source stopped listening (source_no_longer_listens) each leave one
// warning in the log with the agent, the work id and the last error, so an operator can see the lost reply.
// The owner is never in that line.
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');
const contacts = require('../server/agents/contacts');
const { MAX_DELIVERY_ATTEMPTS } = require('../server/fabric/engine');

const A = 'usr_01JZ0000000000000000000AAA';
(async () => {
    let clock = Date.parse('2026-12-24T12:00:00Z');
    // The real reply handler sends through this stand-in Chat; every send it is asked for is kept.
    const posted = [];
    const chat = { enabled: true, deliverEnabled: true, deliver: async () => ({ ok: true }), post: async (body) => { posted.push(body); return { ok: true, status: 200 }; } };
    const t = await boot({ env: { ACTOR_WORK_FABRIC: '1' }, now: () => clock, chatClient: chat });
    try {
        const s = t.ctx.s, f = t.ctx.fabric, owner = `user:${A}`;
        const alice = t.network.addUser('alice'); alice.subject = A;
        await contacts.ensureVibe(s, t.config, owner);
        const agent = (await contacts.list(s, t.config, owner))[0].id;
        await f.command(owner, agent, 'configure', { sources: { chat: { kind: 'chat', enabled: true, self: 'bot', scopes: ['global'], mentions: ['actor'] } },
            policy: { sources: { chat: { allowed: [A], bots: [], admission: {} } } } });
        await f.onEvent({ event_id: 'ev1', event_type: 'chat.message.created', payload: { message_id: 1, user_subject: A, text: '@actor fix a test', room: { type: 'global' } } });
        const thread = Object.keys((await f.snapshot(owner, agent)).state.threads)[0];
        const evaluation = await f.command(owner, agent, 'start', { thread });
        await f.command(owner, agent, 'decide', { evaluation: evaluation.id, decision: 'accept', scope: 'Fix test' });
        const ticket = Object.keys((await f.snapshot(owner, agent)).state.tickets)[0];
        const worker = f.worker(owner, agent, ticket);
        const warnings = () => t.logs().split('\n').filter(l => l.includes('fabric reply dropped'));
        const row = async (key) => (await f.snapshot(owner, agent)).state.work.find(w => w.key.endsWith(`:${key}`));

        await check('a reply dropped after its last failed send is logged once, with agent, work id and the last error', async () => {
            await worker.command('reply', { conversation: 'global', source: 'chat', key: 'down', text: 'hello' });
            const down = async () => { throw new Error('Chat\nis down (503)'); };
            for (let i = 1; i < MAX_DELIVERY_ATTEMPTS; i++) {
                assert.equal(await f.drain(owner, agent, { reply: down }), true);
                const w = await row('down');
                assert.equal(w.state, 'pending', `try ${i} keeps the reply`);
                clock = w.due;
            }
            assert.equal(warnings().length, 0, 'nothing is logged while the reply is still on its retries');
            assert.equal(await f.drain(owner, agent, { reply: down }), true);
            const w = await row('down');
            assert.equal(w.state, 'dropped'); assert.equal(w.reason, 'delivery_failed');
            const lines = warnings();
            assert.equal(lines.length, 1, 'one warning for one lost reply');
            assert.ok(lines[0].includes(`agent ${agent}`), lines[0]);
            assert.ok(lines[0].includes(`work ${w.id},`), lines[0]);
            assert.ok(lines[0].includes(`after ${MAX_DELIVERY_ATTEMPTS} tries`), lines[0]);
            assert.ok(lines[0].endsWith('last error: Chat is down (503)'), lines[0]);
            assert.ok(!lines[0].includes(A), 'the owner is not in the log line');
            // A late settle of the same claim, or another drain, does not log the drop again.
            await f.command(owner, agent, 'settle', { id: w.id, claim: w.claim, ok: false });
            assert.equal(await f.drain(owner, agent, { reply: down }), false);
            assert.equal(warnings().length, 1);
        });

        await check('a reply dropped when its last expired lease is reclaimed is logged, and an API body cannot set the error', async () => {
            const before = warnings().length;
            await worker.command('reply', { conversation: 'global', source: 'chat', key: 'crash', text: 'again' });
            for (let i = 1; i < MAX_DELIVERY_ATTEMPTS; i++) {
                const w = await f.command(owner, agent, 'claim', { kinds: ['reply'] });
                assert.ok(w, `claim ${i}`);
                // The command API's settle takes only what JSON can carry; an "error" field never reaches the log.
                await f.command(owner, agent, 'settle', { id: w.id, claim: w.claim, ok: false, error: 'injected words' });
                clock = (await row('crash')).due;
            }
            assert.ok(await f.command(owner, agent, 'claim', { kinds: ['reply'] }), 'the eighth send is in flight');
            clock += 30001; // the worker stopped before it settled
            assert.equal(await f.command(owner, agent, 'claim', { kinds: ['reply'] }), null, 'no ninth send');
            const w = await row('crash');
            assert.equal(w.state, 'dropped'); assert.equal(w.reason, 'delivery_failed');
            const lines = warnings().slice(before);
            assert.equal(lines.length, 1, lines.join('\n'));
            assert.ok(lines[0].includes(`work ${w.id},`) && lines[0].includes(`agent ${agent}`), lines[0]);
            assert.ok(lines[0].includes('lease expired'), lines[0]);
            assert.ok(!t.logs().includes('injected words'), 'a request body cannot write into the log');
        });

        await check('a failure with no string form still settles the try (reading its text never stops the settle)', async () => {
            await worker.command('reply', { conversation: 'global', source: 'chat', key: 'bare', text: 'bare' });
            assert.equal(await f.drain(owner, agent, { reply: async () => { throw Object.create(null); } }), true);
            const w = await row('bare');
            assert.equal(w.state, 'pending', 'the failed try is settled, not left running until its lease expires');
            assert.equal(w.attempts, 1);
            for (let i = 2; i <= MAX_DELIVERY_ATTEMPTS; i++) {
                clock = (await row('bare')).due;
                assert.equal(await f.drain(owner, agent, { reply: async () => { throw Object.create(null); } }), true);
            }
            assert.equal((await row('bare')).state, 'dropped');
            const lines = warnings().filter(l => l.includes(`work ${w.id},`));
            assert.equal(lines.length, 1, lines.join('\n'));
            assert.ok(lines[0].endsWith('last error: delivery_failed'), lines[0]);
        });

        await check('a reply stored already past the cap by an older release is logged when it is dropped', async () => {
            const before = warnings().length;
            await worker.command('reply', { conversation: 'global', source: 'chat', key: 'old', text: 'old one' });
            const stored = await s.db.one('SELECT state FROM actor_work_fabric WHERE agent_id = $1 AND owner = $2', [agent, owner]);
            const state = typeof stored.state === 'string' ? JSON.parse(stored.state) : stored.state;
            const w = state.work.find(x => x.key.endsWith(':old'));
            w.attempts = MAX_DELIVERY_ATTEMPTS; w.last_error = 'delivery_failed';
            await s.db.query('UPDATE actor_work_fabric SET state = $3::jsonb WHERE agent_id = $1 AND owner = $2', [agent, owner, JSON.stringify(state)]);
            assert.equal(await f.drain(owner, agent, { reply: async () => assert.fail('an exhausted reply is never sent') }), false);
            const lines = warnings().slice(before);
            assert.equal(lines.length, 1, lines.join('\n'));
            assert.ok(lines[0].includes(`work ${w.id},`) && lines[0].endsWith('last error: delivery_failed'), lines[0]);
        });

        await check('a reply a destination refuses for good is logged once, with the reason and the refusal', async () => {
            const before = warnings().length;
            await worker.command('reply', { conversation: 'global', source: 'chat', key: 'refused', text: 'no' });
            const refuse = async () => { throw Object.assign(new Error('chat.room_closed\n(403)'), { permanent: true }); };
            assert.equal(await f.drain(owner, agent, { reply: refuse }), true);
            const w = await row('refused');
            assert.equal(w.state, 'dropped'); assert.equal(w.reason, 'destination_cannot_receive');
            assert.equal(w.attempts || 0, 0, 'the stored count is unchanged');
            const lines = warnings().slice(before);
            assert.equal(lines.length, 1, lines.join('\n'));
            assert.ok(lines[0].includes('fabric reply dropped (destination_cannot_receive): '), lines[0]);
            assert.ok(lines[0].includes(`agent ${agent}`) && lines[0].includes(`work ${w.id},`), lines[0]);
            assert.ok(lines[0].includes('after 1 try,'), lines[0]);
            assert.ok(lines[0].endsWith('last error: chat.room_closed (403)'), lines[0]);
            assert.ok(!lines[0].includes(A), 'the owner is not in the log line');
            // A late settle of the same claim (a retry of the refusal, or a late success) does not log it again.
            await f.command(owner, agent, 'settle', { id: w.id, claim: w.claim, ok: false, permanent_reason: 'destination_cannot_receive' });
            await f.command(owner, agent, 'settle', { id: w.id, claim: w.claim, ok: true });
            assert.equal((await row('refused')).state, 'dropped');
            assert.equal(warnings().length, before + 1);
        });

        await check('a permanent drop through the command API is logged with its reason, never with words from the body', async () => {
            const before = warnings().length;
            await worker.command('reply', { conversation: 'global', source: 'chat', key: 'api', text: 'api' });
            const w = await f.command(owner, agent, 'claim', { kinds: ['reply'] });
            await f.command(owner, agent, 'settle', { id: w.id, claim: w.claim, ok: false, permanent_reason: 'source_no_longer_listens', error: 'planted words' });
            const lines = warnings().slice(before);
            assert.equal(lines.length, 1, lines.join('\n'));
            assert.ok(lines[0].includes('(source_no_longer_listens)') && lines[0].includes(`work ${w.id},`), lines[0]);
            assert.ok(lines[0].endsWith('last error: source_no_longer_listens'), lines[0]);
            assert.ok(!t.logs().includes('planted words'), 'a request body cannot write into the log');
        });

        await check('a reply whose Source stopped listening is logged once when the drain drops it, even with two drains at once', async () => {
            const before = warnings().length;
            await worker.command('reply', { conversation: 'global', source: 'chat', key: 'gone', text: 'gone' });
            // The owner narrows the Source while the reply waits.
            await f.command(owner, agent, 'configure', { sources: { chat: { kind: 'chat', enabled: true, self: 'bot', scopes: ['elsewhere'], mentions: ['actor'] } } });
            const never = async () => assert.fail('a reply to a conversation the Source left is never sent');
            const both = await Promise.all([f.drain(owner, agent, { reply: never }), f.drain(owner, agent, { reply: never })]);
            assert.deepEqual(both, [false, false]);
            const w = await row('gone');
            assert.equal(w.state, 'dropped'); assert.equal(w.reason, 'source_no_longer_listens');
            const lines = warnings().slice(before);
            assert.equal(lines.length, 1, lines.join('\n'));
            assert.ok(lines[0].includes('fabric reply dropped (source_no_longer_listens): '), lines[0]);
            assert.ok(lines[0].includes(`agent ${agent}`) && lines[0].includes(`work ${w.id},`), lines[0]);
            assert.ok(lines[0].includes('after 0 tries,'), lines[0]);
            assert.ok(lines[0].endsWith('last error: the source no longer listens in this conversation'), lines[0]);
            assert.ok(!lines[0].includes(A), 'the owner is not in the log line');
            assert.equal(await f.drain(owner, agent, { reply: never }), false);
            assert.equal(warnings().length, before + 1, 'a later drain does not log it again');
        });

        // The real reply handler reads the Source again after the claim committed. The owner can change it in between.
        const listening = { chat: { kind: 'chat', enabled: true, self: 'bot', scopes: ['global'], mentions: ['actor'] } };
        const handler = t.ctx.fabricAdapters.handlers(owner, agent);
        const meanwhile = (change) => ({ reply: async (...args) => { await change(); return handler.reply(...args); } });
        // As the production pump does: the claim stores the exact text and kind before the first send.
        const prepared = (kind, text) => text;
        const drain = (handlers) => f.drain(owner, agent, handlers, prepared);
        // Each check below starts on an empty reply queue: one left waiting would hold the next in its conversation.
        const clear = async () => {
            for (let w; (w = await f.command(owner, agent, 'claim', { kinds: ['reply'] })); ) {
                await f.command(owner, agent, 'settle', { id: w.id, claim: w.claim, ok: false, permanent_reason: 'destination_cannot_receive' });
            }
        };
        const configure = (sources) => () => f.command(owner, agent, 'configure', { sources });
        // A stored Source of another kind under the same id (as fabric-reply-keys.test.js stores one).
        const replace = async () => {
            const stored = await s.db.one('SELECT state FROM actor_work_fabric WHERE agent_id = $1 AND owner = $2', [agent, owner]);
            const state = typeof stored.state === 'string' ? JSON.parse(stored.state) : stored.state;
            state.sources.chat = { kind: 'mail', enabled: true, mail_agent: 'helper', scopes: ['global'] };
            await s.db.query('UPDATE actor_work_fabric SET state = $3::jsonb WHERE agent_id = $1 AND owner = $2', [agent, owner, JSON.stringify(state)]);
        };
        for (const [name, change] of [
            ['narrowed to another conversation', configure({ chat: { ...listening.chat, scopes: ['elsewhere'] } })],
            ['removed', configure({})],
            ['replaced by a Source of another kind', replace],
        ]) {
            await check(`a Source ${name} after the claim, before the send: nothing is sent, the reply is dropped and logged once`, async () => {
                await f.command(owner, agent, 'configure', { sources: listening });
                await clear();
                const before = warnings().length, sent = posted.length;
                const key = 'late-' + name.split(' ')[0];
                await worker.command('reply', { conversation: 'global', source: 'chat', key, text: 'late' });
                assert.equal(await drain(meanwhile(change)), true);
                assert.equal(posted.length, sent, 'nothing is posted to a conversation the Source no longer listens in');
                const w = await row(key);
                assert.equal(w.state, 'dropped', 'the reply is not marked delivered');
                assert.equal(w.reason, 'source_no_longer_listens');
                const lines = warnings().slice(before);
                assert.equal(lines.length, 1, lines.join('\n'));
                assert.ok(lines[0].includes('fabric reply dropped (source_no_longer_listens): ') && lines[0].includes(`work ${w.id},`), lines[0]);
                assert.ok(lines[0].includes('after 1 try,'), lines[0]);
                assert.ok(!lines[0].includes(A), 'the owner is not in the log line');
                await f.command(owner, agent, 'configure', { sources: listening });
                assert.equal(await drain({ reply: handler.reply }), false, 'a dropped reply is not sent later');
                assert.equal(warnings().length, before + 1);
            });
        }

        await check('a Source turned off after the claim, before the send: nothing is sent, the reply waits without a try and goes out once it is on again', async () => {
            await f.command(owner, agent, 'configure', { sources: listening });
            await clear();
            const before = warnings().length, sent = posted.length, logs = t.logs().length;
            await worker.command('reply', { conversation: 'global', source: 'chat', key: 'off', text: 'off' });
            assert.equal(await drain(meanwhile(configure({ chat: { ...listening.chat, enabled: false } }))), true);
            assert.equal(posted.length, sent, 'nothing is posted while the Source is off');
            let w = await row('off');
            assert.equal(w.state, 'pending', 'the reply is neither marked delivered nor dropped');
            assert.equal(w.attempts || 0, 0, 'a send that did not happen is not a try');
            assert.equal(w.last_error, undefined);
            assert.ok(!t.logs().slice(logs).includes('fabric work failed'), t.logs().slice(logs));
            assert.equal(await drain({ reply: handler.reply }), false, 'the claim holds it while the Source is off');
            assert.equal(posted.length, sent);
            // Only the drain can hold a claim: the command API's settle counts the try as before.
            await f.command(owner, agent, 'configure', { sources: listening });
            const api = await f.command(owner, agent, 'claim', { kinds: ['reply'] });
            await f.command(owner, agent, 'settle', { id: api.id, claim: api.claim, ok: false, held: true });
            w = await row('off');
            assert.equal(w.attempts, 1, 'a held flag in a request body is ignored');
            clock = w.due;
            assert.equal(await drain({ reply: handler.reply }), true);
            assert.equal(posted.length, sent + 1, 'the reply goes out once the Source is on again');
            assert.equal((await row('off')).state, 'done');
            assert.equal(warnings().length, before);
        });

        // fabric-lost-reply-log::off-during-snapshot — the handler's own snapshot reads the row, then prunes expired
        // reads. A change the owner commits while that cleanup runs (nothing to prune) must still be what the handler sees.
        const duringSnapshot = (change) => ({ reply: async (...args) => {
            const original = f.expireReads;
            f.expireReads = async function (...a) { f.expireReads = original; await change(); return original.apply(this, a); };
            try { return await handler.reply(...args); } finally { f.expireReads = original; }
        } });
        await check('a Source turned off while the handler reads it (off-during-snapshot): nothing is sent, the reply waits without a try', async () => {
            await f.command(owner, agent, 'configure', { sources: listening });
            await clear();
            const before = warnings().length, sent = posted.length;
            await worker.command('reply', { conversation: 'global', source: 'chat', key: 'snapoff', text: 'snapoff' });
            assert.equal(await drain(duringSnapshot(configure({ chat: { ...listening.chat, enabled: false } }))), true);
            assert.equal(posted.length, sent, 'nothing is posted from the copy read before the Source was turned off');
            const w = await row('snapoff');
            assert.equal(w.state, 'pending', 'the reply is not marked delivered');
            assert.equal(w.attempts || 0, 0, 'a send that did not happen is not a try');
            // Turned on again: the next drain sends it once.
            await f.command(owner, agent, 'configure', { sources: listening });
            assert.equal(await drain({ reply: handler.reply }), true);
            assert.equal(posted.length, sent + 1);
            assert.equal((await row('snapoff')).state, 'done');
            assert.equal(warnings().length, before);
        });
        await check('off-during-snapshot: an unchanged Source sends once; one turned on again during the read sends once', async () => {
            await f.command(owner, agent, 'configure', { sources: listening });
            await clear();
            const before = warnings().length, sent = posted.length;
            await worker.command('reply', { conversation: 'global', source: 'chat', key: 'snapsame', text: 'same' });
            assert.equal(await drain(duringSnapshot(async () => {})), true);
            assert.equal(posted.length, sent + 1);
            assert.equal((await row('snapsame')).state, 'done');
            // Off when the reply is claimed? It is held; so claim while on, then off and on again around the read.
            await worker.command('reply', { conversation: 'global', source: 'chat', key: 'snapback', text: 'back' });
            const off = configure({ chat: { ...listening.chat, enabled: false } }), on = configure(listening);
            assert.equal(await drain(duringSnapshot(async () => { await off(); await on(); })), true);
            assert.equal(posted.length, sent + 2);
            assert.equal((await row('snapback')).state, 'done');
            assert.equal(warnings().length, before);
        });
        await check('off-during-snapshot: a Source removed while the handler reads it drops the reply with one warning', async () => {
            await f.command(owner, agent, 'configure', { sources: listening });
            await clear();
            const before = warnings().length, sent = posted.length;
            await worker.command('reply', { conversation: 'global', source: 'chat', key: 'snapgone', text: 'gone' });
            assert.equal(await drain(duringSnapshot(configure({}))), true);
            assert.equal(posted.length, sent);
            const w = await row('snapgone');
            assert.equal(w.state, 'dropped'); assert.equal(w.reason, 'source_no_longer_listens');
            const lines = warnings().slice(before);
            assert.equal(lines.length, 1, lines.join('\n'));
            assert.ok(lines[0].includes('(source_no_longer_listens)') && lines[0].includes(`work ${w.id},`), lines[0]);
            await f.command(owner, agent, 'configure', { sources: listening });
        });

        await check('a reply to a scope that names no Chat room is dropped as destination_cannot_receive and logged, not marked delivered', async () => {
            await f.command(owner, agent, 'configure', { sources: { chat: { ...listening.chat, scopes: ['global', 'channel:007'] } } });
            await clear();
            const before = warnings().length, sent = posted.length;
            await worker.command('reply', { conversation: 'channel:007', source: 'chat', key: 'noroom', text: 'nowhere' });
            assert.equal(await drain({ reply: handler.reply }), true);
            assert.equal(posted.length, sent);
            const w = await row('noroom');
            assert.equal(w.state, 'dropped'); assert.equal(w.reason, 'destination_cannot_receive');
            const lines = warnings().slice(before);
            assert.equal(lines.length, 1, lines.join('\n'));
            assert.ok(lines[0].includes('(destination_cannot_receive)') && lines[0].includes(`work ${w.id},`), lines[0]);
            await f.command(owner, agent, 'configure', { sources: listening });
        });

        await check('a Source still listening: the real handler sends and the reply is done, with no warning', async () => {
            await f.command(owner, agent, 'configure', { sources: listening });
            await clear();
            const before = warnings().length, sent = posted.length;
            await worker.command('reply', { conversation: 'global', source: 'chat', key: 'fine', text: 'fine' });
            assert.equal(await drain({ reply: handler.reply }), true);
            assert.equal(posted.length, sent + 1);
            assert.equal((await row('fine')).state, 'done');
            assert.equal(warnings().length, before);
        });

        await check('a send whose lease expired counts as a try when the narrowed Source then drops the reply', async () => {
            await f.command(owner, agent, 'configure', { sources: listening });
            await clear();
            const before = warnings().length;
            await worker.command('reply', { conversation: 'global', source: 'chat', key: 'inflight', text: 'inflight' });
            assert.ok(await f.command(owner, agent, 'claim', { kinds: ['reply'] }), 'the send is in flight');
            clock += 30001; // the worker stopped before it settled
            await f.command(owner, agent, 'configure', { sources: { chat: { ...listening.chat, scopes: ['elsewhere'] } } });
            assert.equal(await drain({ reply: async () => assert.fail('never sent again') }), false);
            const w = await row('inflight');
            assert.equal(w.state, 'dropped'); assert.equal(w.reason, 'source_no_longer_listens');
            const lines = warnings().slice(before);
            assert.equal(lines.length, 1, lines.join('\n'));
            assert.ok(lines[0].includes('after 1 try,'), lines[0]);
            await f.command(owner, agent, 'configure', { sources: listening });
        });
    } finally { await t.close(); }
    done();
})();
