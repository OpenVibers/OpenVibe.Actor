'use strict';
/**
 * A pinned run keeps its idempotency_key (plan 254, Link's `agent run`): POST /api/v1/me/agents/:id/run with
 * blueprint `bp_…@N` and an idempotency_key starts one run for that agent, pin and input. The same request again (a
 * retry after a lost reply, or two sent at once) answers 200 with that first run and starts no second; the same key with
 * another input or pin is 409 and runs nothing; a key that is not one is 422. The agent's notes changing, or its install
 * moving on, does not turn a retry into a new run, and neither does midnight UTC falling between a send and its retry
 * (the midnight checks race two connections on PostgreSQL, ACTOR_TEST_STORE=pg; on PGlite the lock order check covers it).
 *   node test/agent-run-pinned-idempotency.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const blueprints = require('../server/agents/blueprints');

const SAME = { 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1' };
const ID = 'bp_stream_producer';
const PIN = `${ID}@1`;
// The later checks install after version 2 is published, and run that.
const PIN2 = `${ID}@2`;

(async () => {
    // The midnight checks stand the clock at the end of a UTC day; until then it is the real one.
    let clock = null;
    const t = await boot({ now: () => (clock == null ? Date.now() : clock) });
    const s = t.ctx.s;
    // On PostgreSQL two requests really are two connections; PGlite is one, and its transactions take turns.
    const PG = process.env.ACTOR_TEST_STORE === 'pg';
    // A tap on the store's statements: `hook.before/after(kind, text, values, result)` may watch or hold one.
    let hook = null;
    for (const kind of ['query', 'maybe', 'value']) {
        const orig = s.db[kind];
        s.db[kind] = async function tapped(q, values) {
            const text = typeof q === 'string' ? q : '';
            if (hook && hook.before) await hook.before(kind, text, values);
            const r = await orig.call(this, q, values);
            if (hook && hook.after) await hook.after(kind, text, values, r);
            return r;
        };
    }
    const install = async (name) => {
        const u = t.network.addUser(name);
        const yes = await t.get(`/experts/${ID}/install`, { as: u, method: 'POST', headers: SAME, form: { version: '2', input_channel: `${name.replace(/[^a-z]/g, '')}streams`, agreed: 'all' } });
        assert.strictEqual(yes.status, 303, yes.text.slice(0, 300));
        const id = /\/me\/agents\/(agt_[A-Za-z0-9]+)/.exec(yes.headers.get('location'))[1];
        await s.db.query('UPDATE actor_agents SET daily_runs_max = 1 WHERE id = $1', [id]);
        return { user: u, owner: `user:${u.subject}`, agent: id, run: (json) => t.get(`/api/v1/me/agents/${id}/run`, { as: u, headers: SAME, json }),
            runs: async () => Number(await s.db.value('SELECT count(*) FROM tasks WHERE via = $1', [`agent:${id}`])) };
    };
    try {
        const eve = t.network.addUser('pin-key-eve');
        const owner = `user:${eve.subject}`;
        const yes = await t.get(`/experts/${ID}/install`, { as: eve, method: 'POST', headers: SAME, form: { version: '1', input_channel: 'evestreams', agreed: 'all' } });
        assert.strictEqual(yes.status, 303, yes.text.slice(0, 300));
        const agent = /\/me\/agents\/(agt_[A-Za-z0-9]+)/.exec(yes.headers.get('location'))[1];
        await s.db.query('UPDATE actor_agents SET daily_runs_max = 10 WHERE id = $1', [agent]);
        const run = (json) => t.get(`/api/v1/me/agents/${agent}/run`, { as: eve, headers: SAME, json });
        const runs = async () => Number(await s.db.value('SELECT count(*) FROM tasks WHERE via = $1', [`agent:${agent}`]));
        const started = [];
        let first = null;

        await check('a pinned run with a key starts once; the retry after a lost reply gets that run back', async () => {
            const a = await run({ input: 'Plan tonight.', blueprint: PIN, idempotency_key: 'link-run-0001' });
            assert.strictEqual(a.status, 201, a.text.slice(0, 300));
            first = a.json().id;
            started.push(first);
            const b = await run({ input: 'Plan tonight.', blueprint: PIN, idempotency_key: 'link-run-0001' });
            assert.strictEqual(b.status, 200, b.text.slice(0, 300));
            assert.strictEqual(b.json().id, first);
            assert.strictEqual(b.json().blueprint, PIN);
            assert.strictEqual(b.headers.get('location'), `/api/v1/tasks/${first}`);
            assert.strictEqual(await runs(), 1);
        });

        await check('two sent at once with one key: one run, both answers name it', async () => {
            const both = await Promise.all([0, 1].map(() => run({ input: 'Plan the weekend.', blueprint: PIN, idempotency_key: 'link-run-0002' })));
            for (const r of both) assert.ok([200, 201].includes(r.status), r.text.slice(0, 300));
            assert.deepStrictEqual(both.map((r) => r.status).sort(), [200, 201]);
            assert.strictEqual(both[0].json().id, both[1].json().id);
            started.push(both[0].json().id);
            assert.strictEqual(await runs(), 2);
        });

        await check('the same key with another input or another pin: 409, nothing runs', async () => {
            const other = await run({ input: 'Something else.', blueprint: PIN, idempotency_key: 'link-run-0001' });
            assert.deepStrictEqual([other.status, other.json().code], [409, 'actor.idempotency.conflict'], other.text.slice(0, 200));
            const otherPin = await run({ input: 'Plan tonight.', blueprint: `${ID}@2`, idempotency_key: 'link-run-0001' });
            assert.deepStrictEqual([otherPin.status, otherPin.json().code], [409, 'actor.idempotency.conflict'], otherPin.text.slice(0, 200));
            assert.strictEqual(await runs(), 2);
        });

        await check('a key that is not one is refused with a pin, and nothing runs', async () => {
            for (const bad of ['short', 'has space in it', 'x'.repeat(129), 12345678, '']) {
                const r = await run({ input: 'Plan tonight.', blueprint: PIN, idempotency_key: bad });
                assert.deepStrictEqual([r.status, r.json().code], [422, 'actor.task.invalid'], `${JSON.stringify(bad)}: ${r.text.slice(0, 200)}`);
            }
            assert.strictEqual(await runs(), 2);
        });

        await check('the agent\'s words changed since: the retry is still the first run, not a second', async () => {
            await s.db.query('UPDATE actor_agents SET instructions = $2, updated_at = $3 WHERE id = $1', [agent, 'Plan shorter streams.', new Date(Date.now() + 1000).toISOString()]);
            const r = await run({ input: 'Plan tonight.', blueprint: PIN, idempotency_key: 'link-run-0001' });
            assert.deepStrictEqual([r.status, r.json().id], [200, first], r.text.slice(0, 200));
            assert.strictEqual(await runs(), 2);
        });

        await check('the install moved on: the retry gets the run it made; a new key runs nothing at the old version', async () => {
            const v1 = (await blueprints.get(s, 'service:actor', ID)).doc;
            await blueprints.saveDraft(s, 'service:actor', ID, { ...v1, hands: { ...v1.hands, tools: [...v1.hands.tools, { tool: 'ov:media.clip.create', mode: 'allow' }] } });
            assert.strictEqual((await blueprints.publish(s, 'service:actor', ID)).doc.version, 2);
            await blueprints.update(s, t.config, owner, agent, { version: 2, agreed: ['hands:ov:media.clip.create'] });
            const again = await run({ input: 'Plan tonight.', blueprint: PIN, idempotency_key: 'link-run-0001' });
            assert.deepStrictEqual([again.status, again.json().id, again.json().blueprint], [200, first, PIN], again.text.slice(0, 200));
            const fresh = await run({ input: 'Plan tonight.', blueprint: PIN, idempotency_key: 'link-run-0003' });
            assert.deepStrictEqual([fresh.status, fresh.json().code], [409, 'actor.install.version_moved'], fresh.text.slice(0, 200));
            assert.strictEqual(await runs(), 2);
        });

        await check('without a pin a key is as before: each run is its own', async () => {
            const a = await run({ input: 'Plan tonight.', idempotency_key: 'link-run-0004' });
            const b = await run({ input: 'Plan tonight.', idempotency_key: 'link-run-0004' });
            assert.deepStrictEqual([a.status, b.status], [201, 201], a.text.slice(0, 200) + b.text.slice(0, 200));
            started.push(a.json().id, b.json().id);
            assert.strictEqual(await runs(), 4);
        });

        for (const id of started) await t.waitFor(id);

        await check('same-day: at one run a day the retry is still 200 with the first run; a new key is 429; the key is locked before the day', async () => {
            const who = await install('pin-key-gus');
            const seen = [];
            hook = { before: async (kind, text, values) => { if (values && values.some((v) => String(v).includes(who.owner))) seen.push(text); } };
            const a = await who.run({ input: 'Plan tonight.', blueprint: PIN2, idempotency_key: 'link-day-0001' });
            hook = null;
            assert.strictEqual(a.status, 201, a.text.slice(0, 300));
            started.push(a.json().id);
            // The (requester, key) lock comes before the day's spend rows and before the replay check under them.
            const at = (re) => seen.findIndex((x) => re.test(x));
            const lock = at(/pg_advisory_xact_lock/), spend = at(/FROM spend_daily WHERE requester = \$1 AND day = \$2 FOR UPDATE/);
            assert.ok(lock >= 0, 'a keyed run takes the key lock');
            assert.ok(spend > lock, `the key lock (${lock}) before the spend lock (${spend})`);
            const b = await who.run({ input: 'Plan tonight.', blueprint: PIN2, idempotency_key: 'link-day-0001' });
            assert.deepStrictEqual([b.status, b.json().id], [200, a.json().id], b.text.slice(0, 200));
            const c = await who.run({ input: 'Plan tonight.', blueprint: PIN2, idempotency_key: 'link-day-0002' });
            assert.deepStrictEqual([c.status, c.json().code], [429, 'actor.agent.limit'], c.text.slice(0, 200));
            assert.strictEqual(await who.runs(), 1);
        });

        // A send just before midnight UTC, held inside its transaction, and its retry just after: the two lock different
        // days' spend rows, so only the key lock makes the retry wait for the first and answer with it. `pause` is where
        // the first is held: after the agent's run-limit check (it is stamped after midnight), or after its insert
        // (stamped before). The retry is let on once it reaches the key lock, or (before the fix) once its replay check
        // under the spend lock has missed.
        const midnight = async (name, pause) => {
            const who = await install(name);
            clock = Date.parse('2031-03-01T23:59:59.999Z');
            let release; const gate = new Promise((r) => { release = r; });
            let held; const heldP = new Promise((r) => { held = r; });
            let holding = false, inserted = false;
            const letGo = () => release();
            hook = {
                before: async (kind, text, values) => {
                    if (!holding) return;
                    if (!PG) return letGo();   // PGlite: the retry's first statement waits behind the held transaction
                    if (kind === 'query' && /pg_advisory_xact_lock/.test(text) && String(values && values[0]).includes(who.owner)) letGo();
                },
                after: async (kind, text, values, r) => {
                    if (holding) {
                        if (PG && kind === 'maybe' && text.startsWith('SELECT * FROM tasks WHERE requester = $1 AND idem_key = $2') && values[0] === who.owner && s.db.inTransaction() && !r) letGo();
                        return;
                    }
                    const hold = async () => { holding = true; held(); await gate; };
                    if (pause === 'check' && kind === 'value' && text.includes('SELECT count(*) FROM tasks WHERE via') && values[0] === `agent:${who.agent}`) return hold();
                    if (pause === 'insert') {
                        if (kind === 'query' && text.startsWith('INSERT INTO tasks (') && values[1] === who.owner) inserted = true;
                        else if (inserted && kind === 'query' && text.includes('INSERT INTO spend_daily') && values[0] === '*') return hold();
                    }
                },
            };
            const body = { input: 'Plan the night.', blueprint: PIN2, idempotency_key: `link-midnight-${pause}` };
            try {
                const first = who.run(body);
                await heldP;
                clock += 2;   // 2031-03-02T00:00:00.001Z
                const [a, b] = await Promise.all([first, who.run(body)]);
                assert.strictEqual(a.status, 201, a.text.slice(0, 300));
                assert.deepStrictEqual([b.status, b.json().id], [200, a.json().id], b.text.slice(0, 300));
                started.push(a.json().id);
                assert.strictEqual(await who.runs(), 1);
            } finally {
                hook = null;
                release();
            }
        };
        await check('midnight-retry: held after the run-limit check, the retry after midnight is 200 with that run, not 429', () => midnight('pin-key-hal', 'check'));
        await check('midnight-retry: held after its insert, the retry after midnight is 200 with that run, not a second insert', () => midnight('pin-key-ivy', 'insert'));

        for (const id of started) await t.waitFor(id);
    } finally {
        await t.close();
    }
    done();
})();
