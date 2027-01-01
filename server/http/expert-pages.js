'use strict';

/**
 * The Experts (plan §D items 6 and 10; 2026-11-18): the gallery, an Expert's page and its install screen, on
 * openvibe.actor. openvibe.expert sends its paths here (its own domain gets the pages once it has its own sign-in).
 *
 *   GET  /experts                 the gallery: OpenVibe's own first, then what people shared in public
 *   GET  /experts/:id             one Expert: who it is, how it talks, what it believes and never does, what it may use,
 *                                 what to try first; Install
 *   GET  /experts/:id/install     signed in: the inputs it needs, everything it may do and its price a run, one yes
 *   POST /experts/:id/install     makes it the person's own agent (blueprints.install) → /me/agents/:id
 *   GET  /me/agents/:id/update    an installed Expert's waiting version: what is new, all it may do, its price a run, one yes
 *   POST /me/agents/:id/update    moves the agent to that version (blueprints.update), at that price only
 *
 * The documents come from the store (server/agents/blueprints.js): a private blueprint is 404 here, a link-only one
 * answers to its address and is not listed.
 *
 * One version, start to end (plan 254): ?version=N shows that published version with its own grade, and Try it, Install
 * and Remix carry N, so a person tries, agrees to and copies the version they read, never one published since. With
 * ACTOR_EXPERT_RUN_COMMAND=1 it also shows `openvibe-agent run bp_x@N`, the same version on the person's own computer.
 */
const express = require('express');
const { asyncRouter } = require('./router');
const { sameOrigin } = require('./principal');
const { html, raw } = require('../render/html');
const { send } = require('../render/layout');
const blueprints = require('../agents/blueprints');
const checks = require('../agents/expert-checks');
const { createTask } = require('../tasks/create');
const bp = require('openvibe-sdk/agents/blueprint');
const glyphs = require('openvibe-shared/glyphs');
const kit = require('openvibe-shared/kit');
const { FLOOR_WORDS } = require('./agent-contacts-ui');
const seo = require('openvibe-shared/seo');
const cache = require('openvibe-shared/cache-policy');
const { isExpertRequest, expertHostOf } = require('./expert-host');
const { dollars, pricesOf, priceWire, heldPrice, pricesOn, priceKey } = require('../agents/expert-price');

const ID = /^bp_[A-Za-z0-9_-]{3,40}$/;
/** A version a form or a link names (a whole number from 1), else null: the latest published. */
const pinOf = (v) => (/^[1-9][0-9]{0,5}$/.test(String(v == null ? '' : v)) ? Number(v) : null);
/** PATH naming version V when V is one: a sign-in, a refusal or Back returns to the version the person was reading. */
const pinned = (path, v) => (pinOf(v) == null ? path : `${path}?version=${pinOf(v)}`);
const PUBLIC_CACHE = 'public, max-age=60';
// The common tools and starts, said the way a person would (the SDK's own words are the fallback).
const TOOL_WORDS = {
    'ov:live.chat.read': 'reads your stream\'s chat',
    'ov:live.transcript.read': 'reads what is said on your stream',
    'ov:live.chat.post': 'posts in your chat',
    'ov:media.clip.create': 'makes clips of your stream',
    'ov:finance.read': 'reads your money on OpenVibe Finance (accounts, months, bills, goals), once you allow it on your Apps page',
    'ov:finance.write': 'sorts your transactions and adds rules on OpenVibe Finance (never deletes, never moves money), once you allow read and write on your Apps page',
    'harness:auto': 'writes code with a coding agent',
};
const EVENT_WORDS = { 'live.stream.started': 'starts when you go live' };
const DIAL_WORDS = {
    warmth: ['dry', 'a little dry', '', 'warm', 'very warm'],
    play: ['serious', 'mostly serious', '', 'playful', 'very playful'],
    length: ['brief', 'short', '', 'thorough', 'very thorough'],
    edge: ['gentle', 'soft-spoken', '', 'direct', 'blunt'],
};

const cap = (s) => (s ? String(s).charAt(0).toUpperCase() + String(s).slice(1) : '');

function face(doc, size = 48) {
    const f = doc.face || {};
    const hue = Number.isFinite(f.hue) ? f.hue : 220;
    const svg = glyphs.svg(f.glyph || 'robot', { size: 24 }) || glyphs.svg('robot', { size: 24 });
    return html`<span class="ac-face ex-face" style="--h:${String(hue)};--s:${String(size)}px" aria-hidden="true">${raw(svg)}</span>`;
}

/** How it talks, from the soul's four dials: "warm, playful, brief" (the middle of a dial says nothing). */
function talks(soul) {
    const d = (soul && soul.dials) || {};
    const words = ['warmth', 'play', 'length', 'edge'].map((k) => DIAL_WORDS[k][(Number(d[k]) || 0) + 2]).filter(Boolean);
    return cap(words.length ? words.join(', ') : 'even and plain');
}

/** What it may do, each ask in words, the ones that ask every time marked. */
function askWords(a) {
    if (a.part === 'hands' && a.key.startsWith('hands:') && TOOL_WORDS[a.key.slice(6)]) return cap(TOOL_WORDS[a.key.slice(6)] + (a.ask ? ' (asks you first each time)' : ''));
    const ev = /^when:event:(.+)$/.exec(a.key);
    if (ev && EVENT_WORDS[ev[1]]) return cap(EVENT_WORDS[ev[1]]);
    return cap(a.words);
}

function authorLine(row, doc) {
    const who = row.owner === 'service:actor' ? 'OpenVibe' : 'someone on OpenVibe';
    return `By ${who} · version ${doc.version}${doc.licence ? ` · ${doc.licence}, remix it` : ''}`;
}

/** A gallery card's price (expert-price.js priceWire): one short line, or nothing when no price is known. */
function cardPrice(p) {
    if (!p) return '';
    const words = p.shown == null ? 'Free on your allowance' : `About ${p.shown} a run${p.free ? ', or free on your allowance' : ''}`;
    return html`<span class="ex-card-price">${words}</span>`;
}

/** The price of a run of the version shown (expert-price.js): what Exchange's credits cost, and the free allowance. */
function priceLine(doc, p) {
    if (p.own) return ownLine(doc, p);
    if (p.usd == null) return html`<p class="ex-check ex-price"><b>Version ${String(doc.version)} runs on your free allowance</b></p>`;
    const note = `${p.turns} model calls${p.model ? ` on ${p.model}` : ''}, at OpenVibe.Exchange prices.${p.free ? ' Free while your free allowance lasts.' : ''}`;
    return html`<p class="ex-check ex-price"><b>Version ${String(doc.version)} costs about ${dollars(p.usd)} a run</b><small>${note}</small></p>`;
}

/**
 * Signed in, the price on the person's own choice when the Dispatcher would run it there (expert-price.js ownOf): their
 * computer, or their own key. Said as the price of that choice, with Exchange's credits price beside it, since a run goes
 * there only when their settings send it there.
 */
function ownLine(doc, p) {
    const v = `version ${String(doc.version)}`;
    const head = p.own.rung === 'machine' ? `On your computer ${p.own.machine}, ${v} runs free` : `With your own key, ${v} costs you no Vibes`;
    const calls = `${p.turns} model calls on ${p.own.model}${p.own.rung === 'key' ? ', which your provider bills to your key' : ''}.`;
    const credits = p.usd != null ? ` On OpenVibe.Exchange credits it is about ${dollars(p.usd)} a run.` : '';
    return html`<p class="ex-check ex-price"><b>${head}</b><small>${calls}${credits}${p.free ? ' Free while your free allowance lasts.' : ''}</small></p>`;
}

/**
 * Run it on your computer: the copyable `openvibe-agent run bp_x@N` for the version on the page (the SDK reads exactly
 * that version from GET /api/v1/gallery/:id?version=N). Only a published version takes a new run, so a retired one
 * shows none.
 */
function runCommand(doc, state) {
    if ((state || doc.state) !== 'published') return '';
    const code = `openvibe-agent run ${bp.ref(doc)}`;
    return html`<section class="ex-sec"><h2>${raw(glyphs.svg('terminal', { size: 18 }))}<span>Run it on your computer</span></h2>
<p class="ex-note">Version ${String(doc.version)}, exactly, with the OpenVibe SDK and your developer key. Nothing is installed here. It asks you before each tool, file change or command, and spends at most 5¢ a run unless you allow more.</p>
${raw(kit.snippet({ code, id: 'ex-run-cmd', label: 'Copy the command' }))}</section>`;
}

function createExpertPages(ctx) {
    const { config, s, engine } = ctx;
    // Off by default (ACTOR_EXPERT_PRICES); read at each request, so a test may put its own in ctx.
    pricesOf(ctx);
    const r = asyncRouter();
    r.use('/experts', express.urlencoded({ extended: false, limit: '32kb' }));
    const signed = (req) => req.viewer && req.viewer.kind === 'user' && req.viewer.subject;
    const owner = (req) => `user:${req.viewer.subject}`;
    const page = (req, res, o, status = 200) => send(res, status, {
        viewer: req.viewer, config, path: req.originalUrl, styles: ['kit.css'], css: ['css/agents.css', 'css/experts.css'], ...o,
    });
    const notFound = (req, res) => page(req, res, { title: 'No such Expert', body: html`<h1>No such Expert</h1><p><a href="${here(req, '/experts')}">See all the Experts</a></p>` }, 404);
    const load = async (id, version = null) => (ID.test(String(id || '')) ? blueprints.get(s, null, id, { version }) : null);
    const pinField = (doc) => html`<input type="hidden" name="version" value="${String(doc.version)}">`;

    // openvibe.expert's crawler files (expert-host.js sends its /robots.txt, /sitemap.xml and /llms.txt here): the
    // gallery and every Expert in it, at openvibe.expert's own addresses. On any other host these are not pages.
    const expertBase = String((config.expert && config.expert.baseUrl) || 'https://openvibe.expert').replace(/\/+$/, '');
    const onExpert = (req) => isExpertRequest(req, expertHostOf(config));
    // A link to a gallery page names the address it is served at: on openvibe.expert /experts and /experts/<bp> only
    // answer 301 to / and /<bp> (Search Console counted them as duplicates, plan-crawl-1206 d). Elsewhere, unchanged.
    const here = (req, p) => (onExpert(req) ? (String(p).replace(/^\/experts(?=\/|\?|$)/, '') || '/') : p);
    const TEXT = cache.htmlHeaders({ maxAge: 3600 });
    const listed = async () => ((await blueprints.gallery(s).catch(() => null)) || []).filter((x) => x && x.row && /^bp_[a-z0-9_]{1,80}$/.test(String(x.row.id)) && x.doc && x.doc.name);
    r.get('/experts/robots.txt', (req, res) => {
        if (!onExpert(req)) return res.status(404).end();
        res.type('text/plain').set('Cache-Control', TEXT).send('# openvibe.expert: Experts, agents with a personality and a job, are for search and AI crawlers; sign-in and the API are not.\n'
            + seo.robotsTxt({ sitemaps: [`${expertBase}/sitemap.xml`], disallow: ['/auth/', '/api/', '/new', '/mine'] }));
    });
    r.get('/experts/sitemap.xml', async (req, res) => {
        if (!onExpert(req)) return res.status(404).end();
        const urls = [{ loc: `${expertBase}/`, changefreq: 'daily', priority: 1 }]
            .concat((await listed()).map(({ row }) => ({ loc: `${expertBase}/${row.id}`, ...(row.updated_at ? { lastmod: String(row.updated_at).slice(0, 10) } : {}), changefreq: 'weekly', priority: 0.7 })));
        res.type('application/xml').set('Cache-Control', TEXT).send(seo.sitemapXml(urls));
    });
    r.get('/experts/llms.txt', async (req, res) => {
        if (!onExpert(req)) return res.status(404).end();
        const all = await listed();
        const lines = ['# OpenVibe Expert', '', '> Agents with a personality and a job. Read who each one is and what it may do, try it in a chat with sample details, then install it as your own agent on OpenVibe.Actor, or remix it into your own.', '',
            '## Start here', '', `- [The gallery](${expertBase}/): every Expert, by what it is for`, `- [OpenVibe.Actor](https://openvibe.actor/): where an installed Expert runs your tasks`, '',
            '## Experts', '', ...all.slice(0, 200).map(({ row, doc }) => `- [${String(doc.name).replace(/[\[\]\n]/g, ' ').slice(0, 80)}](${expertBase}/${row.id})${doc.summary ? `: ${String(doc.summary).replace(/\s+/g, ' ').slice(0, 200)}` : ''}`), '',
            '## Optional', '', `- [Sitemap](${expertBase}/sitemap.xml)`, ''];
        res.type('text/plain').set('Cache-Control', TEXT).send(lines.join('\n'));
    });
    r.get('/experts', async (req, res) => {
        const list = await blueprints.gallery(s).catch(() => null);
        // Plan 254 (ACTOR_EXPERT_GRADES=1): each card says the grade of the version it shows, when that version has one.
        const grades = await checks.galleryGrades(s, config, list || []);
        const tag = /^[a-z][a-z0-9-]{0,40}$/.test(String(req.query.tag || '')) ? String(req.query.tag) : '';
        const all = (list || []).map((x) => ({ row: x.row, doc: x.doc }));
        const shown = tag ? all.filter((x) => (x.doc.tags || []).includes(tag)) : all;
        const counts = new Map();
        for (const x of all) for (const t of x.doc.tags || []) counts.set(t, (counts.get(t) || 0) + 1);
        const tags = [...counts.entries()].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 8).map(([t]) => t);
        // Each card's price is of the version the card opens (its latest), the same one the API's card carries.
        const prices = await Promise.all(shown.map((x) => priceWire(ctx, x.doc)));
        const body = html`<header class="ex-hero">
<h1>Experts</h1>
<p class="ex-lede">Agents with a personality and a job. Read who each one is and what it may do, then install it as your own agent, or remix it into your own.</p>
</header>
${tags.length ? html`<nav class="ex-tags" aria-label="Show Experts about">
<a class="ex-tag${tag ? '' : ' is-on'}" href="${here(req, '/experts')}"${tag ? '' : raw(' aria-current="page"')}>All</a>${tags.map((t) => html`<a class="ex-tag${t === tag ? ' is-on' : ''}" href="${here(req, '/experts')}?tag=${t}"${t === tag ? raw(' aria-current="page"') : ''}>${t}</a>`)}
</nav>` : ''}
${list === null ? raw(kit.empty({ icon: 'cloud-off', title: 'The gallery could not be read', text: 'Try again in a minute.' }))
    : !shown.length ? raw(kit.empty({ icon: 'robot', title: 'No Experts here yet', text: 'Make one on Actor and share it in public.' }))
        : html`<ul class="ex-grid">${shown.map(({ row, doc }, i) => html`<li><a class="ex-card" href="${here(req, `/experts/${row.id}`)}">
<span class="ex-card-head">${face(doc, 44)}<span class="ex-card-name"><b>${doc.name}</b>${row.owner === 'service:actor' ? html`<span class="ex-by">OpenVibe</span>` : ''}</span></span>
${doc.soul && doc.soul.who ? html`<span class="ex-who">${doc.soul.who}</span>` : ''}
<span class="ex-sum">${doc.summary}</span>
${grades.of(row) ? html`<span class="ex-card-grade">Checked on its examples: ${grades.of(row).mean.toFixed(1)} of 5</span>` : ''}
${cardPrice(prices[i])}
${(doc.starters || []).length ? html`<span class="ex-try">${raw(glyphs.svg('spark', { size: 14 }))}<span>${doc.starters[0].label}</span></span>` : ''}
</a></li>`)}</ul>`}
<p class="ex-foot"><a href="/experts/new">Make your own Expert</a>: say what it is for, give it a soul (or bring a SOUL.md), and share it here. <a href="/experts/mine">Yours</a>.</p>`;
        page(req, res, {
            title: 'Experts: agents with a personality and a job', index: true, cache: checks.galleryCache(grades.state), crumbs: [{ label: 'Experts' }],
            description: 'OpenVibe\'s Experts: a purchase researcher, a stream producer, a security reviewer and more. Read who each is and what it may do, then install it as your own agent.',
            body,
        });
    });

    r.get('/experts/:id', async (req, res) => {
        const got = await load(req.params.id, pinOf(req.query.version));
        if (!got || got.doc.state === 'draft') return notFound(req, res);
        const { row, doc } = got;
        const older = Number(doc.version) < Number(row.latest);
        const signedIn = Boolean(req.viewer && req.viewer.kind === 'user');
        const soul = doc.soul || {};
        const asks = bp.asks(doc);
        // Checked on its own examples (plan §AD.28 item 9): the mean and each graded answer, when this version has them.
        const check = await checks.scoreOf(s, row.id, Number(doc.version) || row.latest).catch(() => null);
        const graded = new Map(((check && check.rows) || []).map((x) => [x.example, x]));
        // A retired version takes no new run (as runCommand), so it shows no price a run. Signed in, also on the person's
        // own keys and computers (their own session token, to OpenVibe.AI only).
        const person = signedIn ? { subject: req.viewer.subject, token: req.token || req.viewer.token || null } : null;
        const price = ctx.expertPrices && (got.state || doc.state) === 'published' ? await ctx.expertPrices.perRun(doc, { person }).catch(() => null) : null;
        const run = config.expert && config.expert.runCommand ? runCommand(doc, got.state) : '';
        const body = html`<header class="ex-head">
${face(doc, 72)}
<div class="ex-head-t"><h1>${doc.name}</h1>
${soul.who ? html`<p class="ex-who">${soul.who}</p>` : ''}
<p class="ex-sum">${doc.summary}</p>
<p class="ex-meta">${authorLine(row, doc)}</p>
${price ? priceLine(doc, price) : ''}
${older ? html`<p class="ex-note">An older version. Try it, Install and Remix use this one. <a href="${here(req, `/experts/${row.id}`)}">See version ${String(row.latest)}, the newest</a></p>` : ''}</div>
<div class="ex-cta"><form method="post" action="/experts/${row.id}/try"><input type="hidden" name="starter" value="0">${pinField(doc)}<button type="submit" class="ex-btn ex-btn--primary">${raw(glyphs.svg('chat', { size: 18 }))}<span>Try it</span></button></form>
<a class="ex-btn" href="/experts/${row.id}/install?version=${String(doc.version)}">${raw(glyphs.svg('plus', { size: 18 }))}<span>Install</span></a>
${doc.licence ? html`<form method="post" action="/experts/${row.id}/remix">${pinField(doc)}<button type="submit" class="ex-btn">${raw(glyphs.svg('copy', { size: 18 }))}<span>Remix</span></button></form>` : ''}${signedIn ? '' : html`<p class="ex-cta-note">Try it uses sample data and installs nothing. Install and Remix need an OpenVibe account; you sign in when you choose either, and Install shows every permission before it runs.</p>`}</div>
</header>
${(doc.starters || []).length ? html`<section class="ex-sec"><h2>${raw(glyphs.svg('spark', { size: 18 }))}<span>Try it now</span></h2>
<p class="ex-note">A chat with ${doc.name} that uses sample details instead of yours. It may not use your apps, computer or memory, and nothing is installed.</p>
<div class="ex-starts">${doc.starters.slice(0, 4).map((st, i) => html`<form method="post" action="/experts/${row.id}/try"><input type="hidden" name="starter" value="${String(i)}">${pinField(doc)}<button type="submit" class="ex-start">${st.label}</button></form>`)}</div></section>` : ''}
<section class="ex-sec"><h2>${raw(glyphs.svg('chat', { size: 18 }))}<span>How it talks</span></h2>
<p>${talks(soul)}${(soul.quirks || []).length ? html`. ${soul.quirks.join(' ')}` : '.'}</p>
${soul.pushback ? html`<p><b>When it disagrees:</b> ${soul.pushback}</p>` : ''}</section>
${(soul.believes || []).length ? html`<section class="ex-sec"><h2>${raw(glyphs.svg('heart', { size: 18 }))}<span>What it believes</span></h2>
<ul class="ex-list">${soul.believes.map((b) => html`<li>${b}</li>`)}</ul></section>` : ''}
<section class="ex-sec"><h2>${raw(glyphs.svg('shield', { size: 18 }))}<span>What it never does</span></h2>
<ul class="ex-list">${(soul.never || []).map((n) => html`<li>${n}</li>`)}</ul>
<p class="ex-note">Like every agent on OpenVibe, it always asks you before ${Object.values(FLOOR_WORDS).join(', ')}, or posting as you.</p></section>
<section class="ex-sec"><h2>${raw(glyphs.svg('key', { size: 18 }))}<span>What it may use</span></h2>
<ul class="ex-list">${asks.map((a) => html`<li>${askWords(a)}</li>`)}</ul></section>
${run}
${(doc.knows.examples || []).length ? html`<section class="ex-sec"><h2>${raw(glyphs.svg('spark', { size: 18 }))}<span>Try it with</span></h2>
${check ? html`<p class="ex-check"><b>Checked on these: ${check.mean.toFixed(1)} of 5</b><small>Its answers from its instructions alone, graded against what a good answer does by the Decisions API, ${new Date(check.at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })}.</small></p>` : ''}
<ul class="ex-tries">${doc.knows.examples.map((e, i) => html`<li><p class="ex-ask">“${e.ask}”</p><p class="ex-good">${e.good}</p>${graded.has(i) ? html`<details class="ex-graded"><summary>${graded.get(i).level}, ${graded.get(i).score.toFixed(1)} of 5: read its answer</summary><p>${graded.get(i).answer.slice(0, 1500)}</p></details>` : ''}</li>`)}</ul></section>` : ''}
${doc.memory && doc.memory.remember ? html`<section class="ex-sec"><h2>${raw(glyphs.svg('brain', { size: 18 }))}<span>What it remembers</span></h2>
<p>${doc.memory.remember} You can read and forget each thing it keeps.</p></section>` : ''}
<p class="ex-back"><a href="${here(req, '/experts')}">All the Experts</a></p>`;
        page(req, res, {
            title: `${doc.name}, an Expert`, index: row.visibility === 'public' && !older, cache: PUBLIC_CACHE,
            description: String(`${doc.name}: ${doc.summary}`).slice(0, 160),
            crumbs: [{ label: 'Experts', href: here(req, '/experts') }, { label: doc.name }], body,
            // The kit's copy button for the command (hidden where the clipboard does not work).
            ...(run ? { sharedScripts: ['kit-web.js'] } : {}),
        });
    });

    // The price of a run of DOC (the same as on its page), or null: off, Exchange unread, nothing it may use priced, or a
    // retired version (it takes no new run, so its page shows no price either; blueprints.get gives DOC its own state).
    // Fresh: a cached catalog past its ten minutes waits for the read replacing it, so the yes is checked against it.
    const priceNow = (doc) => heldPrice(ctx, doc);

    async function installForm(req, res, row, doc, { error = '', inputs = {}, price } = {}, status = 200) {
        const asks = bp.asks(doc);
        if (price === undefined) price = await priceNow(doc);
        const body = html`<header class="ex-head ex-head--small">${face(doc, 56)}<div class="ex-head-t"><h1>Install ${doc.name}</h1>
<p class="ex-sum">It becomes your own agent. You can change its rules, pause it or remove it any time.</p>
<p class="ex-meta">Version ${String(doc.version)}</p>
${Number(doc.version) < Number(row.latest) ? html`<p class="ex-note">Version ${String(row.latest)} is newer. This installs version ${String(doc.version)} and only what it may do below; version ${String(row.latest)} waits on your agent as an update until you say yes to it.</p>` : ''}</div></header>
${error ? html`<p class="ex-error" role="alert">${error}</p>` : ''}
<form class="ex-form" method="post" action="/experts/${row.id}/install">${pinField(doc)}<input type="hidden" name="price" value="${priceKey(price)}">
${(doc.inputs || []).map((i) => html`<label class="ex-field"><span>${i.label || i.id}${i.required ? '' : ' (optional)'}</span>
<input name="input_${i.id}" value="${String(inputs[i.id] || '')}" autocomplete="off" spellcheck="false"${i.required ? raw(' required') : ''} maxlength="200"></label>`)}
<section class="ex-sec"><h2>${raw(glyphs.svg('key', { size: 18 }))}<span>What it may do</span></h2>
<ul class="ex-list">${asks.map((a) => html`<li>${askWords(a)}</li>`)}</ul>
${price ? priceLine(doc, price) : ''}
<p class="ex-note">It always asks you before ${Object.values(FLOOR_WORDS).join(', ')}, or posting as you.</p></section>
<label class="ex-agree"><input type="checkbox" name="agreed" value="all" required><span class="ex-switch" aria-hidden="true"></span><span>Install version ${String(doc.version)} and let it do only what is listed above${price ? ', at the price shown' : ''}</span></label>
<p class="ex-cta"><button class="ex-btn ex-btn--primary" type="submit">${raw(glyphs.svg('plus', { size: 18 }))}<span>Install</span></button>
<a class="ex-btn" href="${here(req, pinned(`/experts/${row.id}`, doc.version))}">Back</a></p>
</form>`;
        page(req, res, { title: `Install ${doc.name}`, crumbs: [{ label: 'Experts', href: here(req, '/experts') }, { label: doc.name, href: here(req, pinned(`/experts/${row.id}`, doc.version)) }, { label: 'Install' }], body }, status);
    }

    r.get('/experts/:id/install', async (req, res) => {
        if (!signed(req)) return res.redirect(303, `/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
        const got = await load(req.params.id, pinOf(req.query.version));
        if (!got || got.doc.state === 'draft') return notFound(req, res);
        return installForm(req, res, got.row, got.doc);
    });

    // Try it (plan §AD.28 item 9): a chat with a trial of this Expert (its persona, nothing it may do granted, sample
    // details for its inputs; blueprints.trial), its first message one of its starters. Nothing is installed.
    r.post('/experts/:id/try', async (req, res) => {
        const version = pinOf(req.body && req.body.version);
        if (!signed(req)) return res.redirect(303, `/auth/login?next=${encodeURIComponent(pinned(`/experts/${req.params.id}`, version))}`);
        if (!sameOrigin(req, config.baseUrl)) return res.status(403).type('text/plain').send('A try must come from openvibe.actor itself.');
        const got = await load(req.params.id, version);
        if (!got || got.doc.state === 'draft') return notFound(req, res);
        const starters = Array.isArray(got.doc.starters) ? got.doc.starters : [];
        const i = Number.parseInt(String((req.body && req.body.starter) || '0'), 10);
        const start = starters[Number.isInteger(i) && i >= 0 && i < starters.length ? i : 0];
        const text = (start && start.text) || 'Hello. What can you do for me?';
        const back = here(req, pinned(`/experts/${got.row.id}`, got.doc.version));
        const sorry = (message, status) => page(req, res, { title: `Try ${got.doc.name}`, crumbs: [{ label: 'Experts', href: here(req, '/experts') }, { label: got.doc.name, href: back }],
            body: html`<h1>Try ${got.doc.name}</h1><p>${message}</p><p><a class="ex-btn" href="${pinned(`/experts/${got.row.id}/install`, got.doc.version)}">Install it</a> <a class="ex-btn" href="${back}">Back</a></p>` }, status);
        let tried;
        try {
            tried = await blueprints.trial(s, config, owner(req), got.row.id, { username: req.viewer.username || null, version: got.doc.version });
        } catch (e) {
            if (e instanceof blueprints.BlueprintError) return sorry(e.message, e.status >= 400 && e.status < 500 ? e.status : 422);
            throw e;
        }
        if (!tried) return notFound(req, res);
        const out = await createTask({ s, config, engine, principal: { requester: owner(req), project: null }, body: { task: text, mode: 'balanced', agent_id: tried.agent.id },
            personToken: req.token || (req.viewer && req.viewer.token) || null,
            timezone: req.cookies && req.cookies.ov_tz ? String(req.cookies.ov_tz).slice(0, 64) : null });
        if (out.code) return sorry(out.code === 'actor.budget.day_spent' || out.code === 'actor.allowance.exhausted' ? 'You have used today\'s free allowance. It comes back at midnight UTC.' : (out.detail || 'That could not start. Try again in a moment.'), out.status === 429 || out.status === 503 ? out.status : 422);
        return res.redirect(303, `/chat/${out.task.id}`);
    });

    r.post('/experts/:id/install', async (req, res) => {
        const pin = pinOf(req.body && req.body.version);
        if (!signed(req)) return res.redirect(303, `/auth/login?next=${encodeURIComponent(pinned(`/experts/${req.params.id}/install`, pin))}`);
        if (!sameOrigin(req, config.baseUrl)) return res.status(403).type('text/plain').send('An install must come from openvibe.actor itself.');
        // The version the screen showed: its asks are the ones the person said yes to.
        const got = await load(req.params.id, pin);
        if (!got || got.doc.state === 'draft') return notFound(req, res);
        const body = req.body || {};
        const inputs = {};
        for (const i of got.doc.inputs || []) {
            const v = String(body[`input_${i.id}`] || '').trim().slice(0, 200);
            if (v) inputs[i.id] = v;
        }
        // A yes counts only for the version its screen named. A form that names none (a page from before versions were
        // carried) or a version that takes no new installs agrees to nothing: the newest is shown for a fresh yes.
        if (pin == null || got.state === 'retired') {
            const fresh = pin == null ? got : await load(req.params.id);
            if (!fresh || fresh.doc.state === 'draft') return notFound(req, res);
            const why = pin == null ? 'Read what it may do, then say yes.' : `Version ${pin} takes no new installs. This is version ${fresh.doc.version}: read what it may do, then say yes.`;
            return installForm(req, res, fresh.row, fresh.doc, { error: why, inputs }, 409);
        }
        // Read again right before the install: a yes is to the price its screen showed. A form from before prices were
        // carried names none, and a price that moved or can no longer be read shows the screen again as it is now.
        const price = await priceNow(got.doc);
        if (body.agreed !== 'all') return installForm(req, res, got.row, got.doc, { error: 'Say yes to what it may do first.', inputs, price }, 422);
        if (String(body.price || 'none') !== priceKey(price)) {
            const why = price ? 'The price is not the one you said yes to. Read it, then say yes.' : 'The price could not be checked again just now. Say yes again to install without it.';
            return installForm(req, res, got.row, got.doc, { error: why, inputs, price }, 409);
        }
        try {
            const out = await blueprints.install(s, config, owner(req), got.row.id, { version: got.doc.version, inputs, agreed: bp.asks(got.doc).map((a) => a.key) });
            if (!out) return notFound(req, res);
            return res.redirect(303, `/me/agents/${out.agent.id}?installed=1`);
        } catch (e) {
            if (e instanceof blueprints.BlueprintError) return installForm(req, res, got.row, got.doc, { error: e.message, inputs, price }, e.status >= 400 && e.status < 500 ? e.status : 422);
            throw e;
        }
    });

    // Take an installed Expert's update (plan 254): the version that waits, what it may do (the new asks said as new)
    // and its price a run, one yes. The yes holds to that version and that price: both are read again right before the
    // move, and either one changed shows the screen again as it is now, with nothing moved.
    r.use('/me/agents/:id/update', express.urlencoded({ extended: false, limit: '8kb' }));
    async function waiting(req) {
        const inst = await blueprints.installOf(s, owner(req), req.params.id);
        if (!inst) return null;
        const now = Number(inst.version);
        const pending = inst.pending == null ? null : Number(inst.pending);
        const from = await blueprints.versionOf(s, inst.blueprint_id, now);
        const to = pending != null && pending > now ? await blueprints.versionOf(s, inst.blueprint_id, pending) : null;
        // The version's own state (its row), as blueprints.get gives it: a retired one has no price a run.
        const doc = to && to.doc && (to.state && to.state !== to.doc.state ? { ...to.doc, state: to.state } : to.doc);
        return { inst, now, from: from && from.doc, doc: doc || null };
    }
    const noInstall = (req, res) => page(req, res, { title: 'No such agent', body: html`<h1>No such agent</h1><p>None of your agents here was installed from an Expert.</p><p><a class="ex-btn" href="/me/agents">Your agents</a></p>` }, 404);

    async function updateForm(req, res, w, { error = '', price } = {}, status = 200) {
        const back = `/me/agents/${w.inst.agent_id}?tab=trust#expert`;
        const crumbs = [{ label: 'Your agents', href: '/me/agents' }, { label: 'Update' }];
        if (!w.doc) {
            return page(req, res, { title: 'No update waits', crumbs, body: html`<h1>No update waits</h1>${error ? html`<p class="ex-error" role="alert">${error}</p>` : ''}
<p>This agent runs version ${String(w.now)}. No newer version waits for your yes.</p><p class="ex-cta"><a class="ex-btn" href="${back}">Back to your agent</a></p>` }, status);
        }
        const doc = w.doc;
        if (price === undefined) price = await priceNow(doc);
        // Prices on and none read (Exchange down, nothing it may use priced): no quote, so no yes to take. The form carries
        // `unread`, which no price ever matches, and the screen offers no Update until a price is read (plan 254).
        const unread = !price && pricesOn(ctx);
        const fresh = new Set((w.from ? bp.wider(w.from, doc) : bp.asks(doc)).map((a) => a.key));
        const body = html`<header class="ex-head ex-head--small">${face(doc, 56)}<div class="ex-head-t"><h1>Update ${doc.name}</h1>
<p class="ex-sum">Your agent runs version ${String(w.now)}. Version ${String(doc.version)} waits for your yes, and nothing of it is used until then.</p>
<p class="ex-meta">Version ${String(w.now)} to version ${String(doc.version)}</p></div></header>
${error ? html`<p class="ex-error" role="alert">${error}</p>` : ''}
<form class="ex-form" method="post" action="/me/agents/${w.inst.agent_id}/update">${pinField(doc)}<input type="hidden" name="price" value="${unread ? 'unread' : priceKey(price)}">
<section class="ex-sec"><h2>${raw(glyphs.svg('key', { size: 18 }))}<span>What version ${String(doc.version)} may do</span></h2>
<ul class="ex-list">${bp.asks(doc).map((a) => html`<li>${fresh.has(a.key) ? html`<b>New:</b> ` : ''}${askWords(a)}</li>`)}</ul>
${fresh.size ? '' : html`<p class="ex-note">Nothing new: it asks for no more than version ${String(w.now)}.</p>`}
${price ? priceLine(doc, price) : ''}
${unread ? html`<p class="ex-note ex-unread" role="status">The price of a run of version ${String(doc.version)} could not be read just now, so it cannot be taken yet. Your agent keeps version ${String(w.now)} until a price is read and you say yes to it.</p>` : ''}
<p class="ex-note">It always asks you before ${Object.values(FLOOR_WORDS).join(', ')}, or posting as you.</p></section>
${unread ? html`<p class="ex-cta"><a class="ex-btn ex-btn--primary" href="/me/agents/${w.inst.agent_id}/update">Check the price again</a>
<a class="ex-btn" href="${back}">Back</a></p>` : html`<label class="ex-agree"><input type="checkbox" name="agreed" value="all" required><span class="ex-switch" aria-hidden="true"></span><span>Take version ${String(doc.version)} and let it do only what is listed above${price ? ', at the price shown' : ''}</span></label>
<p class="ex-cta"><button class="ex-btn ex-btn--primary" type="submit">${raw(glyphs.svg('check', { size: 18 }))}<span>Update</span></button>
<a class="ex-btn" href="${back}">Back</a></p>`}
</form>`;
        page(req, res, { title: `Update ${doc.name}`, crumbs, body }, status);
    }

    r.get('/me/agents/:id/update', async (req, res) => {
        if (!signed(req)) return res.redirect(303, `/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
        const w = await waiting(req);
        if (!w) return noInstall(req, res);
        return updateForm(req, res, w);
    });

    r.post('/me/agents/:id/update', async (req, res) => {
        if (!signed(req)) return res.redirect(303, `/auth/login?next=${encodeURIComponent(`/me/agents/${req.params.id}/update`)}`);
        if (!sameOrigin(req, config.baseUrl)) return res.status(403).type('text/plain').send('An update must come from openvibe.actor itself.');
        const w = await waiting(req);
        if (!w) return noInstall(req, res);
        const body = req.body || {};
        const pin = pinOf(body.version);
        const back = `/me/agents/${w.inst.agent_id}?tab=trust#expert`;
        // The same yes sent twice: the first already moved it to the version this one names.
        if (pin != null && pin === w.now) return res.redirect(303, back);
        // A yes counts only for the version its screen named: another one published since (or none waiting now) is shown.
        if (!w.doc || pin !== Number(w.doc.version)) {
            const why = w.doc ? `Version ${w.doc.version} waits now. Read what it may do and its price, then say yes.` : 'Nothing waits for your yes now.';
            return updateForm(req, res, w, { error: why }, 409);
        }
        const price = await priceNow(w.doc);
        if (body.agreed !== 'all') return updateForm(req, res, w, { error: 'Say yes to what it may do first.', price }, 422);
        // Prices on, none read now: a yes is never taken without a quote, whatever the form carried (even `none`).
        if (!price && pricesOn(ctx)) return updateForm(req, res, w, { error: 'The price could not be checked just now, so nothing was moved.', price }, 409);
        // Prices off: the key is `none`, as before; a form that carried a price (shown while they were on) is shown again.
        if (String(body.price || 'none') !== priceKey(price)) {
            const why = price ? 'The price is not the one you said yes to. Read it, then say yes.' : 'Prices are not shown now. Read what it may do, then say yes.';
            return updateForm(req, res, w, { error: why, price }, 409);
        }
        try {
            const out = await blueprints.update(s, config, owner(req), w.inst.agent_id, { version: pin, agreed: bp.asks(w.doc).map((a) => a.key) });
            if (!out) return noInstall(req, res);
            return res.redirect(303, back);
        } catch (e) {
            if (e instanceof blueprints.BlueprintError) return updateForm(req, res, w, { error: e.message, price }, e.status >= 400 && e.status < 500 ? e.status : 422);
            throw e;
        }
    });
    return r;
}

module.exports = { createExpertPages, talks, askWords, pinOf, pinned, dollars, priceKey, runCommand };
