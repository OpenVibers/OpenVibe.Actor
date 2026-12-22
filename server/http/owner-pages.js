'use strict';

/**
 * The owner's console (plan §Z.6): the one page the owner of this Actor has here — the connectors.
 *
 * The owner of the site is the person whose OpenVibe account is the owner (auth/site-owner.js). They may turn a
 * connector off for everyone, and they may say how many calls one person may make to it in one UTC day. Nobody
 * else sees this page: a signed-in person who is not the owner gets the same 404 as a page that does not exist.
 *
 * The page is server-rendered and complete without JavaScript: one form, one switch and one number per connector,
 * and a Save button. The same switches are in the API (/api/v1/admin/connectors).
 */
const express = require('express');
const cache = require('openvibe-shared/cache-policy');
const { asyncRouter } = require('./router');
const { html, raw } = require('../render/html');
const { send } = require('../render/layout');
const connectors = require('../runtime/connectors');
const siteOwner = require('../auth/site-owner');
const { sameOrigin } = require('./principal');

const MAX_CAP = 100000;

/**
 * One typed limit: blank is no limit; 1 to 100000 is that many calls a day for each person. Zero is refused, never
 * read as "no limit": the database keeps no zero limit, and "no calls at all" is the connector's off switch.
 */
function readCap(text) {
    if (text === '') return { cap: null };
    if (!/^\d+$/.test(text)) return { error: `Type a whole number from 1 to ${MAX_CAP}, or leave it blank for no limit.` };
    const n = Number(text);
    if (n === 0) return { error: '0 is not a limit. Leave it blank for no limit, or turn the connector off to allow no calls.' };
    if (n > MAX_CAP) return { error: `The most is ${MAX_CAP} calls a day.` };
    return { cap: n };
}

function createOwnerPages(ctx) {
    const { config, s } = ctx;
    const r = asyncRouter();
    const page = (req, res, o, status = 200) => send(res, status, {
        viewer: req.viewer, config, path: req.originalUrl, styles: ['kit.css'], css: ['css/console.css', 'css/connectors.css'], ...o,
    });
    const isOwner = (req) => siteOwner.isOwner({ viewer: req.viewer, config });
    const loginTo = (req) => `/auth/login?next=${encodeURIComponent(req.originalUrl)}`;

    /** The tools of every connector, from the live registry. */
    const toolsOf = () => {
        const out = {};
        for (const c of connectors.manifest()) out[c.id] = [];
        for (const t of (ctx.registry && ctx.registry.tools) || []) {
            if (t.connector && out[t.connector]) out[t.connector].push(t.name);
        }
        for (const id of Object.keys(out)) out[id].sort();
        return out;
    };

    /** The owner's rows: the site's switch, the cap and the tools of each connector. */
    const rows = async () => {
        const tools = toolsOf();
        const out = [];
        for (const c of connectors.manifest()) {
            const row = await connectors.ownerSwitch(s, c.id);
            out.push({ ...row, tools: tools[row.id] || [] });
        }
        return out;
    };

    /** The limit in force for each person, in words: no limit, or so many calls a day. */
    const limitWords = (cap) => (cap == null ? 'No daily limit' : `Up to ${cap} ${cap === 1 ? 'call' : 'calls'} a day for each person`);

    /**
     * One row: the name, what it does, its tools, the switch for everyone and the daily cap. The words say what is in
     * force (what is saved); the switch and the box say `draft` when a save was refused, so nothing the owner changed
     * is lost: { enabled, cap } as they were sent.
     */
    const rowHtml = (row, draft, bad) => {
        const on = draft ? draft.enabled : row.enabled;
        const capText = draft ? draft.cap : (row.daily_cap == null ? '' : String(row.daily_cap));
        // A refused limit comes back in a text box: a number box drops a value that is not a number ('ten' shows as
        // blank), so the owner would no longer see what they typed and what the error is about.
        const capBox = bad
            ? raw('type="text" inputmode="numeric" autocomplete="off"')
            : raw(`type="number" min="1" max="${MAX_CAP}" step="1" inputmode="numeric"`);
        return html`<div class="cn-conn-row">
<div class="cn-conn-text"><b>${row.name}</b><span>${row.what}</span>
<span class="cn-conn-meta">${row.service} · ${connectors.RISK_WORDS[row.risk] || row.risk} · ${row.tools.length ? row.tools.join(', ') : 'no tools yet'}${row.enabled ? (row.default ? '' : ' · off for each person until they turn it on') : ' · off for everyone'}</span>
<span class="cn-conn-meta cn-conn-limit">${limitWords(row.daily_cap)}</span>
${bad ? html`<span class="cn-conn-bad" id="cap_err_${row.id}">${bad}</span>` : ''}</div>
<div class="cn-conn-switch">
<label class="cn-conn-cap" for="cap_${row.id}">Calls a day <input id="cap_${row.id}" name="cap_${row.id}" ${capBox} value="${capText}" placeholder="no limit" aria-label="Calls a day for ${row.name}"${bad ? raw(` aria-invalid="true" aria-describedby="cap_err_${row.id}"`) : ''}></label>
<input type="hidden" name="o_${row.id}" value="0">
<input class="ovk-switch" type="checkbox" role="switch" name="o_${row.id}" value="1"${on ? raw(' checked') : ''} aria-label="${row.name} for everyone">
<span class="cn-conn-state">${on ? 'On' : 'Off'}</span>
</div></div>`;
    };

    r.get('/owner', (_req, res) => res.redirect(302, '/owner/connectors'));

    /**
     * The page; after a refused save, `draft` holds every switch and limit as the owner sent them and `bad` what was
     * wrong, per connector. The summary at the top is an alert that names each wrong limit and links to its box.
     */
    const render = async (req, res, { saved = false, draft = null, bad = {} } = {}, status = 200) => {
        const list = await rows();
        const refused = Object.keys(bad).length > 0;
        const wrong = list.filter((row) => bad[row.id]);
        const body = html`<header class="cn-head"><h1>Connectors</h1>
<p class="cn-lede">What every agent on this Actor may reach. A connector you turn off is off for everyone. A limit of
calls a day is counted for each person on their own.</p></header>
${saved ? html`<p class="cm-ok" role="status">Saved. The next run of every agent on this Actor uses these switches.</p>` : ''}
${refused ? html`<div class="cn-conn-bad" role="alert" aria-labelledby="cn-conn-bad-h"><p id="cn-conn-bad-h"><b>Nothing was saved.</b> Your changes are still below; fix ${wrong.length === 1 ? 'this limit' : 'these limits'} and save again:</p>
<ul>${wrong.map((row) => raw(html`<li><a href="#cap_${row.id}">${row.name}: ${bad[row.id]}</a></li>`))}</ul></div>` : ''}
<section class="cn-card" aria-labelledby="cn-conn-h"><h2 id="cn-conn-h">The connectors</h2>
<p class="cn-note">Turn a connector off and no agent may use its tools. A person may still switch their own copy on
and off, but never past this.</p>
<p class="cn-note">Calls a day: leave it blank for no limit, or type 1 or more. To allow no calls at all, turn the
connector off.</p>
<form method="post" action="/owner/connectors">
${list.map((row) => raw(rowHtml(row, refused && draft ? draft[row.id] || null : null, bad[row.id])))}
<p><button class="sc-btn" type="submit">Save</button></p>
</form>
</section>
<section class="cn-card" aria-labelledby="cn-conn-more"><h2 id="cn-conn-more">Where this goes</h2>
<p class="cn-note">Each person changes their own connectors in Settings → Connectors.</p>
<p class="cn-more"><a href="/chat/settings">Settings</a> · <a href="/chat">Back to the chat</a></p>
</section>`;
        return page(req, res, {
            title: refused ? 'Error: Connectors' : 'Connectors',
            crumbs: [{ label: 'Chat', href: '/chat' }, { label: 'Connectors' }],
            body: raw(body),
        }, status);
    };

    r.get('/owner/connectors', async (req, res) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        if (!req.viewer || req.viewer.kind !== 'user') return res.redirect(302, loginTo(req));
        if (!isOwner(req)) return res.status(404).type('text/plain').send('No such page.');
        return render(req, res, { saved: req.query.saved === '1' });
    });

    r.post('/owner/connectors', express.urlencoded({ extended: false, limit: '4kb' }), async (req, res) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        if (!req.viewer || req.viewer.kind !== 'user') return res.redirect(302, loginTo(req));
        if (!isOwner(req)) return res.status(404).type('text/plain').send('No such page.');
        if (!sameOrigin(req, config.baseUrl)) return res.status(403).type('text/plain').send('Change this on openvibe.actor itself.');
        const body = req.body || {};
        // Every limit is read before anything is saved: one wrong limit saves nothing, so no switch changes half-way,
        // and the page comes back with the whole draft (every switch and every limit as sent), not what is stored.
        const changes = [];
        const draft = {};
        const bad = {};
        for (const c of connectors.manifest()) {
            const rawSwitch = body[`o_${c.id}`];
            const on = Array.isArray(rawSwitch) ? rawSwitch[rawSwitch.length - 1] : rawSwitch;
            const enabled = on === '1' || on === 'true';
            const capRaw = body[`cap_${c.id}`];
            const cap = String(Array.isArray(capRaw) ? capRaw[capRaw.length - 1] : (capRaw == null ? '' : capRaw)).trim();
            draft[c.id] = { enabled, cap: cap.slice(0, 40) };
            const read = readCap(cap);
            if (read.error) bad[c.id] = read.error;
            changes.push({ id: c.id, enabled, dailyCap: read.cap });
        }
        if (Object.keys(bad).length) return render(req, res, { draft, bad }, 422);
        await s.tx(async () => {
            for (const c of changes) {
                await connectors.setOwnerSwitch(s, c.id, { enabled: c.enabled, dailyCap: c.dailyCap, who: `user:${req.viewer.subject}` });
            }
        });
        return res.redirect(303, '/owner/connectors?saved=1');
    });

    return r;
}

module.exports = { createOwnerPages, readCap };
