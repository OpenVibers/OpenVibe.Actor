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
    const t = await boot({ env: { ACTOR_WORK_FABRIC: '1' }, now: () => clock });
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
    } finally { await t.close(); }
    done();
})();
