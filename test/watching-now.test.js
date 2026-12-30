'use strict';
// Item 16: the Now card's "looking at" line names the thing itself — the page
// title, the post, the file, the window — from the tool result, not the raw
// tool input. A result that names nothing new adds no journal row, an error
// names nothing, and another person's Now never shows it.
const assert = require('assert');
const crypto = require('crypto');
const sharp = require('sharp');
const { lookAtScreen } = require('../server/runtime/tools/_person');
const { normalize } = require('../server/runtime/tools');
const { createArtifactStore, journalThumbnailPath } = require('../server/runtime/artifacts');
const { WATCHING } = require('../server/runtime/watching');
const store = require('../server/tasks/store');
const { boot, done } = require('./helpers/boot');
const SAME = { 'sec-fetch-site': 'same-origin' };
async function until(fn) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) { const value = await fn(); if (value) return value; await new Promise((r) => setTimeout(r, 25)); }
    throw new Error('condition did not become true');
}
(async () => {
    const t = await boot({ env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex'), ACTOR_A4_MODEL_SWITCH: '0' } });
    const api = (user, path = '', json, method) => t.get('/api/v1/me/actor' + path, { as: user, json, method, headers: SAME });
    try {
        const bea = t.network.addUser('bea');
        const other = t.network.addUser('other');
        const owner = 'user:' + bea.subject;
        await api(bea);
        const saved = await api(bea, '/goals', { text: 'Research a useful topic', lane: 'brief_me' });
        assert.equal(saved.status, 201, saved.text);
        await api(bea, '/tell', { text: 'Focus on the cost of living.' });
        await api(bea, '/resume', {});
        t.config.loop.selfReflections = 0;
        t.providers.reset(); t.providers.state.smart = 'tool';
        t.providers.state.script = [{ content: 'I need your preferred city.', tool_calls: [{ id: 'ask_1', type: 'function', function: {
            name: 'ask_person', arguments: JSON.stringify({ kind: 'answer_question', text: 'Which city should I research?', options: ['Paris', 'Berlin'] }),
        } }] }];
        const ids = await t.ctx.day.tick();
        assert.equal(ids.length, 1, 'a due goal starts');
        const id = ids[0];
        await until(async () => (await t.ctx.day.asks(owner))[0]);
        // Only looking-at rows count: the parked ask's own text/notification rows land on their own timing.
        const rows = async () => (await t.ctx.s.db.maybe('SELECT count(*)::int AS n FROM actor_day_journal WHERE task_id=$1 AND looking_at IS NOT NULL', [id])).n;
        const looking = async () => (await t.ctx.day.now(owner)).now.looking_at;

        // The call alone journals nothing: one look is one step, taken on its result.
        await t.ctx.day.event(id, { kind: 'output', step: 'tool_call', tool: 'computer_browser', input: 'dev_1: read' });
        assert.equal(await looking(), null);
        assert.equal(await rows(), 0);

        const pageResult = { kind: 'output', step: 'tool_result', tool: 'computer_browser',
            [WATCHING]: { surface: 'page', label: 'My Post', detail: 'blog.example' } };
        await t.ctx.day.event(id, pageResult);
        assert.equal(await looking(), 'My Post', 'the Now card names the post, not the tool input');
        assert.equal(await rows(), 1, 'the named result is the one journal step');

        await t.ctx.day.event(id, pageResult);
        assert.equal(await rows(), 1, 'the same name again adds no row');
        await Promise.all([t.ctx.day.event(id, pageResult), t.ctx.day.event(id, pageResult)]);
        assert.equal(await rows(), 1, 'overlapping repeats add no row either');
        assert.equal(await looking(), 'My Post');

        // An error names nothing.
        await t.ctx.day.event(id, { kind: 'output', step: 'tool_result', tool: 'computer_browser', is_error: true,
            ui_sources: [{ title: 'Should Not Show', url: 'https://blog.example/@ada/my-post' }] });
        assert.equal(await looking(), 'My Post');
        assert.equal(await rows(), 1);

        // No title: the address only, without its query or fragment (those carry tokens).
        await t.ctx.day.event(id, { kind: 'output', step: 'tool_result', tool: 'computer_browser',
            ui_sources: [{ title: '', url: 'https://blog.example/@ada/other-post?token=secret#frag' }] });
        assert.equal(await looking(), 'https://blog.example/@ada/other-post');
        assert.equal(await rows(), 2);

        // A file result names the file by name only (no machine path is stored).
        await t.ctx.day.event(id, { kind: 'output', step: 'tool_result', tool: 'computer_read',
            [WATCHING]: { surface: 'file', label: 'notes.txt', detail: '' } });
        assert.equal(await looking(), 'notes.txt');
        assert.equal(await rows(), 3);

        // Exercise the real capture -> answer -> artifact -> normalizer -> journal and mounted /you path.
        const pictures = async () => (await t.ctx.day.journalPage(owner, '', 100)).filter(j => j.thumbnail);
        const screenSteps = async () => (await t.ctx.day.journalPage(owner, '', 100)).filter(j => j.text === 'Looked at the screen.');
        const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#31a679' } }).png().toBuffer();
        const artifactStore = createArtifactStore({ store: t.ctx.s, config: t.config, taskId: id, requester: owner });
        const meter = async usd => {
            meters.push(usd);
            await t.ctx.s.db.query('UPDATE tasks SET cost_usd=cost_usd+$2 WHERE id=$1', [id, usd]);
            await t.ctx.day.recordSpend(id, usd);
        };
        const answer = 'The fixture editor is visible.';
        const editor = 'Editor — notes.txt';
        const meters = [];
        const initialUsage = (await t.ctx.day.now(owner)).now.cost_today;
        const capture = async (label, { reply = answer, store = artifactStore, shotError, bytes = png } = {}) => {
            const shot = { format: 'png', width: 32, height: 32, content_b64: bytes.toString('base64'),
                ...(label == null ? {} : { [WATCHING]: { surface: 'window', label, detail: 'Fixture detail must not be journaled' } }) };
            // The picture a look keeps goes to the owner's journal row only: read it there, not off the result.
            let picture = null;
            const day = { ...t.ctx.day, screen: async (...args) => (picture = await t.ctx.day.screen(...args)) };
            const result = await lookAtScreen(bea.subject, { machine: 'fixture', question: 'Fixture question must not be the label' }, {
                taskId: id, day, artifacts: store, meter, budgetLeft: () => 1, models: { chat: async () => {
                    if (reply instanceof Error) throw reply;
                    return { text: reply, cost_usd: 0.004 };
                } },
            }, { pcs: { screen: async () => shotError ? { error: shotError } : shot } });
            // As computer_screen hands it on: the window's name never in the JSON (text, event, script value).
            if (label) assert.ok(!JSON.stringify(result).includes(label), 'the screen result\'s JSON names no window');
            // Nor the picture of the owner's desk: the result, its data and its event carry no file (a shared run shows them).
            assert.ok(!('artifacts' in result) && !JSON.stringify(result).includes('/files/'), 'the screen result carries no picture');
            const out = normalize({ data: result, watching: result[WATCHING], sources: [] });
            assert.deepEqual(out.artifacts, []);
            await t.ctx.day.event(id, { kind: 'output', step: 'tool_result', tool: 'computer_screen',
                ...(out.watching ? { [WATCHING]: out.watching } : {}), ui_sources: out.sources, is_error: out.isError });
            return { ...out, pictures: picture ? [picture] : [] };
        };
        const first = await capture(editor);
        assert.equal(first.data.answer, answer);
        assert.deepEqual(first.sources, []);
        assert.equal(first.watching.label, editor);
        assert.equal(await looking(), editor);
        assert.equal((await pictures()).length, 1);
        const image = new URL(first.pictures[0].url).pathname;
        const bytes = await t.get(image, { as: bea });
        assert.equal(bytes.status, 200);
        assert.match(bytes.headers.get('content-type'), /^image\/webp/);
        assert.equal(bytes.headers.get('cache-control'), 'private, no-store');
        assert.equal(bytes.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(bytes.buffer.toString('ascii', 8, 12), 'WEBP');
        const page = await t.get('/you', { as: bea });
        assert.equal(page.status, 200, page.text);
        assert.equal(page.headers.get('cache-control'), 'private, no-store');
        assert.ok(page.text.includes('alt="Screen from this step" src="' + image + '"'));
        assert.match(page.text, /ay-looking/);
        assert.ok(page.text.includes(editor));
        assert.ok(!page.text.includes('Fixture detail must not be journaled') && !page.text.includes('Fixture question must not be the label'));
        const fragment = await t.get('/you?fragment=1', { as: bea });
        assert.ok(fragment.text.includes('alt="Screen from this step" src="' + image + '"'));
        assert.equal(fragment.headers.get('cache-control'), 'private, no-store');
        const ownOtherPage = await t.get('/you', { as: other });
        assert.ok(!ownOtherPage.text.includes(image) && !ownOtherPage.text.includes(editor), 'the other account’s own Day is distinct');
        assert.equal((await t.ctx.day.now('user:' + other.subject)).now.looking_at, null);
        const artId = image.split('/').pop();
        assert.equal(journalThumbnailPath(id, { media_id: artId }), '/api/v1/tasks/' + id + '/artifacts/' + artId);
        assert.equal(journalThumbnailPath(id, { mime: 'text/plain', url: image }), '');
        assert.equal(journalThumbnailPath(id, { mime: 'image/webp', url: '/assets/fixture.webp' }), '');

        // The already-held row and file stay singular, and all actual model calls still count once.
        const repeated = [await capture(editor), ...(await Promise.all([capture(editor), capture(editor)]))];
        assert.ok(repeated.every(e => e.data.answer === answer && e.pictures.length === 0));
        assert.equal((await pictures()).length, 1);
        assert.equal((await artifactStore.used()).files, 1);
        assert.equal((await screenSteps()).length, 1);
        assert.ok(Math.abs(Number((await screenSteps())[0].cost_usd) - 0.016) < 0.000001);
        assert.deepEqual(meters, [0.004, 0.004, 0.004, 0.004]);

        // Accepted text, blanks and transport errors are distinct. A blank is charged but doesn't replace Now.
        const blank = await capture('Blank Vision', { reply: '   ' });
        assert.equal(blank.data.answer, 'The vision model gave no answer.');
        assert.equal(blank.watching, null);
        assert.equal(blank.pictures.length, 0);
        assert.equal(await looking(), editor);
        assert.equal((await screenSteps()).length, 1);
        assert.deepEqual(meters, Array(5).fill(0.004));
        await assert.rejects(capture('Failed Vision', { reply: new Error('fixture model refusal') }), /fixture model refusal/);
        assert.equal((await capture('Failed Capture', { shotError: 'fixture screen unavailable' })).data.error, 'fixture screen unavailable');
        assert.equal((await screenSteps()).length, 1);
        assert.deepEqual(meters, Array(5).fill(0.004));

        // Older pages use the same authenticated local source as the server-rendered journal.
        await t.ctx.day.event(id, { kind: 'output', step: 'text', text: 'Fixture next journal entry' });
        const latest = (await t.ctx.day.journalPage(owner, '', 1))[0];
        const earlier = await api(bea, '/journal?limit=100&before=' + encodeURIComponent(latest.id));
        assert.equal(earlier.status, 200);
        assert.match(earlier.headers.get('cache-control'), /no-store/);
        assert.ok(earlier.json().items.some(j => j.thumbnail_src === image));
        assert.ok(!earlier.json().items.some(j => j.text === 'Fixture next journal entry'));
        assert.ok(!(await api(other, '/journal')).json().items.some(j => j.thumbnail_src === image));

        // Freeze the normal injected store clock: a valid unnamed look clears the previous label even in one millisecond.
        const later = t.ctx.s.now() + 1000;
        const wallClock = t.ctx.s.now;
        const newId = t.ctx.s.newId;
        t.ctx.s.now = () => later;
        // Descending valid suffixes witness the ordering bug deterministically, not by relying on timing.
        const stamp = require('openvibe-contracts').ids.ulid(later).slice(0, 10);
        const suffixes = ['Y', 'D', 'B', 'A', '0'];
        t.ctx.s.newId = kind => kind === 'ajr' ? 'ajr_' + stamp + suffixes.shift().repeat(16) : newId(kind);
        try {
            const unknown = await capture(null);
            assert.equal(unknown.data.answer, answer);
            assert.equal(unknown.pictures.length, 1);
            assert.equal(await looking(), null, 'a good unnamed capture clears an unrelated stale window');
            assert.equal((await capture(editor)).pictures.length, 1, 'returning to the earlier window is another step');
            assert.equal(await looking(), editor);
            const unavailable = await capture('No Storage Window', { store: { available: false } });
            assert.equal(unavailable.data.answer, answer);
            assert.equal(unavailable.pictures.length, 0);
            assert.equal(await looking(), 'No Storage Window');
            // A malformed synthetic image can still have a valid provider answer; no thumbnail is fabricated.
            const failed = await capture('Preview unavailable', { bytes: Buffer.from('not a fixture image') });
            assert.equal(failed.data.answer, answer);
            assert.equal(failed.pictures.length, 0);
            assert.equal(await looking(), 'Preview unavailable');
            const recovered = await capture('Preview unavailable');
            assert.equal(recovered.pictures.length, 1, 'a different picture of the same window is kept');
            assert.equal((await screenSteps()).filter(j => j.looking_at === 'Preview unavailable').length, 2, 'as a step of its own');
        } finally { t.ctx.s.now = wallClock; t.ctx.s.newId = newId; }

        // Unnamed identical captures are one step and one file, one after another or overlapping; a different picture
        // is a step of its own, and an unnamed repeat of a named picture never brings that name back.
        const otherPng = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#a63179' } }).png().toBuffer();
        const filesAt = (await artifactStore.used()).files;
        const stepsAt = (await screenSteps()).length;
        assert.equal((await capture(null, { bytes: otherPng })).pictures.length, 1);
        assert.equal(await looking(), null);
        const unnamedAgain = [await capture(null, { bytes: otherPng }), ...(await Promise.all([capture(null, { bytes: otherPng }), capture(null, { bytes: otherPng })]))];
        assert.ok(unnamedAgain.every(o => o.data.answer === answer && o.pictures.length === 0), 'a genuine unnamed repeat saves no file');
        assert.equal((await screenSteps()).length, stepsAt + 1, 'nor adds a row');
        assert.equal((await artifactStore.used()).files, filesAt + 1);
        assert.equal((await capture(null)).pictures.length, 1, 'a different unnamed picture is kept');
        assert.equal((await screenSteps()).length, stepsAt + 2);
        assert.equal((await capture('Same Window')).pictures.length, 1);
        assert.equal((await capture('Same Window', { bytes: otherPng })).pictures.length, 1, 'a new picture of the same window is kept');
        assert.equal((await screenSteps()).filter(j => j.looking_at === 'Same Window').length, 2);
        assert.equal((await capture(null, { bytes: otherPng })).pictures.length, 1, 'the same picture, now unnamed, is its own step');
        assert.equal(await looking(), null, 'and does not revive the window\'s name');
        assert.equal((await capture(null, { bytes: otherPng })).pictures.length, 0);
        assert.equal(await looking(), null);
        assert.equal((await screenSteps()).length, stepsAt + 5);
        assert.equal((await artifactStore.used()).files, filesAt + 5);
        assert.ok((await t.ctx.day.journalPage(owner, '', 100)).every(j => !j.thumbnail || !('capture' in j.thumbnail)), 'a reader never gets the capture hash');

        const failedStore = { available: true, save: async input => {
            await artifactStore.save(input);
            throw new Error('fixture thumbnail store interruption');
        } };
        const usedBefore = await artifactStore.used();
        const interrupted = await capture('Interrupted Preview', { store: failedStore });
        assert.equal(interrupted.data.answer, answer);
        assert.equal(interrupted.pictures.length, 0);
        assert.deepEqual(await artifactStore.used(), usedBefore, 'failed optional write rolls back instead of keeping an orphan');
        assert.equal(await looking(), 'Interrupted Preview');
        const refilled = await capture('Interrupted Preview');
        assert.equal(refilled.pictures.length, 1, 'a genuine repeat fills the picture its row could not keep');
        assert.equal((await screenSteps()).filter(j => j.looking_at === 'Interrupted Preview').length, 1, 'in the same row');

        const smallStore = createArtifactStore({ store: t.ctx.s, config: { ...t.config, artifacts: { maxFileBytes: 1024, maxTaskBytes: 1024 } }, taskId: id, requester: owner });
        const left = 1024 - (await smallStore.used()).bytes;
        await smallStore.save({ name: 'fixture-near-byte-cap.txt', mime: 'text/plain', bytes: Buffer.alloc(left - 1, 32) });
        const byteLimit = await capture('Byte Limit', { store: smallStore });
        assert.equal(byteLimit.data.answer, answer);
        assert.equal(byteLimit.pictures.length, 0);
        assert.equal((await smallStore.used()).bytes, 1023);
        assert.equal(await looking(), 'Byte Limit');

        for (let count = (await artifactStore.used()).files; count < 20; count++) {
            await artifactStore.save({ name: 'fixture-' + count + '.txt', mime: 'text/plain', bytes: 'inert' });
        }
        const quota = await capture('File Limit');
        assert.equal(quota.data.answer, answer);
        assert.equal(quota.pictures.length, 0);
        assert.equal((await artifactStore.used()).files, 20);
        assert.equal(await looking(), 'File Limit');
        assert.equal(meters.length, 23, 'every usable or blank paid answer is metered exactly once');
        assert.ok(Math.abs((await t.ctx.day.now(owner)).now.cost_today - initialUsage - 0.092) < 0.000001);

        // A result event as the run emits it: the window's name reaches the owner's journal, never the stored event,
        // its detail, the stream or a shared run's page; a plain field is dropped by the store too.
        const privateWindow = 'Payroll — private window';
        const runEvent = { kind: 'output', at: t.ctx.s.iso(), step: 'tool_result', tool: 'computer_browser', text: '{"done":true}', full_output: '{"done":true}',
            ui_sources: [], [WATCHING]: { surface: 'window', label: privateWindow, detail: '' }, watching: { surface: 'window', label: privateWindow, detail: '' } };
        const streamed = await store.appendEvent(t.ctx.s, id, runEvent);
        await t.ctx.day.event(id, runEvent);
        assert.equal(await looking(), privateWindow, 'the owner journal keeps the name');
        assert.ok(!JSON.stringify(streamed).includes(privateWindow), 'the streamed event names nothing');
        const stored = await t.ctx.s.db.many('SELECT body, ui_detail FROM task_events WHERE task_id=$1', [id]);
        assert.ok(!JSON.stringify(stored).includes(privateWindow), 'nor the stored event or its detail');
        assert.ok(!JSON.stringify(await store.eventsAfter(t.ctx.s, id, 0)).includes(privateWindow));
        await t.ctx.sharing.shares.setAudience({ subject: { type: 'user', id: bea.subject } }, { service: 'actor', kind: 'run', id }, 'link');
        const sharedRun = await t.get('/tasks/' + id, { as: other });
        assert.equal(sharedRun.status, 200, 'the shared run opens for another person');
        assert.ok(sharedRun.text.includes('task-events'));
        assert.ok(!sharedRun.text.includes(privateWindow), 'a shared run\'s page names no window');
        assert.ok(!sharedRun.text.includes(image) && !sharedRun.text.includes(artId), 'nor shows or links a picture of the owner\'s desk');
        assert.equal((await t.get(image, { as: other })).status, 404, 'and its file is refused to a share viewer');
        assert.equal((await t.get(image, { as: bea })).status, 200, 'while the owner still opens it');

        // A name or a progress line that carries a token is still shown, with the token redacted (PR #863 on #846).
        const token = 'ghp_' + 'Q'.repeat(36);
        await t.ctx.day.event(id, { kind: 'output', step: 'tool_result', tool: 'computer_browser',
            [WATCHING]: { surface: 'page', label: 'Settings ' + token, detail: '' } });
        assert.equal(await looking(), 'Settings [redacted]', 'the Now card names the page without its token');
        await t.ctx.day.event(id, { kind: 'output', step: 'text', text: 'Copied ' + token + ' into the form.' });
        const shown = await t.ctx.day.journalPage(owner, '', 100);
        assert.ok(shown.some((j) => j.looking_at === 'Settings [redacted]'), 'the journal keeps the redacted name');
        assert.ok(shown.some((j) => j.text === 'Copied [redacted] into the form.'), 'the progress line is redacted');
        assert.ok(!JSON.stringify(shown).includes(token) && !JSON.stringify(await t.ctx.day.now(owner)).includes(token));
        assert.ok(!JSON.stringify(await t.ctx.s.db.many('SELECT text FROM actor_day_journal WHERE task_id=$1', [id])).includes(token),
            'the stored progress line holds no token');

        // End by pausing (cancels the parked run): the named steps stay in the owner's journal.
        await api(bea, '/pause', {});
        const kept = (await t.ctx.day.journalPage(owner, '', 100)).find((j) => j.looking_at === editor);
        assert.ok(kept, 'the named step is kept after pause');
        console.log('watching now: named page, file, window, dedup, stripped address, privacy');
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
