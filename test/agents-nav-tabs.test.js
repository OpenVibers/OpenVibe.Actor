'use strict';
// The pages a person keeps their agents with (12-12, the owner's phone on /me/agents: "use shared tab system" for the
// old "Approvals · Memory · Skills" link line; and the standing job templates: "icons! improve design"). Your agents,
// Approvals, Memory and Skills wear one kit tab bar, each with its own tab current and Approvals counting what waits;
// Skills signed out stays the public catalogue without it; each standing job has its own glyph and a clock line.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const approvals = require('../server/agents/approvals');
const { agentsNav, SECTIONS } = require('../server/render/agents-nav');

(async () => {
    const t = await boot();
    try {
        const a = t.network.addUser('nav-a');
        const owner = `user:${a.subject}`;
        const bar = (text) => {
            const m = /<nav class="ovk-tabs" aria-label="Your agents">([\s\S]*?)<\/nav>/.exec(text);
            if (!m) return null;
            return [...m[1].matchAll(/<a href="([^"]+)"( aria-current="page")?>[\s\S]*?<span>([^<]+)<\/span>(?:<span class="ovk-tab-n">(\d+) waiting<\/span>)?<\/a>/g)]
                .map((x) => `${x[2] ? '*' : ''}${x[3]}${x[4] ? `(${x[4]})` : ''}@${x[1]}`);
        };

        await check('the four agent pages wear one tab bar, each its own tab current', async () => {
            const want = (cur) => ['Agents@/me/agents', 'Approvals@/me/approvals', 'Memory@/memory', 'Skills@/skills'].map((x) => (x.startsWith(cur) ? `*${x}` : x));
            for (const [path, cur] of [['/me/agents', 'Agents'], ['/me/approvals', 'Approvals'], ['/memory', 'Memory'], ['/skills', 'Skills']]) {
                const page = await t.get(path, { as: a });
                assert.strictEqual(page.status, 200, path);
                assert.deepStrictEqual(bar(page.text), want(cur), path);
                assert.strictEqual((page.text.match(/aria-label="Your agents"/g) || []).length, 1, `${path}: one bar`);
            }
            const agents = await t.get('/me/agents', { as: a });
            assert.ok(!agents.text.includes('class="ac-links"'), 'the old link line is gone');
        });

        await check('Approvals counts what waits, on every page of the bar', async () => {
            const me = await t.get('/me/agents', { as: a });
            assert.ok(bar(me.text).every((x) => !x.includes('(')), 'nothing waiting, no count');
            await approvals.request(t.ctx.s, { owner, kind: 'codes.task', summary: 'Fix the build', payload: { task: 'x' } });
            await approvals.request(t.ctx.s, { owner, kind: 'codes.task', summary: 'Fix the tests', payload: { task: 'y' } });
            for (const path of ['/me/agents', '/me/approvals', '/memory', '/skills']) {
                const page = await t.get(path, { as: a });
                assert.ok(bar(page.text).some((x) => /^\*?Approvals\(2\)@/.test(x)), `${path}: ${bar(page.text)}`);
            }
        });

        await check('agentsNav: four links, one current, the count only above zero', () => {
            assert.deepStrictEqual(SECTIONS.map((x) => x.href), ['/me/agents', '/me/approvals', '/memory', '/skills']);
            assert.deepStrictEqual(bar(agentsNav('memory', { waiting: 3 })), ['Agents@/me/agents', 'Approvals(3)@/me/approvals', '*Memory@/memory', 'Skills@/skills']);
            assert.ok(agentsNav('memory', { waiting: 3 }).includes('>3 waiting<'), 'the count says what it counts');
            assert.ok(!agentsNav('agents', { waiting: 0 }).includes('ovk-tab-n'));
            assert.ok(!agentsNav('agents', { waiting: 'x' }).includes('ovk-tab-n'));
        });

        await check('the codex notes of 12-12: approvals first, a way to teach a skill, settings said once', async () => {
            // #626: one sentence, then the queue; the rules folded under it.
            const ap = await t.get('/me/approvals', { as: a });
            const lede = /<p class="pa-lede">([^<]+)<\/p>/.exec(ap.text);
            assert.strictEqual(lede && lede[1], 'What your agents asked to do while you were away. Nothing runs until you say yes.');
            const queue = Math.max(ap.text.indexOf('class="pa-cards"'), ap.text.indexOf('Nothing to approve'));
            assert.ok(queue > 0 && queue < ap.text.indexOf('How approvals work'), 'the queue before the rules');
            // #627: signed in with no skill of their own, the way to teach one.
            const sk = await t.get('/skills', { as: a });
            assert.match(sk.text, /Teach your agents a skill[\s\S]*href="\/me\/agents"[^>]*>[\s\S]*?Choose an agent to teach/);
            // #629: Settings is said once, with no stray New chat plus.
            const st = await t.get('/chat/settings', { as: a });
            if (st.status === 200) {
                assert.ok(!/<h1>Settings<\/h1>/.test(st.text), 'no second Settings heading');
                assert.strictEqual((st.text.match(/>Settings</g) || []).length <= 3, true, 'the head, the sidebar row, the title: no more');
            }
        });

        await check('Skills signed out is the public catalogue, without the bar', async () => {
            const page = await t.get('/skills');
            assert.strictEqual(page.status, 200);
            assert.strictEqual(bar(page.text), null);
            assert.match(page.text, /<a href="\/me\/agents">Your agents<\/a>/, 'the way to Your agents stays in the foot');
        });

        await check('each standing job has its own glyph, and says when it runs beside a clock', async () => {
            const page = await t.get('/me/agents', { as: a });
            const cards = [...page.text.matchAll(/<a class="pa-template[^"]*" href="\/me\/agents\?template=([a-z-]+)#create"[^>]*><span class="pa-template-i"><svg class="ovk-i"[^>]*>([\s\S]*?)<\/svg><\/span><strong>([^<]+)<\/strong><span class="pa-template-line">[^<]+<\/span><small class="pa-template-when"><svg class="ovk-i"[^>]*>[\s\S]*?<\/svg>([^<]+)<\/small>/g)];
            assert.deepStrictEqual(cards.map((c) => c[1]), ['job-search', 'research-brief', 'price-watch', 'morning-briefing', 'make-something']);
            assert.strictEqual(new Set(cards.map((c) => c[2])).size, 5, 'five different glyphs');
            assert.match(cards[0][4], /^Every day at 08:00/);
            const chosen = await t.get('/me/agents?template=price-watch', { as: a });
            assert.match(chosen.text, /class="pa-template is-chosen" href="\/me\/agents\?template=price-watch#create" aria-current="true"/);
            assert.match(chosen.text, /<summary><h2><svg class="ovk-i"[^>]*>[\s\S]*?<\/svg>Create: Price watch<\/h2>/);
        });
    } finally {
        await done(t);
    }
})().catch((e) => { console.error(e); process.exit(1); });
