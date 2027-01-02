'use strict';
// The static showcase glow cannot end abruptly at the edges of Actor's centered page.
// Exercise its actual renderer and CSS in local Chromium without booting Actor.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const sharp = require('sharp');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const showcase = require('openvibe-shared/showcase');
const { browserPart } = require('./helpers/chrome');
if (!browserPart('hero-glow-chrome', Boolean(h.findChrome()) && process.env.OV_SKIP_BROWSER !== '1')) process.exit(0);
const root = path.join(__dirname, '..');
const shared = path.dirname(require.resolve('openvibe-shared/showcase'));
const css = [
    path.join(root, 'public/css/actor.css'),
    path.join(shared, 'showcase.css'),
    path.join(root, 'public/css/home.css'),
].map((file) => fs.readFileSync(file, 'utf8')).join('\n');
const hero = showcase.hero({
    title: 'Your agents.', accent: 'They work for you while you watch.',
    lede: 'Example public home page text, with the normal split hero and its example card.',
    actions: [{ label: 'Sign in to start your Actor', href: '#example', primary: true }],
    note: 'Open source.', aside: { html: '<div class="hm-now"><p>Example card</p></div>' },
});
const server = http.createServer((req, res) => {
    const theme = BUILTIN_THEMES.find((t) => t.id === (req.url === '/paper' ? 'paper' : 'vibe'));
    const vars = Object.entries(theme.variables).map(([key, value]) => key + ':' + value).join(';');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html data-theme-mode="${theme.mode}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><style>:root{${vars}} ${css}</style></head><body><header style="height:56px"></header><main class="page">${hero}</main></body></html>`);
});
function delta(a, b) { return Math.max(...a.map((n, i) => Math.abs(n - b[i]))); }
(async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const browser = await h.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    try {
        for (const width of [390, 1280]) for (const theme of ['paper', 'vibe']) {
            const label = width + 'px ' + theme;
            const p = await h.openPage(browser, await browser.newContext(), { width, height: 860, block: ['https://*'] });
            try {
                await p.goto(`http://127.0.0.1:${server.address().port}/${theme}`);
                const box = await p.evaluate(`(() => {
                    const hero = document.querySelector('.sc-hero'), r = hero.getBoundingClientRect(), s = getComputedStyle(hero, '::before');
                    return { left: r.left, right: r.right, top: r.top + parseFloat(s.top), height: parseFloat(s.height),
                      animation: s.animationName, title: hero.querySelector('h1').innerText,
                      scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth };
                })()`);
                assert.match(box.title, /Your agents\./);
                assert.equal(box.scroll, box.client, label + ': no sideways overflow');
                assert.equal(box.animation, 'none', label + ': the glow stays static');
                // Hide only the contents for this pixel measurement; space, layout and the actual pseudo-element stay put.
                await p.evaluate(`document.querySelectorAll('.sc-hero > *').forEach((n) => n.style.visibility = 'hidden'); true`);
                const shot = await p.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
                const { data, info } = await sharp(Buffer.from(shot.data, 'base64')).removeAlpha().raw().toBuffer({ resolveWithObject: true });
                const pixel = (x, y) => [...data.subarray((y * info.width + x) * info.channels, (y * info.width + x) * info.channels + 3)];
                const l = Math.round(box.left), r = Math.round(box.right);
                const outsideLeft = l - 3, outsideRight = r + 2;
                let edgeLeft = 0, edgeRight = 0, glow = 0;
                for (let y = Math.max(0, Math.ceil(box.top)); y < Math.min(info.height, Math.floor(box.top + box.height)); y += 3) {
                    const bgLeft = pixel(outsideLeft, y), bgRight = pixel(outsideRight, y);
                    edgeLeft = Math.max(edgeLeft, delta(pixel(l + 1, y), bgLeft));
                    edgeRight = Math.max(edgeRight, delta(pixel(r - 2, y), bgRight));
                    for (const f of [.3, .5, .8]) glow = Math.max(glow, delta(pixel(Math.round(l + (r - l) * f), y), bgLeft));
                }
                console.log(`${label}: edges ${l}/${r}, delta ${edgeLeft}/${edgeRight}, glow ${glow}`);
                assert.ok(glow >= 8, label + ': the central glow is still visible');
                assert.ok(edgeLeft <= 2 && edgeRight <= 2, label + ': the glow fades to the background before both edges');
            } finally { await p.close(); }
        }
        console.log('hero-glow-chrome: no hard edges, static glow retained in both themes and widths');
    } finally { await browser.close(); server.close(); }
})().catch((err) => { console.error(err); server.close(); process.exitCode = 1; });
