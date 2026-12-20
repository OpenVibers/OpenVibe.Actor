'use strict';
/**
 * The chat panel's Now + Waiting strips in real Chrome (review round on #858, item 82): after the
 * messenger mounts over the server page the strips survive (they are carried into the host, not dropped
 * with the old page); on a retained conversation the Waiting strip refreshes in place when a new ask
 * lands; at 25 running tasks the Now list stays a capped, internally scrolling strip; and focusing an
 * approval after scrolling lands it clear of the sticky Now. Per-kind controls: device asks carry no
 * bare Approve, a tip says Pay with amount/recipient/allowance. At 390 and 1280, in Paper and Vibe.
 * Skipped without Chrome.
 */
const assert = require('assert');
const fs = require('fs');
const { boot, done } = require('./helpers/boot');
const store = require('../server/tasks/store');
const personal = require('../server/agents/personal');
const approvals = require('../server/agents/approvals');
const spend = require('../server/agents/spend');
let playwright;
try { playwright = require('playwright'); } catch { try { playwright = require('/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright'); } catch {} }
if (!playwright || !fs.existsSync('/usr/bin/google-chrome') || process.env.OV_SKIP_BROWSER === '1') { console.log('chat-waiting-chrome: skipped (Chrome unavailable)'); process.exit(0); }

(async () => {
    const t = await boot();
    let browser;
    try {
        const fay = t.network.addUser('fay');
        const owner = `user:${fay.subject}`;
        const agent = (await personal.create(t.ctx.s, t.config, owner, { name: 'Fay helper', instructions: 'Help Fay.', mode: 'balanced', budget_per_run_usd: 0.01, daily_runs_max: 1, schedule: 'off', status: 'active' })).row;
        await spend.setAllowance(t.ctx.s, owner, agent.id, 1000);
        const ask = (kind, summary, payload) => approvals.request(t.ctx.s, { owner, agentId: agent.id, kind, summary, payload });
        await ask('codes.task', 'Ordinary coding ask', { task: 'x' });
        await ask('money', 'Tip the streamer ask', { spend: 'tip', amount: 250, to: 'usr_01JZ0000000000000000000SAM', to_label: 'Sam Streamer', reason: 'great stream' });
        await ask('device.location', 'Location ask', { why: 'where are you' });
        await ask('device.camera', 'Camera ask', { why: 'see the desk' });
        let retainedId = null;
        for (let i = 0; i < 25; i++) {
            const id = t.ctx.s.newId('tsk');
            if (!retainedId) retainedId = id;
            await store.insertTask(t.ctx.s, { id, requester: owner, task: `Running ${i}`, mode: 'balanced', budget_task: 0.05, budget_day: 0.5, created_at: t.ctx.s.iso() });
            await store.updateTask(t.ctx.s, id, { state: 'running' });
        }
        browser = await playwright.chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
        process.stderr.write('chat-waiting-chrome: booted + launched\n');

        for (const [width, theme] of [[390, 'paper'], [390, 'vibe'], [1280, 'paper'], [1280, 'vibe']]) {
            const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: theme === 'vibe' ? 'dark' : 'light', deviceScaleFactor: 1, isMobile: width < 700, hasTouch: width < 700 });
            const [name, ...rest] = t.signIn(fay).split('=');
            await context.addCookies([{ name, value: rest.join('='), url: t.base }]);
            const page = await context.newPage();
            page.setDefaultTimeout(60000);
            const errors = [];
            page.on('pageerror', (e) => errors.push(e.message));

            // Mount survival on the new-chat page: the messenger takes over, the strips stay.
            process.stderr.write(`chat-waiting-chrome: ${width}/${theme} goto new chat\n`);
            await page.goto(`${t.base}/chat`, { waitUntil: 'commit', timeout: 60000 });
            await page.waitForFunction(() => Boolean(window.OpenVibeThemeLoader), null, { timeout: 60000 });
            await page.evaluate((th) => window.OpenVibeThemeLoader.apply(th), theme);
            await page.waitForSelector('.ac-messenger', { timeout: 60000 });
            await page.waitForFunction(() => {
                const q = document.querySelector('.ac-messenger [data-ct-queue]');
                return q && !q.hidden && q.textContent.includes('Waiting for you');
            }, null, { timeout: 60000 });
            const mounted = await page.evaluate(() => {
                const q = document.querySelector('.ac-messenger [data-ct-queue]');
                const now = document.querySelector('.ac-messenger [data-ct-now]');
                const list = document.querySelector('.ac-messenger .ct-now-list');
                const item = (needle) => [...document.querySelectorAll('.ct-waiting-item')].find((li) => li.textContent.includes(needle));
                const cam = item('Camera ask');
                const tip = item('Tip the streamer ask');
                return {
                    queueText: q ? q.textContent.replace(/\s+/g, ' ').slice(0, 120) : '',
                    nowVisible: Boolean(now && !now.hidden),
                    listClientH: list ? list.clientHeight : -1,
                    listScrollH: list ? list.scrollHeight : -1,
                    camHasApprove: cam ? [...cam.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Approve') : null,
                    camText: cam ? cam.textContent.replace(/\s+/g, ' ') : '',
                    tipText: tip ? tip.textContent.replace(/\s+/g, ' ') : '',
                    tipHasPay: tip ? [...tip.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Pay') : null,
                    scrollW: document.documentElement.scrollWidth,
                };
            });
            assert.match(mounted.queueText, /Waiting for you/, `${width}/${theme}: Waiting survives the messenger mount`);
            assert.ok(mounted.nowVisible, `${width}/${theme}: Now survives the messenger mount`);
            assert.ok(mounted.listClientH > 0 && mounted.listClientH <= 170, `${width}/${theme}: Now list is capped (${mounted.listClientH}px)`);
            assert.ok(mounted.listScrollH > mounted.listClientH, `${width}/${theme}: Now list scrolls inside its cap (${mounted.listScrollH} > ${mounted.listClientH})`);
            assert.strictEqual(mounted.camHasApprove, false, `${width}/${theme}: no bare Approve on the camera ask`);
            assert.match(mounted.camText, /Answer with a photo/, `${width}/${theme}: camera row says how it is answered`);
            assert.match(mounted.tipText, /Pay 250 Vibes to Sam Streamer/, `${width}/${theme}: tip row names amount and recipient`);
            assert.match(mounted.tipText, /1000 of 1000 Vibes left this week/, `${width}/${theme}: tip row shows the allowance`);
            assert.strictEqual(mounted.tipHasPay, true, `${width}/${theme}: the tip button says Pay`);
            assert.strictEqual(mounted.scrollW, width, `${width}/${theme}: no horizontal overflow after mount`);

            // Retained conversation: a new ask appears in the strip without a reload.
            await page.goto(`${t.base}/chat/${retainedId}`, { waitUntil: 'commit', timeout: 60000 });
            await page.waitForFunction(() => Boolean(window.OpenVibeThemeLoader), null, { timeout: 60000 });
            await page.evaluate((th) => window.OpenVibeThemeLoader.apply(th), theme);
            await page.waitForSelector('[data-ct-queue]', { timeout: 60000 });
            const lateSummary = `Late ask ${width} ${theme}`;
            const late = await ask('codes.task', lateSummary, { task: 'y' });
            await page.waitForFunction((s) => {
                const q = document.querySelector('[data-ct-queue]');
                return q && !q.hidden && q.textContent.includes(s);
            }, lateSummary, { timeout: 60000 });

            // Keyboard focus + scroll: the focused approval lands clear of the sticky Now strip.
            const clearance = await page.evaluate(() => {
                const btn = document.querySelector('.ct-waiting-acts button[name="decision"][value="approve"]');
                const now = document.querySelector('[data-ct-now]');
                if (!btn || !now) return null;
                btn.focus();
                btn.scrollIntoView({ block: 'start' });
                const b = btn.getBoundingClientRect();
                const n = now.getBoundingClientRect();
                return { btnTop: b.top, btnBottom: b.bottom, nowBottom: n.bottom, nowTop: n.top, focused: document.activeElement === btn, margin: getComputedStyle(btn).scrollMarginTop, itemMargin: getComputedStyle(btn.closest('.ct-waiting-item')).scrollMarginTop, ovtTop: getComputedStyle(document.documentElement).getPropertyValue('--ovt-top'), scrollY: window.scrollY };
            });
            assert.ok(clearance && clearance.focused, `${width}/${theme}: an approval takes keyboard focus`);
            assert.ok(clearance.btnTop >= clearance.nowBottom - 1, `${width}/${theme}: focused approval is not under the sticky Now (${JSON.stringify(clearance)})`);
            assert.deepStrictEqual(errors, [], `${width}/${theme}: no page errors`);
            // Decline this combo's late ask so the featured four stay the newest four for the next combo.
            await approvals.decide(t.ctx, owner, late.id, 'decline').catch(() => {});
            process.stderr.write(`chat-waiting-chrome: ${width}/${theme} ok\n`);
            await context.close();
        }
        console.log('chat-waiting-chrome: strips survive mount, refresh on new asks, stay capped/clear at 390+1280 in Paper+Vibe');
    } finally {
        if (browser) await browser.close();
        await t.close();
    }
    done();
})().catch((e) => { require('fs').writeSync(2, `chat-waiting-chrome FAILED: ${e && e.stack || e}\n`); process.exit(1); });
