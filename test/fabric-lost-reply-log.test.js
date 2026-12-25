'use strict';
// A reply the fabric drain gives up on (delivery_failed) leaves one warning in the log with the agent, the work id
// and the last error, so an operator can see the lost reply. The owner is never in that line.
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
    } finally { await t.close(); }
    done();
})();
