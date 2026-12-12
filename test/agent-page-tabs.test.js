'use strict';
// An agent's page in parts (12-12, the owner's phone: "page way too long, hide in tabs"): the shared kit tabs over six
// panels, one open at a time from ?tab= (no script needed), the glance tiles opening the part they count, and every part
// still on the page (a form's redirect to #memory finds it; agent-tabs.js opens its tab).
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const SAME = { 'sec-fetch-site': 'same-origin' };
const TABS_JS = require('fs').readFileSync(require('path').join(__dirname, '../public/js/agent-tabs.js'), 'utf8');

(async () => {
    const t = await boot();
    try {
        const a = t.network.addUser('tabs-a');
        const create = await t.get('/me/agents', { as: a, form: { name: 'Tabbed', instructions: 'Help me.', mode: 'balanced', budget_per_run_usd: '0.02', daily_runs_max: '2', schedule: 'off', schedule_at: '', schedule_dow: '', status: 'active' }, headers: SAME });
        assert.strictEqual(create.status, 303);
        const id = create.headers.get('location').split('/').pop();
        const panels = (text) => [...text.matchAll(/<div class="pa-tabpanel" id="pa-tab-([a-z]+)" role="tabpanel" data-pa-tab="[a-z]+"( hidden)?>/g)].map((m) => `${m[1]}${m[2] ? '' : '*'}`);

        await check('six parts under the kit tabs; Runs open first, the others hidden', async () => {
            const page = await t.get(`/me/agents/${id}`, { as: a });
            assert.strictEqual(page.status, 200);
            assert.match(page.text, /<nav class="ovk-tabs" aria-label="Tabbed: sections">/);
            for (const [key, label] of [['run', 'Runs'], ['teach', 'Teach'], ['trust', 'Trust'], ['memory', 'Memory'], ['connect', 'Connect'], ['settings', 'Settings']])
                assert.match(page.text, new RegExp(`href="\\?tab=${key}"[^>]*>(?:<[^>]+>)*.*?<span>${label}</span>`), `the ${label} tab`);
            assert.match(page.text, /href="\?tab=run" aria-current="page"/, 'Runs is the open tab');
            assert.deepStrictEqual(panels(page.text), ['run*', 'teach', 'trust', 'memory', 'connect', 'settings']);
            assert.ok(!page.text.includes('class="pa-jump"'), 'no strip of jump links over the page');
            assert.match(page.text, /<script src="\/js\/agent-tabs\.js\?v=[^"]+" defer><\/script>/);
        });

        await check('agent-tabs.js stays out of the way on pages without parts (Your agents, Approvals wear plain link tabs)', () => {
            assert.match(TABS_JS, /if \(!panels\.length \|\| !nav\) return;/);
            assert.match(TABS_JS, /\.pa-tabpanel\[data-pa-tab\]/);
        });

        await check('?tab= opens a part on the server; every part stays on the page for its #links', async () => {
            const mem = await t.get(`/me/agents/${id}?tab=memory`, { as: a });
            assert.deepStrictEqual(panels(mem.text), ['run', 'teach', 'trust', 'memory*', 'connect', 'settings']);
            assert.match(mem.text, /href="\?tab=memory" aria-current="page"/);
            const inPanel = (text, name, needle) => { const at = text.indexOf(`id="pa-tab-${name}"`); const next = text.indexOf('class="pa-tabpanel"', at + 10); return text.slice(at, next < 0 ? undefined : next).includes(needle); };
            assert.ok(inPanel(mem.text, 'memory', 'id="memory"'), 'memory in Memory');
            assert.ok(inPanel(mem.text, 'teach', 'id="skills"'), 'skills in Teach');
            assert.ok(inPanel(mem.text, 'trust', 'id="level"') && inPanel(mem.text, 'trust', 'id="always"'), 'trust and allows in Trust');
            assert.ok(inPanel(mem.text, 'connect', 'id="wake"') && inPanel(mem.text, 'connect', 'id="channels"'), 'wake and channels in Connect');
            assert.ok(inPanel(mem.text, 'run', 'id="runs"'), 'runs in Runs');
            assert.ok(inPanel(mem.text, 'settings', 'id="settings"'), 'settings in Settings');
            const bogus = await t.get(`/me/agents/${id}?tab=nope`, { as: a });
            assert.deepStrictEqual(panels(bogus.text)[0], 'run*', 'an unknown tab opens Runs');
        });

        await check('the glance tiles open the part they count', async () => {
            const page = await t.get(`/me/agents/${id}`, { as: a });
            for (const [tab, hash] of [['run', 'runs'], ['trust', 'always'], ['trust', 'decisions'], ['teach', 'skills'], ['memory', 'memory']])
                assert.ok(page.text.includes(`href="?tab=${tab}#${hash}"`), `${hash} → ${tab}`);
        });
    } finally { await done(t); }
})().catch((e) => { console.error(e); process.exit(1); });
