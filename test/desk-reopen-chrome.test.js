'use strict';
// Reopen a closed desk view (plan 129, undo close): closing the viewer never closes the desk, so the person gets a
// Reopen bar that brings the same desk back in the same hands. Real Chrome with the real desks.js and chat.css, at 390
// and 1280 px, dark and light: a person who closed the view while driving gets it back still driving (no second
// take-over step on the task), a watcher gets it back watching, Stop offers nothing, and a desk that is gone says so.
// Skipped without Chrome.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('desk-reopen-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'chat.css'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'desks.js'), 'utf8');
const page = (theme) => `<!doctype html><html lang="en" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Actor</title>
<style>:root{--line:#2a3344;--bg-card:#0a0c10;--text-primary:#e6edf7;--text-secondary:#a8b3c7;--accent:#f97316;--on-accent:#fff;--ovnav-appbar-h:58px}
[data-theme="light"]{--line:#d5dbe5;--bg-card:#ffffff;--text-primary:#0f172a;--text-secondary:#475569}body{margin:0}</style>
<style>${css}</style></head><body>
<div class="ovt-turn" data-task="tsk_1"><div class="ovt-reply"><figure class="ct-desk" data-ct-desk data-task="tsk_1" data-desk="desk-1" data-label="The desk">
<div data-ct-desk-frame><img data-ct-desk-still alt="" hidden></div><figcaption><span data-ct-desk-caption>Booking a train</span></figcaption>
<button type="button" data-ct-desk-open>Watch</button><button type="button" data-ct-takeover>Take over</button></figure></div></div>
<script src="/desks.js"></script></body></html>`;

(async () => {
    const calls = [];
    const server = http.createServer((req, res) => {
        const url = req.url.split('?')[0];
        if (url === '/desks.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(js); }
        if (url === '/api/v1/tasks/tsk_1/desks') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ desks: [{ id: 'desk-1', width: 1280, height: 800 }] })); }
        if (req.method === 'POST') { calls.push(url); res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{}'); }
        const theme = url === '/light' ? 'light' : 'dark';
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(page(theme));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'actor-desk-reopen-'));
    const browser = await h.launch({ tmpDir });
    const backgrounds = {};
    try {
        const runs = [[390, 844, 'dark'], [390, 844, 'light'], [1280, 900, 'dark'], [1280, 900, 'light']];
        // One page per size and theme, one at a time: each counts its own take-over calls.
        for (const [w, ht, theme] of runs) {
            const label = `${w}px ${theme}`;
            const ctx = await browser.newContext();
            try {
                const p = await h.openPage(browser, ctx, { width: w, height: ht });
                await p.goto(`${base}/${theme}`, { quietMs: 150, maxMs: 6000 });
                const ev = (expr) => p.evaluate(`(async () => { ${expr} })()`);
                // Waits inside the page (at most 3 s) for a condition, then reads the state the checks need.
                const until = (cond) => ev(`for (let i = 0; i < 60 && !(${cond}); i++) await new Promise((r) => setTimeout(r, 50)); return ${cond};`);
                const state = () => ev(`const v = document.querySelector('.ct-viewer'), b = document.querySelector('.ct-reopen');
                    return { viewer: v ? !v.hidden : false, control: v ? v.dataset.control : null, badge: v ? v.querySelector('[data-ct-viewer-badge]').textContent : '',
                        bar: b ? !b.hidden : false, text: b ? b.textContent : '', focused: document.activeElement && document.activeElement.hasAttribute('data-ct-reopen') };`);
                calls.length = 0;

                // Driving: close, then Reopen — still the person's desk, and the task gets no second take-over step.
                await ev(`document.querySelector('[data-ct-takeover]').click();`);
                assert.ok(await until(`document.querySelector('.ct-viewer').dataset.control === '1'`), `${label}: Take over puts the desk in the person's hands`);
                await ev(`document.querySelector('[data-ct-viewer-close]').click();`);
                let s = await state();
                assert.strictEqual(s.viewer, false, `${label}: Close hides the view`);
                assert.ok(s.bar && /You still have the desk, so Actor waits/.test(s.text), `${label}: closing while driving says Actor waits, got ${JSON.stringify(s)}`);
                assert.ok(s.focused, `${label}: focus lands on Reopen`);
                const box = await ev(`const b = document.querySelector('.ct-reopen'), r = b.getBoundingClientRect(), btn = b.querySelector('[data-ct-reopen]').getBoundingClientRect(), x = b.querySelector('[data-ct-reopen-dismiss]').getBoundingClientRect();
                    return { bottom: r.bottom, left: r.left, right: r.right, btnH: btn.height, xW: x.width, xH: x.height, bg: getComputedStyle(b).backgroundColor, fg: getComputedStyle(b).color,
                        scroll: document.documentElement.scrollWidth, vw: innerWidth };`);
                assert.ok(box.btnH >= 44 && box.xW >= 44 && box.xH >= 44, `${label}: 44 px targets (${JSON.stringify(box)})`);
                assert.ok(box.left >= 0 && box.right <= w && box.scroll <= box.vw, `${label}: no sideways scroll (${JSON.stringify(box)})`);
                assert.ok(box.bottom <= ht - 58, `${label}: the bar sits above the app bar (${box.bottom})`);
                assert.notStrictEqual(box.bg, box.fg, `${label}: the bar's text reads on its background`);
                backgrounds[`${w}-${theme}`] = box.bg;
                await ev(`document.querySelector('[data-ct-reopen]').click();`);
                s = await state();
                assert.deepStrictEqual([s.viewer, s.control, s.badge, s.bar], [true, '1', 'You are driving', false], `${label}: Reopen brings the view back in the person's hands`);
                assert.deepStrictEqual(calls.filter((c) => /take-over$/.test(c)), ['/api/v1/tasks/tsk_1/desks/desk-1/take-over'], `${label}: one take-over, not two`);

                // Hand back, then Escape while watching: Reopen brings the view back watching.
                await ev(`document.querySelector('[data-ct-viewer-hand]').click();`);
                assert.ok(await until(`document.querySelector('.ct-viewer').dataset.control === '0'`), `${label}: Hand back`);
                await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));`);
                s = await state();
                assert.ok(!s.viewer && s.bar && /^View closed\./.test(s.text) && !/still have/.test(s.text), `${label}: Escape offers Reopen, got ${JSON.stringify(s)}`);
                await ev(`document.querySelector('[data-ct-reopen]').click();`);
                s = await state();
                assert.deepStrictEqual([s.viewer, s.control, s.bar], [true, '0', false], `${label}: Reopen brings the watched view back`);

                // Stop ends the task: nothing to reopen.
                await ev(`document.querySelector('[data-ct-viewer-stop]').click();`);
                assert.ok(await until(`document.querySelector('.ct-viewer').hidden`), `${label}: Stop closes the view`);
                s = await state();
                assert.strictEqual(s.bar, false, `${label}: Stop offers no Reopen`);
                assert.ok(calls.includes('/tasks/tsk_1/cancel'), `${label}: Stop cancels the task`);

                // A desk that went away while the view was closed: Reopen says so instead of opening nothing.
                await ev(`document.querySelector('[data-ct-desk-open]').click();`);
                await ev(`document.querySelector('[data-ct-viewer-close]').click(); document.querySelector('[data-ct-desk]').remove();`);
                await ev(`document.querySelector('[data-ct-reopen]').click();`);
                s = await state();
                assert.ok(!s.viewer && s.bar && /That desk is gone/.test(s.text), `${label}: a gone desk says so, got ${JSON.stringify(s)}`);
                const reopenShown = await ev(`return !document.querySelector('[data-ct-reopen]').hidden;`);
                assert.strictEqual(reopenShown, false, `${label}: no Reopen button for a gone desk`);
                const thrown = p.state.errors.filter((e) => e.source === 'exception');
                assert.deepStrictEqual(thrown, [], `${label}: no script error`);
                await p.close();
            } finally { await ctx.dispose(); }
        }
        assert.notStrictEqual(backgrounds['390-dark'], backgrounds['390-light'], 'the bar follows the theme');
        console.log('desk-reopen-chrome: a closed desk view reopens in the same hands at 390 and 1280 px, dark and light');
    } finally {
        await browser.close();
        server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
