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
function fixture({ runAgent = null, failBind = 0 } = {}) {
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
    const committed = new Map(); // idempotency key -> the task row a run committed
    const checkActor = (owner, agent) => assert.deepEqual([owner, agent], [OWNER, AGENT]);
    const fabric = {
        enabled: true,
        command: async (o, a, name, args) => {
            checkActor(o, a);
            if (name === 'bind' && failBind > 0) { failBind--; throw Error('Fixture lost the bind'); }
            return engine[name](args);
        },
        completeTask: async (o, a, args) => { checkActor(o, a); return engine.taskCompleted(args); },
        snapshot: async (o, a) => { checkActor(o, a); return { state: structuredClone(engine.s) }; },
    };
    const s = { db: { maybe: async (sql, args) => {
        if (sql.includes('t.idem_key = $2')) return committed.get(args[1]) || null;
        if (sql.includes('FROM actor_fabric_tasks')) return links.get(args[0]) || null;
        if (sql.includes('FROM actor_work_fabric')) { assert.deepEqual(args, [AGENT, OWNER]); return { state: structuredClone(engine.s) }; }
        throw Error('unexpected store read');
    } } };
    const adapter = createFabricAdapters({ s, config: {}, fabric, models: {}, log: { warn() {} },
        agentFor: async () => ({ id: AGENT, owner: OWNER }),
        runAgent: runAgent ? async (ctx, agent, input, options) => {
            const out = await runAgent(options);
            if (out?.task) committed.set(options.idempotencyKey, out.task);
            return out;
        } : async () => { throw Error('no task dispatch is part of this test'); } });
    // The drain's own hand-off: the claimed work's payload and its key, as service.drain passes them.
    const handle = (w) => adapter.handlers(OWNER, AGENT)[w.kind](w.payload, { idempotency_key: w.key, work_id: w.id });
    const settle = (w, refused = false) => engine.settle({ id: w.id, claim: w.claim, ok: true,
        ...(refused ? { assignment_failure: { ticket_id: ticket, assignment_id: ticket, state: 'failed', summary: 'Fixture refused', pr: null, tests_run: [], risks: [] } } : {}) });
    function bind(id, w, { linked = true, ids, key = true, bound = true, settleWork = true } = {}) {
        const source = w.kind === 'launch' ? w.payload.ticket.trigger_id : w.payload.trigger.id;
        if (linked) links.set(id, { agent_id: AGENT, owner: OWNER, ticket_id: ticket, trigger_ids: ids ?? [source] });
        if (bound) engine.bind({ ticket_id: ticket, task_id: id, ...(key ? { work_id: w.id } : {}) });
        tasks.set(id, key ? bindKey(w) : null);
        if (settleWork) settle(w);
    }
    const complete = (id, state = 'succeeded') => adapter.onTaskState({
        id, via: 'agent:' + AGENT, requester: OWNER, idem_key: tasks.get(id), state,
        assignment_id: 'asg_' + id, result: { answer: 'Fixture complete' }, error_detail: 'Synthetic interruption', cost_usd: 0.02,
    });
    return {
        ticket, bind, complete, settle, handle,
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
    f.bind('tsk_init', f.claim('launch'));
    f.engine.receive(trigger('follow'));
    f.bind('tsk_follow', f.claim('input'), { ids: ['follow', 'unrelated'] });
    assert.ok(f.engine.handBack({ ticket_id: f.ticket, trigger_id: 'follow', reason: 'A person took this back' }));
    assert.deepEqual(f.engine.s.threads.room.pending, ['follow'], 'the router reassesses it');
    await f.complete('tsk_follow');
    assert.deepEqual(f.reads(), []);
    assert.equal(f.meta().spent_usd, 0.02);
    assert.throws(() => f.engine.read({ ticket_id: f.ticket, trigger_ids: ['follow'] }), /did not own/);
});

test('the accepted originating request cannot be handed back as if the router would reassess it', async () => {
    const f = fixture();
    f.bind('tsk_init', f.claim('launch'), { settleWork: false });
    const pending = structuredClone(f.engine.s.threads.room.pending);
    assert.equal(f.engine.handBack({ ticket_id: f.ticket, trigger_id: 'origin', reason: 'Not mine' }), false);
    assert.deepEqual(f.engine.s.threads.room.pending, pending, 'nothing was queued for the router');
    assert.deepEqual(f.meta().owned, ['origin'], 'the Ticket still owns its request');
    assert.deepEqual(f.meta().handbacks, []);
    f.engine.read({ ticket_id: f.ticket, trigger_ids: ['origin'] });
    assert.deepEqual(f.reads(), ['origin'], 'and its started task can still read it');
});

test('an explicit read needs a started task: a queued or refused start is never counted', async () => {
    const f = fixture();
    assert.throws(() => f.engine.read({ ticket_id: f.ticket, trigger_ids: ['origin'] }), /did not own/, 'unclaimed launch');
    const launch = f.claim('launch');
    assert.throws(() => f.engine.read({ ticket_id: f.ticket, trigger_ids: ['origin'], work_id: launch.id }), /did not own/, 'claimed, not started');
    f.engine.receive(trigger('follow'));
    f.settle(launch, true);
    assert.throws(() => f.engine.read({ ticket_id: f.ticket, trigger_ids: ['origin'], work_id: launch.id }), /did not own/, 'refused start');
    assert.throws(() => f.engine.read({ ticket_id: f.ticket, trigger_ids: ['origin'] }), /did not own/, 'refused start, unscoped');
    assert.deepEqual(f.reads(), []);
    const input = f.claim('input');
    f.bind('tsk_follow', input, { settleWork: false });
    f.engine.read({ ticket_id: f.ticket, trigger_ids: ['follow'], work_id: input.id });
    assert.deepEqual(f.reads(), ['follow'], 'the bound start reads its own input');
    f.settle(input);
    await f.complete('tsk_follow');
    assert.equal(f.state(), 'ended');
    assert.deepEqual(f.reads(), ['follow'], 'the refused origin is never counted');
});

test('a task that committed but could not be bound keeps its claim open and is bound on retry', async () => {
    const runs = [];
    const f = fixture({ failBind: 1, runAgent: async (opts) => { runs.push(opts); return { status: 201, task: { id: 'tsk_' + runs.length } }; } });
    f.engine.receive(trigger('follow'));
    const launch = f.claim('launch');
    await assert.rejects(() => f.handle(launch), /not yet bound/, 'an unbound task never settles its claim as done');
    f.engine.settle({ id: launch.id, claim: launch.claim, ok: false });
    assert.equal(f.claim('input'), null, 'the sibling waits behind the unbound launch');
    f.engine.now += 60000;
    const retry = f.claim('launch');
    assert.equal(retry.id, launch.id);
    await f.handle(retry);
    assert.equal(runs.length, 1, 'the retry binds the committed task, it does not start another');
    f.settle(retry);
    assert.deepEqual(f.meta().active_tasks, ['tsk_1']);
    const input = f.claim('input');
    await f.handle(input);
    f.settle(input);
    f.bind('tsk_1', retry, { bound: false, settleWork: false });
    f.bind('tsk_2', input, { bound: false, settleWork: false });
    await f.complete('tsk_2');
    assert.equal(f.state(), 'open', 'the sibling cannot close the Ticket while the launch task runs');
    await f.complete('tsk_1');
    assert.equal(f.state(), 'ended');
    assert.equal(f.replies(), 1);
    assert.deepEqual(f.reads(), ['follow', 'origin']);
});

test('a completion before a sibling is bound does not drop an admitted follow-up', async () => {
    const f = fixture();
    const launch = f.claim('launch');
    f.bind('tsk_launch', launch, { bound: false, settleWork: false });
    f.engine.receive(trigger('follow'));
    await f.complete('tsk_launch');
    assert.equal(f.state(), 'open', 'the follow-up is still queued');
    f.engine.bind({ ticket_id: f.ticket, task_id: 'tsk_launch', work_id: launch.id });
    f.settle(launch);
    f.bind('tsk_follow', f.claim('input'));
    await f.complete('tsk_follow');
    assert.equal(f.state(), 'ended');
    assert.deepEqual(f.reads(), ['follow', 'origin']);
    assert.equal(f.meta().spent_usd, 0.04);
});

test('a completion before its bind still makes that task the next input\'s parent', async () => {
    const parents = [];
    const f = fixture({ runAgent: async (opts) => { parents.push(opts.parentId); return { status: 201, task: { id: 'tsk_follow' } }; } });
    const launch = f.claim('launch');
    f.bind('tsk_launch', launch, { bound: false, settleWork: false });
    f.engine.receive(trigger('follow'));
    await f.complete('tsk_launch');
    f.engine.bind({ ticket_id: f.ticket, task_id: 'tsk_launch', work_id: launch.id });
    assert.equal(f.meta().task_id, 'tsk_launch');
    assert.deepEqual(f.meta().active_tasks, [], 'the completed task is not active again');
    f.settle(launch);
    const input = f.claim('input');
    await f.handle(input);
    assert.deepEqual(parents, ['tsk_launch'], 'the follow-up continues from the answer already given');
    f.settle(input);
    f.bind('tsk_follow', input, { bound: false, settleWork: false });
    await f.complete('tsk_follow');
    assert.equal(f.state(), 'ended');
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


for (const prior of ['succeeded', 'failed', 'cancelled']) for (const first of ['recovery', 'followup']) {
    test('last claim settles after both real completions: ' + [prior, first].join(' / '), async () => {
        const f = fixture();
        f.bind('tsk_initial', f.claim('launch'));
        await f.complete('tsk_initial', prior);
        f.engine.receive(trigger('follow'));
        f.settle(f.claim('end'));
        f.bind('tsk_recovery', f.claim('launch'));
        const last = f.claim('input');
        f.bind('tsk_followup', last, { settleWork: false });
        await f.complete('tsk_' + first);
        await f.complete('tsk_' + (first === 'recovery' ? 'followup' : 'recovery'));
        await f.complete('tsk_followup');
        assert.equal(f.state(), 'open', 'the last delivery claim has not settled');
        assert.equal(f.meta().reports.length, 3);
        assert.equal(f.meta().spent_usd, 0.06);
        assert.deepEqual(f.reads(), ['follow', 'origin']);
        f.restart();
        f.settle(last);
        assert.equal(f.state(), 'ended', 'late settlement reevaluates the saved terminal receipt');
        assert.equal(f.replies(), 2);
        await f.complete('tsk_recovery');
        assert.equal(f.meta().reports.length, 3);
        assert.equal(f.replies(), 2);
    });
}

for (const refused of ['recovery', 'followup']) for (const late of [false, true]) {
    test('refusal does not kill a sibling, even with late settlement: ' + [refused, late].join(' / '), async () => {
        const f = fixture();
        f.bind('tsk_initial', f.claim('launch'));
        await f.complete('tsk_initial', 'failed');
        f.engine.receive(trigger('follow'));
        f.settle(f.claim('end'));
        const recovery = f.claim('launch');
        let refusal;
        if (refused === 'recovery') {
            f.settle(recovery, true);
            refusal = recovery;
            assert.equal(f.state(), 'open', 'the queued follow-up must survive a refused recovery');
            const input = f.claim('input');
            f.bind('tsk_sibling', input, { settleWork: !late });
            await f.complete('tsk_sibling');
            if (late) { assert.equal(f.state(), 'open'); f.settle(input); }
        } else {
            f.bind('tsk_sibling', recovery);
            refusal = f.claim('input');
            if (late) await f.complete('tsk_sibling');
            f.settle(refusal, true);
            if (!late) {
                assert.equal(f.state(), 'open', 'an active recovery must survive a refused follow-up');
                await f.complete('tsk_sibling');
            }
        }
        assert.equal(f.state(), 'ended');
        assert.equal(f.meta().reports.filter(r => r.summary === 'Fixture refused').length, 1);
        assert.equal(f.meta().spent_usd, 0.04, 'the refusal brings no spend and the sibling spends once');
        assert.deepEqual(f.reads(), [refused === 'recovery' ? 'follow' : 'origin']);
        await f.complete('tsk_sibling');
        assert.throws(() => f.settle(refusal, true), /Stale work claim/);
        assert.equal(f.meta().reports.length, 3);
        assert.equal(f.replies(), 2);
    });
}

test('a late old bind and claim refusal cannot stop a reopened round', async () => {
    const f = fixture();
    const old = f.claim('launch');
    f.bind('tsk_old', old, { bound: false, settleWork: false });
    f.engine.end({ ticket_id: f.ticket });
    f.engine.receive(trigger('follow'));
    f.settle(f.claim('end'));
    f.engine.bind({ ticket_id: f.ticket, task_id: 'tsk_old', work_id: old.id });
    f.settle(old, true);
    assert.deepEqual(f.meta().active_tasks, []);
    assert.equal(f.state(), 'open');
    assert.deepEqual(f.meta().reports, []);
    const recovery = f.claim('launch');
    f.bind('tsk_recovery', recovery);
    const input = f.claim('input');
    f.bind('tsk_followup', input);
    await f.complete('tsk_old', 'failed');
    assert.equal(f.state(), 'open', 'a stale failed callback records spend without ending the active round');
    await f.complete('tsk_followup');
    await f.complete('tsk_recovery');
    assert.equal(f.state(), 'ended');
    assert.equal(f.meta().spent_usd, 0.06);
    assert.equal(f.meta().reports.length, 3);
    assert.equal(f.replies(), 1);
});

test('explicit and completion reads exclude accepted but unassigned batch inputs', async () => {
    for (const opts of [{ linked: false }, { ids: [] }, { ids: ['origin', 'companion'] }, { ids: ['companion'] }]) {
        const f = fixture();
        f.engine.receive(trigger('companion'));
        f.engine.s.accepted.companion = f.ticket; // another input accepted with the same evaluation, not dispatched
        f.engine.s.work = f.engine.s.work.filter(w => w.payload.trigger?.id !== 'companion');
        const launch = f.claim('launch');
        f.bind('tsk_init', launch, opts);
        assert.throws(() => f.engine.read({ ticket_id: f.ticket, trigger_ids: ['origin', 'companion'] }), /did not own/);
        assert.deepEqual(f.reads(), [], 'the refused read is atomic');
        await f.complete('tsk_init');
        assert.deepEqual(f.reads(), opts.ids?.[0] === 'companion' ? [] : ['origin']);
        assert.equal(f.meta().spent_usd, 0.02);
    }
});

test('a scoped read cannot claim a sibling, handed-back input or fresh input after Stop', async () => {
    const f = fixture();
    const launch = f.claim('launch');
    f.bind('tsk_origin', launch);
    f.engine.receive(trigger('follow'));
    const input = f.claim('input');
    f.bind('tsk_follow', input);
    assert.throws(() => f.engine.read({ ticket_id: f.ticket, trigger_ids: ['follow'], work_id: launch.id }), /did not own/);
    f.engine.read({ ticket_id: f.ticket, trigger_ids: ['origin'], work_id: launch.id });
    f.engine.read({ ticket_id: f.ticket, trigger_ids: ['origin'], work_id: launch.id });
    assert.equal(f.engine.s.reads.length, 1, 'a repeated explicit read has one ledger event');
    assert.ok(f.engine.handBack({ ticket_id: f.ticket, trigger_id: 'follow', reason: 'Fixture handed back' }));
    assert.throws(() => f.engine.read({ ticket_id: f.ticket, trigger_ids: ['follow'], work_id: input.id }), /did not own/);
    f.engine.receive(trigger('unread'));
    const unread = f.claim('input');
    f.bind('tsk_unread', unread);
    f.engine.receive(trigger('stop'));
    f.engine.stop({ ticket_id: f.ticket, trigger_id: 'stop', reason: 'Fixture Stop' });
    assert.throws(() => f.engine.read({ ticket_id: f.ticket, trigger_ids: ['unread'], work_id: unread.id }), /did not own/);
    await f.complete('tsk_follow');
    await f.complete('tsk_origin');
    await f.complete('tsk_unread');
    assert.deepEqual(f.reads(), ['origin'], 'a stopped run adds no new read');
    assert.equal(f.meta().spent_usd, 0.06, 'legitimate spend is still recorded after Stop');
    assert.equal(f.replies(), 0, 'stop does not produce a late completion reply');
});


test('two refused starts finish privately, with no spend or synthesized source reply', async () => {
    const f = fixture();
    f.bind('tsk_initial', f.claim('launch'));
    await f.complete('tsk_initial');
    f.engine.receive(trigger('follow'));
    f.settle(f.claim('end'));
    f.settle(f.claim('launch'), true);
    assert.equal(f.state(), 'open');
    f.settle(f.claim('input'), true);
    assert.equal(f.state(), 'ended');
    assert.deepEqual(f.meta().reports.map(r => r.state), ['ready', 'failed', 'failed']);
    assert.equal(f.meta().spent_usd, 0.02);
    assert.deepEqual(f.reads(), ['origin']);
    assert.equal(f.replies(), 1, 'only the earlier completed task has a source reply');
});

test('an uncertain delivery settlement cannot undo a confirmed task callback', async () => {
    const f = fixture();
    const launch = f.claim('launch');
    f.bind('tsk_initial', launch, { settleWork: false });
    await f.complete('tsk_initial');
    assert.equal(f.state(), 'open');
    f.engine.settle({ id: launch.id, claim: launch.claim, ok: false });
    assert.equal(f.state(), 'ended');
    assert.equal(f.engine.s.work.find(w => w.id === launch.id).state, 'done');
    assert.equal(f.meta().spent_usd, 0.02);
    assert.deepEqual(f.reads(), ['origin']);
    assert.equal(f.replies(), 1);
});
