'use strict';
// The `codes` agent (plan T16/T17, agents/codes.js): a signed-in person's coding task goes to OpenVibe.Codes as that
// person (X-OV-Subject, Actor's own service token), with the Actor task id as its idempotency key; Actor follows it
// to the end and answers with the summary, the files, the patch and the task's page. A person who never started a
// task on openvibe.codes/run is told how; past Actor's own time the answer links the live page; a cancelled Actor task
// cancels the Codes task; an expired one says the machine never took it. The catalog lists the agent as available
// once Codes is connected, at no cost to Actor, and its answers are checked like any other.
const assert = require('assert');
const { createCodes, repoIn } = require('../server/agents/codes');
const catalog = require('../server/agents/catalog');
const { checkersFor } = require('../server/agents/check');
const { check, done } = require('./helpers/boot');

const ME = 'usr_01M4W5JBFEG3QG9ER8W1A2K0RX';
const TASK = 'tsk_01M4XENCR31NXDJQYDCCW2J9R9';
const config = {
    networkInternalUrl: 'http://network.test', oauth: { clientId: 'actor', clientSecret: 'actor-secret' }, taskTimeoutMs: 180_000,
    services: { codesUrl: 'http://codes.test', codesPublicUrl: 'https://openvibe.codes' },
};
const tokens = { authHeaders: async () => ({ Authorization: 'Bearer svc-token' }) };

/** A fake OpenVibe.Codes: `states` is what each read answers, in turn (the last one repeats). */
function fakeCodes({ start = 201, startBody = null, states = ['running', 'succeeded'] } = {}) {
    const calls = [];
    let reads = 0;
    const page = `https://openvibe.codes/run/tasks/${TASK}`;
    const task = (s) => {
        const state = typeof s === 'string' ? s : s.state;
        return {
            id: TASK, state, repo: 'https://github.com/octocat/Hello-World', url: page, created_at: '2026-10-14T15:00:00.000Z', updated_at: '2026-10-14T15:00:00.000Z',
            ...(typeof s === 'object' && s.error ? { error: s.error } : {}),
            ...(state === 'succeeded' ? { result: { ok: true, agents: ['deepseek'], summary: 'Appended the line.', files: [{ path: 'README', added: 1, removed: 0 }], patch: 'diff --git a/README b/README\n+Edited.\n', duration_ms: 4200 } } : {}),
        };
    };
    const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const fetchImpl = async (url, init = {}) => {
        const u = new URL(url);
        const headers = init.headers || {};
        let parsed = null;
        try { parsed = init.body ? JSON.parse(init.body) : null; } catch { parsed = init.body || null; }
        calls.push({ method: init.method || 'GET', path: u.pathname, query:u.searchParams.toString(), subject: headers['X-OV-Subject'], auth: headers.Authorization, body: parsed });
        if (u.pathname === '/oauth/token') return reply(200, { access_token: 'tok', token_type: 'Bearer', expires_in: 3600 });
        if (u.pathname === '/api/v1/tasks' && init.method === 'POST') return reply(start, startBody || { task: task('queued'), created: true });
        if (u.pathname === `/api/v1/tasks/${TASK}` && (init.method || 'GET') === 'GET') return reply(200, task(states[Math.min(reads++, states.length - 1)]));
        if (u.pathname === `/run/tasks/${TASK}/session.json`) {
            const all = [
                { seq:1, kind:'step', body:{ t:'step', text:'Reading README' } },
                { seq:2, kind:'tool', body:{ t:'tool', id:'tool-1', name:'Read', input:{ file_path:'README' } } },
                { seq:3, kind:'tool_result', body:{ t:'tool_result', id:'tool-1', ok:true, output:'README contents' } },
                { seq:4, kind:'done', body:{ t:'done', ok:true, text:'Finished the README edit.' } },
            ];
            const after = Number(u.searchParams.get('after') || 0), lines = all.filter(line => line.seq > after);
            const page = lines.slice(0, after === 0 ? 3 : 500);
            return reply(200, { task_id:TASK, source:'session', after, lines:page, next_after:page.at(-1)?.seq || after, has_more:page.at(-1)?.seq !== all.at(-1).seq, complete:true });
        }
        if (u.pathname === `/api/v1/tasks/${TASK}/cancel`) return reply(200, task('cancelled'));
        return reply(404, { code: 'not_found' });
    };
    return { calls, fetchImpl };
}
const run = (codes, extra = {}) => {
    const events = [];
    return codes.adapter({ task: 'In https://github.com/octocat/Hello-World, add a line to the README.', requester: `user:${ME}`, taskId: 'act_task_01', emit: async (e) => events.push(e), ...extra })
        .then((out) => ({ out, events }));
};

(async () => {
    await check('the repository comes from the task text', async () => {
        assert.strictEqual(repoIn('fix https://github.com/a/b.git, please'), 'https://github.com/a/b');
        assert.strictEqual(repoIn('see https://codeberg.org/me/tool).'), 'https://codeberg.org/me/tool');
        assert.strictEqual(repoIn('fix my code'), null);
        assert.strictEqual(repoIn('http://github.com/a/b'), null);
    });

    await check('a coding task starts on Codes as the person, keyed by the Actor task, and answers with the change', async () => {
        const codes = fakeCodes();
        const { out, events } = await run(createCodes({ config, fetchImpl: codes.fetchImpl, tokens, sleep: async () => {}, pollMs: 0 }));
        const start = codes.calls[0];
        assert.deepStrictEqual([start.method, start.path, start.subject, start.auth], ['POST', '/api/v1/tasks', ME, 'Bearer svc-token']);
        assert.strictEqual(start.body.repo, 'https://github.com/octocat/Hello-World');
        assert.strictEqual(start.body.idempotency_key, 'act_task_01');
        assert.ok(out.text.includes('Done on your machine') && out.text.includes('Appended the line.') && out.text.includes('`README` (+1 −0)') && out.text.includes('```diff'), out.text);
        assert.deepStrictEqual(out.sources, [`https://openvibe.codes/run/tasks/${TASK}`]);
        assert.ok(!codes.calls.some(c=>c.path.endsWith('/session.json')), 'the session bridge is off unless the owner enables its flag');
        assert.ok(events.some((e) => e.text && e.text.startsWith('Your machine is working on it')));
    });

    await check('the default-off session bridge reads the Codes session and emits its tool calls and result as Actor steps', async () => {
        const codes = fakeCodes();
        const { out, events } = await run(createCodes({ config:{...config,codesSessionBridge:true}, fetchImpl:codes.fetchImpl, tokens, sleep:async()=>{}, pollMs:0 }));
        assert.ok(codes.calls.some(c=>c.path===`/run/tasks/${TASK}/session.json` && c.subject===ME && c.auth==='Bearer svc-token'));
        assert.ok(codes.calls.some(c=>c.path===`/run/tasks/${TASK}/session.json` && c.query==='after=3'), 'the client follows session pagination');
        assert.ok(events.some(e=>e.tool==='codes.session.tool' && e.step==='tool_call' && e.call_id==='tool-1' && e.args.file_path==='README'));
        assert.ok(events.some(e=>e.tool==='codes.session.tool_result' && e.step==='tool_result' && e.call_id==='tool-1' && e.text.includes('README contents')));
        const start = events.filter(e=>e.tool==='codes.task.start');
        assert.deepStrictEqual(start.map(e=>e.step), ['tool_call','tool_result']);
        assert.ok(start[0].call_id && start[0].call_id===start[1].call_id, 'the start call and its result share a call id');
        assert.ok(events.some(e=>e.step==='plan' && e.text==='Reading README'));
        assert.match(out.text,/Codes session result: Finished the README edit\./);
    });

    await check('signed out, no repository, or no /run task yet: a refusal that says what to do', async () => {
        const codes = createCodes({ config, fetchImpl: fakeCodes().fetchImpl, tokens, sleep: async () => {}, pollMs: 0 });
        await assert.rejects(codes.adapter({ task: 'https://github.com/a/b fix', requester: 'ip:1.2.3.4', emit: async () => {} }), /signed in/);
        await assert.rejects(codes.adapter({ task: 'fix my code', requester: `user:${ME}`, emit: async () => {} }), (e) => e.code === 'actor.task.no_repo');
        // 11-18: with OpenVibe Git connected, work that names no repository gets a private one, and Codes runs in it.
        {
            const f = fakeCodes();
            const made = [];
            const fetchImpl = async (url, init = {}) => {
                const u = new URL(url);
                if (u.hostname === 'git.test') {
                    const body = JSON.parse(init.body);
                    made.push({ path: u.pathname, body });
                    return Response.json({ owner: { subject: ME }, full_name: `adadev/${body.name}`, html_url: `https://git.openvibe.codes/adadev/${body.name}`, clone_url: `https://git.openvibe.codes/adadev/${body.name}.git`, visibility: 'private' }, { status: 201 });
                }
                return f.fetchImpl(url, init);
            };
            const withGit = { ...config, services: { ...config.services, gitUrl: 'http://git.test' } };
            const codes2 = createCodes({ config: withGit, fetchImpl, tokens, sleep: async () => {} });
            const said = [];
            const out = await codes2.adapter({ task: 'Write a small unittest example in Python', requester: `user:${ME}`, taskId: TASK, emit: async (e) => { said.push(e); } });
            assert.ok(out && out.text, 'Codes ran');
            const repoMade = made.find((x) => x.path.endsWith('/repos'));
            assert.ok(repoMade, JSON.stringify(made));
            assert.deepStrictEqual([repoMade.body.visibility, repoMade.body.starter, repoMade.body.owner_username], ['private', 'empty', undefined]);
            assert.match(repoMade.body.name, /^unittest-example-python-[a-z0-9]{6}$/);
            const started = f.calls.find((x) => x.path === '/api/v1/tasks' && x.method === 'POST');
            assert.strictEqual(started.body.repo, `https://git.openvibe.codes/adadev/${repoMade.body.name}`);
            assert.ok(said.some((e) => /Made a private repository for this work: https:\/\/git\.openvibe\.codes\/adadev\//.test(e.text || '')), JSON.stringify(said));
        }
        for (const status of [409, 201]) {
            const f = fakeCodes();
            const fetchImpl = async (url, init) => new URL(url).hostname === 'git.test'
                ? Response.json({ detail: 'Already exists', owner: { subject: 'usr_01M4W5JBFEG3QG9ER8W1A2K0RZ' }, visibility: 'private' }, { status })
                : f.fetchImpl(url, init);
            const other = createCodes({ config: { ...config, services: { ...config.services, gitUrl: 'http://git.test' } }, fetchImpl, tokens });
            await assert.rejects(run(other, { task: 'fix my code' }), (e) => e.code === 'actor.task.no_repo');
            assert.ok(!f.calls.some((call) => call.path === '/api/v1/tasks'));
        }
        const none = fakeCodes({ start: 409, startBody: { code: 'codes.no_project', detail: 'no /run task yet' } });
        await assert.rejects(run(createCodes({ config, fetchImpl: none.fetchImpl, tokens, sleep: async () => {}, pollMs: 0 })), /openvibe\.link\/machines.*openvibe\.codes\/run/);
    });

    await check('past Actor\'s own time the answer links the live page; an expired task says the machine never took it', async () => {
        let clock = 0;
        const slow = fakeCodes({ states: ['running'] });
        const { out } = await run(createCodes({ config, fetchImpl: slow.fetchImpl, tokens, sleep: async () => { clock += 10_000; }, pollMs: 0, now: () => clock }));
        assert.ok(out.text.includes('not done yet') && out.text.includes(`/run/tasks/${TASK}`), out.text);
        assert.ok(!slow.calls.some((c) => c.path.endsWith('/cancel')), 'a slow task is left running');
        const expired = fakeCodes({ states: ['expired'] });
        await assert.rejects(run(createCodes({ config, fetchImpl: expired.fetchImpl, tokens, sleep: async () => {}, pollMs: 0 })), /No machine of yours took the task/);
    });

    await check('cancelling the Actor task cancels the Codes task', async () => {
        const codes = fakeCodes({ states: ['running'] });
        const ac = new AbortController();
        const sleep = async () => { ac.abort(); };
        await assert.rejects(run(createCodes({ config, fetchImpl: codes.fetchImpl, tokens, sleep, pollMs: 0 }), { signal: ac.signal }), (e) => e.code === 'actor.task.cancelled');
        assert.ok(codes.calls.some((c) => c.method === 'POST' && c.path === `/api/v1/tasks/${TASK}/cancel` && c.subject === ME));
    });

    await check('a stop is said only when Codes confirms it; an Actor restart cancels nothing', async () => {
        const stopOn = async (cancelState, reason) => {
            const codes = fakeCodes({ states: ['running'] });
            const fetchImpl = async (url, init = {}) => {
                if (new URL(url).pathname.endsWith('/cancel')) {
                    codes.calls.push({ method: 'POST', path: new URL(url).pathname });
                    const t = await (await codes.fetchImpl(`http://codes.test/api/v1/tasks/${TASK}`, {})).json();
                    return Response.json({ ...t, state: cancelState });
                }
                return codes.fetchImpl(url, init);
            };
            const ac = new AbortController();
            const events = [];
            await assert.rejects(createCodes({ config, fetchImpl, tokens, sleep: async () => { ac.abort(reason); }, pollMs: 0 })
                .adapter({ task: 'In https://github.com/octocat/Hello-World, fix it.', requester: `user:${ME}`, taskId: 'act_task_01', signal: ac.signal, emit: async (e) => events.push(e) }), (e) => e.code === 'actor.task.cancelled');
            return { codes, said: events.filter((e) => e.step === 'text').map((e) => e.text).join(' | ') };
        };
        const confirmed = await stopOn('cancelled', 'cancelled');
        assert.match(confirmed.said, /Stopped on your machine\./);
        const unconfirmed = await stopOn('running', 'cancelled');
        assert.match(unconfirmed.said, /has not confirmed it stopped yet: https:\/\/openvibe\.codes\/run\/tasks\//);
        assert.doesNotMatch(unconfirmed.said, /Stopped on your machine/);
        const restart = await stopOn('cancelled', 'shutdown');
        assert.ok(!restart.codes.calls.some((c) => c.path.endsWith('/cancel')), 'a restart leaves the machine working');
    });

    await check('a start reply lost after Codes took it is asked again with the same key, never a second task', async () => {
        const codes = fakeCodes();
        let posts = 0;
        const fetchImpl = async (url, init = {}) => {
            if (new URL(url).pathname === '/api/v1/tasks' && init.method === 'POST' && ++posts === 1) {
                await codes.fetchImpl(url, init);   // Codes took it, and the reply was lost on the way back
                throw new TypeError('fetch failed');
            }
            return codes.fetchImpl(url, init);
        };
        const { out, events } = await run(createCodes({ config, fetchImpl, tokens, sleep: async () => {}, pollMs: 0 }));
        const starts = codes.calls.filter((c) => c.method === 'POST' && c.path === '/api/v1/tasks');
        assert.deepStrictEqual(starts.map((c) => c.body.idempotency_key), ['act_task_01', 'act_task_01']);
        assert.ok(out.text.includes('Done on your machine'), out.text);
        assert.ok(events.some((e) => /never starts a second one/.test(e.text || '')));
        // Lost twice: not known, not "failed", and no third try; without a key there is no second try at all.
        for (const [taskId, tries] of [['act_task_01', 2], [null, 1]]) {
            const down = fakeCodes({ start: 503, startBody: { title: 'upstream unavailable' } });
            await assert.rejects(run(createCodes({ config, fetchImpl: down.fetchImpl, tokens, sleep: async () => {}, pollMs: 0 }), { taskId }),
                /not known whether your machine got the task.*openvibe\.codes\/run/);
            assert.strictEqual(down.calls.filter((c) => c.path === '/api/v1/tasks').length, tries);
        }
    });

    await check('Actor\'s own sign-in to Codes failing sends nothing, so it is never "not known whether your machine got the task"', async () => {
        // The service token could not be had (Network down): no request left Actor, so nothing can have reached Codes.
        const down = { authHeaders: async () => { throw new Error('token endpoint answered 503'); } };
        for (const taskId of ['act_task_01', null]) {
            const codes = fakeCodes();
            const err = await run(createCodes({ config, fetchImpl: codes.fetchImpl, tokens: down, sleep: async () => {}, pollMs: 0 }), { taskId }).then(() => null, (e) => e);
            assert.ok(err, 'it fails');
            assert.strictEqual(codes.calls.length, 0, 'nothing was sent');
            assert.strictEqual(err.handoff, undefined, 'no hand-off: a failure the router may hand on, not an open link');
            assert.strictEqual(err.code, 'actor.agent.failed');
            assert.doesNotMatch(err.message, /not known/);
            assert.match(err.message, /nothing was sent to your machine/);
        }
        // The first ask lost on the way back, the second one never sent: the first may have landed, so it stays not known.
        const took = fakeCodes();
        let asks = 0;
        const flaky = { authHeaders: async () => { if (++asks === 2) throw new Error('token endpoint answered 503'); return {}; } };
        const lostThenUnsent = async (url, init = {}) => {
            if (new URL(url).pathname === '/api/v1/tasks' && init.method === 'POST') { await took.fetchImpl(url, init); throw new TypeError('fetch failed'); }
            return took.fetchImpl(url, init);
        };
        const err = await run(createCodes({ config, fetchImpl: lostThenUnsent, tokens: flaky, sleep: async () => {}, pollMs: 0 })).then(() => null, (e) => e);
        assert.ok(err && /not known whether your machine got the task/.test(err.message), err && err.message);
        assert.strictEqual(err.handoff.state, 'unknown');
    });

    await check('a start never confirmed does not say that sending it again is safe: asking again is a new task, with a new key', async () => {
        const keys = [];
        for (const taskId of ['act_task_01', 'act_task_02']) {
            const down = fakeCodes({ start: 503, startBody: { title: 'upstream unavailable' } });
            const err = await run(createCodes({ config, fetchImpl: down.fetchImpl, tokens, sleep: async () => {}, pollMs: 0 }), { taskId }).then(() => null, (e) => e);
            assert.ok(err && /not known whether your machine got the task/.test(err.message), err && err.message);
            assert.doesNotMatch(err.message, /never starts a second one/);
            assert.match(err.message, /before you ask again/);
            keys.push(...down.calls.filter((c) => c.path === '/api/v1/tasks').map((c) => c.body.idempotency_key));
        }
        assert.deepStrictEqual([...new Set(keys)], ['act_task_01', 'act_task_02'], 'each Actor task is its own key, so asking again can start a second Codes task');
    });

    await check('a dropped read does not end the follow; Codes silent at the deadline is "not known", not "working"', async () => {
        const blip = fakeCodes({ states: ['running', 'succeeded'] });
        let gets = 0;
        const flaky = async (url, init = {}) => {
            if (new URL(url).pathname === `/api/v1/tasks/${TASK}` && ++gets === 1) throw new TypeError('fetch failed');
            return blip.fetchImpl(url, init);
        };
        const { out } = await run(createCodes({ config, fetchImpl: flaky, tokens, sleep: async () => {}, pollMs: 0 }));
        assert.ok(out.text.includes('Done on your machine'), out.text);
        let clock = 0;
        const gone = fakeCodes({ states: ['running'] });
        const silent = async (url, init = {}) => {
            if (new URL(url).pathname === `/api/v1/tasks/${TASK}`) return new Response('bad gateway', { status: 502 });
            return gone.fetchImpl(url, init);
        };
        const late = await run(createCodes({ config, fetchImpl: silent, tokens, sleep: async () => { clock += 10_000; }, pollMs: 0, now: () => clock }));
        assert.match(late.out.text, /^Not known right now: OpenVibe\.Codes has not answered for the last \d+ checks\. It last said: Waiting for your machine\./);
        assert.ok(late.out.text.includes(`/run/tasks/${TASK}`) && !late.out.text.includes('working on it'), late.out.text);
    });

    await check('a lost 201 body is asked again with the same key; a throttled second ask, or no key, stays not known', async () => {
        // Codes took the task and answered 201, but the body never arrived whole: asked again with the key, it is the same task.
        const codes = fakeCodes();
        let posts = 0;
        const brokenBody = async (url, init = {}) => {
            if (new URL(url).pathname === '/api/v1/tasks' && init.method === 'POST' && ++posts === 1) {
                await codes.fetchImpl(url, init);
                return new Response('{"task":{"id":"tsk_', { status: 201, headers: { 'content-type': 'application/json' } });
            }
            return codes.fetchImpl(url, init);
        };
        const { out } = await run(createCodes({ config, fetchImpl: brokenBody, tokens, sleep: async () => {}, pollMs: 0 }));
        assert.deepStrictEqual(codes.calls.filter((c) => c.path === '/api/v1/tasks').map((c) => c.body.idempotency_key), ['act_task_01', 'act_task_01']);
        assert.ok(out.text.includes('Done on your machine'), out.text);
        assert.deepStrictEqual(out.handoff, { state: 'succeeded', task_id: TASK, url: `https://openvibe.codes/run/tasks/${TASK}` });
        // Without a key the same lost body is never asked again: it stays not known, never "OpenVibe.Codes answered 201".
        const once = fakeCodes();
        const unkeyed = async (url, init = {}) => (new URL(url).pathname === '/api/v1/tasks' && init.method === 'POST'
            ? (await once.fetchImpl(url, init), new Response('', { status: 201 }))
            : once.fetchImpl(url, init));
        await assert.rejects(run(createCodes({ config, fetchImpl: unkeyed, tokens, sleep: async () => {}, pollMs: 0 }), { taskId: null }),
            (e) => /not known whether your machine got the task/.test(e.message) && !/answered 201/.test(e.message) && e.handoff.state === 'unknown');
        assert.strictEqual(once.calls.filter((c) => c.path === '/api/v1/tasks').length, 1);
        // The first reply lost, the second ask throttled: a 429 does not prove the first never landed.
        const busy = fakeCodes();
        let tries = 0;
        const throttled = async (url, init = {}) => {
            if (new URL(url).pathname === '/api/v1/tasks' && init.method === 'POST') {
                busy.calls.push({ path: '/api/v1/tasks', body: JSON.parse(init.body) });
                return ++tries === 1 ? new Response('bad gateway', { status: 502 }) : Response.json({ code: 'codes.rate_limited', detail: 'Too many requests' }, { status: 429 });
            }
            return busy.fetchImpl(url, init);
        };
        await assert.rejects(run(createCodes({ config, fetchImpl: throttled, tokens, sleep: async () => {}, pollMs: 0 })),
            (e) => /not known whether your machine got the task/.test(e.message) && !/Too many requests|429/.test(e.message) && e.handoff.state === 'unknown');
        assert.deepStrictEqual(busy.calls.filter((c) => c.path === '/api/v1/tasks').map((c) => c.body.idempotency_key), ['act_task_01', 'act_task_01']);
    });

    await check('a Stop accepted while the start is in flight reaches the task Codes took: confirmed, unconfirmed or already ended', async () => {
        // A fetch that honours its signal, as the real one does: Codes takes the task, the person stops, the reply comes back.
        const stopDuringStart = async ({ answer = null, cancelState = 'cancelled', fail = null } = {}) => {
            const codes = fakeCodes({ states: ['running'] });
            const ac = new AbortController();
            const fetchImpl = async (url, init = {}) => {
                const path = new URL(url).pathname;
                if (path === '/api/v1/tasks' && init.method === 'POST') {
                    const res = fail ? (codes.calls.push({ path, body: JSON.parse(init.body) }), fail()) : await codes.fetchImpl(url, init);
                    ac.abort('cancelled');
                    if (init.signal && init.signal.aborted) throw new DOMException('This operation was aborted', 'AbortError');
                    if (answer) return Response.json({ task: { ...(await res.json()).task, state: answer }, created: false }, { status: 200 });
                    return res;
                }
                if (path.endsWith('/cancel')) {
                    codes.calls.push({ method: 'POST', path });
                    return Response.json({ id: TASK, state: cancelState, url: `https://openvibe.codes/run/tasks/${TASK}` });
                }
                return codes.fetchImpl(url, init);
            };
            const events = [];
            let err = null;
            await createCodes({ config, fetchImpl, tokens, sleep: async () => {}, pollMs: 0 })
                .adapter({ task: 'In https://github.com/octocat/Hello-World, fix it.', requester: `user:${ME}`, taskId: 'act_task_01', signal: ac.signal, emit: async (e) => events.push(e) })
                .catch((e) => { err = e; });
            assert.ok(err && err.code === 'actor.task.cancelled', String(err && err.stack));
            const said = events.filter((e) => e.step === 'text').map((e) => e.text).join(' | ');
            return { codes, err, said, cancels: codes.calls.filter((c) => c.path === `/api/v1/tasks/${TASK}/cancel`).length };
        };
        const confirmed = await stopDuringStart();
        assert.strictEqual(confirmed.cancels, 1, 'the Stop reached the task Codes took');
        assert.match(confirmed.said, /Stopped on your machine\./);
        assert.strictEqual(confirmed.err.handoff.state, 'cancelled');
        const unconfirmed = await stopDuringStart({ cancelState: 'running' });
        assert.match(unconfirmed.said, /has not confirmed it stopped yet: https:\/\/openvibe\.codes\/run\/tasks\//);
        assert.doesNotMatch(unconfirmed.said, /Stopped on your machine/);
        assert.strictEqual(unconfirmed.err.handoff.state, 'unknown');
        // A keyed replay of a task that had already ended: nothing to stop, and it is not called stopped.
        const ended = await stopDuringStart({ answer: 'succeeded' });
        assert.strictEqual(ended.cancels, 0);
        assert.match(ended.said, /already ended before the stop reached it: Finished\./);
        assert.doesNotMatch(ended.said, /Stopped on your machine/);
        // Codes refused the start: proof nothing ran. Lost twice: not known, and the stop could not be passed on.
        const refused = await stopDuringStart({ fail: () => Response.json({ code: 'codes.no_project' }, { status: 409 }) });
        assert.match(refused.said, /did not take the task, so nothing ran/);
        const lost = await stopDuringStart({ fail: () => new Response('', { status: 503 }) });
        // Codes cannot find a task by its key to stop it, so a second ask after the Stop could only start new work.
        assert.strictEqual(lost.codes.calls.filter((c) => c.path === '/api/v1/tasks').length, 1, 'after an accepted Stop the start is never asked again');
        assert.strictEqual(lost.cancels, 0);
        assert.match(lost.said, /not known whether your machine got the task, so the stop could not be passed on/);
        assert.strictEqual(lost.err.handoff.state, 'unknown');
        // A Stop before anything was sent: nothing reaches Codes.
        const early = fakeCodes();
        const ac = new AbortController();
        ac.abort('cancelled');
        const events = [];
        await assert.rejects(createCodes({ config, fetchImpl: early.fetchImpl, tokens, sleep: async () => {}, pollMs: 0 })
            .adapter({ task: 'In https://github.com/octocat/Hello-World, fix it.', requester: `user:${ME}`, taskId: 'act_task_01', signal: ac.signal, emit: async (e) => events.push(e) }),
        (e) => e.code === 'actor.task.cancelled' && e.handoff.state === 'cancelled');
        assert.ok(!early.calls.some((c) => c.path === '/api/v1/tasks'));
        assert.ok(events.some((e) => e.text === 'Stopped before anything was sent to your machine.'));
    });

    await check('a Stop accepted during the second ask of a lost start still reaches the task Codes answers', async () => {
        const codes = fakeCodes({ states: ['running'] });
        const ac = new AbortController();
        let starts = 0;
        const fetchImpl = async (url, init = {}) => {
            const path = new URL(url).pathname;
            if (path === '/api/v1/tasks' && init.method === 'POST') {
                starts += 1;
                if (starts === 1) { codes.calls.push({ path, body: JSON.parse(init.body) }); return new Response('', { status: 503 }); }
                ac.abort('cancelled');
                return codes.fetchImpl(url, init);
            }
            return codes.fetchImpl(url, init);
        };
        const events = [];
        const err = await createCodes({ config, fetchImpl, tokens, sleep: async () => {}, pollMs: 0 })
            .adapter({ task: 'In https://github.com/octocat/Hello-World, fix it.', requester: `user:${ME}`, taskId: 'act_task_01', signal: ac.signal, emit: async (e) => events.push(e) })
            .catch((e) => e);
        assert.strictEqual(err.code, 'actor.task.cancelled');
        assert.strictEqual(starts, 2);
        assert.ok(codes.calls.some((c) => c.path === `/api/v1/tasks/${TASK}/cancel`), 'the Stop reached the task');
        assert.strictEqual(err.handoff.task_id, TASK);
    });

    await check('a Stop given while the first progress step is written sends no start; during the second ask\'s step, no second start', async () => {
        const adapterFor = (codes, ac, onEmit) => createCodes({ config, fetchImpl: codes.fetchImpl, tokens, sleep: async () => {}, pollMs: 0 })
            .adapter({ task: 'In https://github.com/octocat/Hello-World, fix it.', requester: `user:${ME}`, taskId: 'act_task_01', signal: ac.signal, emit: async (e) => onEmit(e) });
        const startsOf = (codes) => codes.calls.filter((c) => c.method === 'POST' && c.path === '/api/v1/tasks').length;
        // The Stop lands while "codes.task.start" is being written: the first POST must not be sent at all.
        const first = fakeCodes();
        const ac1 = new AbortController();
        const err1 = await adapterFor(first, ac1, (e) => { if (e.step === 'tool_call') ac1.abort('cancelled'); }).catch((e) => e);
        assert.strictEqual(err1.code, 'actor.task.cancelled');
        assert.strictEqual(startsOf(first), 0, 'no machine job can be made after the Stop');
        assert.deepStrictEqual(err1.handoff, { state: 'cancelled', task_id: null, url: 'https://openvibe.codes/run' });
        // The first POST answers 503 (took no work); the Stop lands while "asking again" is written: no second POST.
        const second = fakeCodes({ start: 503 });
        const ac2 = new AbortController();
        const err2 = await adapterFor(second, ac2, (e) => { if (/Asking again/.test(e.text || '')) ac2.abort('cancelled'); }).catch((e) => e);
        assert.strictEqual(err2.code, 'actor.task.cancelled');
        assert.strictEqual(startsOf(second), 1, 'the retry is not sent after the Stop');
        assert.strictEqual(err2.handoff.state, 'unknown', 'the first ask may have landed: not known, never said stopped');
        assert.ok(!second.calls.some((c) => c.path.endsWith('/cancel')), 'no task id to stop');
    });

    await check('a Stop answered "queued" by a task Codes has only reserved (no job yet) is asked again, and the end is said only when confirmed', async () => {
        const ask = async (answers) => {
            const codes = fakeCodes({ states: ['running'] });
            const ac = new AbortController();
            let cancels = 0;
            const fetchImpl = async (url, init = {}) => {
                if (new URL(url).pathname.endsWith('/cancel')) {
                    const state = answers[Math.min(cancels++, answers.length - 1)];
                    return Response.json({ id: TASK, state, url: `https://openvibe.codes/run/tasks/${TASK}` });
                }
                return codes.fetchImpl(url, init);
            };
            const events = [];
            const err = await createCodes({ config, fetchImpl, tokens, sleep: async () => { ac.abort('cancelled'); }, pollMs: 0 })
                .adapter({ task: 'In https://github.com/octocat/Hello-World, fix it.', requester: `user:${ME}`, taskId: 'act_task_01', signal: ac.signal, emit: async (e) => events.push(e) })
                .catch((e) => e);
            return { err, cancels, said: events.filter((e) => e.step === 'text').map((e) => e.text).join(' | ') };
        };
        // Codes answers queued (it skips a cancel while the task has no job), then, with its job, cancelled.
        const settled = await ask(['queued', 'cancelled']);
        assert.strictEqual(settled.cancels, 2);
        assert.strictEqual(settled.err.handoff.state, 'cancelled');
        assert.match(settled.said, /Stopped on your machine\./);
        // Still queued after every ask: not confirmed, said so, kept open.
        const stuck = await ask(['queued']);
        assert.strictEqual(stuck.cancels, 3, 'asked a few times, then given up');
        assert.strictEqual(stuck.err.handoff.state, 'unknown');
        assert.doesNotMatch(stuck.said, /Stopped on your machine/);
        // The same Stop passed on later (a repeat Stop): `stop` asks again and answers the state.
        const codes = fakeCodes();
        let n = 0;
        const later = createCodes({ config, tokens, sleep: async () => {}, pollMs: 0, fetchImpl: async (url) => (new URL(url).pathname.endsWith('/cancel')
            ? Response.json({ id: TASK, state: ++n < 2 ? 'queued' : 'cancelled' }) : codes.fetchImpl(url)) });
        assert.deepStrictEqual(await later.stop({ requester: `user:${ME}`, taskId: TASK }), { state: 'cancelled' });
        assert.strictEqual(await later.stop({ requester: 'service:x', taskId: TASK }), null, 'only a person');
        assert.strictEqual(await later.stop({ requester: `user:${ME}`, taskId: 'nope' }), null, 'only a Codes task id');
    });

    await check('static trace: every call the adapter makes is a route of the Codes contract, and the key and cancel are its own', async () => {
        const api = require('openvibe-contracts/generated/openapi/codes.json');
        const request = require('openvibe-contracts/contracts/codes/task-start-request.v1.json');
        assert.ok(api.paths['/api/v1/tasks'].post, 'POST /api/v1/tasks starts a task');
        assert.ok(api.paths['/api/v1/tasks/{id}'].get, 'GET /api/v1/tasks/:id reads it');
        assert.ok(api.paths['/api/v1/tasks/{id}/cancel'].post, 'POST /api/v1/tasks/:id/cancel stops it');
        assert.ok(request.properties.idempotency_key, 'the start takes the key a retry replays');
        // And the adapter only ever asks those: a Stop plus a lost start makes one start and no cancel (no task to name).
        const codes = fakeCodes({ start: 503 });
        const ac = new AbortController();
        ac.abort('cancelled');
        await createCodes({ config, fetchImpl: codes.fetchImpl, tokens, sleep: async () => {}, pollMs: 0 })
            .adapter({ task: 'In https://github.com/octocat/Hello-World, fix it.', requester: `user:${ME}`, taskId: 'act_task_01', signal: ac.signal, emit: async () => {} }).catch(() => null);
        assert.deepStrictEqual(codes.calls.filter((c) => c.path.startsWith('/api/v1/')), [], 'a Stop before the start sends nothing');
    });

    await check('codes_task keeps a hand-off Codes never confirmed open and linked, never closed as succeeded or failed', async () => {
        // The tool builds its own adapter; this one has a test clock instead of real waits.
        const withClock = (opts) => {
            const agents = require('../server/agents/codes');
            const real = agents.createCodes;
            const file = require.resolve('../server/runtime/tools/codes_task');
            delete require.cache[file];
            agents.createCodes = (o) => real({ ...o, tokens, pollMs: 0, ...opts });
            try { return require(file); } finally { agents.createCodes = real; delete require.cache[file]; }
        };
        const runTool = async (codesTask, fetchImpl) => {
            const closed = [];
            const ctx = {
                config: { ...config }, fetch: fetchImpl, requester: `user:${ME}`, taskId: TASK, emit: async () => {},
                assign: async () => ({ id: 'asg_01M4XENCR31NXDJQYDCCW2J9R9' }), closeAssignment: async (id, state) => { closed.push([id, state]); },
            };
            return { out: await codesTask.run({ instruction: 'Add a line to the README.', repo: 'https://github.com/octocat/Hello-World' }, ctx), closed };
        };
        // Codes stops answering while the machine works: "Not known", and the node stays open (waiting), linked.
        let clock = 0;
        const gone = fakeCodes({ states: ['running'] });
        const outage = async (url, init = {}) => (new URL(url).pathname === `/api/v1/tasks/${TASK}` ? new Response('bad gateway', { status: 502 }) : gone.fetchImpl(url, init));
        const a = await runTool(withClock({ sleep: async () => { clock += 10_000; }, now: () => clock }), outage);
        assert.match(a.out.text, /^Not known right now/);
        assert.deepStrictEqual(a.closed, [['asg_01M4XENCR31NXDJQYDCCW2J9R9', 'waiting']]);
        assert.deepStrictEqual(a.out.data.handoff, { state: 'unknown', task_id: TASK, url: `https://openvibe.codes/run/tasks/${TASK}`, assignment_id: 'asg_01M4XENCR31NXDJQYDCCW2J9R9' });
        // A start Codes never confirmed: the step answers the open hand-off with its link, not a bare failure.
        const down = fakeCodes({ start: 503 });
        const b = await runTool(withClock({ sleep: async () => {} }), down.fetchImpl);
        assert.strictEqual(b.out.isError, true);
        assert.deepStrictEqual(b.closed, [['asg_01M4XENCR31NXDJQYDCCW2J9R9', 'waiting']]);
        assert.deepStrictEqual(b.out.data.handoff, { state: 'unknown', task_id: null, url: 'https://openvibe.codes/run', assignment_id: 'asg_01M4XENCR31NXDJQYDCCW2J9R9' });
        assert.match(JSON.parse(b.out.text).error, /not known whether your machine got the task/);
        // A task that ended still ends its node.
        const c = await runTool(withClock({ sleep: async () => {} }), fakeCodes().fetchImpl);
        assert.deepStrictEqual(c.closed, [['asg_01M4XENCR31NXDJQYDCCW2J9R9', 'succeeded']]);
    });

    await check('a task that ended without its work carries its end: cancelled, failed, expired and unfinished all link the Codes task', async () => {
        const page = `https://openvibe.codes/run/tasks/${TASK}`;
        const endOf = async (fetchImpl, extra = {}) => {
            const err = await run(createCodes({ config, fetchImpl, tokens, sleep: async () => {}, pollMs: 0 }), extra).then(() => null, (e) => e);
            assert.ok(err, 'it throws');
            assert.strictEqual(err.code === 'actor.agent.failed' || err.code === 'actor.agent.unavailable', true, err.code);
            return err.handoff;
        };
        for (const state of ['cancelled', 'failed', 'expired']) {
            assert.deepStrictEqual(await endOf(fakeCodes({ states: [{ state, error: 'stopped on the machine' }] }).fetchImpl), { state, task_id: TASK, url: page }, state);
        }
        // Codes said succeeded, but the agents did not finish the work: a failed hand-off, never a finished one.
        const unfinished = fakeCodes();
        const notOk = async (url, init = {}) => (new URL(url).pathname === `/api/v1/tasks/${TASK}`
            ? Response.json({ id: TASK, state: 'succeeded', url: page, result: { ok: false, error: 'tests still fail' } })
            : unfinished.fetchImpl(url, init));
        assert.deepStrictEqual(await endOf(notOk), { state: 'failed', task_id: TASK, url: page });
        // The harness the machine cannot run says how to set it up, and still links the task that ended.
        assert.deepStrictEqual(await endOf(fakeCodes({ states: [{ state: 'failed', error: 'muse is not available here' }] }).fetchImpl, { agent: 'muse' }), { state: 'failed', task_id: TASK, url: page });
    });

    await check('a Stop given before anything was sent makes nothing: no scratch repository, no start', async () => {
        const f = fakeCodes();
        const made = [];
        const fetchImpl = async (url, init = {}) => {
            if (new URL(url).hostname === 'git.test') { made.push(url); return Response.json({}, { status: 500 }); }
            return f.fetchImpl(url, init);
        };
        const codes = createCodes({ config: { ...config, services: { ...config.services, gitUrl: 'http://git.test' } }, fetchImpl, tokens, sleep: async () => {}, pollMs: 0 });
        const ac = new AbortController();
        ac.abort('cancelled');
        const err = await codes.adapter({ task: 'Write a small unittest example in Python', requester: `user:${ME}`, taskId: TASK, signal: ac.signal, emit: async () => {} }).then(() => null, (e) => e);
        assert.strictEqual(err && err.code, 'actor.task.cancelled');
        assert.deepStrictEqual(err.handoff, { state: 'cancelled', task_id: null, url: 'https://openvibe.codes/run' });
        assert.deepStrictEqual(made, [], 'no repository is made for work the person already stopped');
        assert.deepStrictEqual(f.calls.filter((c) => c.path.startsWith('/api/v1/')), [], 'nothing reaches Codes');
    });

    await check('codes_task: a task cancelled on the machine closes its node cancelled and answers its link; a failed one, failed', async () => {
        // The tool builds its own adapter; this one waits on nothing (no real poll interval).
        const codesTask = (() => {
            const agents = require('../server/agents/codes');
            const real = agents.createCodes;
            const file = require.resolve('../server/runtime/tools/codes_task');
            delete require.cache[file];
            agents.createCodes = (o) => real({ ...o, tokens, pollMs: 0, sleep: async () => {} });
            try { return require(file); } finally { agents.createCodes = real; delete require.cache[file]; }
        })();
        const page = `https://openvibe.codes/run/tasks/${TASK}`;
        const runTool = async (state) => {
            const closed = [];
            const ctx = {
                config: { ...config }, fetch: fakeCodes({ states: [{ state, error: `${state} on the machine` }] }).fetchImpl, requester: `user:${ME}`, taskId: TASK, emit: async () => {},
                assign: async () => ({ id: 'asg_01M4XENCR31NXDJQYDCCW2J9R9' }), closeAssignment: async (id, s) => { closed.push([id, s]); },
            };
            return { out: await codesTask.run({ instruction: 'Add a line to the README.', repo: 'https://github.com/octocat/Hello-World' }, ctx), closed };
        };
        for (const [state, node] of [['cancelled', 'cancelled'], ['failed', 'failed'], ['expired', 'failed']]) {
            const { out, closed } = await runTool(state);
            assert.strictEqual(out.isError, true, state);
            assert.deepStrictEqual(closed, [['asg_01M4XENCR31NXDJQYDCCW2J9R9', node]], state);
            assert.deepStrictEqual(out.data.handoff, { state, task_id: TASK, url: page, assignment_id: 'asg_01M4XENCR31NXDJQYDCCW2J9R9' }, state);
        }
    });

    await check('a named harness rides to Codes; a bad name is refused here', async () => {
        const codes = fakeCodes();
        await run(createCodes({ config, fetchImpl: codes.fetchImpl, tokens, sleep: async () => {}, pollMs: 0 }), { agent: 'muse' });
        assert.strictEqual(codes.calls[0].body.agent, 'muse');
        const plain = fakeCodes();
        await run(createCodes({ config, fetchImpl: plain.fetchImpl, tokens, sleep: async () => {}, pollMs: 0 }));
        assert.ok(!('agent' in plain.calls[0].body), 'absent, Codes routes it');
        const fresh = createCodes({ config, fetchImpl: fakeCodes().fetchImpl, tokens, sleep: async () => {}, pollMs: 0 });
        await assert.rejects(run(fresh, { agent: 'Muse Code!' }), (e) => e.code === 'actor.task.bad_agent');
    });

    await check('a harness the machine cannot run answers with its setup, not the runner\u2019s words', async () => {
        const unknown = fakeCodes({ start: 422, startBody: { code: 'codes.agent_unknown', detail: 'no such harness' } });
        await assert.rejects(run(createCodes({ config, fetchImpl: unknown.fetchImpl, tokens, sleep: async () => {}, pollMs: 0 }), { agent: 'muse' }),
            /Muse Code cannot run on your machine yet.*muse login.*--plan-logins.*--worker/s);
        const other = fakeCodes({ start: 422, startBody: { code: 'codes.agent_unknown', detail: 'no such harness' } });
        await assert.rejects(run(createCodes({ config, fetchImpl: other.fetchImpl, tokens, sleep: async () => {}, pollMs: 0 }), { agent: 'someday' }),
            /no such harness.*openvibe\.codes\/run/s);
        const old = fakeCodes({ states: [{ state: 'failed', error: 'muse is not available here: unknown agent' }] });
        await assert.rejects(run(createCodes({ config, fetchImpl: old.fetchImpl, tokens, sleep: async () => {}, pollMs: 0 }), { agent: 'muse' }),
            /Muse Code cannot run on your machine yet/);
    });

    await check('the one loop\u2019s codes_task passes the agent choice through to Codes', async () => {
        const codesTask = require('../server/runtime/tools/codes_task');
        const codes = fakeCodes();
        const out = await codesTask.run(
            { instruction: 'Add a line to the README.', repo: 'https://github.com/octocat/Hello-World', agent: 'muse' },
            { config, fetch: codes.fetchImpl, requester: `user:${ME}`, taskId: TASK, emit: async () => {} });
        const start = codes.calls.find((c) => c.method === 'POST' && c.path === '/api/v1/tasks');
        assert.strictEqual(start.body.agent, 'muse');
        assert.ok(out.text.includes('Done on your machine'), out.text);
        assert.strictEqual(codesTask.available({ config, requester: `user:${ME}` }), true);
        assert.strictEqual(codesTask.available({ config, requester: 'ip:1.2.3.4' }), false);
    });

    await check('the catalog lists the agent once Codes is connected, at no cost to Actor; either family checks its answers', async () => {
        const agent = catalog.byId('codes');
        assert.deepStrictEqual(catalog.availability(agent, config), { available: true });
        assert.strictEqual(catalog.availability(agent, { ...config, services: { codesUrl: '' } }).available, false);
        assert.strictEqual(catalog.typicalCost('codes'), 0);
        const families = checkersFor('codes', { deepseek: async () => ({}), openai: async () => ({}) }, { mode: 'balanced' }).map((c) => c.family);
        assert.deepStrictEqual(families, ['deepseek', 'openai']);
    });
    done();
})().catch((e) => { console.error(e); process.exit(1); });
