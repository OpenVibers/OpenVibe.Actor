'use strict';

/**
 * Page shell. Every page is server-rendered through openvibe-shared/shell and is complete without JavaScript:
 *   - <head>: title, description, canonical, robots (pages are noindex unless they say otherwise), Open Graph/Twitter,
 *     JSON-LD (openvibe-shared/seo), plus Actor's extras: the shared app icon, stylesheets, the boost marker
 *   - the OpenVibe Frame: theme-loader, web-runtime, navbar and footer scripts (the shell boots the
 *     navbar; the footer is initialised below), a <noscript> navigation bar and the server-rendered footer
 *   - Actor's own script only where a page offers an in-browser convenience (a task's live progress, copy buttons)
 */
const crypto = require('crypto');
const ovServe = require('openvibe-shared/serve');
const fs = require('fs');
const path = require('path');
const appIcon = require('openvibe-shared/app-icon');
const frame = require('openvibe-shared/frame');
const shell = require('openvibe-shared/shell');
const cache = require('openvibe-shared/cache-policy');
const { html, raw, esc } = require('./html');
const { foldBlock } = require('./short');

const NETWORK_URL = 'https://openvibe.network';
const SITE_NAME = 'OpenVibe.Actor';
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
// The product's own places: the main ones carry an icon (phones get them as the bottom tab bar), the rest fold into
// the navbar's More (Shared 4.22). Search is the navbar's magnifier and What shipped is the footer's.
const NAV = [
    { label: 'Chat', href: '/chat', icon: 'chat' },
    { label: 'Your tasks', href: '/tasks', icon: 'steps' },
    { label: 'Agents', href: '/agents', icon: 'robot' },
    { label: 'Settings', href: '/chat/settings', icon: 'gear' },
    { label: 'Your agents', href: '/me/agents', icon: 'robot', more: true },
    { label: 'Memory', href: '/memory', icon: 'book', more: true },
    { label: 'Connections', href: '/connections', icon: 'link', more: true },
    { label: 'Skills', href: '/skills', icon: 'spark', more: true },
    { label: 'Compare', href: '/compare', icon: 'scale', more: true },
    { label: 'What you spent', href: '/me/spend', icon: 'coin', more: true },
    { label: 'API', href: '/docs', icon: 'code', more: true },
];

const hashes = new Map();
function assetVersion(rel) {
    if (hashes.has(rel)) return hashes.get(rel);
    let v = 'dev';
    try { v = crypto.createHash('sha256').update(fs.readFileSync(path.join(PUBLIC_DIR, rel))).digest('hex').slice(0, 10); } catch { /* missing asset */ }
    hashes.set(rel, v);
    return v;
}
const asset = (rel) => `/${rel}?v=${assetVersion(rel)}`;

// The deployed release (app.js sets it from openvibe-shared/release): openvibe-shared/boost swaps a page in place only
// between pages of the same release, and does a normal load across a deploy.
let RELEASE = 'dev';
function setRelease(id) { if (id) RELEASE = String(id); }

/**
 * o: title, description, body (html), viewer, config, path, index (default false), scripts [rel], sharedScripts [openvibe-shared file names],
 *    crumbs [{ label, href }], jsonLd [nodes] (serialised by openvibe-shared/seo), styles [openvibe-shared stylesheet names]
 */
function renderPage(o) {
    const viewer = o.viewer || { kind: 'anonymous' };
    const signedIn = viewer.kind === 'user';
    const pathNow = o.path || '/';
    const loginNext = encodeURIComponent(pathNow);
    // openvibe.expert (http/expert-host.js) serves some of these pages under its own name and address.
    const NAME = o.siteName || SITE_NAME;
    const canonical = o.canonicalUrl || `${o.config.baseUrl}${pathNow.split('?')[0]}`;
    const nav = {
        service: 'actor',
        apiBase: NETWORK_URL,
        links: NAV.map((l) => ({ label: l.label, href: l.href, ...(l.icon ? { icon: l.icon } : {}), ...(l.more ? { more: true } : {}), active: pathNow === l.href || pathNow.startsWith(`${l.href}/`) })),
        appBar: [{ label: 'Home', href: '/', icon: 'home' }, { label: 'Chat', href: '/chat', icon: 'chat' }, { label: 'Agents', href: '/agents', icon: 'robot' }],   // phones: the bottom tab bar (Shared 4.20): Home, Chat, Agents
        history: { type: 'page', title: o.title || NAME },
        silentLogin: `${o.config.baseUrl}/auth/login?silent=1&next={url}`,
        sessionUrl: '/auth/me',
        tokenUrl: '/auth/navbar-token',
        loginUrl: '/auth/login?next={path}',           // filled from the current page (boost moves between pages)
        logoutUrl: '/auth/logout?next={path}',   // Sign out in the shared navbar ends this site's session too
        notificationsRealtime: true,             // the bell hears new notifications over OpenVibe.Events (Shared 1.22.0)
    };
    // This site's own account links live in the shared navbar's account menu (the page's account
    // bar below is only for visitors without JavaScript).
    if (signedIn) nav.menu = { before: [{ label: 'Chat', href: '/chat', icon: 'chat' }, { label: 'Your tasks', href: '/tasks', icon: 'steps' }, { label: 'Your agents', href: '/me/agents', icon: 'robot' }, { label: 'Memory', href: '/memory', icon: 'brain' }, { label: 'Settings', href: '/chat/settings', icon: 'gear' }] };
    const footer = { service: 'actor', variant: 'full', mount: '#ov-footer', brandName: NAME, updates: '/updates' };
    const account = signedIn
        ? html`Signed in as <strong>${viewer.displayName || viewer.username || 'you'}</strong> · <a href="/auth/logout?next=${loginNext}">Sign out</a>`
        : html`<a href="/auth/login?next=${loginNext}">Sign in with OpenVibe</a>`;
    // A trail shows when it leads somewhere: one crumb is the page's own name, already its title (11-30: "Experts"
    // over "Experts", "Your tasks" over "Your tasks").
    const crumbs = (o.crumbs || []).length > 1
        ? html`<nav class="crumbs" aria-label="Breadcrumbs">${o.crumbs.map((c, i) => html`${i ? ' / ' : ''}${c.href ? html`<a href="${c.href}">${c.label}</a>` : c.label}`)}</nav>`
        : '';
    const scripts = (o.sharedScripts || []).map((name) => html`<script src="${ovServe.url(name)}" defer></script>`).concat((o.scripts || []).map((rel) => html`<script src="${asset(rel)}" defer></script>`));
    // A delayed, grid-sized Desk aside can attach its first rail before Shared's dynamic CSS arrives.
    // Put the CSS in the head before the deferred script, using Shared's id so it is not loaded twice.
    const styles = [...new Set(['showcase.css', ...(o.styles || [])])].map((name) =>
        `<link${name === 'ov-scroll.css' ? ' id="ov-scroll-css"' : ''} rel="stylesheet" href="${esc(ovServe.url(name))}">`).join('\n');
    return shell.page({
        name: NAME,
        lang: 'en',
        title: o.title || `${NAME}: AI Agents That Do Your Tasks`,
        titleSuffix: o.title ? ` · ${NAME}` : '',
        siteName: NAME,
        // At most 160 characters, so search results show it whole.
        description: o.description || 'An AI agent that does your tasks: give work in plain words, Actor picks the best agent for it, checks the answer and shows the cost and why.',
        canonical,
        robots: o.index ? 'index, follow' : 'noindex, nofollow',
        // A page with a Markdown twin (o.agent) advertises it in the head and the Link header; the twin itself
        // is server/agent-pages.js.
        agentLayer: o.agent === true,
        llms: `${String(o.config.baseUrl).replace(/\/+$/, '')}/llms.txt`,
        jsonLd: (o.jsonLd || []).filter(Boolean),
        home: '/',
        navLinks: NAV,
        navbar: nav,
        footer,
        head: `<meta name="referrer" content="${o.noReferrer ? 'no-referrer' : 'strict-origin-when-cross-origin'}">
${appIcon.headTags({ site: 'actor' })}
<link rel="stylesheet" href="${asset('css/actor.css')}">
<!-- The shared showcase stylesheet on every page, not only the home: inner pages use its buttons (sc-btn), and without it a sign-in button drew as a bare link (phone sweep, 2026-11-01). It is scoped to its own sc- classes. -->
${styles}
${(o.css || []).map((rel) => `<link rel="stylesheet" href="${asset(rel)}">`).join('\n')}
${render(scripts)}
<meta name="ov-boost" content="actor@${esc(RELEASE)}">
<script src="${ovServe.url('boost.js')}" data-main="#main" defer></script>`,
        body: `<a class="skip" href="#main">Skip to content</a>
<noscript><div class="account-bar" role="navigation" aria-label="Account">${render(account)}</div></noscript>
<main id="main" class="page${o.app ? ' page-app' : ''}" tabindex="-1">
${o.app ? '' : render(crumbs)}
${render(o.body)}
${o.path === '/' ? foldBlock({
        id: 'shipped',
        bare: true,
        head: `<h2>Recently shipped on ${SITE_NAME}</h2>`,
        html: frame.shipped({ service: 'actor', title: `Recently shipped on ${SITE_NAME}` }),
    }) : ''}
</main>
<script>
window.__OV_PAGE = ${JSON.stringify({ navbar: nav, footer }).replace(/</g, '\\u003c')};
document.addEventListener('DOMContentLoaded', function () {
  try { if (window.OpenVibeFooter) OpenVibeFooter.init(window.__OV_PAGE.footer); } catch (e) { /* the Frame is optional */ }
});
</script>`,
    });
}

function render(v) { return require('./html').render(v); }

/** Send a page; a page rendered for a signed-in person is private and never cached. */
function send(res, status, o) {
    // A page served for another of Actor's domains (openvibe.expert) carries that site's address and name; a page
    // whose home is that domain (Actor's /experts) names it as canonical.
    const site = res.locals && res.locals.site;
    if (site) o = { ...o, config: { ...o.config, baseUrl: site.baseUrl }, siteName: site.name };
    if (res.locals && res.locals.canonicalUrl && !o.canonicalUrl) o = { ...o, canonicalUrl: res.locals.canonicalUrl };
    // A page rendered for a signed-in person names them in the account bar: never shared caches.
    const personal = o.viewer && o.viewer.kind === 'user';
    if (!res.get('Cache-Control')) res.set('Cache-Control', !personal && o.cache ? o.cache : cache.htmlHeaders({ private: true }));
    res.set('Vary', 'Cookie');
    if (o.agent) {
        const site = String(o.config.baseUrl).replace(/\/+$/, '');
        res.set('Link', require('openvibe-shared/agent-layer').linkHeaderTags(`${site}${String(o.path || '/').split('?')[0]}`, `${site}/llms.txt`).header);
    }
    res.status(status).type('html').send(renderPage(o));
}

module.exports = { renderPage, send, asset, assetVersion, setRelease, SITE_NAME, NETWORK_URL, NAV, raw, html };
