'use strict';
// UI note #2495: in signed-in Chat, Skip to content set #main but left focus on BODY.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { boot } = require('./helpers/boot');
if (!h.findChrome()) throw new Error('Chrome is required for skip-link-main-focus-chrome');
const key = async (p, key, code, vk) => {
    await p.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
};
const SIG = `String((() => { const e = document.activeElement; return e ? e.tagName + '|' + (e.id || '') + '|' + (e.getAttribute && e.getAttribute('href') || '') + '|' + String(e.className || '') : ''; })())`;
// Polls until the page reports a truthy `test` result: a condition on the outcome, not a fixed wait.
const untilVal = async (p, expr, ms = 3000) => {
    const end = Date.now() + ms;
    let v = null;
    while (Date.now() < end) {
        v = await p.evaluate(expr);
        if (v) return v;
        await new Promise((r) => setTimeout(r, 20));
    }
    return v;
};
(async () => {
    const t = await boot();
    const lea = t.network.addUser('lea');
    const [name, ...rest] = t.signIn(lea).split('=');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'actor-skip-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
        await p.send('Network.setCookie', { name, value: rest.join('='), url: t.base });
        // The in-page wait below polls for the composer and readyState complete; the navigation only needs to be loaded.
        await p.goto(t.base + '/chat', { quietMs: 150, minMs: 50 });
        const chat = JSON.parse(await p.evaluate(`new Promise((resolve, reject) => {
            const started = Date.now();
            const wait = () => {
                const messenger = document.querySelector('.ac-messenger');
                const serverComposer = document.querySelector('#cc-composer[data-cc-composer]');
                const composer = serverComposer || document.querySelector('.ac-messenger textarea, .ac-messenger [contenteditable="true"]');
                if (composer && (messenger || serverComposer) && document.readyState === 'complete') return resolve(JSON.stringify({ composer: true, messenger: Boolean(messenger), server: Boolean(serverComposer) }));
                if (Date.now() - started > 15000) return reject(new Error('the signed-in Chat composer did not render (messenger=' + Boolean(messenger) + ', server=' + Boolean(serverComposer) + ')'));
                setTimeout(wait, 25);
            };
            wait();
        })`));
        assert.ok(chat.composer, 'signed-in Chat composer rendered before tabbing');
        await p.evaluate('document.activeElement && document.activeElement.blur()');
        let reached = false;
        for (let i = 0; i < 12 && !reached; i++) {
            const before = await p.evaluate(SIG);
            await key(p, 'Tab', 'Tab', 9);
            await untilVal(p, `(${SIG}) !== ${JSON.stringify(before)}`, 2000);
            reached = await p.evaluate("String((document.activeElement && document.activeElement.className) || '').split(/\\s+/).includes('skip')");
        }
        assert.ok(reached, 'keyboard Tab reaches Skip to content');
        await key(p, 'Enter', 'Enter', 13);
        const got = JSON.parse(await untilVal(p, `(() => { const g = { hash: location.hash, active: document.activeElement && document.activeElement.id, cls: document.activeElement && document.activeElement.className }; return (g.hash === '#main' && g.active === 'main') ? JSON.stringify(g) : null; })()`, 3000) || await p.evaluate(`JSON.stringify({ hash: location.hash, active: document.activeElement && document.activeElement.id, cls: document.activeElement && document.activeElement.className })`));
        assert.strictEqual(got.hash, '#main');
        assert.strictEqual(got.active, 'main', `focus moved to main (${got.active || got.cls})`);
        await p.close();
        console.log('skip-link-main-focus-chrome: ok focus=' + got.active);
    } finally { await browser.close(); await t.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { process.stderr.write(String((e && e.stack) || e) + '\n'); process.exit(1); });
