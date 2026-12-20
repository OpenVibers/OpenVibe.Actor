'use strict';
/**
 * Shared scrollbars on Actor's chat pages (plan-chat-overhaul §4, the chat-page follow-up to agent pages):
 * the conversation page loads Shared's ov-scroll.js, and its capped scrollers — the canvas panels (wide and
 * phone), a finished run's replay step list, and the desk viewer's side list — are overlay scrollers.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    try {
        const kim = t.network.addUser('scroll-kim');

        await check('the chat page loads ov-scroll and marks its canvas, replay and viewer scrollers overlay', async () => {
            const page = await t.get('/chat', { as: kim });
            assert.strictEqual(page.status, 200, page.text.slice(0, 200));
            assert.match(page.text, /<script src="\/shared\/ov-scroll\.js(\?v=[0-9a-f]+)?"[^>]*><\/script>/, 'ov-scroll.js is loaded on the chat page');
            const chatPages = fs.readFileSync(path.join(__dirname, '..', 'server', 'http', 'chat-pages.js'), 'utf8');
            assert.strictEqual((chatPages.match(/class="cc-canvas-body" data-ov-scroll="overlay"/g) || []).length, 2, 'both canvas panels (wide and phone) are overlay scrollers');
            assert.ok(chatPages.includes('<ol class="ct-replay-steps" data-ov-scroll="overlay">'), 'the replay step list is an overlay scroller');
            const desks = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'desks.js'), 'utf8');
            assert.ok(desks.includes('<aside class="ct-viewer-side" data-ov-scroll="overlay">'), 'the desk viewer side list is an overlay scroller');
        });

        done();
    } catch (e) {
        console.error(e);
        process.exitCode = 1;
    }
})();
