'use strict';
// UI note #2506: the signed-out Start your Actor CTA opened sign-in without naming the account requirement.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { boot } = require('./helpers/boot');
if (!h.findChrome()) throw new Error('Chrome is required for start-actor-account-cue-chrome');
(async () => {
    const t = await boot();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'actor-start-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
        await p.goto(t.base + '/');
        const links = JSON.parse(await p.evaluate(`JSON.stringify([...document.querySelectorAll('a')].map((a) => ({ text: a.textContent.replace(/\\s+/g, ' ').trim(), href: a.getAttribute('href') })).filter((a) => /start your actor/i.test(a.text)))`));
        const cta = links.find((a) => a.text === 'Sign in to start your Actor');
        assert.ok(cta, 'signed-out home has the account-named Start your Actor CTA');
        assert.strictEqual(cta.href, '/auth/login?next=%2F');
        assert.ok(!links.some((a) => a.text === 'Start your Actor'), 'the bare Start your Actor label is gone');
        await p.close();
        console.log('start-actor-account-cue-chrome: ok ' + cta.text);
    } finally { await browser.close(); await t.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
