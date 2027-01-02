'use strict';
// Reopen a closed desk view (plan 129, undo close): closing the viewer never closes the desk, so the person gets a
// Reopen bar that brings the same desk back in the same hands. Real Chrome with the real desks.js and chat.css, at 390
// and 1280 px, dark and light: a person who closed the view while driving gets it back still driving (no second
// take-over step on the task), a watcher gets it back watching, Stop offers nothing, and a desk that is gone says so.
// late-lifecycle: a take-over or hand-back that lands after the close moves the offer, never a newer view; Stop's late
// answer closes only its own view; a desk that ended or was replaced is never reopened in the person's hands.
// private-mode-display: Private typing in a lesson stays on across close and Reopen.
// The stand-in Actor keeps the state the real one does (take-over → driving, cancel → ended) and can hold an answer
// back, so each race is played in order rather than timed. Skipped without Chrome.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const { browserPart } = require('./helpers/chrome');
if (!browserPart('desk-reopen-chrome', Boolean(h.findChrome()) && process.env.OV_SKIP_BROWSER !== '1')) process.exit(0);

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'chat.css'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'desks.js'), 'utf8');
const tile = (task, desk, teach) => `<div class="ovt-turn" data-task="${task}"><div class="ovt-reply"><figure class="ct-desk" data-ct-desk data-task="${task}" data-desk="${desk}" data-label="The desk"${teach ? ' data-teach="1"' : ''}>
<div data-ct-desk-frame><img data-ct-desk-still alt="" hidden></div><figcaption><span data-ct-desk-caption>Booking a train</span></figcaption>
<button type="button" data-ct-desk-open>Watch</button><button type="button" data-ct-takeover${teach ? ' data-ct-teach' : ''}>Take over</button></figure></div></div>`;
// Each fetch the page makes, and each answer it reads (`#json`), is noted one task after it settles: by then every
// handler desks.js chained on it has run, so a test waits on the outcome instead of a clock.
const settledProbe = `<script>window.__settled=[];(function(f,j){var note=function(p,k){var n=function(){setTimeout(function(){window.__settled.push(k);},0);};p.then(n,n);return p;};
window.fetch=function(u){return note(f.apply(this,arguments),String(u));};Response.prototype.json=function(){return note(j.apply(this,arguments),this.url+'#json');};})(window.fetch,Response.prototype.json);</script>`;
// The offers' own ends (10 s watching, 5 s gone) wait on this clock: a test moves it on with `__clock.fire()`.
const clock = `<script>(function(st,ct){var n=0,q=[];window.__clock={fire:function(){q.splice(0).forEach(function(t){t.f();});}};
window.setTimeout=function(f,ms){if(ms>=5000){var id='c'+(++n);q.push({id:id,f:f});return id;}return st.apply(this,arguments);};
window.clearTimeout=function(id){for(var i=q.length-1;i>=0;i--)if(q[i].id===id)q.splice(i,1);return ct(id);};})(window.setTimeout,window.clearTimeout);</script>`;
const page = (theme, body) => `<!doctype html><html lang="en" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Actor</title>
<style>:root{--line:#2a3344;--bg-card:#0a0c10;--text-primary:#e6edf7;--text-secondary:#a8b3c7;--accent:#f97316;--on-accent:#fff;--ovnav-appbar-h:58px}
[data-theme="light"]{--line:#d5dbe5;--bg-card:#ffffff;--text-primary:#0f172a;--text-secondary:#475569}body{margin:0}</style>
<style>${css}</style>${clock}${settledProbe}</head><body>
${body}
<script src="/desks.js"></script></body></html>`;

(async () => {
    const calls = [];
    // The stand-in Actor: tsk_1's desk, who drives it, whether the task ended; `hold` keeps a matching POST unanswered.
    let mock;
    const reset = () => { mock = { desk: 'desk-1', driving: false, ended: false, teaching: false, cancelFails: false, hold: null, held: [], waiters: [], inputs: [] }; };
    reset();
    const land = (url) => {
        if (/take-over$/.test(url)) mock.driving = true;
        if (/hand-back$/.test(url)) mock.driving = false;
        if (/\/cancel$/.test(url)) { mock.ended = true; mock.driving = false; }
    };
    const answer = (res, url) => {
        // Actor's cancel page failing (a 5xx): the task was not stopped.
        if (/\/cancel$/.test(url) && mock.cancelFails) { res.writeHead(500, { 'content-type': 'text/plain' }); return res.end('That did not work.'); }
        land(url); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');
    };
    const nextHeld = () => new Promise((resolve) => { if (mock.held.length) resolve(); else mock.waiters.push(resolve); });
    const release = () => { const { send } = mock.held.shift(); mock.hold = null; send(); };
    const server = http.createServer((req, res) => {
        const url = req.url.split('?')[0];
        if (url === '/desks.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(js); }
        if (url === '/api/v1/tasks/tsk_1/desks') {
            const send = () => {
                res.writeHead(200, { 'content-type': 'application/json' });
                // Like Actor's route: a task that ended lists no desk (store.taskDesk/taskComputer are open tasks only).
                res.end(JSON.stringify({ desks: mock.ended ? [] : [{ id: mock.desk, width: 1280, height: 800, driving: mock.driving, teaching: mock.teaching, still: '/still' }] }));
            };
            if (mock.hold && mock.hold.test(url)) { mock.held.push({ url, send }); mock.waiters.splice(0).forEach((w) => w()); return; }
            return send();
        }
        if (url === '/api/v1/tasks/tsk_2/desks') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ desks: [{ id: 'desk-9', width: 1280, height: 800, driving: false, ended: false }] })); }
        if (req.method === 'POST') {
            let body = '';
            req.on('data', (c) => { body += c; });
            req.on('end', () => {
                calls.push(url);
                if (/\/input$/.test(url)) mock.inputs.push(JSON.parse(body || '{}'));
                if (mock.hold && mock.hold.test(url)) { mock.held.push({ url, send: () => answer(res, url) }); mock.waiters.splice(0).forEach((w) => w()); return; }
                answer(res, url);
            });
            return;
        }
        const theme = url === '/light' ? 'light' : 'dark';
        const body = url === '/two' ? tile('tsk_1', 'desk-1') + tile('tsk_2', 'desk-9') : url === '/teach' ? tile('tsk_1', 'desk-1', true) : tile('tsk_1', 'desk-1');
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(page(theme, body));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'actor-desk-reopen-'));
    const browser = await h.launch({ tmpDir });
    const backgrounds = {};

    // One tab with the page helpers every scenario uses.
    async function tab(w, ht, route) {
        const ctx = await browser.newContext();
        const p = await h.openPage(browser, ctx, { width: w, height: ht });
        const ev = (expr) => p.evaluate(`(async () => { ${expr} })()`);
        const go = async (r) => { reset(); calls.length = 0; await p.goto(`${base}/${r}`, { quietMs: 150, maxMs: 6000 }); };
        // Waits inside the page (at most 3 s) for a condition, then reads it.
        const until = (cond) => ev(`for (let i = 0; i < 60 && !(${cond}); i++) await new Promise((r) => setTimeout(r, 50)); return ${cond};`);
        const state = () => ev(`const v = document.querySelector('.ct-viewer'), b = document.querySelector('.ct-reopen');
            return { viewer: v ? !v.hidden : false, task: v ? v.dataset.task : null, desk: v ? v.dataset.desk : null, control: v ? v.dataset.control : null,
                badge: v ? v.querySelector('[data-ct-viewer-badge]').textContent : '', hint: v ? v.querySelector('[data-ct-viewer-hint]').textContent : '',
                bar: b ? !b.hidden : false, text: b ? b.querySelector('[data-ct-reopen-text]').textContent : '', reopen: b ? !b.querySelector('[data-ct-reopen]').hidden : false,
                focused: Boolean(document.activeElement && document.activeElement.hasAttribute('data-ct-reopen')) };`);
        const click = (sel) => ev(`document.querySelector(${JSON.stringify(sel)}).click();`);
        const escape = () => ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));`);
        const settled = (re) => until(`window.__settled.some((u) => ${re}.test(u))`);
        await go(route);
        return { p, ctx, ev, go, until, state, click, escape, settled };
    }
    const noErrors = (t, label) => assert.deepStrictEqual(t.p.state.errors.filter((e) => e.source === 'exception'), [], `${label}: no script error`);

    try {
        const runs = [[390, 844, 'dark'], [390, 844, 'light'], [1280, 900, 'dark'], [1280, 900, 'light']];
        // One page per size and theme, one at a time: each counts its own take-over calls.
        for (const [w, ht, theme] of runs) {
            const label = `${w}px ${theme}`;
            const t = await tab(w, ht, theme);
            try {
                // Driving: close, then Reopen — still the person's desk, and the task gets no second take-over step.
                await t.click('[data-ct-takeover]');
                assert.ok(await t.until(`document.querySelector('.ct-viewer').dataset.control === '1'`), `${label}: Take over puts the desk in the person's hands`);
                await t.click('[data-ct-viewer-close]');
                let s = await t.state();
                assert.strictEqual(s.viewer, false, `${label}: Close hides the view`);
                assert.ok(s.bar && /You still have the desk, so Actor waits/.test(s.text), `${label}: closing while driving says Actor waits, got ${JSON.stringify(s)}`);
                assert.ok(s.focused, `${label}: focus lands on Reopen`);
                const box = await t.ev(`const b = document.querySelector('.ct-reopen'), r = b.getBoundingClientRect(), btn = b.querySelector('[data-ct-reopen]').getBoundingClientRect(), x = b.querySelector('[data-ct-reopen-dismiss]').getBoundingClientRect();
                    return { bottom: r.bottom, left: r.left, right: r.right, btnH: btn.height, xW: x.width, xH: x.height, bg: getComputedStyle(b).backgroundColor, fg: getComputedStyle(b).color,
                        scroll: document.documentElement.scrollWidth, vw: innerWidth };`);
                assert.ok(box.btnH >= 44 && box.xW >= 44 && box.xH >= 44, `${label}: 44 px targets (${JSON.stringify(box)})`);
                assert.ok(box.left >= 0 && box.right <= w && box.scroll <= box.vw, `${label}: no sideways scroll (${JSON.stringify(box)})`);
                assert.ok(box.bottom <= ht - 58, `${label}: the bar sits above the app bar (${box.bottom})`);
                assert.notStrictEqual(box.bg, box.fg, `${label}: the bar's text reads on its background`);
                backgrounds[`${w}-${theme}`] = box.bg;
                await t.click('[data-ct-reopen]');
                assert.ok(await t.until(`!document.querySelector('.ct-viewer').hidden`), `${label}: Reopen shows the view`);
                s = await t.state();
                assert.deepStrictEqual([s.viewer, s.control, s.badge, s.bar], [true, '1', 'You are driving', false], `${label}: Reopen brings the view back in the person's hands`);
                assert.deepStrictEqual(calls.filter((c) => /take-over$/.test(c)), ['/api/v1/tasks/tsk_1/desks/desk-1/take-over'], `${label}: one take-over, not two`);

                // Hand back, then Escape while watching: Reopen brings the view back watching.
                await t.click('[data-ct-viewer-hand]');
                assert.ok(await t.until(`document.querySelector('.ct-viewer').dataset.control === '0'`), `${label}: Hand back`);
                await t.escape();
                s = await t.state();
                assert.ok(!s.viewer && s.bar && /^View closed\.$/.test(s.text), `${label}: Escape offers Reopen, got ${JSON.stringify(s)}`);
                await t.click('[data-ct-reopen]');
                assert.ok(await t.until(`!document.querySelector('.ct-viewer').hidden`), `${label}: Reopen shows the view`);
                s = await t.state();
                assert.deepStrictEqual([s.viewer, s.control, s.bar], [true, '0', false], `${label}: Reopen brings the watched view back`);

                // Stop ends the task: nothing to reopen.
                await t.click('[data-ct-viewer-stop]');
                assert.ok(await t.until(`document.querySelector('.ct-viewer').hidden`), `${label}: Stop closes the view`);
                s = await t.state();
                assert.strictEqual(s.bar, false, `${label}: Stop offers no Reopen`);
                assert.ok(calls.includes('/tasks/tsk_1/cancel'), `${label}: Stop cancels the task`);
                noErrors(t, label);

                // A desk that went away while the view was closed: Reopen says so instead of opening nothing.
                await t.go(theme);
                await t.click('[data-ct-desk-open]');
                await t.ev(`document.querySelector('[data-ct-viewer-close]').click(); document.querySelector('[data-ct-desk]').remove();`);
                mock.ended = true;
                await t.click('[data-ct-reopen]');
                assert.ok(await t.until(`/That desk is gone/.test(document.querySelector('.ct-reopen').textContent)`), `${label}: a gone desk says so`);
                s = await t.state();
                assert.deepStrictEqual([s.viewer, s.bar, s.reopen], [false, true, false], `${label}: no view and no Reopen button for a gone desk`);
                noErrors(t, label);
                await t.p.close();
            } finally { await t.ctx.dispose(); }
        }
        assert.notStrictEqual(backgrounds['390-dark'], backgrounds['390-light'], 'the bar follows the theme');

        // ── late-lifecycle ─────────────────────────────────────────────────────────────────────────────────────────
        {
            const label = 'late-lifecycle';
            const t = await tab(1280, 900, 'two');
            try {
                const driving = `document.querySelector('.ct-viewer').dataset.control === '1'`;
                const firstTile = (sel) => t.click(`.ovt-turn[data-task="tsk_1"] ${sel}`);
                const secondTile = (sel) => t.click(`.ovt-turn[data-task="tsk_2"] ${sel}`);

                // Close while the take-over is on its way: the offer starts as watching, and turns into "Actor waits"
                // when the take-over lands; the hidden view is not switched to driving behind the person's back.
                mock.hold = /take-over$/;
                await firstTile('[data-ct-takeover]');
                await nextHeld();
                await t.click('[data-ct-viewer-close]');
                let s = await t.state();
                assert.ok(s.bar && /^View closed\.$/.test(s.text), `${label}: closed before the take-over landed, got ${JSON.stringify(s)}`);
                release();
                assert.ok(await t.until(`/You still have the desk/.test(document.querySelector('[data-ct-reopen-text]').textContent)`), `${label}: the offer follows the confirmed take-over`);
                s = await t.state();
                assert.deepStrictEqual([s.viewer, s.control], [false, '0'], `${label}: no control on a hidden view`);
                await t.click('[data-ct-reopen]');
                assert.ok(await t.until(driving), `${label}: Reopen gives back the confirmed control`);
                assert.strictEqual(calls.filter((c) => /take-over$/.test(c)).length, 1, `${label}: still one take-over`);

                // Close while the hand-back is on its way: the offer stops saying Actor waits once it lands, and Reopen
                // does not bring back control the person gave away.
                mock.hold = /hand-back$/;
                await t.click('[data-ct-viewer-hand]');
                await nextHeld();
                await t.click('[data-ct-viewer-close]');
                s = await t.state();
                assert.ok(/You still have the desk/.test(s.text), `${label}: still driving until the hand-back lands`);
                release();
                assert.ok(await t.until(`/^View closed\\.$/.test(document.querySelector('[data-ct-reopen-text]').textContent)`), `${label}: the offer follows the confirmed hand-back`);
                await t.click('[data-ct-reopen]');
                assert.ok(await t.until(`!document.querySelector('.ct-viewer').hidden`), `${label}: Reopen shows the view`);
                s = await t.state();
                assert.strictEqual(s.control, '0', `${label}: no stale control after a hand-back`);
                await t.click('[data-ct-viewer-close]');

                // A newer view is open when an older view's take-over lands: the newer view is left as it is.
                await t.go('two');
                mock.hold = /take-over$/;
                await firstTile('[data-ct-takeover]');
                await nextHeld();
                await t.click('[data-ct-viewer-close]');
                await secondTile('[data-ct-desk-open]');
                release();
                assert.ok(await t.settled('/take-over#json$/'), `${label}: the take-over answered`);
                s = await t.state();
                assert.deepStrictEqual([s.viewer, s.task, s.control, s.bar], [true, 'tsk_2', '0', false], `${label}: the newer view is not disturbed, got ${JSON.stringify(s)}`);
                assert.notStrictEqual(s.badge, 'You are driving', `${label}: the newer view does not claim control`);

                // Stop, then Escape before the cancel answers: no Reopen for a stopped task, and the cancel's late answer
                // does not close the newer view opened meanwhile.
                await t.go('two');
                await firstTile('[data-ct-desk-open]');
                mock.hold = /\/cancel$/;
                await t.click('[data-ct-viewer-stop]');
                await nextHeld();
                await t.escape();
                s = await t.state();
                assert.deepStrictEqual([s.viewer, s.bar], [false, false], `${label}: closing a view being stopped offers nothing, got ${JSON.stringify(s)}`);
                await secondTile('[data-ct-desk-open]');
                release();
                assert.ok(await t.settled('/\\/cancel$/'), `${label}: the cancel answered`);
                s = await t.state();
                assert.deepStrictEqual([s.viewer, s.task, s.bar], [true, 'tsk_2', false], `${label}: Stop's late answer leaves the newer view open, got ${JSON.stringify(s)}`);

                // Stopped elsewhere while the view was closed, the tile still on the page: Actor says the task ended, so
                // Reopen does not hand back a desk that is gone.
                await t.go('two');
                await firstTile('[data-ct-takeover]');
                assert.ok(await t.until(driving), `${label}: driving`);
                await t.click('[data-ct-viewer-close]');
                mock.ended = true; mock.driving = false;
                await t.click('[data-ct-reopen]');
                assert.ok(await t.until(`/That desk is gone/.test(document.querySelector('[data-ct-reopen-text]').textContent)`), `${label}: an ended task's desk is gone`);
                s = await t.state();
                assert.deepStrictEqual([s.viewer, s.control, s.reopen], [false, '0', false], `${label}: no stale control on an ended task, got ${JSON.stringify(s)}`);

                // The task's card loses its desk while the view is closed: the offer says so at once.
                await t.go('two');
                await firstTile('[data-ct-takeover]');
                assert.ok(await t.until(driving), `${label}: driving`);
                await t.click('[data-ct-viewer-close]');
                await t.ev(`const turn = document.querySelector('.ovt-turn[data-task="tsk_1"]'), next = document.createElement('div');
                    next.innerHTML = '<div class="ovt-turn" data-task="tsk_1"><div class="ovt-reply"></div></div>'; OVDesks.sync(turn, next.firstChild);`);
                s = await t.state();
                assert.ok(s.bar && /That desk is gone/.test(s.text) && !s.reopen, `${label}: an ended desk's offer goes, got ${JSON.stringify(s)}`);

                // The original desk is replaced by another while the view is closed: never reopened in the person's hands.
                await t.go('two');
                await firstTile('[data-ct-takeover]');
                assert.ok(await t.until(driving), `${label}: driving`);
                await t.click('[data-ct-viewer-close]');
                mock.desk = 'desk-2';
                await t.click('[data-ct-reopen]');
                assert.ok(await t.until(`/replaced/.test(document.querySelector('[data-ct-reopen-text]').textContent)`), `${label}: a replaced desk says so`);
                s = await t.state();
                assert.deepStrictEqual([s.viewer, s.control, s.reopen], [false, '0', false], `${label}: the new desk is not opened in control, got ${JSON.stringify(s)}`);
                await t.go('two');
                await firstTile('[data-ct-takeover]');
                assert.ok(await t.until(driving), `${label}: driving`);
                await t.click('[data-ct-viewer-close]');
                await t.ev(`const turn = document.querySelector('.ovt-turn[data-task="tsk_1"]'), next = document.createElement('div');
                    next.innerHTML = ${JSON.stringify(tile('tsk_1', 'desk-2'))}; OVDesks.sync(turn, next.firstChild);`);
                s = await t.state();
                assert.ok(s.bar && /replaced/.test(s.text) && !s.reopen, `${label}: a replaced desk's offer goes at once, got ${JSON.stringify(s)}`);
                noErrors(t, label);
                await t.p.close();
            } finally { await t.ctx.dispose(); }
        }

        // ── slow-check, failed-stop, page-swap ─────────────────────────────────────────────────────────────────────
        {
            const label = 'slow-check';
            const t = await tab(1280, 900, 'dark');
            try {
                const driving = `document.querySelector('.ct-viewer').dataset.control === '1'`;
                // Reopen pressed on a watching offer, Actor's check slow to answer, the offer's 10 s end comes meanwhile:
                // the person asked for the view, so it opens once Actor answers.
                await t.click('[data-ct-desk-open]');
                await t.click('[data-ct-viewer-close]');
                mock.hold = /\/desks$/;
                await t.click('[data-ct-reopen]');
                await nextHeld();
                await t.ev(`window.__clock.fire();`);
                release();
                assert.ok(await t.until(`!document.querySelector('.ct-viewer').hidden`), `${label}: Reopen still opens the view after a slow check, got ${JSON.stringify(await t.state())}`);
                let s = await t.state();
                assert.deepStrictEqual([s.viewer, s.task, s.desk, s.control, s.bar], [true, 'tsk_1', 'desk-1', '0', false], `${label}: the watched view is back`);
                noErrors(t, label);

                // Stop answered with an error: the task was not stopped. The view stays and says so, and closing it later
                // while driving still offers Reopen.
                const l2 = 'failed-stop';
                await t.go('dark');
                mock.cancelFails = true;
                await t.click('[data-ct-desk-open]');
                await t.click('[data-ct-viewer-stop]');
                assert.ok(await t.settled('/\\/cancel$/'), `${l2}: the cancel answered`);
                s = await t.state();
                assert.ok(s.viewer && /could not stop/.test(s.hint), `${l2}: a failed Stop keeps the view and says so, got ${JSON.stringify(s)}`);
                await t.click('[data-ct-viewer-take]');
                assert.ok(await t.until(driving), `${l2}: driving`);
                await t.click('[data-ct-viewer-close]');
                s = await t.state();
                assert.ok(s.bar && s.reopen && /You still have the desk, so Actor waits/.test(s.text), `${l2}: the task still runs, so its closed view is offered back, got ${JSON.stringify(s)}`);
                // Closed while the Stop was on its way, and the Stop then failed: the view is offered back.
                await t.click('[data-ct-reopen]');
                assert.ok(await t.until(driving), `${l2}: reopened in the person's hands`);
                mock.hold = /\/cancel$/;
                await t.click('[data-ct-viewer-stop]');
                await nextHeld();
                await t.escape();
                s = await t.state();
                assert.deepStrictEqual([s.viewer, s.bar], [false, false], `${l2}: nothing offered while the Stop is on its way`);
                await t.ev(`window.__settled.length = 0;`);
                release();
                assert.ok(await t.settled('/\\/cancel$/'), `${l2}: the cancel answered`);
                s = await t.state();
                assert.ok(s.bar && s.reopen && /Actor waits/.test(s.text), `${l2}: a Stop that failed offers the closed view back, got ${JSON.stringify(s)}`);
                noErrors(t, l2);

                // The person moves to another chat in place (boost swaps the page's main part) and presses Reopen: Actor
                // still lists that desk as theirs, so the view comes back in their hands, never "the task ended".
                const l3 = 'page-swap';
                await t.go('dark');
                await t.click('[data-ct-takeover]');
                assert.ok(await t.until(driving), `${l3}: driving`);
                await t.click('[data-ct-viewer-close]');
                await t.ev(`document.querySelectorAll('.ovt-turn').forEach((n) => n.remove()); document.dispatchEvent(new Event('ov:boost:load'));`);
                await t.click('[data-ct-reopen]');
                assert.ok(await t.until(`!document.querySelector('.ct-viewer').hidden || /gone|replaced/.test(document.querySelector('.ct-reopen').textContent)`), `${l3}: Reopen answered`);
                s = await t.state();
                assert.deepStrictEqual([s.viewer, s.task, s.desk, s.control, s.badge], [true, 'tsk_1', 'desk-1', '1', 'You are driving'], `${l3}: the desk comes back in the person's hands on another chat, got ${JSON.stringify(s)}`);
                assert.strictEqual(calls.filter((c) => /take-over$/.test(c)).length, 1, `${l3}: no second take-over`);
                noErrors(t, l3);
                await t.p.close();
            } finally { await t.ctx.dispose(); }
        }

        // ── private-mode-display ───────────────────────────────────────────────────────────────────────────────────
        {
            const label = 'private-mode-display';
            const t = await tab(390, 844, 'teach');
            try {
                mock.teaching = true;
                await t.click('[data-ct-takeover]');
                assert.ok(await t.until(`document.querySelector('.ct-viewer').dataset.control === '1'`), `${label}: Show it`);
                await t.click('[data-ct-viewer-private]');
                assert.strictEqual(await t.ev(`return document.querySelector('[data-ct-viewer-private]').getAttribute('aria-pressed');`), 'true', `${label}: Private typing on`);
                await t.click('[data-ct-viewer-close]');
                let s = await t.state();
                assert.ok(/Private typing stays on/.test(s.text), `${label}: the offer says Private typing stays on, got ${JSON.stringify(s)}`);
                await t.click('[data-ct-reopen]');
                assert.ok(await t.until(`!document.querySelector('.ct-viewer').hidden`), `${label}: Reopen shows the lesson`);
                const priv = await t.ev(`const v = document.querySelector('.ct-viewer'), b = v.querySelector('[data-ct-viewer-private]');
                    return { private: v.dataset.private, pressed: b.getAttribute('aria-pressed'), shown: !b.hidden, control: v.dataset.control, hint: v.querySelector('[data-ct-viewer-hint]').textContent };`);
                assert.deepStrictEqual([priv.private, priv.pressed, priv.shown, priv.control], ['1', 'true', true, '1'], `${label}: Private typing is still on after Reopen, got ${JSON.stringify(priv)}`);
                assert.match(priv.hint, /Private typing is still on/, `${label}: the view says so`);
                await t.ev(`document.querySelector('[data-ct-viewer-input]').dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true }));`);
                assert.ok(await t.settled('/\\/input$/'), `${label}: the key went to the desk`);
                assert.deepStrictEqual(mock.inputs.at(-1), { action: 'type', text: 'x', private: true }, `${label}: what is typed after Reopen is still private`);
                noErrors(t, label);
                await t.p.close();
            } finally { await t.ctx.dispose(); }
        }
        console.log('desk-reopen-chrome: a closed desk view reopens in the same hands at 390 and 1280 px, dark and light; late answers follow the original view; Private typing survives Reopen');
    } finally {
        await browser.close();
        server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
