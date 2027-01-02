'use strict';
// The chat fits a short phone (Codex's UI note #32, 12-08, ranked second worst): at 320x480 the messenger had 370 px
// between the navbar and the app bar but kept a 420 px minimum, so the prompt sat under the app bar. Real Chrome with the
// real chat.css: the messenger ends above the app bar at 320x480, and is no shorter than before on a tall phone.
// Skipped without Chrome.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const { browserPart } = require('./helpers/chrome');
if (!browserPart('chat-fits-chrome', Boolean(h.findChrome()) && process.env.OV_SKIP_BROWSER !== '1')) process.exit(0);

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'chat.css'), 'utf8');
const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Actor</title>
<style>${css}</style><style>:root{--ovnav-real-h:52px;--ovnav-appbar-h:58px}body{margin:0}.bar{position:fixed;left:0;right:0;bottom:0;height:58px}</style></head>
<body><div style="height:52px"></div><div class="ac-messenger" id="m"></div><div class="bar"></div></body></html>`;

(async () => {
    const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'actor-chat-fits-'));
    const browser = await h.launch({ tmpDir });
    try {
        // The two sizes are independent pages in one browser: run them together instead of paying each load twice.
        await Promise.all([[320, 480], [390, 844]].map(async ([w, ht]) => {
            const ctx = await browser.newContext();
            try {
                const p = await h.openPage(browser, ctx, { width: w, height: ht });
                await p.goto(`http://127.0.0.1:${server.address().port}/`, { quietMs: 150, maxMs: 6000 });
                const m = await p.evaluate("(() => { const r = document.getElementById('m').getBoundingClientRect(); return { top: r.top, bottom: r.bottom, h: r.height }; })()");
                assert.ok(m.bottom <= ht - 58 + 1, `${w}x${ht}: the messenger ends above the app bar (bottom ${Math.round(m.bottom)}, bar at ${ht - 58})`);
                if (ht === 844) assert.ok(m.h >= 420, `${w}x${ht}: a tall phone keeps the full height (${Math.round(m.h)})`);
                await p.close();
            } finally { await ctx.dispose(); }
        }));
        console.log('chat-fits-chrome: the messenger ends above the app bar at 320x480 and keeps its height on a tall phone');
    } finally {
        await browser.close();
        server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
