'use strict';
/**
 * Shared scrollbars on Actor's agent pages (plan-chat-overhaul §4: put data-ov-scroll on each site's strips and
 * lists): the agent pages load Shared's ov-scroll.js, and their capped <pre> blocks — the instructions an agent
 * runs on, an approval's exact request — are overlay scrollers, so the thin themed thumb floats over them
 * instead of a native bar taking width inside the panel.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const SAME = { 'sec-fetch-site': 'same-origin' };

(async () => {
    const t = await boot();
    try {
        const alice = t.network.addUser('scroll-alice');

        await check('an agent page loads ov-scroll and its instructions pre is an overlay scroller', async () => {
            const created = await t.get('/api/v1/agents', { as: alice, json: { name: 'Researcher', instructions: 'Research carefully.\n'.repeat(40), model: { engine: 'runtime', model: 'smart' } }, headers: SAME });
            assert.strictEqual(created.status, 201, created.text);
            const shared = await t.get(`/me/agents/${created.json().id}/share`, { as: alice, method: 'POST', headers: SAME });
            assert.strictEqual(shared.status, 303, shared.text);
            const shareId = String(shared.headers.get('location') || '').split('/').pop();
            assert.match(shareId, /^shv_/);
            const page = await t.get(`/voices/${shareId}`);
            assert.strictEqual(page.status, 200, page.text.slice(0, 200));
            assert.match(page.text, /<script src="\/shared\/ov-scroll\.js(\?v=[0-9a-f]+)?"[^>]*><\/script>/, 'ov-scroll.js is loaded on the agent page');
            assert.ok(page.text.includes('Its instructions'), 'the instructions panel is on the page');
            assert.match(page.text, /<pre class="pa-pre" data-ov-scroll="overlay">Research carefully\./, 'the instructions pre carries data-ov-scroll="overlay"');
        });

        done();
    } catch (e) {
        console.error(e);
        process.exitCode = 1;
    }
})();
