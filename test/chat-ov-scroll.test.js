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
            const sheet = /<link id="ov-scroll-css" rel="stylesheet" href="\/shared\/ov-scroll\.css\?v=[0-9a-f]+">/g;
            const css = Array.from(page.text.matchAll(sheet));
            assert.equal(css.length, 1, 'the chat head loads one versioned stylesheet with the id Shared already uses');
            assert.ok(css[0].index < page.text.indexOf('<script src="/shared/ov-scroll.js'), 'CSS precedes deferred overlay measurement');
            const chatPages = fs.readFileSync(path.join(__dirname, '..', 'server', 'http', 'chat-pages.js'), 'utf8');
            assert.strictEqual((chatPages.match(/class="cc-canvas-body" data-ov-scroll="overlay"/g) || []).length, 1, 'the phone canvas body (the element its CSS actually scrolls) is an overlay scroller');
            assert.ok(chatPages.includes('<aside class="ovt-panel cc-canvas cc-canvas-wide" data-ov-scroll="overlay"'), 'the wide canvas ASIDE is the overlay scroller: thread.css makes the panel itself the sticky overflow-y:auto scroller at >=1180px, so marking the inner body hid a rail that never scrolls while the panel kept its native bar');
            assert.ok(chatPages.includes('<ol class="ct-replay-steps" data-ov-scroll="overlay" tabindex="0"'), 'the replay step list is a keyboard-reachable overlay scroller');
            const desks = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'desks.js'), 'utf8');
            assert.ok(desks.includes('<aside class="ct-viewer-side" data-ov-scroll="overlay" tabindex="0"'), 'the desk viewer side list is a keyboard-reachable overlay scroller');
        });

        done();
    } catch (e) {
        console.error(e);
        process.exitCode = 1;
    }
})();
