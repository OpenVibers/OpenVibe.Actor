'use strict';
/**
 * Shared scrollbars on Actor's compare pages (plan-chat-overhaul §4): both compare surfaces — the ways
 * comparison and the two-runs compare — load Shared's ov-scroll.js, and their capped answer panels
 * (cmp-answer, max-height with its own scroll) are overlay scrollers. The ways comparison's poll
 * swaps a card only when the server's revision of it (data-cmp-rev) changed.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    try {
        const kim = t.network.addUser('scroll-cmp');

        await check('compare pages load ov-scroll and their answer panels are overlay scrollers', async () => {
            const page = await t.get('/compare', { as: kim });
            assert.strictEqual(page.status, 200, page.text.slice(0, 200));
            assert.match(page.text, /<script src="\/shared\/ov-scroll\.js(\?v=[0-9a-f]+)?"[^>]*><\/script>/, 'ov-scroll.js is loaded on the compare pages');
            const comparePages = fs.readFileSync(path.join(__dirname, '..', 'server', 'http', 'compare-pages.js'), 'utf8');
            assert.ok(comparePages.includes('<div class="cmp-answer" data-ov-scroll="overlay">'), 'the ways-compare answer panel is an overlay scroller');
            assert.ok(comparePages.includes("sharedScripts: ['ov-scroll.js']"), 'the compare page shell loads ov-scroll');
            const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'http', 'pages.js'), 'utf8');
            assert.ok(pages.includes('<div class="cmp-answer prose" data-ov-scroll="overlay">'), 'the two-runs compare answer panel is an overlay scroller');
            const taskCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'task.css'), 'utf8');
            assert.ok(/\.cmp-answer \{ max-height: 28rem; overflow-y: auto;/.test(taskCss), 'the two-runs page caps its answer panels (its own stylesheet — compare.css never loads there), so the overlay has a scroller to float over');
            const compareJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'compare.js'), 'utf8');
            assert.ok(compareJs.includes("getAttribute('data-cmp-rev')") && compareJs.includes('replaceWith'), 'the poll swaps a card only when its server revision changed');
            assert.ok(!/innerHTML\s*!==|!==\s*next\.innerHTML|stripRails/.test(compareJs), 'the poll never compares a live card (decorated by ov-scroll and the navbar) with the server\u2019s HTML: that rebuilt cards every poll');
            assert.ok(/OpenVibeScroll\.scan\(/.test(compareJs), 'a swapped card gets its rail again at once');
            assert.ok(pages.includes("body: comparePage(rowA, rowB, cmp, { spansA, spansB }),\n        });") && pages.includes("sharedScripts: ['ov-scroll.js']"), 'the two-runs compare page loads ov-scroll');
        });

        await check('each ways-compare card carries a revision of what the server drew: stable across polls, a hash of the card', async () => {
            const r = await t.get('/api/v1/comparisons', { as: kim, headers: { 'sec-fetch-site': 'same-origin' }, json: { task: 'Which framework fits?', engines: [{ kind: 'model' }, { kind: 'decisions' }] } });
            assert.strictEqual(r.status, 201, r.text);
            const cmp = r.json();
            for (const x of cmp.sides) await t.waitFor(x.task_id);
            const cards = (text) => [...text.matchAll(/<article class="(cmp-side[^"]*)" data-cmp-rev="([0-9a-f]{16})">([\s\S]*?)<\/article>/g)].map((m) => ({ cls: m[1], rev: m[2], inner: m[3] }));
            const first = await t.get(`/compare/${cmp.id}`, { as: kim });
            assert.strictEqual(first.status, 200);
            const a = cards(first.text);
            assert.strictEqual(a.length, cmp.sides.length, 'every card has its data-cmp-rev: ' + first.text.slice(first.text.indexOf('cmp-sides'), first.text.indexOf('cmp-sides') + 300));
            const b = cards((await t.get(`/compare/${cmp.id}`, { as: kim })).text);
            assert.deepStrictEqual(b.map((x) => x.rev), a.map((x) => x.rev), 'an unchanged side keeps its revision from one poll to the next');
            for (const x of a) {
                const want = crypto.createHash('sha256').update(`${x.cls}\n${x.inner}`).digest('hex').slice(0, 16);
                assert.strictEqual(x.rev, want, 'the revision covers the whole card (its class and everything inside), so any change to a side changes it');
            }
            assert.notStrictEqual(a[0].rev, a[1].rev, 'two different sides have different revisions');
        });

        done();
    } catch (e) {
        console.error(e);
        process.exitCode = 1;
    }
})();
