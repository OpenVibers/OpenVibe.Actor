'use strict';
// Your Actor's daily limits (plan 250): a person sets what it may spend, how long it may work and how many
// assignments it may start each UTC day, on /you and through PATCH /api/v1/me/actor. The count is off until set.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { boot, check, done } = require('./helpers/boot');
const tasks = require('../server/tasks/store');
const limitsForm = require('../public/js/you.js');
const YOU_JS = fs.readFileSync(path.join(__dirname, '../public/js/you.js'), 'utf8');
const SAME = { 'sec-fetch-site': 'same-origin' };
// The limit fields of a rendered /you, as a browser holds them: what was saved (defaultValue) and what is typed (value).
const fieldsOf = (page) => [...page.slice(page.indexOf('<form id="ay-limits"'), page.indexOf('</form>', page.indexOf('<form id="ay-limits"'))).matchAll(/<input name="(usd|minutes|runs)" ([^>]*)>/g)].map(([, name, attrs]) => {
    const value = (attrs.match(/ value="([^"]*)"/) || [])[1];
    return { name, attrs, value, defaultValue: value };
});
// public/js/you.js as the browser runs it, on a stand-in page: a press on a data-action button goes to the real API as
// `user`; #ay-notice keeps its text and whether it is shown as an error, and an error placed by its control (plan 55)
// is kept with the control it stands by.
function clientPage(user) {
    const notice = { textContent: '', red: false, classList: { toggle(name, on) { if (name === 'ay-error') notice.red = Boolean(on); }, contains: (name) => name === 'ay-error' && notice.red } };
    const handlers = [], errors = [];
    const page = { contains: () => true };
    const document = {
        querySelector: (sel) => sel === '[data-actor-page]' ? page : sel === '#ay-notice' ? notice : sel === 'dialog[open]' ? {} : null,
        querySelectorAll: (sel) => sel === '.ay-msg' ? errors.slice() : [], getElementById: () => null, head: { append() {} },
        addEventListener: (type, fn) => { if (type === 'click') handlers.push(fn); },
        createElement: () => {
            const el = { dataset: {}, attrs: {}, textContent: '', className: '', setAttribute(k, v) { el.attrs[k] = v; }, scrollIntoView() {}, remove() { errors.splice(errors.indexOf(el), 1); } };
            return el;
        },
    };
    const fetch = async (url, opts = {}) => {
        const r = await clientPage.t.get(url, { as: user, method: opts.method, json: opts.body ? JSON.parse(opts.body) : undefined, headers: SAME });
        return { ok: r.status < 400, status: r.status, json: async () => r.json(), text: async () => r.text };
    };
    const sandbox = { document, fetch, setInterval: () => 0, clearInterval() {}, console };
    sandbox.window = sandbox;
    vm.runInNewContext(YOU_JS, sandbox);
    return {
        notice,
        // The errors on the page: what each says, the button it stands after, and that it is an alert in the error tone.
        errors: () => errors.map((m) => ({ text: m.textContent, by: m.by, alert: m.attrs.role === 'alert' && m.dataset.tone === 'error' })),
        async click(action) {
            const button = { dataset: { action }, hasAttribute: () => false, after: (msg) => { msg.by = action; errors.push(msg); } };
            button.closest = (sel) => sel === 'button' || sel === 'button,input,select' ? button : sel === '[data-actor-page]' ? page : null;
            await Promise.all(handlers.map((h) => h({ target: button })));
        },
    };
}
// public/js/you.js on a real DOM of the /you `user` sees (linkedom, as openvibe-shared's tests use): a press goes to the
// real API, and `poll()` is the page's own 15-second refresh, run once and awaited to its end.
async function livePage(user) {
    const { parseHTML } = require('linkedom');
    const html = (await clientPage.t.get('/you?fragment=1', { as: user })).text;
    const { window, document } = parseHTML('<!doctype html><html><head></head><body>' + html + '</body></html>');
    window.HTMLElement.prototype.scrollIntoView = function () {};
    const clicks = [], timers = [], pending = [];
    const listen = document.addEventListener.bind(document);
    document.addEventListener = (type, fn, opts) => { if (type === 'click') clicks.push(fn); return listen(type, fn, opts); };
    const fetch = (url, opts = {}) => {
        const p = clientPage.t.get(url, { as: user, method: opts.method, json: opts.body ? JSON.parse(opts.body) : undefined, headers: SAME })
            .then((r) => ({ ok: r.status < 400, status: r.status, json: async () => r.json(), text: async () => r.text }));
        pending.push(p);
        return p;
    };
    // MutationObserver as a browser has it: the Computer card's Save follows the shared picker's state (plan 55).
    const sandbox = { document, fetch, DOMParser: window.DOMParser, MutationObserver: window.MutationObserver, console, scrollY: 0, addEventListener() {}, location: { reload() {} },
        setInterval: (fn) => timers.push(fn), clearInterval() {} };
    sandbox.window = sandbox;
    vm.runInNewContext(YOU_JS, sandbox);
    const settle = async () => { while (pending.length) await pending.shift(); await new Promise(setImmediate); };
    return {
        document,
        async click(sel) { const target = document.querySelector(sel); assert.ok(target, sel + ' is on the page'); await Promise.all(clicks.map((h) => h({ target }))); await settle(); },
        async poll() { timers[0](); await settle(); },
    };
}
const statusOf = (html) => (html.match(/<div id="ay-limits-status">([\s\S]*?)<\/div>/) || [])[1] || '';
(async () => {
    let clock = Date.parse(new Date().toISOString().slice(0, 10)) + 12 * 3600000;
    const t = await boot({ now: () => clock, env: { ACTOR_CHECKPOINT_KEY: crypto.randomBytes(32).toString('hex') } });
    clientPage.t = t;
    const api = (user, path = '', json, method) => t.get('/api/v1/me/actor' + path, { as: user, json, method, headers: SAME });
    const submit = t.ctx.engine.submit;
    t.ctx.engine.submit = () => {};
    try {
        await check('runs-a-day', async () => {
            const ann = t.network.addUser('ann');
            const other = t.network.addUser('other');
            const first = (await api(ann)).json();
            assert.equal(first.caps.runs, undefined, 'no count limit until the person sets one');
            assert.equal(first.now.runs_today, 0);

            for (const runs of [-1, 1.5, '2', 501]) {
                const bad = await api(ann, '', { caps: { runs } }, 'PATCH');
                assert.equal(bad.status, 422, `runs ${JSON.stringify(runs)} is refused`);
            }
            const goalWithCount = await api(ann, '/goals', { text: 'x', lane: 'brief_me', budget: { usd: 0.1, minutes: 5, runs: 1 } });
            assert.equal(goalWithCount.status, 422, 'the count is the Actor’s limit, not a goal’s');

            const set = await api(ann, '', { caps: { usd: 0.5, minutes: 30, runs: 1 } }, 'PATCH');
            assert.equal(set.status, 200, set.text);
            assert.deepEqual(set.json().caps, { usd: 0.5, minutes: 30, balance_floor_usd: 0.05, runs: 1 });
            assert.equal((await api(other)).json().caps.runs, undefined, 'one person’s limits are theirs alone');
            const kept = await api(ann, '', { name: 'Ann’s Actor' }, 'PATCH');
            assert.equal(kept.json().caps.runs, 1, 'another change keeps the count');

            const goal = (await api(ann, '/goals', { text: 'Brief me on the news', lane: 'brief_me', every_minutes: 5 })).json();
            assert.equal((await api(ann, '/resume', {})).status, 200);
            const [id] = await t.ctx.day.tick();
            assert.ok(id, 'the first assignment of the day starts');
            assert.equal((await t.ctx.day.run(id)).goal_id, goal.id);
            await tasks.updateTask(t.ctx.s, id, { state: 'succeeded', cost_usd: 0.01 });
            await t.ctx.day.recordSpend(id, 0.01);
            await t.ctx.day.taskState(await tasks.getTask(t.ctx.s, id));

            clock += 10 * 60000;
            assert.deepEqual(await t.ctx.day.tick(), [], 'the goal is due again, but the day’s one assignment is used');
            const now = (await api(ann)).json();
            assert.equal(now.now.runs_today, 1);
            const page = await t.get('/you?fragment=1', { as: ann });
            assert.equal(page.status, 200, page.text);
            assert.match(page.text, /<form id="ay-limits"/);
            assert.match(page.text, /name="runs"[^>]*value="1"/);
            assert.match(page.text, /name="usd"[^>]*value="0\.5"/);
            assert.match(page.text, /1 of 1 assignments/);

            clock += 86400000;
            const [nextDay] = await t.ctx.day.tick();
            assert.ok(nextDay, 'a new UTC day starts a new count');
            await tasks.updateTask(t.ctx.s, nextDay, { state: 'succeeded', cost_usd: 0 });
            await t.ctx.day.taskState(await tasks.getTask(t.ctx.s, nextDay));
            clock += 10 * 60000;
            assert.deepEqual(await t.ctx.day.tick(), []);

            const paused = await api(ann, '/pause', {});
            assert.equal(paused.status, 200);
            const cleared = await api(ann, '', { caps: { runs: null } }, 'PATCH');
            assert.equal(cleared.status, 200, cleared.text);
            assert.equal(cleared.json().caps.runs, undefined, 'null removes the count limit');
            assert.match((await t.get('/you?fragment=1', { as: ann })).text, /name="runs"[^>]*placeholder="No limit" value=""/);
            await api(ann, '/resume', {});
            clock += 10 * 60000;
            assert.equal((await t.ctx.day.tick()).length, 1, 'with no count, money and minutes still allow more work');
        });

        // Review of dfbd8deb, point 1: two tabs each change a different limit; whichever saves last keeps the other's.
        await check('disjoint-edits', async () => {
            assert.match(YOU_JS, /'ay-limits'\) \{ const caps = limits\.changedCaps\(/, 'the form sends what changedCaps returns');
            const bea = t.network.addUser('bea');
            for (const order of [['a', 'b'], ['b', 'a']]) {
                assert.equal((await api(bea, '', { caps: { usd: 0.5, minutes: 30, runs: 3 } }, 'PATCH')).status, 200);
                const html = (await t.get('/you?fragment=1', { as: bea })).text;
                const tabs = { a: fieldsOf(html), b: fieldsOf(html) };
                assert.equal(limitsForm.changedCaps(tabs.a), null, 'an untouched form sends nothing');
                tabs.a.find((f) => f.name === 'usd').value = '0.75';
                tabs.b.find((f) => f.name === 'runs').value = '5';
                for (const tab of order) {
                    const caps = limitsForm.changedCaps(tabs[tab]);
                    assert.deepEqual(caps, tab === 'a' ? { usd: 0.75 } : { runs: 5 });
                    assert.equal((await api(bea, '', { caps }, 'PATCH')).status, 200);
                }
                assert.deepEqual((await api(bea)).json().caps, { usd: 0.75, minutes: 30, balance_floor_usd: 0.05, runs: 5 }, order.join(' then ') + ': both edits kept');
            }
            const clear = fieldsOf((await t.get('/you?fragment=1', { as: bea })).text);
            clear.find((f) => f.name === 'runs').value = '';
            assert.deepEqual(limitsForm.changedCaps(clear), { runs: null }, 'emptying the count removes it, and only it');
        });

        // Point 2: a limit saved with finer precision than cents or whole minutes is shown and kept exactly.
        await check('precision', async () => {
            const cid = t.network.addUser('cid');
            const saved = await api(cid, '', { caps: { usd: 0.016, minutes: 1.5 } }, 'PATCH');
            assert.equal(saved.status, 200, saved.text);
            assert.deepEqual([saved.json().caps.usd, saved.json().caps.minutes], [0.016, 1.5]);
            const html = (await t.get('/you?fragment=1', { as: cid })).text;
            const fields = fieldsOf(html);
            const usd = fields.find((f) => f.name === 'usd'), minutes = fields.find((f) => f.name === 'minutes');
            assert.equal(usd.value, '0.016');
            assert.equal(minutes.value, '1.5');
            for (const f of [usd, minutes]) assert.match(f.attrs, /step="any"/, f.name + ': the browser accepts the saved value as it is');
            assert.match(statusOf(html), /of \$0\.016 /);
            assert.match(html, /<small>of \$0\.016<\/small>/, 'the status bar shows the cap as saved');
            fields.find((f) => f.name === 'runs').value = '2';
            const caps = limitsForm.changedCaps(fields);
            assert.deepEqual(caps, { runs: 2 }, 'saving another limit does not resend a rounded one');
            assert.equal((await api(cid, '', { caps }, 'PATCH')).status, 200);
            assert.deepEqual((await api(cid)).json().caps, { usd: 0.016, minutes: 1.5, balance_floor_usd: 0.05, runs: 2 });
        });

        // Point 3: an open page shows today's use after a run and after UTC midnight, and keeps a limit being typed.
        // Review of ae426ddb: the minutes used today were missing; they are shown, live while a run works.
        await check('warm-usage', async () => {
            assert.match(YOU_JS, /'ay-limits-status'/, 'the refresh replaces the limits status');
            assert.match(YOU_JS, /limits\.syncLimits\(form\.querySelectorAll\('input\[name\]'\), fresh\.querySelectorAll\('input\[name\]'\)\)/);
            const dee = t.network.addUser('dee');
            const owner = 'user:' + dee.subject;
            const page = async () => (await t.get('/you?fragment=1', { as: dee })).text;
            const run = async (state, cost) => {
                const id = (await t.ctx.day.get(owner)).active_task;
                await tasks.updateTask(t.ctx.s, id, { state, ...(cost != null ? { cost_usd: cost } : {}) });
                if (cost) await t.ctx.day.recordSpend(id, cost);
                await t.ctx.day.taskState(await tasks.getTask(t.ctx.s, id));
                return id;
            };
            assert.equal((await api(dee, '', { caps: { usd: 0.5, minutes: 30, runs: 2 } }, 'PATCH')).status, 200);
            await api(dee, '/goals', { text: 'Watch a lamp price', lane: 'watch_deals', every_minutes: 5 });
            const first = await page();
            const open = fieldsOf(first);
            assert.match(statusOf(first), /\$0\.00 of \$0\.50 · 0 of 30 minutes · 0 of 2 assignments/);
            open.find((f) => f.name === 'runs').value = '4';
            assert.equal((await api(dee, '/resume', {})).status, 200);
            await t.ctx.day.tick();
            assert.ok((await t.ctx.day.get(owner)).active_task, 'a run starts');
            await run('running');
            clock += 3 * 60000;
            const working = await page();
            assert.match(statusOf(working), /\$0\.00 of \$0\.50 · 3 of 30 minutes · 1 of 2 assignments/, 'the minutes of a run at work are current');
            assert.equal((await api(dee)).json().now.minutes_today, 3);
            limitsForm.syncLimits(open, fieldsOf(working));
            assert.equal(open.find((f) => f.name === 'runs').value, '4', 'the draft stays while it works');
            await run('succeeded', 0.01);
            assert.equal((await api(dee, '', { caps: { minutes: 45 } }, 'PATCH')).status, 200, 'another tab changes the minutes');
            const after = await page();
            assert.match(statusOf(after), /\$0\.01 of \$0\.50 · 3 of 45 minutes · 1 of 2 assignments/, 'the refreshed part shows the run');
            limitsForm.syncLimits(open, fieldsOf(after));
            assert.equal(open.find((f) => f.name === 'runs').value, '4', 'the draft stays');
            assert.equal(open.find((f) => f.name === 'minutes').value, '45', 'an untouched field takes the saved value');
            assert.deepEqual(limitsForm.changedCaps(open), { runs: 4 }, 'and saving sends only the draft');
            // A run that works across UTC midnight: the new day counts only its minutes since midnight.
            const midnight = Date.parse(new Date(clock).toISOString().slice(0, 10)) + 86400000;
            clock = midnight - 2 * 60000;
            assert.equal((await t.ctx.day.tick()).length, 1, 'a second run starts before midnight');
            await run('running');
            clock = midnight + 60000;
            const tomorrow = await page();
            assert.match(statusOf(tomorrow), /\$0\.00 of \$0\.50 · 1 of 45 minutes · 0 of 2 assignments/, 'a new UTC day starts at zero, plus the minute worked since');
            limitsForm.syncLimits(open, fieldsOf(tomorrow));
            assert.equal(open.find((f) => f.name === 'runs').value, '4', 'the draft survives the rollover too');
            await run('succeeded', 0);
            assert.match(statusOf(await page()), /· 1 of 45 minutes · 0 of 2 assignments/, 'the booked minutes agree with the live ones');
            await api(dee, '/pause', {});
        });

        // Point 4: "Do it now" at a zero or used-up limit says so and queues nothing; otherwise it starts, or says it is queued.
        await check('cap-do-now', async () => {
            const eve = t.network.addUser('eve');
            const owner = 'user:' + eve.subject;
            const goal = (await api(eve, '/goals', { text: 'Brief me on design tools', lane: 'brief_me', every_minutes: 1440 })).json();
            assert.equal((await api(eve, '/resume', {})).status, 200);
            const blocked = async (caps, pattern, label) => {
                assert.equal((await api(eve, '', { caps }, 'PATCH')).status, 200);
                const r = await api(eve, '/do-now', { goal: goal.id });
                assert.equal(r.status, 409, label + ': ' + r.text);
                assert.equal(r.json().code, 'actor.day.limit_reached');
                assert.match(r.json().detail, pattern, label);
                assert.equal((await t.ctx.day.get(owner)).active_task, null, label + ': nothing started');
                const row = await t.ctx.s.db.maybe('SELECT do_now FROM actor_day_goals WHERE id=$1', [goal.id]);
                assert.equal(row.do_now, false, label + ': nothing queued for later');
            };
            await blocked({ usd: 0.5, minutes: 30, runs: 0 }, /0 assignments a day/, 'zero assignments');
            await blocked({ usd: 0, runs: null }, /\$0 a day/, 'zero money');
            await blocked({ usd: 0.5, minutes: 0 }, /0 minutes a day/, 'zero minutes');
            assert.equal((await api(eve, '', { caps: { usd: 0.5, minutes: 30, runs: 1 } }, 'PATCH')).status, 200);
            const first = await api(eve, '/do-now', { goal: goal.id });
            assert.equal(first.status, 200, first.text);
            assert.deepEqual(first.json().do_now, { goal: goal.id, started: true, notice: 'Started: it is working on this goal now.' });
            const id = first.json().active_task;
            // Pressed again while it works on this very goal, it says so; the run it is on is not "1 of 1 used".
            const again = await api(eve, '/do-now', { goal: goal.id });
            assert.equal(again.status, 200, again.text);
            assert.deepEqual([again.json().active_task, again.json().do_now.started], [id, true], 'the same run, nothing more');
            await tasks.updateTask(t.ctx.s, id, { state: 'succeeded', cost_usd: 0 });
            await t.ctx.day.taskState(await tasks.getTask(t.ctx.s, id));
            await blocked({ runs: 1 }, /assignments are used \(1 of 1\)/, 'reached count');
            await t.ctx.s.db.query('INSERT INTO actor_day_usage (actor_id,goal_id,owner,day,usd,active_ms) VALUES ($1,$2,$3,$4,$5,0) ON CONFLICT (goal_id,day) DO UPDATE SET usd=EXCLUDED.usd',
                [(await t.ctx.day.get(owner)).id, goal.id, owner, new Date(clock).toISOString().slice(0, 10), 0.2]);
            await blocked({ usd: 0.2, runs: null }, /money limit is reached \(\$0\.20\)/, 'reached money');
            // Room left, but it is busy with another goal's run: it says the goal is queued, not that it started.
            assert.equal((await api(eve, '', { caps: { usd: 1, runs: null } }, 'PATCH')).status, 200);
            const other = (await api(eve, '/goals', { text: 'Watch a desk price', lane: 'watch_deals', every_minutes: 1440 })).json();
            const busy = await api(eve, '/do-now', { goal: other.id });
            assert.equal(busy.json().do_now.started, true, busy.text);
            const queued = await api(eve, '/do-now', { goal: goal.id });
            assert.equal(queued.status, 200, queued.text);
            assert.equal(queued.json().do_now.started, false);
            assert.match(queued.json().do_now.notice, /^Queued: it starts this goal when the assignment it is on now finishes, if today’s limits still leave room\.$/);
            // Review of ae426ddb: and it is: an older overdue goal does not go ahead of the one asked for now.
            const overdue = (await api(eve, '/goals', { text: 'Brief me on chairs', lane: 'brief_me', every_minutes: 1440, next_due_at: new Date(clock - 3600000).toISOString() })).json();
            assert.ok(overdue.id);
            await tasks.updateTask(t.ctx.s, busy.json().active_task, { state: 'succeeded', cost_usd: 0 });
            await t.ctx.day.taskState(await tasks.getTask(t.ctx.s, busy.json().active_task));
            clock += 2 * 60000;
            const [next] = await t.ctx.day.tick();
            assert.equal((await t.ctx.day.run(next)).goal_id, goal.id, 'the queued goal is the next assignment');
            await tasks.updateTask(t.ctx.s, next, { state: 'succeeded', cost_usd: 0 });
            await t.ctx.day.taskState(await tasks.getTask(t.ctx.s, next));

            // Review of ae426ddb: idle, and nothing could start for a reason that is not a limit (here saved runs are off):
            // it no longer claims a start "within about a minute"; it says why, and leaves nothing queued.
            const due = (await t.ctx.s.db.maybe('SELECT next_due_at FROM actor_day_goals WHERE id=$1', [overdue.id])).next_due_at;
            t.ctx.checkpoints.enabled = false;
            let stuck;
            try { stuck = await api(eve, '/do-now', { goal: overdue.id }); } finally { t.ctx.checkpoints.enabled = true; }
            assert.equal(stuck.status, 409, stuck.text);
            assert.equal(stuck.json().code, 'actor.day.not_started');
            assert.match(stuck.json().detail, /^It could not start this goal now: Your Actor cannot save its place yet\. .* Nothing is queued/);
            assert.doesNotMatch(stuck.text, /within about a minute/);
            const left = await t.ctx.s.db.maybe('SELECT do_now,next_due_at FROM actor_day_goals WHERE id=$1', [overdue.id]);
            assert.deepEqual([left.do_now, String(left.next_due_at)], [false, String(due)], 'nothing is queued and the goal keeps its time');
            assert.equal((await t.ctx.day.get(owner)).active_task, null);
            await api(eve, '/pause', {});

            // The page: a refusal is red; a later start replaces it with what happened, not red.
            const fay = t.network.addUser('fay');
            await api(fay, '/goals', { text: 'Brief me on lamps', lane: 'brief_me', every_minutes: 1440 });
            assert.equal((await api(fay, '/resume', {})).status, 200);
            const page = clientPage(fay);
            assert.equal((await api(fay, '', { caps: { runs: 0 } }, 'PATCH')).status, 200);
            await page.click('do-now');
            const [zero, ...more] = page.errors();
            assert.equal(more.length, 0, 'one error at a time');
            assert.match(zero.text, /0 assignments a day/);
            assert.deepEqual([zero.by, zero.alert], ['do-now', true], 'the refusal stands by Do it now, as an error');
            assert.deepEqual([page.notice.textContent, page.notice.red], ['', false], 'the top notice does not carry the refusal');
            assert.equal((await api(fay, '', { caps: { runs: 1 } }, 'PATCH')).status, 200);
            await page.click('do-now');
            assert.equal(page.notice.textContent, 'Started: it is working on this goal now.');
            assert.equal(page.notice.red, false);
            assert.deepEqual(page.errors(), [], 'the earlier refusal no longer shows');
            const ran = (await t.ctx.day.get('user:' + fay.subject)).active_task;
            await tasks.updateTask(t.ctx.s, ran, { state: 'succeeded', cost_usd: 0 });
            await t.ctx.day.taskState(await tasks.getTask(t.ctx.s, ran));
            await page.click('do-now');
            assert.deepEqual(page.errors().map((m) => m.by), ['do-now']);
            assert.match(page.errors()[0].text, /assignments are used \(1 of 1\)/);
            assert.equal(page.notice.textContent, '', 'the top line no longer says it started, over a refusal');
            await page.click('pause');
            assert.deepEqual([page.notice.textContent, page.notice.red, page.errors()], ['', false, []], 'any later action clears a stale refusal');
        });
        // Recheck of c9d1eef2: while it works, "Do it now" weighed the running assignment's whole reservation (what it may
        // still spend and work) as used, so a run that had used $0 of a $0.05 day was refused with "Today's money limit is
        // reached" and nothing was queued. A limit is used up by what was used; the running one only makes it wait.
        await check('busy-reservation', async () => {
            const gus = t.network.addUser('gus');
            const owner = 'user:' + gus.subject;
            const day = new Date(clock).toISOString().slice(0, 10);
            const finish = async (id, cost) => {
                await tasks.updateTask(t.ctx.s, id, { state: 'succeeded', cost_usd: cost });
                if (cost) await t.ctx.day.recordSpend(id, cost);
                await t.ctx.day.taskState(await tasks.getTask(t.ctx.s, id));
            };
            const a = (await api(gus, '/goals', { text: 'Brief me on bikes', lane: 'brief_me', every_minutes: 1440 })).json();
            const b = (await api(gus, '/goals', { text: 'Watch a bike price', lane: 'watch_deals', every_minutes: 1440 })).json();
            assert.equal((await api(gus, '/resume', {})).status, 200);
            const queuedWhileBusy = async (caps, label) => {
                assert.equal((await api(gus, '', { caps }, 'PATCH')).status, 200, label);
                const first = await api(gus, '/do-now', { goal: a.id });
                assert.equal(first.status, 200, label + ': ' + first.text);
                assert.equal(first.json().do_now.started, true, label);
                const id = first.json().active_task;
                const second = await api(gus, '/do-now', { goal: b.id });
                assert.equal(second.status, 200, label + ': a reservation is not a used-up limit: ' + second.text);
                assert.deepEqual([second.json().do_now.started, second.json().active_task], [false, id], label + ': queued behind the run');
                const same = await api(gus, '/do-now', { goal: a.id });
                assert.equal(same.status, 200, label + ': nor is the running goal’s own reservation its used-up budget: ' + same.text);
                await finish(id, 0.01);
                clock += 2 * 60000;
                const [next] = await t.ctx.day.tick();
                assert.ok(next, label + ': what was queued starts once the run returns what it did not use');
                await finish(next, 0);
                await t.ctx.s.db.query('UPDATE actor_day_goals SET do_now=false WHERE owner=$1', [owner]);
                await t.ctx.s.db.query('DELETE FROM actor_day_usage WHERE owner=$1', [owner]);
                await t.ctx.s.db.query('DELETE FROM actor_day_runs WHERE owner=$1', [owner]);
            };
            // Money: a run reserves up to $0.05 (the per-task allowance), here the whole day.
            await queuedWhileBusy({ usd: 0.05, minutes: 60, runs: null }, 'money');
            // Minutes: a brief reserves its 10 minutes, here the whole day.
            await queuedWhileBusy({ usd: 1, minutes: 10 }, 'minutes');
            // The account's spending: what it has left is what the run reserved.
            const free = t.ctx.config.allowance.perDayUsd - 0.05 - 0.05;
            await t.ctx.s.db.query(`INSERT INTO spend_daily (requester,day,usd,tasks) VALUES ($1,$2,$3,0)
                ON CONFLICT (requester,day) DO UPDATE SET usd=EXCLUDED.usd`, [owner, day, free]);
            await queuedWhileBusy({ usd: 1, minutes: 60 }, 'balance');
            // What it really used still stops it: minutes worked while it runs, and money it spent.
            assert.equal((await api(gus, '', { caps: { usd: 1, minutes: 10 } }, 'PATCH')).status, 200);
            await t.ctx.s.db.query('UPDATE spend_daily SET usd=0 WHERE requester=$1 AND day=$2', [owner, day]);
            const working = (await api(gus, '/do-now', { goal: a.id })).json().active_task;
            await tasks.updateTask(t.ctx.s, working, { state: 'running' });
            await t.ctx.day.taskState(await tasks.getTask(t.ctx.s, working));
            clock += 10 * 60000;
            const late = await api(gus, '/do-now', { goal: b.id });
            assert.equal(late.status, 409, late.text);
            assert.match(late.json().detail, /time limit is reached \(10 minutes\)/);
            assert.equal((await t.ctx.s.db.maybe('SELECT do_now FROM actor_day_goals WHERE id=$1', [b.id])).do_now, false, 'nothing queued');
            await finish(working, 0);
            await api(gus, '/pause', {});
        });

        // Review of 8eccc315, point 1: a stretch of work begun before UTC midnight counts only its part since midnight,
        // for "Do it now" as on the page. Five-minute day: four minutes worked before midnight, 55 seconds after.
        await check('midnight-do-now', async () => {
            const ida = t.network.addUser('ida');
            const owner = 'user:' + ida.subject;
            const midnight = Date.parse(new Date(clock).toISOString().slice(0, 10)) + 86400000;
            clock = midnight - 4 * 60000;
            assert.equal((await api(ida, '', { caps: { usd: 1, minutes: 5, runs: null } }, 'PATCH')).status, 200);
            const a = (await api(ida, '/goals', { text: 'Brief me on trains', lane: 'brief_me', every_minutes: 1440 })).json();
            const b = (await api(ida, '/goals', { text: 'Watch a train fare', lane: 'watch_deals', every_minutes: 1440 })).json();
            assert.equal((await api(ida, '/resume', {})).status, 200);
            const first = await api(ida, '/do-now', { goal: a.id });
            assert.equal(first.json().do_now.started, true, first.text);
            const id = first.json().active_task;
            assert.equal((await t.ctx.day.run(id)).reserved_ms, 5 * 60000, 'it reserved the whole five minutes');
            await tasks.updateTask(t.ctx.s, id, { state: 'running' });
            await t.ctx.day.taskState(await tasks.getTask(t.ctx.s, id));
            clock = midnight + 55000;
            assert.match(statusOf((await t.get('/you?fragment=1', { as: ida })).text), /· 0\.9 of 5 minutes ·/, 'the page: 55 seconds of today used');
            const queued = await api(ida, '/do-now', { goal: b.id });
            assert.equal(queued.status, 200, 'over four minutes are left today: ' + queued.text);
            assert.deepEqual([queued.json().do_now.started, queued.json().active_task], [false, id]);
            await tasks.updateTask(t.ctx.s, id, { state: 'succeeded', cost_usd: 0 });
            await t.ctx.day.taskState(await tasks.getTask(t.ctx.s, id));
            clock += 2 * 60000;
            const [next] = await t.ctx.day.tick();
            assert.ok(next, 'and what it promised happens');
            assert.equal((await t.ctx.day.run(next)).goal_id, b.id);
            await tasks.updateTask(t.ctx.s, next, { state: 'succeeded', cost_usd: 0 });
            await t.ctx.day.taskState(await tasks.getTask(t.ctx.s, next));
            await api(ida, '/pause', {});
        });

        // Point 2: a refusal by "Do it now" stays while nothing changed, and goes once the goal started elsewhere (another
        // tab raised the limit, the scheduler started it): the Now card says Working, with no red refusal or button.
        await check('stale-refusal', async () => {
            const jo = t.network.addUser('jo');
            await api(jo, '/goals', { text: 'Brief me on ferries', lane: 'brief_me', every_minutes: 1440 });
            assert.equal((await api(jo, '', { caps: { usd: 1, minutes: 30, runs: 0 } }, 'PATCH')).status, 200);
            assert.equal((await api(jo, '/resume', {})).status, 200);
            const page = await livePage(jo);
            const now = () => page.document.getElementById('ay-now');
            await page.click('#ay-now [data-action="do-now"]');
            assert.match(now().querySelector('.ay-msg').textContent, /0 assignments a day/);
            await page.poll();
            assert.match(now().querySelector('.ay-msg')?.textContent || '', /0 assignments a day/, 'nothing changed: the refusal stays to be read');
            assert.equal((await api(jo, '', { caps: { runs: 1 } }, 'PATCH')).status, 200, 'another tab raises the limit');
            const [started] = await t.ctx.day.tick();
            assert.ok(started, 'the scheduler starts the goal');
            await page.poll();
            assert.equal(page.document.querySelector('#ay-header .ay-state').getAttribute('data-state'), 'Working');
            assert.equal(now().querySelector('.ay-msg'), null, 'the stale refusal is gone');
            assert.equal(now().querySelector('[data-action="do-now"]'), null, 'and so is Do it now, as for any run at work');
            await tasks.updateTask(t.ctx.s, started, { state: 'succeeded', cost_usd: 0 });
            await t.ctx.day.taskState(await tasks.getTask(t.ctx.s, started));
            await api(jo, '/pause', {});
        });

        // Point 3: B then C queued while A runs: B is told it comes next, C that it comes after B, and so it happens.
        // The page's Next line and a bare "Do it now" name the same goal pick takes, ahead of an older overdue one.
        await check('queue-order', async () => {
            const kim = t.network.addUser('kim');
            const owner = 'user:' + kim.subject;
            assert.equal((await api(kim, '', { caps: { usd: 1, minutes: 60, runs: null } }, 'PATCH')).status, 200);
            const goal = async (text) => (await api(kim, '/goals', { text, lane: 'brief_me', every_minutes: 1440 })).json();
            const a = await goal('Brief me on boats'), b = await goal('Brief me on sails'), c = await goal('Brief me on knots');
            assert.equal((await api(kim, '/resume', {})).status, 200);
            const first = await api(kim, '/do-now', { goal: a.id });
            assert.equal(first.json().do_now.started, true, first.text);
            const finish = async () => {
                const id = (await t.ctx.day.get(owner)).active_task;
                await tasks.updateTask(t.ctx.s, id, { state: 'succeeded', cost_usd: 0 });
                await t.ctx.day.taskState(await tasks.getTask(t.ctx.s, id));
                clock += 2 * 60000;
                const [next] = await t.ctx.day.tick();
                return next && (await t.ctx.day.run(next)).goal_id;
            };
            const qb = (await api(kim, '/do-now', { goal: b.id })).json().do_now;
            clock += 1000;
            const qc = (await api(kim, '/do-now', { goal: c.id })).json().do_now;
            assert.deepEqual([qb.started, qb.ahead], [false, []]);
            assert.match(qb.notice, /^Queued: it starts this goal when the assignment it is on now finishes/);
            assert.deepEqual([qc.started, qc.ahead], [false, [b.id]]);
            assert.equal(qc.notice, 'Queued: after the assignment it is on now, it takes “Brief me on sails”, which you asked for first, then this goal, if today’s limits still leave room.');
            const overdue = (await api(kim, '/goals', { text: 'Brief me on oars', lane: 'brief_me', every_minutes: 1440, next_due_at: new Date(clock - 3600000).toISOString() })).json();
            assert.equal((await api(kim)).json().now.next.goal, b.id, 'the Next line names the goal it takes next');
            assert.equal(await finish(), b.id, 'B is next');
            assert.equal(await finish(), c.id, 'then C');
            // Idle with an older overdue goal and a queued one: a bare "Do it now" (the page's button) takes the queued one.
            await api(kim, '/pause', {});
            await t.ctx.s.db.query('UPDATE actor_day_goals SET do_now=true,next_due_at=$2 WHERE id=$1', [a.id, new Date(clock).toISOString()]);
            await api(kim, '/resume', {});
            assert.equal((await api(kim)).json().now.next.goal, a.id);
            const bare = await api(kim, '/do-now', {});
            assert.deepEqual([bare.json().do_now.started, bare.json().do_now.goal], [true, a.id], bare.text);
            assert.notEqual(bare.json().do_now.goal, overdue.id);
            await finish();
            await api(kim, '/pause', {});
        });
        // Point 3, two at once: B and C asked in the same moment (two tabs): one reply says it is next, the other that it
        // waits for that one, and the one told it is next is the one it takes (the same moment is not ordered by id).
        await check('queue-race', async () => {
            for (let i = 0; i < 4; i++) {
                const u = t.network.addUser('race' + i), owner = 'user:' + u.subject;
                assert.equal((await api(u, '', { caps: { usd: 1, minutes: 60, runs: null } }, 'PATCH')).status, 200);
                const goal = async (text) => (await api(u, '/goals', { text, lane: 'brief_me', every_minutes: 1440 })).json();
                const a = await goal('Brief me on maps'), b = await goal('Brief me on roads'), c = await goal('Brief me on bridges');
                assert.equal((await api(u, '/resume', {})).status, 200);
                assert.equal((await api(u, '/do-now', { goal: a.id })).json().do_now.started, true);
                const replies = (await Promise.all([api(u, '/do-now', { goal: b.id }), api(u, '/do-now', { goal: c.id })])).map((r) => r.json().do_now);
                const first = replies.filter((q) => q.ahead.length === 0), second = replies.filter((q) => q.ahead.length === 1);
                assert.equal(first.length, 1, 'exactly one is told it is next: ' + JSON.stringify(replies));
                assert.deepEqual(second.map((q) => q.ahead), [[first[0].goal]], 'the other waits for that one');
                const id = (await t.ctx.day.get(owner)).active_task;
                await tasks.updateTask(t.ctx.s, id, { state: 'succeeded', cost_usd: 0 });
                await t.ctx.day.taskState(await tasks.getTask(t.ctx.s, id));
                clock += 2 * 60000;
                const [next] = await t.ctx.day.tick();
                assert.equal((await t.ctx.day.run(next)).goal_id, first[0].goal, 'and it is the one it takes');
                await api(u, '/pause', {});
            }
        });
        // Review of ea3050f0, point 3: B then C queued while A runs; A finishes before the next tick. /you names B as
        // Next, and the page's bare "Do it now" starts B, keeping its place ahead of C (it was moved behind C before).
        await check('do-now-keeps-place', async () => {
            const lea = t.network.addUser('lea');
            const owner = 'user:' + lea.subject;
            assert.equal((await api(lea, '', { caps: { usd: 1, minutes: 60, runs: null } }, 'PATCH')).status, 200);
            const goal = async (text) => (await api(lea, '/goals', { text, lane: 'brief_me', every_minutes: 1440 })).json();
            const a = await goal('Brief me on kites'), b = await goal('Brief me on wind'), c = await goal('Brief me on string');
            assert.equal((await api(lea, '/resume', {})).status, 200);
            assert.equal((await api(lea, '/do-now', { goal: a.id })).json().do_now.started, true);
            assert.deepEqual((await api(lea, '/do-now', { goal: b.id })).json().do_now.ahead, []);
            clock += 1000;
            assert.deepEqual((await api(lea, '/do-now', { goal: c.id })).json().do_now.ahead, [b.id]);
            const id = (await t.ctx.day.get(owner)).active_task;
            await tasks.updateTask(t.ctx.s, id, { state: 'succeeded', cost_usd: 0 });
            await t.ctx.day.taskState(await tasks.getTask(t.ctx.s, id));
            assert.equal((await api(lea)).json().now.next.goal, b.id, '/you shows B as Next');
            const bare = await api(lea, '/do-now', {});
            assert.deepEqual([bare.status, bare.json().do_now.goal, bare.json().do_now.started], [200, b.id, true], bare.text);
            assert.equal((await t.ctx.day.run(bare.json().active_task)).goal_id, b.id, 'B starts, not C');
            assert.equal((await api(lea)).json().now.next.goal, c.id, 'and C is still queued next');
            await tasks.updateTask(t.ctx.s, bare.json().active_task, { state: 'succeeded', cost_usd: 0 });
            await t.ctx.day.taskState(await tasks.getTask(t.ctx.s, bare.json().active_task));
            await api(lea, '/pause', {});
        });
        // Point 4: B queued while A runs, then switched off and moved to tomorrow. B leaves the queue, so C asked for now
        // is told it comes next and starts when A finishes, not tomorrow after B's due time.
        await check('do-now-disabled-ahead', async () => {
            const max = t.network.addUser('max');
            const owner = 'user:' + max.subject;
            assert.equal((await api(max, '', { caps: { usd: 1, minutes: 60, runs: null } }, 'PATCH')).status, 200);
            const goal = async (text) => (await api(max, '/goals', { text, lane: 'brief_me', every_minutes: 1440 })).json();
            const a = await goal('Brief me on bees'), b = await goal('Brief me on honey'), c = await goal('Brief me on hives');
            assert.equal((await api(max, '/resume', {})).status, 200);
            assert.equal((await api(max, '/do-now', { goal: a.id })).json().do_now.started, true);
            assert.deepEqual((await api(max, '/do-now', { goal: b.id })).json().do_now.ahead, []);
            const tomorrow = new Date(clock + 86400000).toISOString();
            const off = await api(max, '/goals/' + b.id, { enabled: false, next_due_at: tomorrow }, 'PATCH');
            assert.equal(off.status, 200, off.text);
            assert.equal(off.json().do_now, false, 'a goal switched off leaves the Do it now queue');
            // Switched back on with no new due time: it stays out of the queue too, its schedule says when it runs.
            assert.equal((await api(max, '/goals/' + b.id, { enabled: true }, 'PATCH')).json().do_now, false);
            assert.equal((await api(max, '/goals/' + b.id, { enabled: false }, 'PATCH')).status, 200);
            clock += 1000;
            const qc = (await api(max, '/do-now', { goal: c.id })).json().do_now;
            assert.deepEqual([qc.started, qc.ahead], [false, []]);
            assert.match(qc.notice, /^Queued: it starts this goal when the assignment it is on now finishes/);
            const queued = (await t.ctx.day.goals(owner)).find((g) => g.id === c.id);
            assert.ok(Date.parse(queued.next_due_at) <= clock, 'C is due now, not after B’s tomorrow: ' + new Date(queued.next_due_at).toISOString());
            const id = (await t.ctx.day.get(owner)).active_task;
            await tasks.updateTask(t.ctx.s, id, { state: 'succeeded', cost_usd: 0 });
            await t.ctx.day.taskState(await tasks.getTask(t.ctx.s, id));
            clock += 2 * 60000;
            const [next] = await t.ctx.day.tick();
            assert.ok(next, 'the scheduler starts C today, limits permitting');
            assert.equal((await t.ctx.day.run(next)).goal_id, c.id);
            await tasks.updateTask(t.ctx.s, next, { state: 'succeeded', cost_usd: 0 });
            await t.ctx.day.taskState(await tasks.getTask(t.ctx.s, next));
            await api(max, '/pause', {});
        });
        // "Do it now" sent again while that goal works (a retry after a lost answer, a second tab), or a run of it started
        // by the scheduler between a press's checks and its write: it says it is working on it, and the goal is not queued
        // to run a second time behind itself.
        await check('do-now-twice', async () => {
            const end = async (owner) => {
                const id = (await t.ctx.day.get(owner)).active_task;
                await tasks.updateTask(t.ctx.s, id, { state: 'succeeded', cost_usd: 0 });
                await t.ctx.day.taskState(await tasks.getTask(t.ctx.s, id));
            };
            const queuedFlag = async (id) => (await t.ctx.s.db.maybe('SELECT do_now FROM actor_day_goals WHERE id=$1', [id])).do_now;
            const runsOf = async (id) => (await t.ctx.s.db.maybe('SELECT count(*)::int AS n FROM actor_day_runs WHERE goal_id=$1', [id])).n;
            const STARTED = (goal) => ({ goal, started: true, notice: 'Started: it is working on this goal now.' });

            // A retry, and a bare press whose Next is the goal it is on: the same answer, the same run.
            const gil = t.network.addUser('gil');
            const gilOwner = 'user:' + gil.subject;
            assert.equal((await api(gil, '', { caps: { usd: 1, minutes: 60, runs: null } }, 'PATCH')).status, 200);
            const bikes = (await api(gil, '/goals', { text: 'Brief me on bikes', lane: 'brief_me', every_minutes: 1440 })).json();
            assert.equal((await api(gil, '/resume', {})).status, 200);
            const first = await api(gil, '/do-now', { goal: bikes.id });
            assert.deepEqual(first.json().do_now, STARTED(bikes.id), first.text);
            for (const body of [{ goal: bikes.id }, {}]) {
                const retry = await api(gil, '/do-now', body);
                assert.equal(retry.status, 200, JSON.stringify(body) + ': ' + retry.text);
                assert.deepEqual(retry.json().do_now, STARTED(bikes.id));
                assert.equal(retry.json().active_task, first.json().active_task);
            }
            assert.equal(await queuedFlag(bikes.id), false, 'the retry queues nothing');
            await end(gilOwner);
            clock += 2 * 60000;
            assert.deepEqual(await t.ctx.day.tick(), [], 'and no second assignment follows');
            assert.equal(await runsOf(bikes.id), 1);
            await api(gil, '/pause', {});

            // The scheduler starts the goal while a press is between its checks and its write (held at the goal's usage).
            const hal = t.network.addUser('hal');
            const halOwner = 'user:' + hal.subject;
            assert.equal((await api(hal, '', { caps: { usd: 1, minutes: 60, runs: null } }, 'PATCH')).status, 200);
            const lamps = (await api(hal, '/goals', { text: 'Brief me on lamps', lane: 'brief_me', every_minutes: 1440 })).json();
            assert.equal((await api(hal, '/resume', {})).status, 200);
            const db = t.ctx.s.db, many = db.many;
            let held, release;
            const reached = new Promise((ok) => { held = ok; });
            const gate = new Promise((ok) => { release = ok; });
            db.many = async function (sql, params) {
                const rows = await many.apply(this, arguments);
                if (held && /finished_at IS NULL/.test(sql) && params && params[1] === lamps.id) { const signal = held; held = null; signal(); await gate; }
                return rows;
            };
            let press, ticked;
            try {
                press = api(hal, '/do-now', { goal: lamps.id });
                assert.equal(await Promise.race([reached.then(() => 'held'), press.then(() => 'answered')]), 'held', 'the press reaches its hold');
                ticked = await t.ctx.day.tick();
            } finally { release(); db.many = many; }
            const pressed = await press;
            assert.equal(ticked.length, 1, 'the scheduler started the goal');
            assert.equal(pressed.status, 200, pressed.text);
            assert.deepEqual([pressed.json().do_now, pressed.json().active_task], [STARTED(lamps.id), ticked[0]], 'the press reports the run that started');
            assert.equal(await queuedFlag(lamps.id), false, 'the press leaves the goal unqueued');
            await end(halOwner);
            clock += 2 * 60000;
            assert.deepEqual(await t.ctx.day.tick(), [], 'one run of the goal, not a second one behind it');
            assert.equal(await runsOf(lamps.id), 1);
            await api(hal, '/pause', {});
        });
    } finally { t.ctx.engine.submit = submit; await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
