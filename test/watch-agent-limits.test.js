'use strict';
const assert = require('assert');
const { randomUUID } = require('crypto');
const { ids, serviceAuth } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/boot');
const contacts = require('../server/agents/contacts');

(async () => {
    // At most eight requests from this address. The fixed caller clock makes the six-create window deterministic.
    const apiLimit = process.env.ACTOR_API_RATE_LIMIT_PER_MIN;
    process.env.ACTOR_API_RATE_LIMIT_PER_MIN = '8';
    let t;
    try {
        t = await boot({
            callerLimits: true, limitsNow: () => Date.UTC(2026, 8, 27, 12, 0, 15),
            loop: { close: async () => {}, run: async () => ({ text: 'Done.', sources: [], evidence: [], model: 'fake' }) },
        });
    } finally {
        if (apiLimit === undefined) delete process.env.ACTOR_API_RATE_LIMIT_PER_MIN;
        else process.env.ACTOR_API_RATE_LIMIT_PER_MIN = apiLimit;
    }
    try {
        await check('Exact Watch acceptance receipts do not spend a creation slot, but the global address limit remains', async () => {
            const ada = t.network.addUser('ada');
            const owner = `user:${ada.subject}`;
            const s = t.ctx.s;
            const agent = await contacts.ensureVibe(s, t.config, owner);
            const watch_id = ids.newId('watch');
            const body = { watch_id, input: 'watch update', idempotency_key: `watch.${watch_id}.0` };
            const deliver = (json) => {
                const now = Math.floor(Date.now() / 1000);
                const bearer = serviceAuth.signServiceToken({
                    iss: t.network.url, sub: 'svc:watch', actor_type: 'service', aud: ['openvibe.actor'],
                    cap: ['actor.agent.run'], ns: [], iat: now, exp: now + 300, jti: `tok_${randomUUID()}`,
                }, t.network.privatePem);
                return t.get(`/api/v1/me/agents/${agent.id}/run`, { bearer, headers: { 'X-OV-Subject': ada.subject }, json });
            };
            const accepted = await deliver(body);
            assert.strictEqual(accepted.status, 201, accepted.text);
            const id = accepted.json().id;
            // Fill the remaining creation slots without starting any other task.
            for (let i = 1; i <= 5; i++) {
                const invalid = await deliver({ ...body, idempotency_key: `watch.${watch_id}.${i}`, input: [] });
                assert.strictEqual(invalid.status, 422, invalid.text);
            }
            const full = await deliver({ ...body, idempotency_key: `watch.${watch_id}.6` });
            assert.deepStrictEqual([full.status, full.json().code], [429, 'rate_limited']);
            assert.match(full.json().detail, /actor\.agent\.run/);
            const replay = await deliver(body);
            assert.deepStrictEqual([replay.status, replay.json().id, replay.headers.get('location')], [200, id, `/api/v1/tasks/${id}`]);
            const global = await deliver(body);
            assert.deepStrictEqual([global.status, global.json().code], [429, 'rate_limited']);
            assert.match(global.json().detail, /from this address/);
            assert.strictEqual(Number(await s.db.value('SELECT count(*) FROM tasks WHERE requester = $1', [owner])), 1);
            await t.waitFor(id);
        });
    } finally {
        await t.close();
    }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
