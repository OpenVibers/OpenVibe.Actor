'use strict';

const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const contacts = require('../server/agents/contacts');
const approvals = require('../server/agents/approvals');
const device = require('../server/runtime/tools/_device');
const noticeTool = require('../server/runtime/tools/notify_phone');
const items = require('../server/actions/items');

const SAME = { 'sec-fetch-site': 'same-origin' };
const DEVICE = 'dev_01JAB2C3D4E5F6G7H8J9K0MNPS';
const PHOTO = 'med_01JAB2C3D4E5F6G7H8J9K0MNPS';

(async () => {
    const t = await boot();
    try {
        const ada = t.network.addUser('ada');
        const bo = t.network.addUser('bo');
        const owner = `user:${ada.subject}`;
        const agent = (await contacts.create(t.ctx.s, t.config, owner, { name: 'Scout', level: 'full' })).row;
        const taskId = t.ctx.s.newId('tsk');
        const wakes = [];
        t.ctx.waits.wakeDevice = async (row, result) => { wakes.push({ row, result }); return row; };
        t.ctx.media.putPhoto = async () => ({ id: PHOTO });
        t.ctx.media.photoUrl = async () => 'https://media.example.test/private-photo?expires=soon';
        const run = {
            store: t.ctx.s, waits: { create: async () => ({ id: t.ctx.s.newId('wai'), deadline_at: new Date(Date.now() + 6 * 3600_000).toISOString() }) },
            config: t.config, requester: owner, agentId: agent.id, taskId,
        };

        await check('an offline targeted phone fails before a request exists', async () => {
            const out = await device.ask(run, 'device.camera', { why: 'Read a sign', device: DEVICE });
            assert.strictEqual(out.isError, true);
            assert.match(out.text, /offline/);
            assert.strictEqual((await approvals.list(t.ctx.s, owner)).length, 0);
            const heartbeat = await t.get('/api/v1/me/devices/presence', { as: ada, headers: SAME,
                json: { device_id: DEVICE } });
            assert.strictEqual(heartbeat.status, 204, heartbeat.text);
        });

        let location;
        let photoId;
        await check('location asks fresh even at full access and cannot be always allowed', async () => {
            const asked = await device.ask(run, 'device.location', { why: 'Find a shelter nearby', device: DEVICE });
            assert.ok(asked.park.wait_id);
            location = (await approvals.list(t.ctx.s, owner))[0];
            assert.strictEqual(location.kind, 'device.location');
            assert.strictEqual(location.task_id, taskId);
            assert.strictEqual(location.agent_id, agent.id);
            assert.strictEqual(location.device_wait_id, asked.park.wait_id);
            const page = await t.get(`/me/approvals/${location.id}`, { as: ada });
            assert.match(page.text, /Share where I am once/);
            assert.match(page.text, /Find a shelter nearby/);
            assert.doesNotMatch(page.text, /Always allow this for/);
            const generic = await t.get(`/me/approvals/${location.id}`, { as: ada, form: { decision: 'approve_always' }, headers: SAME });
            assert.strictEqual(generic.status, 422);
        });

        await check('location is owner-only, coarse, one-time, and sent only to the asking run', async () => {
            const path = `/api/v1/me/approvals/${location.id}/answer`;
            assert.strictEqual((await t.get(path, { as: bo, headers: SAME,
                json: { decision: 'answer', location: { lat: 37.77, lng: -122.42, accuracy_m: 100, precise: false } } })).status, 404);
            assert.strictEqual((await t.get(path, { as: ada, headers: { 'sec-fetch-site': 'cross-site' },
                json: { decision: 'answer', location: { lat: 37.77, lng: -122.42, accuracy_m: 100, precise: false } } })).status, 403);
            assert.strictEqual((await t.get(path, { as: ada, headers: SAME,
                json: { decision: 'answer', location: { lat: 37.777, lng: -122.42, accuracy_m: 100, precise: false } } })).status, 422);
            assert.strictEqual((await t.get(path, { as: ada, headers: SAME,
                json: { decision: 'answer', location: { lat: 37.77, lng: -122.42, accuracy_m: 10, precise: true } } })).status, 422);
            assert.strictEqual((await t.get(path, { as: ada, headers: SAME,
                json: { decision: 'answer', location: { lat: 37.77, lng: -122.42, accuracy_m: 100001, precise: false } } })).status, 422);
            assert.strictEqual((await t.get(path, { as: ada, headers: SAME,
                json: { decision: 'answer', photo: { media_id: PHOTO }, location: { lat: 37.77, lng: -122.42, accuracy_m: 100, precise: false } } })).status, 422);
            const good = await t.get(path, { as: ada, headers: SAME,
                json: { decision: 'answer', location: { lat: 37.77, lng: -122.42, accuracy_m: 100, precise: false } } });
            assert.strictEqual(good.status, 200, good.text);
            assert.strictEqual(good.json().state, 'approved');
            assert.strictEqual((await t.get(path, { as: ada, headers: SAME,
                json: { decision: 'answer', location: { lat: 0, lng: 0, accuracy_m: 1, precise: false } } })).status, 409);
            assert.strictEqual(wakes.length, 1);
            assert.strictEqual(wakes[0].row.task_id, taskId);
            assert.deepStrictEqual(wakes[0].result.location, { lat: 37.77, lng: -122.42, accuracy_m: 1000, precise: false });
            const again = await device.ask(run, 'device.location', { why: 'Find the next stop' });
            assert.ok(again.park);
            assert.strictEqual((await approvals.list(t.ctx.s, owner)).filter((a) => a.state === 'pending').length, 1);
        });

        await check('a photo must be uploaded for its own approval before its media id is answered', async () => {
            const asked = await device.ask(run, 'device.camera', { why: 'Read the street sign' });
            const row = await approvals.get(t.ctx.s, owner, asked.data.approval_id);
            photoId = row.id;
            const page = await t.get(`/me/approvals/${row.id}`, { as: ada });
            assert.match(page.text, /data-photo-picker/);
            assert.match(page.text, /ov-upload\.css/);
            assert.match(page.text, /ov-upload\.js/);
            const path = `/api/v1/me/approvals/${row.id}`;
            const answer = { decision: 'answer', photo: { media_id: PHOTO } };
            assert.strictEqual((await t.get(`${path}/answer`, { as: ada, headers: SAME, json: answer })).status, 422);
            assert.strictEqual((await t.get(`${path}/photo`, { as: bo, headers: { ...SAME, 'content-type': 'image/jpeg' }, body: Buffer.from('photo') })).status, 404);
            const uploaded = await t.get(`${path}/photo`, { as: ada, headers: { ...SAME, 'content-type': 'image/jpeg' }, body: Buffer.from('photo') });
            assert.strictEqual(uploaded.status, 201, uploaded.text);
            assert.strictEqual(uploaded.json().media_id, PHOTO);
            assert.strictEqual((await t.get(`${path}/answer`, { as: ada, headers: SAME, json: answer })).status, 200);
            assert.strictEqual(wakes.at(-1).row.id, row.id);
            assert.match(wakes.at(-1).result.photo_url, /^https:\/\/media\.example\.test\/private-photo/);
        });

        await check('a shared location is taken back from the page: erased here and the run is told', async () => {
            const steered = [];
            t.ctx.engine.steer = async (id, text) => { steered.push({ id, text }); return { ok: true }; };
            const before = await t.get(`/me/approvals/${location.id}`, { as: ada });
            assert.match(before.text, /You shared your approximate location \(to about 1 km\) once\./);
            assert.match(before.text, new RegExp(`action="/me/approvals/${location.id}/revoke"`));
            const path = `/me/approvals/${location.id}/revoke`;
            assert.strictEqual((await t.get(path, { as: ada, method: 'POST', headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
            assert.strictEqual((await t.get(`/api/v1${path}`, { as: bo, method: 'POST', headers: SAME })).status, 404);
            assert.ok((await approvals.get(t.ctx.s, owner, location.id)).answer, 'a refused revoke erases nothing');
            const out = await t.get(path, { as: ada, method: 'POST', headers: SAME });
            assert.strictEqual(out.status, 303, out.text);
            const row = await approvals.get(t.ctx.s, owner, location.id);
            assert.strictEqual(row.answer, null);
            assert.ok(row.answer_revoked_at);
            assert.strictEqual(row.state, 'approved');
            assert.deepStrictEqual(steered.map((x) => x.id), [taskId]);
            assert.match(steered[0].text, /took back the location/);
            const after = await t.get(`/me/approvals/${location.id}`, { as: ada });
            assert.match(after.text, /You took this back/);
            assert.doesNotMatch(after.text, /Take it back/);
            assert.doesNotMatch(after.text, /37\.77/);
            const again = await t.get(`/api/v1${path}`, { as: ada, method: 'POST', headers: SAME });
            assert.strictEqual(again.status, 200, again.text);
            assert.strictEqual(steered.length, 1, 'taking it back twice tells the run once');
            const pending = (await approvals.list(t.ctx.s, owner)).find((a) => a.state === 'pending' && a.kind === 'device.location');
            assert.strictEqual((await t.get(`/api/v1/me/approvals/${pending.id}/revoke`, { as: ada, method: 'POST', headers: SAME })).status, 409);
        });

        await check('a shared photo is deleted from Media before it counts as taken back', async () => {
            const deleted = [];
            t.ctx.media.deletePhoto = async () => false;
            const path = `/api/v1/me/approvals/${photoId}/revoke`;
            const failed = await t.get(path, { as: ada, method: 'POST', headers: SAME });
            assert.strictEqual(failed.status, 503, failed.text);
            assert.ok(await t.ctx.s.db.maybe('SELECT 1 FROM actor_device_photos WHERE approval_id = $1', [photoId]), 'a failed delete keeps the link');
            assert.strictEqual((await approvals.get(t.ctx.s, owner, photoId)).answer_revoked_at, null);
            t.ctx.media.deletePhoto = async (id) => { deleted.push(id); return true; };
            const out = await t.get(path, { as: ada, method: 'POST', headers: SAME });
            assert.strictEqual(out.status, 200, out.text);
            assert.ok(out.json().revoked_at);
            assert.deepStrictEqual(deleted, [PHOTO]);
            assert.strictEqual(await t.ctx.s.db.maybe('SELECT 1 FROM actor_device_photos WHERE approval_id = $1', [photoId]), null);
            assert.strictEqual((await approvals.get(t.ctx.s, owner, photoId)).answer, null);
            assert.ok((await t.get(`/api/v1/me/approvals/${photoId}`, { as: ada, headers: SAME })).json().revoked_at);
        });

        await check('a photo uploaded to a still-pending request cannot be taken back before it is shared', async () => {
            const deleted = [];
            t.ctx.media.deletePhoto = async (id) => { deleted.push(id); return true; };
            const asked = await device.ask(run, 'device.camera', { why: 'Read the bus timetable' });
            const id = asked.data.approval_id;
            const path = `/api/v1/me/approvals/${id}`;
            const uploaded = await t.get(`${path}/photo`, { as: ada, headers: { ...SAME, 'content-type': 'image/jpeg' }, body: Buffer.from('photo') });
            assert.strictEqual(uploaded.status, 201, uploaded.text);
            const early = await t.get(`${path}/revoke`, { as: ada, method: 'POST', headers: SAME });
            assert.strictEqual(early.status, 409, early.text);
            assert.deepStrictEqual(deleted, []);
            assert.strictEqual((await approvals.get(t.ctx.s, owner, id)).answer_revoked_at, null);
            assert.ok(await t.ctx.s.db.maybe('SELECT 1 FROM actor_device_photos WHERE approval_id = $1', [id]));
            // Shared afterwards, it reads as shared, not as taken back, and taking it back really deletes it.
            assert.strictEqual((await t.get(`${path}/answer`, { as: ada, headers: SAME, json: { decision: 'answer', photo: { media_id: PHOTO } } })).status, 200);
            const page = await t.get(`/me/approvals/${id}`, { as: ada });
            assert.match(page.text, /You shared one photo once\./);
            assert.doesNotMatch(page.text, /You took this back/);
            const out = await t.get(`${path}/revoke`, { as: ada, method: 'POST', headers: SAME });
            assert.strictEqual(out.status, 200, out.text);
            assert.deepStrictEqual(deleted, [PHOTO]);
            assert.strictEqual(await t.ctx.s.db.maybe('SELECT 1 FROM actor_device_photos WHERE approval_id = $1', [id]), null);
        });

        await check('notification consent creates one Action Center item for this agent', async () => {
            const ask = await approvals.request(t.ctx.s, { owner, agentId: agent.id, taskId,
                kind: 'device.notify', summary: 'Notify your phone: Report ready', target: agent.name,
                payload: { title: 'Report ready', text: 'Open the finished report.' } });
            const approved = await t.get(`/me/approvals/${ask.id}`, { as: ada,
                form: { decision: 'approve_always' }, headers: SAME });
            assert.strictEqual(approved.status, 303, approved.text);
            const row = await t.ctx.s.db.maybe('SELECT * FROM actor_device_notices WHERE id = $1', [`ntf_${ask.id.slice(4)}`]);
            assert.ok(row);
            assert.strictEqual(items.deviceNotice(row, agent.name).summary, 'notify · Open the finished report.');
            const direct = await noticeTool.run({ title: 'Next report', text: 'Ready now.' }, { store: t.ctx.s,
                requester: owner, agentId: agent.id, taskId });
            assert.ok(direct.data.notice_id.startsWith('ntf_'));
        });
    } finally { await t.close(); }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
