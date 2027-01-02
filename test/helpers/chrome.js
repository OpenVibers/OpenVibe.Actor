'use strict';
/**
 * Real Chrome for this repository's browser tests, on openvibe-shared/browser-harness (DevTools protocol, no
 * Playwright): whether the file runs, a tab with its cookies, colour scheme and stored theme, and real input events (a
 * click is a mouse press, or a tap at a touch width, on the middle of the element, once nothing else covers it).
 *
 *   const c = require('./helpers/chrome');
 *   c.needChrome('my-file-chrome');                 // skipped without Chrome; OV_REQUIRE_BROWSER=1 makes that an error
 *   const browser = await c.launch();
 *   const p = await c.tab(browser, { base, width: 390, scheme: 'dark', cookies: [{ name, value }] });
 *   await p.open('/you'); await p.click('#ok'); await p.fill('#q', 'text'); await p.until('document.title');
 *
 * Every wait is c.eventually (openvibe-shared): a ceiling, never a fixed sleep.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');

const { eventually, findChrome } = h;

/**
 * Whether a browser part may run, for a file whose other checks always run (or which needs more than a Chrome
 * binary, such as Playwright): true when it may. When it may not, a required run (OV_REQUIRE_BROWSER=1 by
 * default) throws, so the caller's own cleanup runs and the file fails; otherwise the runner's skip line is
 * printed and false is returned for the caller to stop there. Straight to the streams: boot.js quiets console.log.
 */
function browserPart(label, available, why, { required = process.env.OV_REQUIRE_BROWSER === '1' } = {}) {
    if (available) return true;
    const reason = why || (process.env.OV_SKIP_BROWSER === '1' ? 'OV_SKIP_BROWSER=1' : 'no Chrome; set CHROME_BIN');
    if (required) throw new Error(`${label}: REQUIRED browser run unavailable (${reason}; a required browser run)`);
    process.stdout.write(`${label}: skipped (${reason})\n`);
    return false;
}

/**
 * For a file that is nothing but a browser run: exits 0 with the runner's skip line without Chrome or with
 * OV_SKIP_BROWSER=1. Under OV_REQUIRE_BROWSER=1 either is a failure: a lane that requires the browser run
 * never passes without it.
 */
function needChrome(label, opts) {
    if (browserPart(label, process.env.OV_SKIP_BROWSER !== '1' && Boolean(findChrome()), undefined, opts)) return;
    process.exit(0);
}

/** Headless Chrome with a profile of its own, removed with the browser; scrollbars hidden, so a page that fits is as wide
 * as the window (scrollWidth === width), as the tests measured under Playwright. */
async function launch() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'actor-chrome-'));
    const browser = await h.launch({ tmpDir, args: ['--disable-dev-shm-usage', '--hide-scrollbars'] });
    const close = browser.close;
    browser.close = async () => { await close(); fs.rmSync(tmpDir, { recursive: true, force: true }); };
    return browser;
}

const q = (sel) => `document.querySelector(${JSON.stringify(sel)})`;

/**
 * A tab in a context of its own. base: the site's origin, for cookies, storage and open(path). scheme: 'dark' or
 * 'light' (prefers-color-scheme). storage: localStorage items set once in this tab before the site's first script.
 */
async function tab(browser, { base, width = 1280, height = 900, scheme = null, cookies = [], storage = null } = {}) {
    const context = await browser.newContext();
    const p = await h.openPage(browser, context, { width, height });
    const touch = width < 700;
    for (const c of cookies) await p.send('Network.setCookie', { url: base, name: c.name, value: c.value });
    if (scheme) await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
    if (storage) {
        const origin = JSON.stringify(new URL(base).origin), items = JSON.stringify(Object.entries(storage));
        await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => { try {
            if (location.origin !== ${origin} || sessionStorage.getItem('__ovSeeded')) return;
            sessionStorage.setItem('__ovSeeded', '1');
            for (const [k, v] of ${items}) localStorage.setItem(k, v);
        } catch { /* storage refused */ } })();` });
    }
    const until = (expression, { timeout = 10000, what = expression } = {}) => eventually(async () => {
        const v = await p.evaluate(expression);
        if (!v) throw new Error(`timed out waiting for ${what}`);
        return v;
    }, { timeout });
    // Where a click lands: the element in view (scrolled there only when it is not), with a size, still for a frame (not
    // sliding in), and on top at its middle.
    const target = (sel, timeout) => eventually(async () => {
        const at = await p.evaluate(`(async () => { const el = ${q(sel)}; if (!el) return 'not on the page';
            const seen = (r) => r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth;
            if (!seen(el.getBoundingClientRect())) el.scrollIntoView({ block: 'center', inline: 'nearest' });
            const frame = () => new Promise((r) => requestAnimationFrame(r));
            await frame(); const a = el.getBoundingClientRect(); await frame();
            const b = el.getBoundingClientRect(); if (!b.width || !b.height) return 'not visible';
            if (a.x !== b.x || a.y !== b.y || a.width !== b.width || a.height !== b.height) return 'still moving';
            const x = b.left + b.width / 2, y = b.top + b.height / 2, hit = document.elementFromPoint(x, y);
            if (!hit || !(hit === el || el.contains(hit))) return 'covered by ' + (hit ? hit.outerHTML.slice(0, 80) : 'nothing');
            return { x, y }; })()`);
        if (typeof at === 'string') throw new Error(`click ${sel}: ${at}`);
        return at;
    }, { timeout });
    const page = {
        ...p, context, width, touch,
        url: () => p.evaluate('location.href'),
        status: () => (p.state.doc ? p.state.doc.status : null),
        /** Navigates and waits for the network to settle; answers the document's status. */
        async open(where, opts = {}) {
            await p.goto(new URL(where, base).href, { maxMs: 30000, ...opts });
            return page.status();
        },
        reload: (opts = {}) => page.open(p.state.doc && p.state.doc.url ? p.state.doc.url : base, opts),
        until,
        count: (sel) => p.evaluate(`document.querySelectorAll(${JSON.stringify(sel)}).length`),
        text: (sel) => p.evaluate(`(${q(sel)} || {}).textContent`),
        innerText: (sel) => p.evaluate(`(${q(sel)} || {}).innerText`),
        attr: (sel, name) => p.evaluate(`(${q(sel)} || { getAttribute() { return null; } }).getAttribute(${JSON.stringify(name)})`),
        waitFor: (sel, { timeout = 10000 } = {}) => until(`!!${q(sel)}`, { timeout, what: sel }),
        scrollWidth: () => p.evaluate('document.documentElement.scrollWidth'),
        /** A real click: a mouse press, or a tap at a touch width, on the element's middle. */
        async click(sel, { timeout = 10000 } = {}) {
            const { x, y } = await target(sel, timeout);
            if (touch) {
                await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
                await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                return;
            }
            await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
            await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
            await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
        },
        /** Types over a field's text as a person would: focus, select all, insert. */
        async fill(sel, value, { timeout = 10000 } = {}) {
            await page.waitFor(sel, { timeout });
            await p.evaluate(`(() => { const el = ${q(sel)}; el.focus(); if (typeof el.select === 'function') el.select(); })()`);
            if (value === '') await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
            else await p.send('Input.insertText', { text: value });
            const got = await p.evaluate(`${q(sel)}.value`);
            if (got !== value) throw new Error(`fill ${sel}: the field holds ${JSON.stringify(got)}, not ${JSON.stringify(value)}`);
        },
        /** A <select>'s option, chosen with the events a person's choice sends (there is no input event for it). */
        async select(sel, value) {
            await page.waitFor(sel);
            const ok = await p.evaluate(`(() => { const el = ${q(sel)}; if (![...el.options].some((o) => o.value === ${JSON.stringify(value)})) return false;
                el.focus(); el.value = ${JSON.stringify(value)};
                el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
            if (!ok) throw new Error(`select ${sel}: no option ${value}`);
        },
        /** A PNG of the page (fullPage: all of it). */
        async screenshot(file, { fullPage = false } = {}) {
            const { data } = await p.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: fullPage });
            fs.writeFileSync(file, Buffer.from(data, 'base64'));
        },
        /** Uncaught exceptions, and console or browser errors whose text matches `only` (every one without it). */
        errors: (only = null) => p.state.errors.filter((e) => e.source === 'exception' || !only || only.test(e.text)).map((e) => e.text),
        async close() { await p.close(); await context.dispose(); },
    };
    return page;
}

/** A cookie from a "name=value" pair, as the test boot's signIn answers. */
function cookie(pair) {
    const [name, ...rest] = pair.split('=');
    return { name, value: rest.join('=') };
}

module.exports = { needChrome, browserPart, launch, tab, cookie, eventually, findChrome };
