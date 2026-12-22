'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash } = require('node:crypto');
const { Engine, initial } = require('../server/fabric/engine');
const { createFabricAdapters } = require('../server/fabric/adapters');

const OWNER = 'user:usr_01JZ0000000000000000000AAA';
const AGENT = 'agt_01JZ0000000000000000000BBB';
const NOW = Date.now();
const trigger = (id, text = 'Organize the sample labels') => ({
    id, source: 'chat', actor: { source: 'chat', id: 'alice', kind: 'person' },
    source_scope: 'room', threads: ['room'], occurred_at: new Date(NOW).toISOString(), text, addresses_agent: 'mention',
});
const bindKey = (w) => 'fabric:' + createHash('sha256').update(AGENT + '\0' + w.key).digest('hex');
function fixture() {
    let engine = new Engine(initial(), { now: NOW });
    engine.configure({
        sources: { chat: { kind: 'chat', self: 'agent', enabled: true, scopes: ['room'], receive_all: ['room'] } },
        policy: { mode: 'auto', rules: [{ id: 'labels', enabled: true, instruction: 'Organize sample labels', mode: 'auto' }],
            sources: { chat: { allowed: ['alice'], bots: [], admission: { room: { unlisted_addressed: 'inferred' } } } },
            budget: { usd: 1, tokens: 1000, wall_minutes: 10 } },
    });
    engine.receive(trigger('origin'));
    const ev = engine.start({ thread: 'room' });
    const ticket = engine.decide({ evaluation: ev.id, decision: 'accept', scope: 'Organize the sample labels' }).ticket.id;
    const tasks = new Map();
    const links = new Map();
    const checkActor = (owner, agent) => assert.deepEqual([owner, agent], [OWNER, AGENT]);
    const fabric = {
        enabled: true,
        command: async (o, a, name, args) => { checkActor(o, a); return engine[name](args); },
        completeTask: async (o, a, args) => { checkActor(o, a); return engine.taskCompleted(args); },
    };
    const s = { db: { maybe: async (sql, args) => {
        if (sql.includes('FROM actor_fabric_tasks')) return links.get(args[0]) || null;
        if (sql.includes('FROM actor_work_fabric')) { assert.deepEqual(args, [AGENT, OWNER]); return { state: structuredClone(engine.s) }; }
        throw Error('unexpected store read');
    } } };
    const adapter = createFabricAdapters({ s, config: {}, fabric, models: {}, log: { warn() {} },
        runAgent: async () => { throw Error('no task dispatch is part of this test'); } });
    const settle = (w) => engine.settle({ id: w.id, claim: w.claim, ok: true });
    function bind(id, w, { linked = true, ids, key = true, bound = true, settleWork = true } = {}) {
        const source = w.kind === 'launch' ? w.payload.ticket.trigger_id : w.payload.trigger.id;
        if (linked) links.set(id, { agent_id: AGENT, owner: OWNER, ticket_id: ticket, trigger_ids: ids ?? [source] });
        if (bound) engine.bind({ ticket_id: ticket, task_id: id });
        tasks.set(id, key ? bindKey(w) : null);
        if (settleWork) settle(w);
    }
    const complete = (id, state = 'succeeded') => adapter.onTaskState({
        id, via: 'agent:' + AGENT, requester: OWNER, idem_key: tasks.get(id), state,
        assignment_id: 'asg_' + id, result: { answer: 'Fixture complete' }, error_detail: 'Synthetic interruption', cost_usd: 0.02,
    });
    return {
        ticket, bind, complete, settle,
        get engine() { return engine; },
        restart() { engine = new Engine(structuredClone(engine.s), { now: NOW }); },
        meta: () => engine.s.meta[ticket],
        state: () => engine.s.tickets[ticket].state,
        reads: () => engine.s.reads.flatMap(r => r.trigger_ids).sort(),
        replies: () => engine.s.work.filter(w => w.kind === 'reply').length,
        claim: (...kinds) => engine.claim({ kinds }),
    };
}

for (const prior of ['succeeded', 'failed', 'cancelled']) for (const first of ['recovery', 'followup']) {
    for (const [recovery, followup] of [['succeeded', 'succeeded'], ['failed', 'succeeded'], ['succeeded', 'cancelled'], ['cancelled', 'failed']]) {
        test('Fabric preserves both completion receipts: ' + [prior, first, recovery, followup].join(' / '), async () => {
            const f = fixture();
            f.bind('tsk_initial', f.claim('launch'));
            await f.complete('tsk_initial', prior);
            assert.equal(f.state(), 'ended');
            assert.deepEqual(f.reads(), prior === 'succeeded' ? ['origin'] : []);
            assert.deepEqual(f.engine.receive(trigger('follow', 'Include the last sample label')).owners, [f.ticket]);
            f.settle(f.claim('end'));
            f.bind('tsk_recovery', f.claim('launch'));
            f.bind('tsk_followup', f.claim('input'));
            await f.complete('tsk_initial', prior);
            assert.equal(f.state(), 'open', 'a duplicate from the previous round cannot close the new one');
            const states = { recovery, followup };
            const second = first === 'recovery' ? 'followup' : 'recovery';
            await f.complete('tsk_' + first, states[first]);
            assert.equal(f.state(), 'open', 'the other assigned task is still in flight');
            f.restart();
            await f.complete('tsk_' + second, states[second]);
            await Promise.all([f.complete('tsk_' + first, states[first]), f.complete('tsk_' + second, states[second])]);
            assert.equal(f.state(), 'ended');
            assert.deepEqual(f.reads(), [...(followup === 'succeeded' ? ['follow'] : []),
                ...(prior === 'succeeded' || recovery === 'succeeded' ? ['origin'] : [])]);
            assert.equal(f.meta().reports.length, 3);
            assert.equal(f.meta().spent_usd, 0.06);
            assert.equal(f.replies(), 2, 'one final reply per round, not per callback');
        });
    }
}

test('verified legacy and early assignments count the actual input, not every accepted trigger', async () => {
    for (const opts of [{}, { ids: [] }, { ids: [], key: false }, { linked: false, key: false }, { bound: false }]) {
        const f = fixture();
        f.bind('tsk_init', f.claim('launch'), opts);
        f.meta().owned = [];   // acceptance proves the origin even for older saved snapshots
        await f.complete('tsk_init');
        assert.deepEqual(f.reads(), ['origin']);
        assert.equal(f.meta().spent_usd, 0.02);
        assert.equal(f.state(), 'ended');
    }
    const f = fixture();
    f.bind('tsk_init', f.claim('launch'));
    f.engine.receive(trigger('follow'));
    f.bind('tsk_follow', f.claim('input'), { ids: [] });
    await f.complete('tsk_follow');
    assert.deepEqual(f.reads(), ['follow'], 'the saved key proves the follow-up, not the origin');
    await f.complete('tsk_init');
    assert.deepEqual(f.reads(), ['follow', 'origin']);
    const ambiguous = fixture();
    ambiguous.bind('tsk_init', ambiguous.claim('launch'), { ids: [], key: false });
    ambiguous.engine.receive(trigger('follow'));
    ambiguous.bind('tsk_follow', ambiguous.claim('input'), { ids: [], key: false });
    await ambiguous.complete('tsk_follow');
    assert.deepEqual(ambiguous.reads(), [], 'without a key the two work items do not establish which was sent');
    assert.equal(ambiguous.meta().spent_usd, 0.02, 'the task still has a real spend receipt');
});

test('a handed-back or unrelated input is not consumed by a task receipt', async () => {
    const f = fixture();
    f.bind('tsk_init', f.claim('launch'), { ids: ['origin', 'unrelated'] });
    assert.ok(f.engine.handBack({ ticket_id: f.ticket, trigger_id: 'origin', reason: 'A person took this back' }));
    await f.complete('tsk_init');
    assert.deepEqual(f.reads(), []);
    assert.equal(f.meta().spent_usd, 0.02);
    assert.throws(() => f.engine.read({ ticket_id: f.ticket, trigger_ids: ['origin'] }), /did not own/);
});

test('a completion before a sibling is bound does not drop an admitted follow-up', async () => {
    const f = fixture();
    const launch = f.claim('launch');
    f.bind('tsk_launch', launch, { bound: false, settleWork: false });
    f.engine.receive(trigger('follow'));
    await f.complete('tsk_launch');
    assert.equal(f.state(), 'open', 'the follow-up is still queued');
    f.engine.bind({ ticket_id: f.ticket, task_id: 'tsk_launch' });
    f.settle(launch);
    f.bind('tsk_follow', f.claim('input'));
    await f.complete('tsk_follow');
    assert.equal(f.state(), 'ended');
    assert.deepEqual(f.reads(), ['follow', 'origin']);
    assert.equal(f.meta().spent_usd, 0.04);
});

test('late initial work records only its receipt and cannot close a newer round', async () => {
    const f = fixture();
    f.bind('tsk_initial', f.claim('launch'));
    f.engine.end({ ticket_id: f.ticket, reason: 'The owner will continue later' });
    f.engine.receive(trigger('follow'));
    f.settle(f.claim('end'));
    f.bind('tsk_recovery', f.claim('launch'));
    f.bind('tsk_followup', f.claim('input'));
    await f.complete('tsk_initial');
    assert.equal(f.state(), 'open');
    assert.deepEqual(f.reads(), ['origin']);
    assert.equal(f.meta().spent_usd, 0.02);
    assert.equal(f.replies(), 0, 'a stale callback is not another terminal notification');
    await f.complete('tsk_followup');
    await f.complete('tsk_recovery');
    assert.equal(f.state(), 'ended');
    assert.deepEqual(f.reads(), ['follow', 'origin']);
    assert.equal(f.meta().spent_usd, 0.06);
    assert.equal(f.replies(), 1);
});
