'use strict';
// Item 16, privacy: a Day run's look at the owner's screen keeps its thumbnail in the owner's own journal only. A real
// run calls computer_screen; the picture's file is never in the tool result, its events or the task result, so a
// shared run's page neither shows nor links it, and a person the run is shared with cannot open it.
const assert = require('assert');
const crypto = require('crypto');
const sharp = require('sharp');
const { serviceFor } = require('../server/runtime/tools/_openvibe');
const { WATCHING } = require('../server/runtime/watching');
const { boot, done } = require('./helpers/boot');

const SAME = { 'sec-fetch-site': 'same-origin' };
const MACHINE = 'dev_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const WINDOW = 'Payroll — owner desk';

(async () => {
    const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex'), ACTOR_A4_MODEL_SWITCH: '0' } });
    const api = (user, path = '', json, method) => t.get('/api/v1/me/actor' + path, { as: user, json, method, headers: SAME });
    try {
        const bea = t.network.addUser('bea');
        const other = t.network.addUser('other');
        const owner = 'user:' + bea.subject;

        // The person's machine answers with a real picture of their screen, named by its window.
        const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#31a679' } }).png().toBuffer();
        const core = serviceFor({ config: t.config });
        core.pcs.enabled = true;
        core.pcs.screen = async () => ({ format: 'png', width: 32, height: 32, content_b64: png.toString('base64'),
            [WATCHING]: { surface: 'window', label: WINDOW, detail: '' } });

        await api(bea);
        const pc = await api(bea, '', { computer: { kind: 'link', machine_id: MACHINE } }, 'PATCH');
        assert.equal(pc.status, 200, pc.text);
        const saved = await api(bea, '/goals', { text: 'Find me a job that fits', lane: 'find_work' });
        assert.equal(saved.status, 201, saved.text);
        await api(bea, '/resume', {});
        t.config.loop.selfReflections = 0;
        t.providers.reset();
        t.providers.state.script = [
            { content: 'Looking at the screen.', tool_calls: [{ id: 'scr_1', type: 'function', function: {
                name: 'computer_screen', arguments: JSON.stringify({ machine: MACHINE, question: 'What is open?' }) } }] },
            { content: 'A spreadsheet is open.' },
            { content: 'Your screen shows a spreadsheet [E1].' },
        ];
        const ids = await t.ctx.day.tick();
        assert.equal(ids.length, 1, 'a due goal starts');
        const id = ids[0];
        await t.waitFor(id);

        // The owner's journal has the look and its picture.
        const look = (await t.ctx.day.journalPage(owner, '', 100)).find((j) => j.text === 'Looked at the screen.');
        assert.ok(look, 'the look is journaled');
        assert.equal(look.looking_at, WINDOW);
        assert.ok(look.thumbnail && look.thumbnail.url, 'with its picture');
        const image = new URL(look.thumbnail.url).pathname;
        const art = image.split('/').pop();
        assert.match(art, /^art_/);
        assert.equal((await t.get(image, { as: bea })).status, 200, 'the owner opens their picture');
        assert.ok((await t.get('/you', { as: bea })).text.includes(image), 'on their own Day');

        // Nowhere a shared run reaches: not the task result, not an event (stored body or detail), not the stream.
        const task = (await t.get('/api/v1/tasks/' + id, { as: bea })).json();
        assert.ok(!JSON.stringify(task).includes(art), 'the task result carries no screen picture');
        assert.deepEqual((task.result && task.result.artifacts) || [], []);
        const stored = await t.ctx.s.db.many('SELECT body, ui_detail FROM task_events WHERE task_id=$1', [id]);
        assert.ok(stored.some((e) => e.body.step === 'tool_result' && e.body.tool === 'computer_screen'), 'the look ran in the task');
        assert.ok(!JSON.stringify(stored).includes(art), 'no stored event names the picture');
        const looked = stored.find((e) => e.body.step === 'tool_result' && e.body.tool === 'computer_screen');
        assert.equal(looked.ui_detail.outcome, 'done', 'the look\'s detail keeps what became of the call, for boot recovery (AW-06)');
        assert.ok(!('outcome' in looked.body) && !('watching' in looked.body) && !('watching' in looked.ui_detail), 'outcome stays off the wire; no watching field is stored');
        assert.ok(!JSON.stringify(stored).includes(WINDOW), 'no stored event names the window');
        assert.ok(!(await t.get('/api/v1/tasks/' + id + '/events', { as: bea })).text.includes(art), 'nor does the stream');

        // Shared with anyone who has the link: the page shows no picture of the owner's desk, and its file is refused.
        await t.ctx.sharing.shares.setAudience({ subject: { type: 'user', id: bea.subject } }, { service: 'actor', kind: 'run', id }, 'link');
        const shared = await t.get('/tasks/' + id, { as: other });
        assert.equal(shared.status, 200, 'the shared run opens for another person');
        assert.ok(!shared.text.includes(art) && !shared.text.includes(image), 'the shared page has no screen picture');
        assert.ok(!shared.text.includes(WINDOW), 'nor the window\'s name');
        assert.equal((await t.get(image, { as: other })).status, 404, 'a share viewer cannot open the owner\'s screen picture');
        assert.equal((await t.get(image, { as: bea })).status, 200, 'the owner still can');
        console.log('watching shared: a screen look stays in the owner\'s journal; a shared run shows and serves no picture');
    } finally { await t.close(); }
    done();
})().catch((err) => { require('fs').writeSync(2, String((err && err.stack) || err) + '\n'); process.exit(1); });
