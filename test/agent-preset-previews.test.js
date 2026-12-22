'use strict';
// Plan item 56 (agent onboarding previews): each preset under "Add an agent" shows a sample, one ask and the kind of
// answer it gives, before the person adds it. Looking must not add the agent, attach a computer, grant an app or run
// anything: the sample is a <details> outside the card's create form, and the API carries it as data.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { esc } = require('../server/render/html');
const contacts = require('../server/agents/contacts');
const fs = require('fs');
const path = require('path');
const { BUILTIN_THEMES, DEFAULT_VARS } = require('openvibe-shared/builtin-themes');

// The sample's words in public/css/agents.css, resolved in each built-in theme: var(--x, fallback), #hex and
// color-mix(in srgb, A p%, B), the forms the sheet uses. Measured on every surface the theme has (WCAG relative luminance).
const hex = (h) => { h = h.trim().replace('#', ''); if (h.length === 3) h = [...h].map((c) => c + c).join(''); assert.match(h, /^[0-9a-f]{6}$/i, `not a hex colour: ${h}`); return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)); };
const lum = (c) => { const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
function splitTop(s) {
    const out = []; let depth = 0, cur = '';
    for (const ch of s) { if (ch === '(') depth++; if (ch === ')') depth--; if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch; }
    return [...out, cur.trim()];
}
function resolve(expr, vars) {
    expr = expr.trim();
    if (expr.startsWith('#')) return hex(expr);
    let m = /^var\((.*)\)$/s.exec(expr);
    if (m) { const [name, fb] = splitTop(m[1]); return vars[name] ? resolve(vars[name], vars) : resolve(fb, vars); }
    m = /^color-mix\((.*)\)$/s.exec(expr);
    if (m) {
        const [space, a, b] = splitTop(m[1]);
        assert.strictEqual(space, 'in srgb');
        const part = (s) => { const pm = /^(.*?)\s+([\d.]+)%$/s.exec(s); return pm ? [resolve(pm[1], vars), Number(pm[2]) / 100] : [resolve(s, vars), null]; };
        const [ca, pa] = part(a); const [cb, pb] = part(b);
        const wa = pa ?? (pb == null ? 0.5 : 1 - pb);
        return ca.map((v, i) => Math.round(v * wa + cb[i] * (1 - wa)));
    }
    throw new Error(`cannot resolve colour ${expr}`);
}
const SURFACES = ['--bg-primary', '--bg-secondary', '--bg-tertiary', '--bg-card', '--bg-input', '--bg-hover'];

(async () => {
    await check('the sample\'s words read at 4.5:1 or more in every built-in theme, on every surface', async () => {
        const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'agents.css'), 'utf8');
        const rules = [...css.matchAll(/([^{}]*\.ac-peek[^{}]*)\{([^}]*)\}/g)];
        const colours = rules.flatMap(([, sel, body]) => [...body.matchAll(/(?:^|;)\s*color:\s*([^;]+)/g)].map((m) => [sel.trim(), m[1].trim()]));
        assert.ok(colours.some(([sel]) => sel === '.ac-peek > summary'), 'See an example sets its colour');
        const low = [];
        for (const theme of BUILTIN_THEMES) {
            const vars = { ...DEFAULT_VARS, ...theme.variables };
            for (const [sel, value] of colours) {
                const ink = resolve(value, vars);
                for (const s of SURFACES) {
                    if (!/^#/.test(vars[s] || '')) continue;
                    const r = ratio(ink, hex(vars[s]));
                    if (r < 4.5) low.push(`${theme.name} ${sel} on ${s}: ${r.toFixed(2)}`);
                }
            }
        }
        assert.deepStrictEqual(low, [], 'text under 4.5:1');
    });

    const t = await boot();
    try {
        const a = t.network.addUser('peek-a');
        const owner = `user:${a.subject}`;

        await check('GET /api/v1/agents/presets: every preset carries a sample ask and result, as a copy', async () => {
            const r = await t.get('/api/v1/agents/presets');
            assert.strictEqual(r.status, 200, r.text);
            const presets = r.json().presets;
            assert.strictEqual(presets.length, contacts.PRESETS.length);
            for (const p of presets) {
                assert.ok(p.sample && typeof p.sample.ask === 'string' && p.sample.ask.length > 10, `${p.id} has no sample ask`);
                assert.ok(typeof p.sample.result === 'string' && p.sample.result.length > 40, `${p.id} has no sample result`);
            }
            const copy = contacts.presets().presets[0];
            copy.sample.result = 'changed';
            assert.notStrictEqual(contacts.PRESETS[0].sample.result, 'changed', 'presets() hands out a copy');
        });

        await check('Your agents: each preset card has its sample folded under it, outside the create form', async () => {
            const page = await t.get('/me/agents', { as: a });
            assert.strictEqual(page.status, 200, page.text);
            const list = /<ul class="ac-presets">([\s\S]*?)<\/ul>/.exec(page.text);
            assert.ok(list, 'the preset list');
            const items = list[1].split('<li>').slice(1);
            assert.strictEqual(items.length, contacts.PRESETS.length);
            contacts.PRESETS.forEach((p, i) => {
                const item = items[i];
                assert.ok(item.includes(`name="preset" value="${p.id}"`), `${p.id} is card ${i + 1}`);
                const peek = /<details class="ac-peek">([\s\S]*?)<\/details>/.exec(item);
                assert.ok(peek, `${p.id} has a sample`);
                assert.ok(peek[1].includes(String(esc(p.sample.ask))), `${p.id}: the ask`);
                assert.ok(peek[1].includes(String(esc(p.sample.result))), `${p.id}: the result`);
                assert.match(peek[1], /<summary>See an example<span class="sr-only"> from [^<]+<\/span><\/summary>/);
                assert.match(peek[1], /An example, not a real run/);
                const form = /<form[\s\S]*?<\/form>/.exec(item)[0];
                assert.ok(!form.includes('ac-peek'), `${p.id}: the sample is not inside the form that adds it`);
                assert.ok(item.indexOf('</form>') < item.indexOf('<details'), `${p.id}: the sample comes after the form`);
            });
        });

        await check('looking adds nothing: no preset agent, no computer, no app, no task, no routine', async () => {
            await t.get('/me/agents', { as: a });
            await t.get('/api/v1/agents/presets', { as: a });
            const rows = await t.ctx.s.db.many('SELECT preset, computer, apps, is_vibe FROM actor_agents WHERE owner = $1', [owner]);
            assert.strictEqual(rows.length, 1, 'only the first agent, made on the first visit');
            assert.strictEqual(rows[0].is_vibe, true);
            assert.strictEqual(rows[0].preset, null);
            assert.strictEqual(rows[0].computer, null, 'no computer attached');
            assert.deepStrictEqual(typeof rows[0].apps === 'string' ? JSON.parse(rows[0].apps) : rows[0].apps, [], 'no app granted');
            assert.strictEqual(Number(await t.ctx.s.db.value('SELECT count(*) FROM tasks WHERE requester = $1', [owner])), 0, 'nothing ran');
            assert.strictEqual(Number(await t.ctx.s.db.value('SELECT count(*) FROM actor_triggers WHERE owner = $1', [owner])), 0, 'no routine');
        });

        await check('adding from a preset still works, and the sample is not copied into the agent', async () => {
            const page = await t.get('/me/agents', { as: a });
            const csrf = (/name="_csrf" value="([^"]+)"/.exec(page.text) || [])[1];
            const made = await t.get('/me/agents/preset', { as: a, form: { preset: 'inbox', ...(csrf ? { _csrf: csrf } : {}) }, headers: { 'sec-fetch-site': 'same-origin' } });
            assert.strictEqual(made.status, 303, made.text);
            const row = await t.ctx.s.db.maybe('SELECT * FROM actor_agents WHERE owner = $1 AND preset = $2', [owner, 'inbox']);
            assert.ok(row, 'the Inbox agent');
            assert.ok(!JSON.stringify(row).includes(contacts.PRESETS.find((p) => p.id === 'inbox').sample.result.slice(0, 30)), 'no sample in the row');
        });
    } finally {
        await done(t);
    }
})().catch((e) => { console.error(e); process.exit(1); });
