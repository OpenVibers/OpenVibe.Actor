'use strict';
/**
 * The connectors (plan §Z.6): the groups of tools a person and the owner can switch off.
 *
 * - every tool module names its connector, or is one of the documented core tools;
 * - the manifest's defaults: reads and writes on; sends, spends and secrets (saved logins) off;
 * - the owner's switch beats the person's, and a connector the owner turned off is off for everyone;
 * - a person's own switch hides the tools of that connector and refuses to run them;
 * - the owner's daily cap counts the calls of one person per UTC day and refuses past it;
 * - both APIs keep their guard: a person may not change the owner's switches, and another person's rows are
 *   never read;
 * - both pages render: the person's Connectors section on their Settings page, and the owner's own page.
 */
const assert = require('assert');
const path = require('path');
const { boot, check, done } = require('./helpers/boot');
const { statedRates } = require('./helpers/stated-rates');
const connectors = require('../server/runtime/connectors');
const { createRegistry } = require('../server/runtime/tools');

const TOOLS_DIR = path.join(__dirname, '..', 'server', 'runtime', 'tools');
const note = (out) => String((out && out.text) || '');
// A write made with the session cookie must come from this site (the house rule).
const SAME_SITE = { 'sec-fetch-site': 'same-origin' };

(async () => {
    const t = await boot();
    const s = t.ctx.s;
    const registry = t.ctx.registry;

    await check('Spending is about spending your Vibes, approved by you, not about tips (12-11, the owner: "just that part … is weird with the tips")', async () => {
        const money = connectors.manifest().find((c) => c.id === 'money');
        assert.ok(money, 'in the list');
        assert.strictEqual(money.default, false, 'off until the person turns it on');
        assert.match(money.what, /spend your Vibes/);
        assert.match(money.what, /approve each payment/);
        assert.ok(!/tip/i.test(money.what), 'no tip framing');
        assert.strictEqual(connectors.spendingPaused(), false, 'not paused');
    });

    await check('every tool module names a connector of the manifest, or is one of the documented core tools', async () => {
        const reg = createRegistry({ dir: TOOLS_DIR, strict: true, log: { warn() {} } });
        const core = reg.tools.filter((tool) => tool.connector == null).map((tool) => tool.name).sort();
        for (const tool of reg.tools) {
            assert.ok(tool.connector == null || connectors.isConnectorId(tool.connector),
                `${tool.name} names the connector "${tool.connector}", which is not in the manifest`);
        }
        assert.deepStrictEqual(core, [...connectors.CORE_TOOLS].sort());
        // Every connector of the manifest has at least one tool.
        const used = new Set(reg.tools.map((tool) => tool.connector).filter(Boolean));
        for (const id of ['openvibe', 'tools', 'computers', 'robots', 'codes', 'space', 'phone', 'schedules', 'money', 'logins', 'files', 'email', 'shared_nodes']) {
            assert.ok(used.has(id), `no tool names the connector ${id}`);
        }
        // An unknown connector is a problem with the module, like a bad scope.
        const { validateTool } = require('../server/runtime/tools');
        const bad = validateTool({ name: 'x_tool', description: 'x', input: { type: 'object' }, scope: 'public', connector: 'nope', run: () => ({}) });
        assert.strictEqual(bad.length, 1, bad.join('; '));
        assert.match(bad[0], /connector/);
        assert.deepStrictEqual(validateTool({ name: 'x_tool', description: 'x', input: { type: 'object' }, scope: 'public', connector: 'files', run: () => ({}) }), []);
    });

    await check('the manifest is whole, and sends and spends are off until the person turns them on', async () => {
        const list = connectors.manifest();
        for (const c of list) {
            assert.deepStrictEqual(Object.keys(c).sort(), ['default', 'id', 'name', 'risk', 'service', 'what']);
            assert.ok(['reads', 'writes', 'sends', 'spends', 'secrets'].includes(c.risk), c.id);
            assert.strictEqual(typeof c.default, 'boolean');
            assert.ok(c.name && c.service && c.what, c.id);
        }
        const ids = list.map((c) => c.id);
        for (const id of ['files', 'email', 'shared_nodes']) assert.ok(ids.includes(id), id);
        for (const c of list) {
            if (c.risk === 'sends' || c.risk === 'spends' || c.risk === 'secrets') assert.strictEqual(c.default, false, c.id);
            else assert.strictEqual(c.default, true, c.id);
        }
        assert.strictEqual(list.find((c) => c.id === 'money').default, false);
        assert.strictEqual(list.find((c) => c.id === 'email').default, false);
        assert.strictEqual(list.find((c) => c.id === 'logins').default, false, 'saved logins wait for the person');
    });

    await check('a connector that is off is left out of the tools and refused when it is called', async () => {
        const reg = createRegistry({ dir: TOOLS_DIR, strict: true, log: { warn() {} } });
        const config = t.config;
        const requester = 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT';
        const state = { off: new Set(['openvibe']), connectors: {}, take: async () => ({ ok: true, used: 0 }) };
        const names = reg.definitions({ config, requester, connectorSwitches: state }).map((d) => d.function.name);
        assert.ok(!names.includes('weather_now') && !names.includes('search_web'), 'the tools of an off connector are not offered');
        assert.ok(names.includes('calculate'), 'the core tools stay');
        const out = await reg.run('weather_now', { place: 'Berlin' }, { config, requester, connectorSwitches: state });
        assert.strictEqual(out.isError, true);
        assert.match(note(out), /is off for your agent/);
        assert.match(note(out), /Settings → Connectors/);
        // The same tool runs when the connector is on.
        const on = { off: new Set(), connectors: {}, take: async () => ({ ok: true, used: 0 }) };
        assert.ok(reg.definitions({ config, requester, connectorSwitches: on }).map((d) => d.function.name).includes('weather_now'));
    });

    await check('the daily cap refuses the call past the limit', async () => {
        const reg = createRegistry({ dir: TOOLS_DIR, strict: true, log: { warn() {} } });
        const requester = 'user:usr_01JAB2C3D4E5F6G7H8J9K0MNPT';
        const state = { off: new Set(), connectors: { openvibe: { cap: 2 } }, take: async () => ({ ok: false, used: 2 }) };
        const out = await reg.run('weather_now', { place: 'Berlin' }, { config: t.config, requester, connectorSwitches: state });
        assert.strictEqual(out.isError, true);
        assert.match(note(out), /all 2 calls of today/);
    });

    const owner = t.network.addUser('owner', { isOwner: true });
    const kim = t.network.addUser('kim');
    const nora = t.network.addUser('nora');
    const kimReq = `user:${kim.subject}`;
    const noraReq = `user:${nora.subject}`;

    await check("the person's own list: the defaults, and the switches the person changes", async () => {
        const first = await t.get('/api/v1/me/connectors', { as: kim });
        assert.strictEqual(first.status, 200, first.text.slice(0, 200));
        const list = first.json().connectors;
        assert.strictEqual(list.length, connectors.manifest().length);
        const byId = new Map(list.map((c) => [c.id, c]));
        assert.strictEqual(byId.get('money').enabled, false, 'spending is off until the person turns it on');
        assert.strictEqual(byId.get('email').enabled, false);
        assert.strictEqual(byId.get('openvibe').enabled, true);
        assert.strictEqual(byId.get('openvibe').risk_text, 'reads your things');

        const saved = await t.get('/api/v1/me/connectors', {
            as: kim, method: 'PUT', json: { connectors: [{ id: 'openvibe', enabled: false }] }, headers: SAME_SITE,
        });
        assert.strictEqual(saved.status, 200, saved.text.slice(0, 200));
        assert.strictEqual(saved.json().connectors.find((c) => c.id === 'openvibe').enabled, false);

        // Their tools are gone and refused.
        const state = await connectors.load(s, { requester: kimReq });
        const names = registry.definitions({ requester: kimReq, config: t.config, connectorSwitches: state }).map((d) => d.function.name);
        assert.ok(!names.includes('weather_now'), 'the tools of a connector the person turned off are not offered');
        const out = await registry.run('weather_now', { place: 'Berlin' }, { requester: kimReq, config: t.config, connectorSwitches: state });
        assert.match(note(out), /is off for your agent/);

        // Another person's rows are never read: nora still has it.
        const other = await t.get('/api/v1/me/connectors', { as: nora });
        assert.strictEqual(other.json().connectors.find((c) => c.id === 'openvibe').enabled, true);
        const otherState = await connectors.load(s, { requester: noraReq });
        assert.ok(registry.definitions({ requester: noraReq, config: t.config, connectorSwitches: otherState }).map((d) => d.function.name).includes('weather_now'));
    });

    await check("the owner's switch beats the person's, and a connector off for everyone says so", async () => {
        // The owner turns a connector off for everyone.
        const off = await t.get('/api/v1/admin/connectors', {
            as: owner, method: 'PUT', json: { connectors: [{ id: 'openvibe', enabled: false }] }, headers: SAME_SITE,
        });
        assert.strictEqual(off.status, 200, off.text.slice(0, 200));
        assert.strictEqual(off.json().connectors.find((c) => c.id === 'openvibe').enabled, false);

        // The person had turned it off as well; the owner's switch is the one that counts.
        const view = await t.get('/api/v1/me/connectors', { as: kim });
        const row = view.json().connectors.find((c) => c.id === 'openvibe');
        assert.strictEqual(row.off_for_everyone, true);
        assert.strictEqual(row.enabled, false);

        // The owner turns it back on: the person's own switch (off) is what counts again.
        await t.get('/api/v1/admin/connectors', {
            as: owner, method: 'PUT', json: { connectors: [{ id: 'openvibe', enabled: true }] }, headers: SAME_SITE,
        });
        const again = await t.get('/api/v1/me/connectors', { as: kim });
        const back = again.json().connectors.find((c) => c.id === 'openvibe');
        assert.strictEqual(back.off_for_everyone, false);
        assert.strictEqual(back.enabled, false, 'the person\'s own switch still says off');
        assert.strictEqual(back.person_enabled, false);
    });

    await check('the daily cap counts the calls of one person per day', async () => {
        await t.get('/api/v1/admin/connectors', {
            as: owner, method: 'PUT', json: { connectors: [{ id: 'openvibe', enabled: true, daily_cap: 2 }] }, headers: SAME_SITE,
        });
        const state = await connectors.load(s, { requester: kimReq });
        assert.strictEqual(state.connectors.openvibe.cap, 2);
        const first = await state.take('openvibe', 2);
        assert.strictEqual(first.ok, true);
        const second = await state.take('openvibe', 2);
        assert.strictEqual(second.ok, true);
        const third = await state.take('openvibe', 2);
        assert.strictEqual(third.ok, false, 'the third call of the day is refused');
        // Another person's own day is not touched by kim's calls.
        const other = await connectors.load(s, { requester: noraReq });
        assert.strictEqual((await other.take('openvibe', 2)).ok, true);
        // The owner's list says what the limit is.
        const list = await t.get('/api/v1/admin/connectors', { as: owner });
        assert.strictEqual(list.json().connectors.find((c) => c.id === 'openvibe').daily_cap, 2);
    });

    await check('both APIs keep their guard', async () => {
        const anon = await t.get('/api/v1/me/connectors');
        assert.strictEqual(anon.status, 401, anon.text.slice(0, 200));
        const notOwner = await t.get('/api/v1/admin/connectors', { as: kim });
        assert.strictEqual(notOwner.status, 403, notOwner.text.slice(0, 200));
        assert.strictEqual(notOwner.json().code, 'actor.connector.forbidden');
        const refused = await t.get('/api/v1/admin/connectors', {
            as: kim, method: 'PUT', json: { connectors: [{ id: 'money', enabled: false }] }, headers: SAME_SITE,
        });
        assert.strictEqual(refused.status, 403, refused.text.slice(0, 200));
        // The owner's switches did not change.
        const list = await t.get('/api/v1/admin/connectors', { as: owner });
        assert.strictEqual(list.json().connectors.find((c) => c.id === 'money').enabled, true);
        // A bad request is refused in the house shape.
        const bad = await t.get('/api/v1/me/connectors', { as: kim, method: 'PUT', json: { connectors: [{ id: 'nope', enabled: true }] }, headers: SAME_SITE });
        assert.strictEqual(bad.status, 422, bad.text.slice(0, 200));
        assert.strictEqual(bad.json().code, 'actor.connector.invalid');
        const bad2 = await t.get('/api/v1/me/connectors', { as: kim, method: 'PUT', json: { connectors: [{ id: 'files', enabled: 'yes' }] }, headers: SAME_SITE });
        assert.strictEqual(bad2.status, 422, bad2.text.slice(0, 200));
    });

    await check('both pages render', async () => {
        // The owner turns one connector off for everyone: the person's page says so and offers no switch.
        await t.get('/api/v1/admin/connectors', {
            as: owner, method: 'PUT', json: { connectors: [{ id: 'email', enabled: false }] }, headers: SAME_SITE,
        });
        const settings = await t.get('/chat/settings', { as: kim });
        assert.strictEqual(settings.status, 200, settings.text.slice(0, 200));
        assert.match(settings.text, /Connectors/);
        assert.match(settings.text, /OpenVibe search/);
        assert.match(settings.text, /c_openvibe/, 'the switches of the connectors');
        assert.match(settings.text, /Off for everyone/, 'a connector the owner turned off');
        // Its sidebar works: the page loads the scripts that open and collapse it, as the chat page does (2026-11-19, the
        // owner's screenshot: the sidebar button was "broken when on settings").
        assert.match(settings.text, /data-ovk-sidebar-open/, 'the sidebar button is there');
        assert.match(settings.text, /\/shared\/kit-web\.js/, 'and the script that opens it');
        assert.match(settings.text, /\/shared\/ov-thread\.js/, 'and the one that collapses it');

        // The person's own form saves the switch.
        const saved = await t.get('/chat/connectors', { as: kim, method: 'POST', form: { c_openvibe: '0' }, headers: { 'sec-fetch-site': 'same-origin' } });
        assert.strictEqual(saved.status, 303, saved.text.slice(0, 200));
        const after = await t.get('/api/v1/me/connectors', { as: kim });
        assert.strictEqual(after.json().connectors.find((c) => c.id === 'openvibe').enabled, false);

        // The owner's own page.
        const ownerPage = await t.get('/owner/connectors', { as: owner });
        assert.strictEqual(ownerPage.status, 200, ownerPage.text.slice(0, 200));
        assert.match(ownerPage.text, /Connectors/);
        assert.match(ownerPage.text, /Calls a day/);
        assert.match(ownerPage.text, /weather_now/, 'the tools of a connector are named');
        const notOwner = await t.get('/owner/connectors', { as: kim });
        assert.strictEqual(notOwner.status, 404);
        const guest = await t.get('/owner/connectors');
        assert.strictEqual(guest.status, 302);
        await t.get('/api/v1/admin/connectors', {
            as: owner, method: 'PUT', json: { connectors: [{ id: 'email', enabled: true }] }, headers: SAME_SITE,
        });
    });

    await check('plan 380: blank is no limit, a positive number is that many calls, and 0 is refused, never unlimited', async () => {
        const { readCap } = require('../server/http/owner-pages');
        assert.deepStrictEqual(readCap(''), { cap: null });
        assert.deepStrictEqual(readCap('3'), { cap: 3 });
        assert.match(readCap('0').error, /0 is not a limit/);
        assert.match(readCap('000').error, /0 is not a limit/);
        assert.ok(readCap('-1').error && readCap('2.5').error && readCap('abc').error && readCap('100001').error);

        // The owner's form as the page sends it: every connector on, with a limit for one of them.
        const form = (caps) => {
            const out = {};
            for (const c of connectors.manifest()) { out[`o_${c.id}`] = '1'; out[`cap_${c.id}`] = caps[c.id] || ''; }
            return out;
        };
        const post = (caps) => t.get('/owner/connectors', { as: owner, method: 'POST', form: form(caps), headers: SAME_SITE });
        const capOf = async () => (await t.get('/api/v1/admin/connectors', { as: owner })).json().connectors.find((c) => c.id === 'tools').daily_cap;

        // A positive number: saved, read back, said in words, and counted for each person.
        const three = await post({ tools: '3' });
        assert.strictEqual(three.status, 303, three.text.slice(0, 300));
        assert.strictEqual(await capOf(), 3);
        const page3 = await t.get('/owner/connectors', { as: owner });
        assert.match(page3.text, /name="cap_tools"[^>]*value="3"/);
        assert.match(page3.text, /Up to 3 calls a day for each person/);
        assert.match(page3.text, /name="cap_tools"[^>]*min="1"/, 'the input itself asks for 1 or more');
        const norasDay = await connectors.load(s, { requester: noraReq });
        assert.strictEqual(norasDay.connectors.tools.cap, 3);
        const settings3 = await t.get('/chat/settings', { as: nora });
        assert.match(settings3.text, /0 of 3 calls used today/, 'the person reads the limit that counts for them');

        // Zero: refused with the reason, nothing saved, the limit before it still counts.
        const zero = await post({ tools: '0', openvibe: '5' });
        assert.strictEqual(zero.status, 422, zero.text.slice(0, 300));
        assert.match(zero.text, /0 is not a limit/);
        assert.match(zero.text, /Nothing was saved/);
        assert.match(zero.text, /name="cap_tools"[^>]*value="0"[^>]*aria-invalid="true"/, 'what the owner typed stays, marked');
        assert.strictEqual(await capOf(), 3, 'a refused 0 did not become no limit');
        const openvibeCap = (await t.get('/api/v1/admin/connectors', { as: owner })).json().connectors.find((c) => c.id === 'openvibe').daily_cap;
        assert.notStrictEqual(openvibeCap, 5, 'one wrong limit saves nothing');
        assert.strictEqual((await connectors.load(s, { requester: noraReq })).connectors.tools.cap, 3);
        const apiZero = await t.get('/api/v1/admin/connectors', {
            as: owner, method: 'PUT', json: { connectors: [{ id: 'tools', daily_cap: 0 }] }, headers: SAME_SITE,
        });
        assert.strictEqual(apiZero.status, 422, apiZero.text.slice(0, 300));
        assert.match(apiZero.json().detail, /enabled to false/);
        assert.strictEqual(await capOf(), 3);

        // Blank: no limit, said so on both pages, and not counted against anybody.
        const blank = await post({});
        assert.strictEqual(blank.status, 303, blank.text.slice(0, 300));
        assert.strictEqual(await capOf(), null);
        const pageBlank = await t.get('/owner/connectors', { as: owner });
        assert.match(pageBlank.text, /No daily limit/);
        assert.strictEqual((await connectors.load(s, { requester: noraReq })).connectors.tools.cap, null);
        assert.match((await t.get('/chat/settings', { as: nora })).text, /no daily limit/);

        // None of this turned a connector on for a person: spending is still off until they turn it on.
        assert.strictEqual((await connectors.load(s, { requester: noraReq })).connectors.money.enabled, false);
    });

    await check('connectors::draft-and-invalid-limit: a refused limit brings back the whole draft, every switch and limit as sent, with an error that names and links each wrong limit', async () => {
        const stored = async () => new Map((await t.get('/api/v1/admin/connectors', { as: owner })).json().connectors.map((c) => [c.id, c]));
        const before = await stored();
        assert.strictEqual(before.get('robots').enabled, true, 'robots starts on');
        // The draft: robots turned off, a good limit for OpenVibe search, a 0 for OpenVibe.Tools and words for Files.
        const form = {};
        for (const c of connectors.manifest()) { form[`o_${c.id}`] = c.id === 'robots' ? '0' : '1'; form[`cap_${c.id}`] = ''; }
        form.cap_openvibe = '7';
        form.cap_tools = '0';
        form.cap_files = 'ten';
        const refused = await t.get('/owner/connectors', { as: owner, method: 'POST', form, headers: SAME_SITE });
        assert.strictEqual(refused.status, 422, refused.text.slice(0, 300));
        const page = refused.text;
        // Every edit is back as it was sent, not as it is stored.
        assert.match(page, /name="o_robots" value="1" aria-label="Your robots for everyone">\s*<span class="cn-conn-state">Off<\/span>/, 'the switch the owner turned off is still off');
        assert.ok(!/name="o_robots" value="1" checked/.test(page), 'robots is not redrawn as stored (on)');
        assert.match(page, /name="cap_openvibe"[^>]*value="7"/, 'the good limit is still typed');
        assert.match(page, /name="cap_tools"[^>]*value="0"[^>]*aria-invalid="true" aria-describedby="cap_err_tools"/);
        assert.match(page, /name="cap_files"[^>]*value="ten"[^>]*aria-invalid="true" aria-describedby="cap_err_files"/);
        // A browser empties a number box whose value is not a number, so 'ten' would show as blank there: a refused
        // limit comes back in a text box, which shows it as typed. A box that was not refused stays a number box.
        const box = (id) => (page.match(new RegExp(`<input id="cap_${id}"[^>]*>`)) || [''])[0];
        assert.match(box('files'), /type="text"/, `the refused 'ten' is shown as typed, not blanked: ${box('files')}`);
        assert.ok(!/type="number"/.test(box('files')), box('files'));
        assert.match(box('files'), /inputmode="numeric"/);
        assert.match(box('tools'), /type="text"[^>]*value="0"/);
        assert.match(box('openvibe'), /type="number" min="1" max="100000"[^>]*value="7"/, 'a good limit keeps the number box');
        assert.match(page, /<label class="cn-conn-cap" for="cap_files">/, 'the box keeps its label');
        assert.match(page, /id="cap_err_files"[^>]*>Type a whole number/, 'the box has its own message');
        assert.ok(!/name="cap_openvibe"[^>]*aria-invalid/.test(page), 'a good limit is not marked');
        // The error: an alert at the top that names each wrong limit and links to its box; each box has its own message.
        assert.match(page, /role="alert"/);
        assert.match(page, /<a href="#cap_tools">OpenVibe\.Tools: 0 is not a limit/);
        assert.match(page, /<a href="#cap_files">Files: Type a whole number/);
        assert.match(page, /id="cap_tools" name="cap_tools"/, 'the link has a target');
        assert.match(page, /id="cap_err_tools"[^>]*>0 is not a limit/);
        assert.match(page, /<title>Error: Connectors/);
        // Nothing was saved.
        const after = await stored();
        assert.strictEqual(after.get('robots').enabled, true, 'the switch did not change');
        assert.strictEqual(after.get('openvibe').daily_cap, before.get('openvibe').daily_cap, 'the good limit was not saved');
        assert.strictEqual(after.get('tools').daily_cap, before.get('tools').daily_cap);

        // The API takes a JSON whole number and nothing else: no string, true or list is read as a number of calls.
        for (const daily_cap of ['5', true, [5], '', 0, 2.5, 100001]) {
            const res = await t.get('/api/v1/admin/connectors', {
                as: owner, method: 'PUT', json: { connectors: [{ id: 'openvibe', enabled: true, daily_cap: 4 }, { id: 'tools', daily_cap }] }, headers: SAME_SITE,
            });
            assert.strictEqual(res.status, 422, `${JSON.stringify(daily_cap)}: ${res.text.slice(0, 200)}`);
            assert.strictEqual(res.json().code, 'actor.connector.invalid');
        }
        const unchanged = await stored();
        assert.strictEqual(unchanged.get('tools').daily_cap, before.get('tools').daily_cap);
        assert.strictEqual(unchanged.get('openvibe').daily_cap, before.get('openvibe').daily_cap, 'the good item beside a bad one was not saved');
    });

    await check('connectors::effective-off-unknown-and-accounting: what a connector is said to be is what dispatch does, and calls are counted when they run, on their UTC day, atomically', async () => {
        // 1. A stored limit that is not positive (the table refuses one; a safeguard) is off, not on-and-refused.
        const fake = (rows) => ({
            now: () => Date.UTC(2026, 11, 22, 12),
            tx: async (fn) => await fn(),
            db: {
                many: async (sql) => (/FROM actor_connector_settings/.test(sql) ? rows : []),
                maybe: async (sql) => (/FROM actor_connector_settings/.test(sql) ? rows[0] || null : null),
                query: async () => ({ rows: [] }),
            },
        });
        const bad = await connectors.load(fake([{ connector_id: 'tools', enabled: true, daily_cap: 0 }]), { requester: 'user:usr_x' });
        assert.strictEqual(bad.connectors.tools.enabled, false, 'a limit of 0 is not "on"');
        assert.strictEqual(bad.connectors.tools.offForEveryone, true);
        assert.ok(bad.off.has('tools'), 'its tools are not offered');
        assert.strictEqual((await bad.take('tools')).ok, false, 'and not run');

        // 2. Switches that could not be read: every connector off, said so, and nothing counted or run.
        const unknown = connectors.unknown({ requester: 'user:usr_x' });
        for (const id of connectors.CONNECTOR_IDS) assert.ok(unknown.off.has(id), id);
        assert.strictEqual(unknown.connectors.money.enabled, false);
        const unread = await registry.run('weather_now', { place: 'Berlin' }, { requester: 'user:usr_x', config: t.config, connectorSwitches: unknown });
        assert.strictEqual(unread.isError, true);
        assert.match(note(unread), /could not be read/);
        // A tool that names no known connector never runs.
        let ranUnknown = false;
        const stray = { name: 'stray_tool', description: 'x', input: { type: 'object' }, scope: 'public', connector: 'nope', run: async () => { ranUnknown = true; return { text: 'ran' }; } };
        const strayOut = await registry.run('stray_tool', {}, { config: t.config, dynamicTools: new Map([['stray_tool', stray]]) });
        assert.strictEqual(strayOut.isError, true);
        assert.strictEqual(ranUnknown, false, 'an unknown connector is never open');

        // 3. A call that is not authorized (here: waiting for the person's approval) is not counted.
        let taken = 0;
        const counting = { off: new Set(), connectors: { tools: { cap: 5 } }, take: async () => { taken += 1; return { ok: true, used: taken, cap: 5 }; } };
        const acting = { name: 'acting_tool', description: 'x', input: { type: 'object' }, scope: 'public', connector: 'tools', acts: true,
            step: () => ({ kind: 'actor.action', summary: 'Do it', target: 'acting_tool', act: 'act' }), run: async () => ({ text: 'done' }) };
        const pending = await registry.run('acting_tool', {}, {
            config: t.config, connectorSwitches: counting, dynamicTools: new Map([['acting_tool', acting]]),
            requestApproval: async () => ({ pending: true, id: 'apr_1', url: '/approvals/apr_1' }),
        });
        assert.strictEqual(pending.isError, true);
        assert.strictEqual(taken, 0, 'a call that did not run used none of the day');
        const approved = await registry.run('acting_tool', {}, {
            config: t.config, connectorSwitches: counting, dynamicTools: new Map([['acting_tool', acting]]),
            requestApproval: async () => ({ approved: true }),
        });
        assert.ok(!approved.isError, approved.text);
        assert.strictEqual(taken, 1, 'the call that ran is counted once');

        // 4. Every call that runs is counted, limit or not, so the count a person reads is true.
        const lea = t.network.addUser('lea');
        const leaReq = `user:${lea.subject}`;
        const plain = { name: 'plain_files', description: 'x', input: { type: 'object' }, scope: 'public', connector: 'files', run: async () => ({ text: 'ok' }) };
        const dyn = new Map([['plain_files', plain]]);
        const st = await connectors.load(s, { requester: leaReq });
        assert.strictEqual(st.connectors.files.cap, null);
        const ran = await registry.run('plain_files', {}, { config: t.config, requester: leaReq, connectorSwitches: st, dynamicTools: dyn });
        assert.ok(!ran.isError, ran.text);
        assert.strictEqual((await connectors.load(s, { requester: leaReq })).connectors.files.calls, 1, 'counted with no limit');
        // The owner turns it off in the middle of the run: the next call of that run does not run.
        await t.get('/api/v1/admin/connectors', { as: owner, method: 'PUT', json: { connectors: [{ id: 'files', enabled: false }] }, headers: SAME_SITE });
        const stopped = await registry.run('plain_files', {}, { config: t.config, requester: leaReq, connectorSwitches: st, dynamicTools: dyn });
        assert.strictEqual(stopped.isError, true);
        assert.match(note(stopped), /off for everyone/);
        await t.get('/api/v1/admin/connectors', { as: owner, method: 'PUT', json: { connectors: [{ id: 'files', enabled: true }] }, headers: SAME_SITE });

        // 5. A call is counted on the UTC day it is made, not the day its run started.
        const lastSecond = Date.UTC(2026, 11, 22, 23, 59, 59);
        const night = await connectors.load(s, { requester: leaReq, now: lastSecond });
        assert.strictEqual((await night.take('space', { now: lastSecond + 2000 })).ok, true);
        const days = await s.db.many('SELECT day, calls FROM actor_connector_calls WHERE requester = $1 AND connector_id = $2', [leaReq, 'space']);
        assert.deepStrictEqual(days.map((r) => [r.day, Number(r.calls)]), [['2026-12-23', 1]]);

        // 6. Checking and counting are one step: two calls at the same moment never both take the last one. This store
        // runs both transactions at once, as PostgreSQL does for a row that does not exist yet (FOR UPDATE locks nothing).
        const counts = new Map();
        const tick = () => new Promise((resolve) => setImmediate(resolve));
        const racing = {
            now: () => Date.UTC(2026, 11, 22, 12),
            tx: async (fn) => await fn(),
            db: {
                many: async (sql) => (/FROM actor_connector_settings/.test(sql) ? [{ connector_id: 'tools', enabled: true, daily_cap: 1 }] : []),
                maybe: async (sql, v) => {
                    if (/FROM actor_connector_settings/.test(sql)) return { enabled: true, daily_cap: 1 };
                    const key = `${v[0]}|${v[1]}|${v[2]}`;
                    await tick();
                    if (/^\s*INSERT INTO actor_connector_calls/.test(sql)) {
                        // ON CONFLICT DO UPDATE … WHERE: the condition is read on the row as it is when the update runs.
                        const have = counts.get(key);
                        if (have == null) { counts.set(key, 1); return { calls: 1 }; }
                        if (v[3] != null && have >= v[3]) return null;
                        counts.set(key, have + 1);
                        return { calls: have + 1 };
                    }
                    return counts.has(key) ? { calls: counts.get(key) } : null;
                },
                query: async (sql, v) => {
                    await tick();
                    if (/INSERT INTO actor_connector_calls/.test(sql)) {
                        const key = `${v[0]}|${v[1]}|${v[2]}`;
                        counts.set(key, (counts.get(key) || 0) + 1);
                    }
                    return { rows: [] };
                },
            },
        };
        const both = await connectors.load(racing, { requester: 'user:usr_race' });
        const results = await Promise.all([both.take('tools', 1), both.take('tools', 1)]);
        assert.strictEqual(results.filter((r) => r.ok).length, 1, 'a limit of 1 lets exactly one call through');
        assert.strictEqual([...counts.values()][0], 1);
    });

    await check('plan 380: a call refused for its daily limit tells the model the calls left today, read at the refusal', async () => {
        const ana = t.network.addUser('ana');
        const anaReq = `user:${ana.subject}`;
        const ben = t.network.addUser('ben');
        const benReq = `user:${ben.subject}`;
        const put = async (list) => {
            const r = await t.get('/api/v1/admin/connectors', { as: owner, method: 'PUT', json: { connectors: list }, headers: SAME_SITE });
            assert.strictEqual(r.status, 200, r.text.slice(0, 200));
        };
        // OpenVibe search: 1 a day. Files: 5 a day. Tools: capped but off for everyone, so not a call anyone has left.
        await put([{ id: 'openvibe', enabled: true, daily_cap: 1 }, { id: 'files', enabled: true, daily_cap: 5 }, { id: 'tools', enabled: false, daily_cap: 3 }]);
        const tool = (name, connector) => ({ name, description: 'x', input: { type: 'object' }, scope: 'public', connector, run: async () => ({ text: 'ok' }) });
        const dyn = new Map([['look', tool('look', 'openvibe')], ['read_file', tool('read_file', 'files')]]);
        const st = await connectors.load(s, { requester: anaReq });
        const call = (name, who = anaReq, sw = st) => registry.run(name, {}, { config: t.config, requester: who, connectorSwitches: sw, dynamicTools: dyn });
        // Another person's calls are theirs: ben's two files calls never count against ana.
        const benSt = await connectors.load(s, { requester: benReq });
        for (let i = 0; i < 2; i += 1) assert.ok(!(await call('read_file', benReq, benSt)).isError);
        assert.ok(!(await call('read_file')).isError);
        assert.ok(!(await call('look')).isError, 'the first search of the day runs');
        // The owner lowers the files limit while the run goes on: the line says what is in force now, not at the start.
        await put([{ id: 'files', enabled: true, daily_cap: 4 }]);
        const refused = await call('look');
        assert.strictEqual(refused.isError, true);
        // Main's rule (#886): a refusal before the tool ran is marked as not run, so boot recovery never asks about it.
        assert.strictEqual(refused.notRun, true, 'a call refused for its daily limit never ran');
        // Main's rule (#946): the registry marks its own refusal, so the person's chat shows the calls-left box as well.
        assert.strictEqual(refused.refused, 'openvibe', 'a refusal for the limit carries the registry\'s mark beside the calls left');
        const error = JSON.parse(refused.text).error;
        assert.match(error, /OpenVibe search has had all 1 calls of today/);
        assert.match(error, /Calls left today: OpenVibe search none of 1; Files 3 of 4\. Counts start again at midnight UTC\.$/);
        assert.ok(!/OpenVibe\.Tools/.test(error), 'a connector off for everyone is not offered as calls left');
        // A refusal for being off says nothing about counts.
        await put([{ id: 'files', enabled: false }]);
        const off = await call('read_file');
        assert.match(note(off), /off for everyone/);
        assert.ok(!/Calls left/.test(note(off)));
        await put([{ id: 'openvibe', enabled: true, daily_cap: null }, { id: 'files', enabled: true, daily_cap: null }, { id: 'tools', enabled: true, daily_cap: null }]);

        // Counts that cannot be read after the refusal are said to be unknown, never "none left"; the call is still refused.
        let down = false;
        const broken = {
            now: () => Date.UTC(2026, 11, 24, 12),
            tx: async (fn) => await fn(),
            db: {
                many: async (sql) => {
                    if (down) throw new Error('the database went away');
                    return /FROM actor_connector_settings/.test(sql) ? [{ connector_id: 'openvibe', enabled: true, daily_cap: 2 }] : [];
                },
                maybe: async (sql) => (/FROM actor_connector_settings/.test(sql) ? { enabled: true, daily_cap: 2 } : (/INSERT/.test(sql) ? null : { calls: 2 })),
            },
        };
        const sw = await connectors.load(broken, { requester: anaReq });
        down = true;
        const unread = await registry.run('look', {}, { config: t.config, requester: anaReq, connectorSwitches: sw, dynamicTools: dyn });
        assert.strictEqual(unread.isError, true);
        assert.strictEqual(JSON.parse(unread.text).error, 'OpenVibe search has had all 2 calls of today. Ask the owner to raise the limit, or wait for tomorrow. The calls left today could not be read just now.');
    });

    await check('plan 380: the calls left today leave out a connector this run cannot call (the person\'s own switch, or off until they turn it on)', async () => {
        const cid = t.network.addUser('cid');
        const cidReq = `user:${cid.subject}`;
        const put = async (list) => {
            const r = await t.get('/api/v1/admin/connectors', { as: owner, method: 'PUT', json: { connectors: list }, headers: SAME_SITE });
            assert.strictEqual(r.status, 200, r.text.slice(0, 200));
        };
        // The owner caps search, Files, Email (off until the person turns it on) and robots (cid turned them off).
        await put([{ id: 'openvibe', enabled: true, daily_cap: 1 }, { id: 'files', enabled: true, daily_cap: 5 }, { id: 'email', enabled: true, daily_cap: 5 }, { id: 'robots', enabled: true, daily_cap: 3 }]);
        await connectors.setPersonSwitch(s, cidReq, 'robots', false);
        const tool = (name, connector) => ({ name, description: 'x', input: { type: 'object' }, scope: 'public', connector, run: async () => ({ text: 'ok' }) });
        const dyn = new Map([['look', tool('look', 'openvibe')], ['send_mail', tool('send_mail', 'email')], ['move_robot', tool('move_robot', 'robots')]]);
        const st = await connectors.load(s, { requester: cidReq });
        const call = (name) => registry.run(name, {}, { config: t.config, requester: cidReq, connectorSwitches: st, dynamicTools: dyn });
        assert.ok(!(await call('look')).isError, 'the first search of the day runs');
        const error = JSON.parse((await call('look')).text).error;
        // Only what this run can still call: Email and the robots are refused whatever their counts, so they are not offered.
        assert.match(error, /Calls left today: OpenVibe search none of 1; Files 5 of 5\. Counts start again at midnight UTC\.$/);
        assert.ok(!/Email|Your robots/.test(error), error);
        assert.match(note(await call('send_mail')), /Email is off for your agent/);
        assert.match(note(await call('move_robot')), /Your robots is off for your agent/);
        await put([{ id: 'openvibe', enabled: true, daily_cap: null }, { id: 'files', enabled: true, daily_cap: null }, { id: 'email', enabled: true, daily_cap: null }, { id: 'robots', enabled: true, daily_cap: null }]);
        await connectors.setPersonSwitch(s, cidReq, 'robots', null);
    });

    await check('plan 380: a refused connector call shows the person the calls left today of every capped connector', async () => {
        // Every refusal the registry writes is marked with its connector, off or out of calls; a tool's own error is not.
        for (const c of connectors.manifest()) {
            const tool = registry.tools.find((x) => x.connector === c.id);
            if (!tool) continue;
            const off = await registry.run(tool.name, {}, { requester: kimReq, config: t.config, connectorSwitches: { off: new Set([c.id]), connectors: {} } });
            assert.strictEqual(off.refused, c.id, `${tool.name} off`);
            const full = await registry.run(tool.name, {}, { requester: kimReq, config: t.config, connectorSwitches: { off: new Set(), connectors: { [c.id]: { cap: 3 } }, take: async () => ({ ok: false, used: 3, cap: 3 }) } });
            assert.strictEqual(full.refused, c.id, `${tool.name} out of calls`);
            // Main's boot recovery (plan AW-06) reads the same refusal as an action that did not run: both marks stay.
            assert.strictEqual(off.notRun, true, `${tool.name} off is a call that did not run`);
            assert.strictEqual(full.notRun, true, `${tool.name} out of calls is a call that did not run`);
            assert.deepStrictEqual(connectors.refusedIn([{ step: 'tool_result', is_error: true, text: full.text, refused_connector: full.refused }]), [c.id]);
        }
        assert.deepStrictEqual(connectors.refusedIn([{ step: 'tool_result', is_error: true, text: JSON.stringify({ error: connectors.capMessage('openvibe', 3) }) }]), [], 'the words alone are not a refusal');
        assert.deepStrictEqual(connectors.refusedIn([{ step: 'tool_result', is_error: true, refused_connector: 'nope' }]), [], 'only a connector of the manifest');

        // The owner caps two connectors; kim has used one call of OpenVibe.Tools today.
        const caps = await t.get('/api/v1/admin/connectors', {
            as: owner, method: 'PUT', headers: SAME_SITE,
            json: { connectors: [{ id: 'openvibe', enabled: true, daily_cap: 4 }, { id: 'tools', enabled: true, daily_cap: 3 }, { id: 'files', enabled: true, daily_cap: null }] },
        });
        assert.strictEqual(caps.status, 200, caps.text.slice(0, 200));
        await s.db.query('DELETE FROM actor_connector_calls WHERE requester = $1', [kimReq]);
        const used = await connectors.load(s, { requester: kimReq });
        await used.take('tools');
        for (let i = 0; i < 4; i++) await used.take('openvibe');
        const left = connectors.callsLeft(await connectors.load(s, { requester: kimReq }));
        assert.deepStrictEqual(left.map((c) => [c.id, c.left, c.cap]), [['openvibe', 0, 4], ['tools', 2, 3]], 'files has no limit, so it is not listed');

        const store = require('../server/tasks/store');
        const turn = async (events) => {
            const id = s.newId('tsk');
            await store.insertTask(s, { id, requester: kimReq, task: 'What is the weather in Berlin?', mode: 'balanced', budget_task: 0.05, budget_day: 0.25, created_at: s.iso() });
            for (const e of events) await store.appendEvent(s, id, { kind: 'output', ...e });
            await store.updateTask(s, id, { state: 'cancelled', finished_at: s.iso() });
            return id;
        };
        const refused = await turn([
            { step: 'tool_call', tool: 'weather_now', input: 'Berlin' },
            { step: 'tool_result', tool: 'weather_now', text: JSON.stringify({ error: connectors.capMessage('openvibe', 4) }), is_error: true, refused_connector: 'openvibe' },
        ]);
        const page = await t.get(`/chat/turn/${refused}`, { as: kim });
        assert.strictEqual(page.status, 200, page.text.slice(0, 200));
        const box = (page.text.match(/<section class="ct-limits"[\s\S]*?<\/section>/) || [''])[0];
        assert.ok(box, 'the turn shows the calls left');
        assert.match(box, /Not used in this turn: OpenVibe search\. Calls left today:/);
        assert.match(box, /<b>OpenVibe search<\/b><span>none of 4 left<\/span>/);
        assert.match(box, /<b>OpenVibe\.Tools<\/b><span>2 of 3 left<\/span>/);
        assert.ok(!/Files/.test(box), 'a connector with no limit is not listed');
        assert.match(box, /href="\/chat\/settings#ct-set-connectors">Settings → Connectors</);

        // Nobody else sees it: another person gets nothing, and the whole chat page shows it to kim only.
        assert.strictEqual((await t.get(`/chat/turn/${refused}`, { as: nora })).status, 404);
        assert.match((await t.get(`/chat/${refused}`, { as: kim })).text, /class="ct-limits"/);

        // A turn whose tools ran shows no box; a refusal with no capped connector says so.
        const fine = await turn([
            { step: 'tool_call', tool: 'weather_now', input: 'Berlin' },
            { step: 'tool_result', tool: 'weather_now', text: '{"temp_c":4}' },
        ]);
        assert.ok(!/class="ct-limits"/.test((await t.get(`/chat/turn/${fine}`, { as: kim })).text));
        await t.get('/api/v1/admin/connectors', {
            as: owner, method: 'PUT', headers: SAME_SITE, json: { connectors: [{ id: 'openvibe', daily_cap: null }, { id: 'tools', daily_cap: null }] },
        });
        const off = await turn([
            { step: 'tool_call', tool: 'files_list', input: '' },
            { step: 'tool_result', tool: 'files_list', text: JSON.stringify({ error: connectors.offMessage('files') }), is_error: true, refused_connector: 'files' },
        ]);
        const offPage = await t.get(`/chat/turn/${off}`, { as: kim });
        assert.match(offPage.text, /Not used in this turn: Files\./);
        assert.match(offPage.text, /None of your connectors has a daily limit\./);
        assert.match(offPage.text, /Settings → Connectors/);
    });

    await check('plan 380: only a refusal Actor wrote shows the box; a tool or a server that says the same words does not', async () => {
        const store = require('../server/tasks/store');
        const { createLoop } = require('../server/runtime/loop');
        const configLib = require('../server/config');
        const finish = async (id) => store.updateTask(s, id, { state: 'succeeded', finished_at: s.iso() });
        const newTurn = async () => {
            const id = s.newId('tsk');
            await store.insertTask(s, { id, requester: kimReq, task: 'Look it up', mode: 'balanced', budget_task: 0.05, budget_day: 0.25, created_at: s.iso() });
            return id;
        };
        const boxOf = async (id) => ((await t.get(`/chat/turn/${id}`, { as: kim })).text.match(/<section class="ct-limits"[\s\S]*?<\/section>/) || [''])[0];

        // The words alone: an MCP server the person connected answers an error that copies Actor's refusal, and a
        // connector's own tool passes on an upstream error in the same words. Actor refused nothing, so no box.
        const spoofed = await newTurn();
        for (const e of [
            { step: 'tool_call', tool: 'mcp:cnx_01JZ0000000000000000000AAA:pay' },
            { step: 'tool_result', tool: 'mcp:cnx_01JZ0000000000000000000AAA:pay', text: connectors.offMessage('money'), is_error: true },
            { step: 'tool_call', tool: 'my_apps_run' },
            { step: 'tool_result', tool: 'my_apps_run', text: JSON.stringify({ error: connectors.capMessage('openvibe', 9) }), is_error: true },
        ]) await store.appendEvent(s, spoofed, { kind: 'output', ...e });
        await finish(spoofed);
        assert.strictEqual(await boxOf(spoofed), '', 'a tool\'s own words are not a refusal of Actor\'s');

        // The real refusal, through the registry and the loop: kim's one call of OpenVibe search today is used, the
        // model calls weather_now, the registry refuses it, and the stored event says so; the page shows the box.
        const caps = await t.get('/api/v1/admin/connectors', {
            as: owner, method: 'PUT', headers: SAME_SITE, json: { connectors: [{ id: 'openvibe', enabled: true, daily_cap: 1 }] },
        });
        assert.strictEqual(caps.status, 200, caps.text.slice(0, 200));
        await s.db.query('DELETE FROM actor_connector_calls WHERE requester = $1', [kimReq]);
        await s.db.query('DELETE FROM actor_person_connector_settings WHERE requester = $1', [kimReq]);
        const switches = await connectors.load(s, { requester: kimReq });
        assert.strictEqual((await switches.take('openvibe')).ok, true);
        let n = 0;
        const say = (text, tools = []) => ({ message: { role: 'assistant', content: text || null, ...(tools.length ? { tool_calls: tools } : {}) }, text, toolCalls: tools, cost_usd: 0, model: 'fake-1', family: 'fake', provider: 'fake' });
        const models = {
            resolve(tier) { return { tier, provider: 'fake', model: `fake-${tier}`, family: 'fake', available: true, rates: statedRates(tier) }; },
            async chat(req) {
                const sys = String((req.messages[0] || {}).content || '');
                if (/You read one task before an agent runs it/.test(sys)) return say(JSON.stringify({ kind: 'answer', deliverable: 'Answer', risk: 'low', ambiguity: 0.1 }));
                if (/You plan one task/.test(sys)) return say(JSON.stringify({ assumptions: [], steps: [{ goal: 'Look it up' }] }));
                return n++ === 0 ? say('', [{ id: 'c1', type: 'function', function: { name: 'weather_now', arguments: JSON.stringify({ place: 'Berlin' }) } }]) : say('I could not look it up today.');
            },
        };
        const loop = createLoop({ config: configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0', ACTOR_LOOP_CHECK_REFLECTIONS: '0' }), models, registry, log: { warn() {}, log() {} } });
        const real = await newTurn();
        const out = await loop.run({
            task: 'What is the weather in Berlin?', requester: kimReq, taskId: real, mode: 'balanced',
            emit: async (e) => store.appendEvent(s, real, { kind: 'output', ...e }), meter: async () => {}, budgetLeft: () => 1,
            connectorSwitches: switches,
        });
        await loop.close(out.state);
        await finish(real);
        const results = (await store.eventsDetailed(s, real, 0)).filter((e) => e.step === 'tool_result' && e.tool === 'weather_now');
        assert.strictEqual(results.length, 1, JSON.stringify(results));
        assert.match(String(results[0].text), /has had all 1 calls of today/);
        assert.strictEqual(results[0].refused_connector, 'openvibe', 'the registry\'s refusal is marked on the stored event');
        // Beside the mark, the event keeps main's outcome (plan AW-06): boot recovery reads the refusal as not run.
        const settled = await store.actionOutcomes(s, real, [{ call_id: 'c1', after_seq: 0 }]);
        assert.strictEqual((settled.get('c1') || {}).outcome, 'refused', JSON.stringify([...settled]));
        assert.ok(!('refused_connector' in (await store.eventsAfter(s, real, 0)).find((e) => e.step === 'tool_result')), 'the mark is not on the wire');
        const box = await boxOf(real);
        assert.match(box, /Not used in this turn: OpenVibe search\./);
        assert.match(box, /<b>OpenVibe search<\/b><span>none of 1 left<\/span>/);
        await t.get('/api/v1/admin/connectors', { as: owner, method: 'PUT', headers: SAME_SITE, json: { connectors: [{ id: 'openvibe', daily_cap: null }] } });
    });

    await check('plan 380: a sub-agent\'s refused call shows the box too, though its own steps are not on the page', async () => {
        const store = require('../server/tasks/store');
        const { createLoop } = require('../server/runtime/loop');
        const configLib = require('../server/config');
        const caps = await t.get('/api/v1/admin/connectors', {
            as: owner, method: 'PUT', headers: SAME_SITE, json: { connectors: [{ id: 'openvibe', enabled: true, daily_cap: 1 }] },
        });
        assert.strictEqual(caps.status, 200, caps.text.slice(0, 200));
        await s.db.query('DELETE FROM actor_connector_calls WHERE requester = $1', [kimReq]);
        await s.db.query('DELETE FROM actor_person_connector_settings WHERE requester = $1', [kimReq]);
        const switches = await connectors.load(s, { requester: kimReq });
        assert.strictEqual((await switches.take('openvibe')).ok, true);
        let parentCalls = 0;
        let childCalls = 0;
        const say = (text, tools = []) => ({ message: { role: 'assistant', content: text || null, ...(tools.length ? { tool_calls: tools } : {}) }, text, toolCalls: tools, cost_usd: 0, model: 'fake-1', family: 'fake', provider: 'fake' });
        const models = {
            resolve(tier) { return { tier, provider: 'fake', model: `fake-${tier}`, family: 'fake', available: true, rates: statedRates(tier) }; },
            async chat(req) {
                const sys = String((req.messages[0] || {}).content || '');
                if (/You read one task before an agent runs it/.test(sys)) return say(JSON.stringify({ kind: 'answer', deliverable: 'Answer', risk: 'low', ambiguity: 0.1 }));
                if (/You plan one task/.test(sys)) return say(JSON.stringify({ assumptions: [], steps: [{ goal: 'Look it up' }] }));
                if (/You are a sub-agent/.test(sys)) {
                    return childCalls++ === 0 ? say('', [{ id: 'k1', type: 'function', function: { name: 'weather_now', arguments: JSON.stringify({ place: 'Berlin' }) } }]) : say('It could not be looked up.');
                }
                return parentCalls++ === 0 ? say('', [{ id: 'p1', type: 'function', function: { name: 'delegate', arguments: JSON.stringify({ goal: 'The weather in Berlin' }) } }]) : say('I could not look it up today.');
            },
        };
        const loop = createLoop({ config: configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0', ACTOR_LOOP_CHECK_REFLECTIONS: '0' }), models, registry, log: { warn() {}, log() {} } });
        const id = s.newId('tsk');
        await store.insertTask(s, { id, requester: kimReq, task: 'What is the weather in Berlin?', mode: 'best', budget_task: 0.05, budget_day: 0.25, created_at: s.iso() });
        const out = await loop.run({
            task: 'What is the weather in Berlin?', requester: kimReq, taskId: id, mode: 'best',
            emit: async (e) => store.appendEvent(s, id, { kind: 'output', ...e }), meter: async () => {}, budgetLeft: () => 1,
            connectorSwitches: switches,
        });
        await loop.close(out.state);
        await store.updateTask(s, id, { state: 'succeeded', finished_at: s.iso() });
        assert.ok(childCalls >= 1, 'the sub-agent ran');
        const events = await store.eventsDetailed(s, id, 0);
        assert.ok(!events.some((e) => e.tool === 'weather_now'), 'the sub-agent\'s own steps stay off the page');
        assert.ok(!('refused_connector' in (await store.eventsAfter(s, id, 0)).find((e) => e.tool === 'delegate' && e.step === 'tool_result')), 'the mark is not on the wire');
        // Main's sub-step list (plan 126) still records the child's step: catching the refusal does not swallow it.
        const delegated = (await store.eventsDetailed(s, id, 0, { childSteps: true })).find((e) => e.tool === 'delegate' && e.step === 'tool_result');
        assert.ok(delegated && delegated.sub_steps && delegated.sub_steps.list.length === 1, 'the refused step is listed under the sub-agent');
        assert.strictEqual(delegated.sub_steps.list[0].ok, false, 'the refused step is marked failed');
        assert.deepStrictEqual(delegated.refused_connector, ['openvibe']);
        const box = ((await t.get(`/chat/turn/${id}`, { as: kim })).text.match(/<section class="ct-limits"[\s\S]*?<\/section>/) || [''])[0];
        assert.match(box, /Not used in this turn: OpenVibe search\./);
        assert.match(box, /<b>OpenVibe search<\/b><span>none of 1 left<\/span>/);
        await t.get('/api/v1/admin/connectors', { as: owner, method: 'PUT', headers: SAME_SITE, json: { connectors: [{ id: 'openvibe', daily_cap: null }] } });
    });

    await check('plan 380: a sub-agent stopped after a refused call still shows the box on the stopped turn', async () => {
        // Main's plan 126 writes a stopped sub-agent's record on the way out; the refusal mark rides on that record too.
        const store = require('../server/tasks/store');
        const { createLoop } = require('../server/runtime/loop');
        const configLib = require('../server/config');
        const caps = await t.get('/api/v1/admin/connectors', {
            as: owner, method: 'PUT', headers: SAME_SITE, json: { connectors: [{ id: 'openvibe', enabled: true, daily_cap: 1 }] },
        });
        assert.strictEqual(caps.status, 200, caps.text.slice(0, 200));
        await s.db.query('DELETE FROM actor_connector_calls WHERE requester = $1', [kimReq]);
        await s.db.query('DELETE FROM actor_person_connector_settings WHERE requester = $1', [kimReq]);
        const switches = await connectors.load(s, { requester: kimReq });
        assert.strictEqual((await switches.take('openvibe')).ok, true);
        const ac = new AbortController();
        const stop = () => Object.assign(new Error('cancelled'), { code: 'actor.task.cancelled' });
        let parentCalls = 0;
        let childCalls = 0;
        const say = (text, tools = []) => ({ message: { role: 'assistant', content: text || null, ...(tools.length ? { tool_calls: tools } : {}) }, text, toolCalls: tools, cost_usd: 0, model: 'fake-1', family: 'fake', provider: 'fake' });
        const models = {
            resolve(tier) { return { tier, provider: 'fake', model: `fake-${tier}`, family: 'fake', available: true, rates: statedRates(tier) }; },
            async chat(req) {
                if (ac.signal.aborted) throw stop();
                const sys = String((req.messages[0] || {}).content || '');
                if (/You read one task before an agent runs it/.test(sys)) return say(JSON.stringify({ kind: 'answer', deliverable: 'Answer', risk: 'low', ambiguity: 0.1 }));
                if (/You plan one task/.test(sys)) return say(JSON.stringify({ assumptions: [], steps: [{ goal: 'Look it up' }] }));
                if (/You are a sub-agent/.test(sys)) {
                    if (childCalls++ === 0) return say('', [{ id: 'k1', type: 'function', function: { name: 'weather_now', arguments: JSON.stringify({ place: 'Berlin' }) } }]);
                    // The person stops the task while the sub-agent thinks about its next step.
                    ac.abort();
                    throw stop();
                }
                return parentCalls++ === 0 ? say('', [{ id: 'p1', type: 'function', function: { name: 'delegate', arguments: JSON.stringify({ goal: 'The weather in Berlin' }) } }]) : say('I could not look it up today.');
            },
        };
        const loop = createLoop({ config: configLib.load({ NODE_ENV: 'test', ACTOR_LOOP_SELF_REFLECTIONS: '0', ACTOR_LOOP_CHECK_REFLECTIONS: '0' }), models, registry, log: { warn() {}, log() {} } });
        const id = s.newId('tsk');
        await store.insertTask(s, { id, requester: kimReq, task: 'What is the weather in Berlin?', mode: 'best', budget_task: 0.05, budget_day: 0.25, created_at: s.iso() });
        const thrown = await loop.run({
            task: 'What is the weather in Berlin?', requester: kimReq, taskId: id, mode: 'best', signal: ac.signal,
            emit: async (e) => store.appendEvent(s, id, { kind: 'output', ...e }), meter: async () => {}, budgetLeft: () => 1,
            connectorSwitches: switches,
        }).then(() => null, (err) => err);
        assert.ok(thrown, 'the stop ends the run');
        assert.strictEqual(childCalls, 2, 'the sub-agent was stopped on its second step');
        await store.updateTask(s, id, { state: 'cancelled', finished_at: s.iso() });
        const delegated = (await store.eventsDetailed(s, id, 0)).find((e) => e.tool === 'delegate' && e.step === 'tool_result');
        assert.ok(delegated, 'the stopped sub-agent\'s record is written');
        assert.match(String(delegated.text), /stopped before it finished/);
        assert.deepStrictEqual(delegated.refused_connector, ['openvibe'], 'the refusal is marked on the stopped record');
        assert.ok(!('refused_connector' in (await store.eventsAfter(s, id, 0)).find((e) => e.tool === 'delegate' && e.step === 'tool_result')), 'the mark is not on the wire');
        const box = ((await t.get(`/chat/turn/${id}`, { as: kim })).text.match(/<section class="ct-limits"[\s\S]*?<\/section>/) || [''])[0];
        assert.match(box, /Not used in this turn: OpenVibe search\./);
        assert.match(box, /<b>OpenVibe search<\/b><span>none of 1 left<\/span>/);
        await t.get('/api/v1/admin/connectors', { as: owner, method: 'PUT', headers: SAME_SITE, json: { connectors: [{ id: 'openvibe', daily_cap: null }] } });
    });

    await t.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
