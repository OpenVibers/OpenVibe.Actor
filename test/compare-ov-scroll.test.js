'use strict';
/**
 * Shared scrollbars on Actor's compare pages (plan-chat-overhaul §4): both compare surfaces — the ways
 * comparison and the two-runs compare — load Shared's ov-scroll.js, and their capped answer panels
 * (cmp-answer, max-height with its own scroll) are overlay scrollers.
 */
const assert = require('assert');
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
            assert.ok(compareJs.includes('.ovs-rail') && compareJs.includes('ovs-host') && compareJs.includes('replaceWith'), 'the poll swaps cards per-card, comparing HTML with ov-scroll\u2019s rail, host classes and inline position stripped');
            assert.ok(!compareJs.includes('nextSides.innerHTML !== sides.innerHTML'), 'the poll no longer compares live DOM (rails inside) against server HTML — that rebuilt every card every poll');
            assert.ok(pages.includes("body: comparePage(rowA, rowB, cmp, { spansA, spansB }),\n        });") && pages.includes("sharedScripts: ['ov-scroll.js']"), 'the two-runs compare page loads ov-scroll');
        });

        done();
    } catch (e) {
        console.error(e);
        process.exitCode = 1;
    }
})();
