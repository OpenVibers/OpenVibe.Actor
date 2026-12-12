'use strict';
// The Teach box (12-12, the owner's phone: "improve this system"): three short steps say how teaching works, and the
// way to teach is one choice of three cards (a browser, a whole desktop, words) instead of two desk buttons and a fold
// with the words hidden under it. The choice decides the lesson: words only from the words way, a start page only with a
// browser; an older form (kind, how, words alone) still works.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const personal = require('../server/agents/personal');
const teach = require('../server/teach');
const { wayOf } = require('../server/http/teach-ui');

const SAME = { 'sec-fetch-site': 'same-origin' };

(async () => {
    const t = await boot({});
    const s = t.ctx.s;
    const kim = t.network.addUser('kim-ways');
    const owner = `user:${kim.subject}`;
    const agent = (await personal.create(s, t.config, owner, { name: 'Poster', instructions: 'Post my clips.', mode: 'balanced', budget_per_run_usd: 0.05, daily_runs_max: 20, schedule: 'off', status: 'active' })).row;
    const lessonOf = async (form) => {
        const r = await t.get(`/me/agents/${agent.id}/teach`, { as: kim, method: 'POST', headers: SAME, redirect: 'manual', form });
        assert.strictEqual(r.status, 303, r.text);
        const id = /\/tasks\/(tsk_[0-9A-Z]+)/.exec(r.headers.get('location'))[1];
        const lesson = await teach.session(s, id);
        await t.waitFor(id).catch(() => null);
        return lesson;
    };
    try {
        await check('three steps say how it works; the way is one choice of three cards, a browser first', async () => {
            const page = await t.get(`/me/agents/${agent.id}?tab=teach`, { as: kim });
            const steps = [...page.text.matchAll(/<li><span class="tc-step-i"><svg[^>]*>[\s\S]*?<\/svg><\/span><span>([^<]+)<\/span><\/li>/g)].map((m) => m[1]);
            assert.deepStrictEqual(steps, ['You show it once, or tell it', 'It writes that down as a skill', 'It practices until it can do it alone']);
            const ways = [...page.text.matchAll(/<label class="tc-way"><input type="radio" name="show" value="([a-z]+)"( checked)?><span class="tc-way-i"><svg[^>]*>[\s\S]*?<\/svg><\/span><span class="tc-way-t"><b>([^<]+)<\/b>/g)].map((m) => `${m[2] ? '*' : ''}${m[1]}:${m[3]}`);
            assert.deepStrictEqual(ways, ['*browser:Show it in a browser', 'desktop:Show it on a desktop', 'words:Tell it in words']);
            assert.ok(!/Tell it in words instead/.test(page.text), 'no fold hiding the words');
            assert.ok(!/name="kind"/.test(page.text), 'no second desk choice');
        });

        await check('the chosen way decides the lesson', async () => {
            const desktop = await lessonOf({ what: 'Rename the files', show: 'desktop', url: 'https://example.com', words: 'left over in the hidden box', practice: 'off' });
            assert.deepStrictEqual([desktop.source, desktop.desk_kind, desktop.words], ['desk', 'desktop', null]);
            const browser = await lessonOf({ what: 'Post a clip', show: 'browser', url: 'https://x.com/compose/post', practice: 'off' });
            assert.deepStrictEqual([browser.source, browser.desk_kind, browser.start_url], ['desk', 'browser', 'https://x.com/compose/post']);
            const words = await lessonOf({ what: 'Search the shop', show: 'words', url: 'https://x.com', words: 'Open shop.example, type in the search box and press Enter.', practice: 'once' });
            assert.deepStrictEqual([words.source, words.start_url], ['words', null]);
            assert.match(words.words, /search box/);
        });

        await check('an older form still works: kind and how, or words alone', () => {
            assert.deepStrictEqual(wayOf({ kind: 'desktop' }), { kind: 'desktop', how: undefined });
            assert.deepStrictEqual(wayOf({ how: 'words', words: 'x' }), { kind: undefined, how: 'words' });
            assert.deepStrictEqual(wayOf({ show: 'words' }), { kind: 'browser', how: 'words' });
            assert.deepStrictEqual(wayOf({ show: 'nonsense', kind: 'browser' }), { kind: 'browser', how: undefined });
        });
    } finally {
        await done(t);
    }
})().catch((e) => { console.error(e); process.exit(1); });
