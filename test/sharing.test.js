'use strict';
/**
 * Sharing an agent's run (design 2026-11-06, visibility step 2): the one Share sheet (openvibe-sdk/share) and the
 * one check, canView, on the run's page, its turns, its details and its files.
 *
 *   - a new run is Only me; the Share button is its owner's;
 *   - Anyone with the link reads the conversation and its Details page, with no composer and no owner moves;
 *   - a reader gets one Ask your agent chip with the chat's clipped heading and the link they read it at, unsent,
 *     also on a follow-up shared on its own while the chat's first turn stays Only me, and the page loads the script
 *     that keeps an unsent draft in the reader's box (js/ask-keep-draft.js);
 *   - Specific people shows the gate, never the question or an answer, to somebody not on the list;
 *   - the person's default for new runs, and "apply to all", work.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const SAME = { 'sec-fetch-site': 'same-origin' };

(async () => {
    const t = await boot();
    const kim = t.network.addUser('kim');
    const bo = t.network.addUser('bo');
    const cy = t.network.addUser('cy');
    t.config.loop.selfReflections = 0;
    const s = t.ctx.s;

    const say = async (text, { as = kim, answer = 'Hetzner CX22 at €4.51 a month [E1].' } = {}) => {
        t.providers.state.script = [{ content: answer }];
        return await t.get('/chat', { as, form: { task: text }, headers: SAME });
    };
    const call = (pathname, o = {}) => {
        const { headers, ...rest } = o;
        return t.get(pathname, { ...rest, headers: { 'x-requested-with': 'ov-share', ...(headers || {}) } });
    };
    const share = (id, o = {}) => call(`/api/v1/run/${encodeURIComponent(id)}/share`, o);
    const setShare = async (id, body, as) => {
        const first = await share(id, { as });
        assert.strictEqual(first.status, 200, first.text);
        const etag = first.headers.get('etag');
        assert.ok(etag);
        return await share(id, { as, method: 'PUT', json: body, headers: { 'if-match': etag } });
    };
    const audienceRow = async (id) => await s.db.maybe(
        'SELECT audience FROM shares WHERE service = $1 AND kind = $2 AND resource_id = $3', ['actor', 'run', id]);

    try {
        let taskId;
        await check('a new run is Only me, and its page carries the Share button for its owner', async () => {
            const made = await say('What is the cheapest Hetzner VPS?');
            assert.strictEqual(made.status, 303, made.text);
            taskId = /^\/chat\/(tsk_[0-9A-Z]{26})/.exec(made.headers.get('location'))[1];
            await t.waitFor(taskId, ['succeeded']);
            assert.deepStrictEqual(await audienceRow(taskId), { audience: 'private' });
            const mine = await t.get(`/chat/${taskId}`, { as: kim });
            assert.strictEqual(mine.status, 200, mine.text);
            assert.ok(mine.text.includes('data-ov-share-sheet') && mine.text.includes('data-kind="run"'));
            assert.ok(mine.text.includes('ov-share.js'));
            const other = await t.get(`/chat/${taskId}`, { as: bo });
            assert.strictEqual(other.status, 404);
            assert.ok(!other.text.includes('Hetzner CX22'), 'never the answer');
        });

        await check('Anyone with the link reads the conversation and Details, with no composer and no owner moves', async () => {
            const saved = await setShare(taskId, { audience: 'link' }, kim);
            assert.strictEqual(saved.status, 200, saved.text);
            assert.strictEqual(saved.json().audience, 'link');
            const guest = await t.get(`/chat/${taskId}`);
            assert.strictEqual(guest.status, 200, guest.text);
            assert.ok(guest.text.includes('What is the cheapest Hetzner VPS?'));
            assert.ok(guest.text.includes('Hetzner CX22'));
            assert.ok(guest.text.includes('This run was shared with you'));
            assert.ok(!guest.text.includes('ovt-composer'), 'a reader cannot carry the run on');
            assert.ok(!guest.text.includes('name="task"'), 'no send box');
            const turn = await t.get(`/chat/turn/${taskId}`, { as: bo });
            assert.strictEqual(turn.status, 200, turn.text);
            const details = await t.get(`/tasks/${taskId}?view=details`);
            assert.strictEqual(details.status, 200, details.text);
            assert.ok(details.text.includes('What is the cheapest Hetzner VPS?'));
            assert.ok(details.text.includes('This run was shared with you'));
            assert.ok(!details.text.includes('action="/tasks/' + taskId + '/answer"'), 'no answer form for a reader');
        });

        await check('a reader gets one Ask your agent chip: the chat and its link, unsent, never the answer or an agent', async () => {
            const guest = await t.get(`/chat/${taskId}`);
            const asks = [...guest.text.matchAll(/data-ov-ask="([^"]*)"/g)].map((m) => m[1]);
            assert.strictEqual(asks.length, 1, 'one chip on the shared chat');
            const words = asks[0].replace(/&quot;/g, '"');
            assert.strictEqual(words, `About this chat shared with me, "What is the cheapest Hetzner VPS?" (${t.config.baseUrl}/chat/${taskId}): `);
            assert.ok(/<button [^>]*type="button" data-ov-ask=/.test(guest.text), 'a plain button: it fills the box, never posts');
            assert.ok(!words.includes('Hetzner CX22'), 'never the answer');
            assert.ok(!/@\w/.test(words), 'it names no agent: the one chosen in the Dock stays');
            assert.ok(guest.text.includes('Ask your agent'));
            assert.match(guest.text, /<script src="\/js\/ask-keep-draft\.js\?v=[^"]+" defer><\/script>/, 'an unsent draft in the reader\'s box is kept (test/ask-keep-draft.test.js)');
            // The script hears the chip only inside the note (public/js/ask-keep-draft.js CHIP): the one chip is there.
            assert.match(guest.text, /<div class="ct-shared-note"><p>[^<]*<\/p><button [^>]*data-ov-ask="[^"]*"/, 'the chip sits in the shared note');
            const mine = await t.get(`/chat/${taskId}`, { as: kim });
            assert.ok(!mine.text.includes('data-ov-ask'), 'its owner talks to Actor right there');
            assert.ok(!mine.text.includes('ask-keep-draft.js'), 'no chip, no script');
        });

        await check('on a follow-up shared on its own, the chip links that turn, never the private first one, under the clipped heading', async () => {
            const long = 'Which European VPS hosts give the most memory per euro for a small Postgres database today?';
            const made = await say(long);
            const firstId = /^\/chat\/(tsk_[0-9A-Z]{26})/.exec(made.headers.get('location'))[1];
            await t.waitFor(firstId, ['succeeded']);
            t.providers.state.script = [{ content: 'Netcup RS 1000 G11 [E1].' }];
            const follow = await t.get('/chat', { as: kim, form: { task: 'And with backups included?', parent: firstId }, headers: SAME });
            assert.strictEqual(follow.status, 303, follow.text);
            const followId = /^\/chat\/(tsk_[0-9A-Z]{26})/.exec(follow.headers.get('location'))[1];
            assert.notStrictEqual(followId, firstId, 'a follow-up is its own turn');
            await t.waitFor(followId, ['succeeded']);
            assert.deepStrictEqual(await audienceRow(firstId), { audience: 'private' });
            assert.strictEqual((await setShare(followId, { audience: 'link' }, kim)).status, 200);
            assert.strictEqual((await t.get(`/chat/${firstId}`)).status, 404, 'the first turn stays Only me');
            const guest = await t.get(`/chat/${followId}`);
            assert.strictEqual(guest.status, 200, guest.text);
            const heading = /<h1 class="ovt-title">([^<]*)<\/h1>/.exec(guest.text)[1].replace(/&quot;/g, '"');
            assert.ok(heading.endsWith('…') && heading.length === 60, heading);
            const asks = [...guest.text.matchAll(/data-ov-ask="([^"]*)"/g)].map((m) => m[1].replace(/&quot;/g, '"'));
            assert.strictEqual(asks.length, 1, 'one chip');
            assert.strictEqual(asks[0], `About this chat shared with me, "${heading}" (${t.config.baseUrl}/chat/${followId}): `);
            assert.ok(!asks[0].includes(firstId), 'never the private first turn\'s id');
            assert.ok(!asks[0].includes('Netcup'), 'never the answer');
        });

        await check('Specific people: on the list reads it, a stranger gets the gate and no question', async () => {
            const saved = await setShare(taskId, { audience: 'people', members: [{ name: 'bo', role: 'viewer' }] }, kim);
            assert.strictEqual(saved.status, 200, saved.text);
            assert.strictEqual(saved.json().audience, 'people');
            const member = await t.get(`/chat/${taskId}`, { as: bo });
            assert.strictEqual(member.status, 200, member.text);
            assert.ok(member.text.includes('Hetzner CX22'));
            const stranger = await t.get(`/chat/${taskId}`, { as: cy });
            assert.strictEqual(stranger.status, 404);
            assert.ok(stranger.text.includes('shared with specific people'));
            assert.ok(!stranger.text.includes('Hetzner CX22'), 'the gate never reveals an answer');
            const details = await t.get(`/tasks/${taskId}?view=details`, { as: cy });
            assert.strictEqual(details.status, 404);
            // The chip is the page's head and nothing more: whoever cannot read the chat gets no chip, no title, no link.
            assert.strictEqual((member.text.match(/data-ov-ask=/g) || []).length, 1, 'one chip for a person on the list');
            assert.ok(!stranger.text.includes('data-ov-ask') && !stranger.text.includes('ask-keep-draft.js'), 'no chip at the gate');
            assert.ok(!stranger.text.includes('cheapest Hetzner'), 'the gate never names the chat');
        });

        await check('a share taken back, or a share lookup that fails, leaves no chip: the chat and its link stay its owner\'s', async () => {
            assert.strictEqual((await setShare(taskId, { audience: 'link' }, kim)).status, 200);
            assert.ok((await t.get(`/chat/${taskId}`)).text.includes('data-ov-ask'), 'shared: the chip is there');
            assert.strictEqual((await setShare(taskId, { audience: 'private' }, kim)).status, 200);
            const after = await t.get(`/chat/${taskId}`);
            assert.strictEqual(after.status, 404);
            assert.ok(!after.text.includes('data-ov-ask') && !after.text.includes('cheapest Hetzner'), 'taken back: no chip, no title');
            assert.strictEqual((await setShare(taskId, { audience: 'link' }, kim)).status, 200);
            const canView = t.ctx.sharing.canView;
            t.ctx.sharing.canView = async () => { throw new Error('shares are down'); };
            try {
                const failed = await t.get(`/chat/${taskId}`);
                assert.notStrictEqual(failed.status, 200, 'a failed lookup is not a yes');
                assert.ok(!failed.text.includes('data-ov-ask') && !failed.text.includes('cheapest Hetzner'), 'a failed lookup shows no chip and no title');
            } finally { t.ctx.sharing.canView = canView; }
        });

        await check('the default applies to the next run, and "apply to all" moves the existing one', async () => {
            const saved = await t.get('/chat/defaults', { as: kim, form: { audience: 'public', apply_all: '1' }, headers: SAME });
            assert.strictEqual(saved.status, 303, saved.text);
            assert.deepStrictEqual(await audienceRow(taskId), { audience: 'public' });
            const guest = await t.get(`/chat/${taskId}`);
            assert.strictEqual(guest.status, 200);
            const next = await say('And the second cheapest?');
            const nextId = /^\/chat\/(tsk_[0-9A-Z]{26})/.exec(next.headers.get('location'))[1];
            assert.deepStrictEqual(await audienceRow(nextId), { audience: 'public' });
            const settings = await t.get('/chat/settings', { as: kim });
            assert.ok(settings.text.includes('New runs'), 'the default is in Settings now');
            assert.ok(!(await t.get('/chat', { as: kim })).text.includes('New runs'), 'not under the composer');
        });
    } finally {
        await t.close();
        done();
    }
})();
