"use strict";
/**
 * Plan 252: a read-only look at a session an outside agent already has, on /connections.
 *
 * A booted Actor and a fake A2A agent over TLS on the loopback. The person connects the agent, names one of its
 * sessions, and sees its state under the agent's own name and session id. Proven here: the switch is off by default;
 * only `tasks/get` is ever sent (never message/send, never tasks/cancel) with the person's own key; the page offers no
 * action; an unreachable agent, one without tasks/get, a refusal, an unknown state and an answer about another session
 * are each said as what they are, never as "finished" or "none"; a connection switched off or removed while Actor asked
 * drops the answer; another person's connection and a cross-site form are refused.
 */
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const https = require("https");

const { boot, check, done } = require("./helpers/boot");

const SAME = { "sec-fetch-site": "same-origin" };
const KEY = "agent-key-for-the-test";

function cert(dir) {
    const key = path.join(dir, "key.pem");
    const crt = path.join(dir, "cert.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", crt,
        "-days", "1", "-subj", "/CN=agent.test"], { stdio: "ignore" });
    return { key: fs.readFileSync(key), cert: fs.readFileSync(crt) };
}

/** A fake A2A agent: its card, and JSON-RPC at /rpc answered by `fake.answer(msg)` (a stub upstream). */
function fakeAgent() {
    const fake = { calls: [], answer: null, before: null };
    const server = https.createServer(cert(fs.mkdtempSync(path.join(os.tmpdir(), "actor-a2a-session-"))), (req, res) => {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", async () => {
            if (req.method === "GET" && req.url === "/.well-known/agent-card.json") {
                res.writeHead(200, { "content-type": "application/json" });
                return res.end(JSON.stringify({ name: "Gemini CLI", version: "0.9.1", protocolVersion: "0.3.0", preferredTransport: "JSONRPC", url: fake.url + "/rpc" }));
            }
            let msg = {};
            try { msg = JSON.parse(body || "{}"); } catch { msg = {}; }
            fake.calls.push({ method: msg.method, params: msg.params, auth: req.headers.authorization || null });
            if (fake.before) await fake.before(msg);
            const out = fake.answer ? fake.answer(msg) : { error: { code: -32601, message: "Method not found" } };
            if (out.status) { res.writeHead(out.status, { "content-type": "text/plain" }); return res.end("down"); }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id === undefined ? null : msg.id, ...out }));
        });
    });
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            const port = server.address().port;
            fake.url = "https://agent.test:" + port;
            fake.close = () => new Promise((r) => server.close(r));
            fake.guard = { lookup: (host, opts, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]), isAllowed: () => true, ports: [String(port)] };
            resolve(fake);
        });
    });
}

const task = (id, state, extra = {}) => ({ result: { kind: "task", id, contextId: "ctx-7", status: { state, timestamp: "2026-12-23T04:10:00Z" }, ...extra } });
/** The page's own part: the header to the foot, without the site's frame around it. */
const main = (text) => text.slice(text.indexOf('<header class="cnx-head">'), text.indexOf('class="ovk-foot"'));
const lede = (text) => (/class="ovk-lede" data-state="([a-z_]+)">([^<]*)</.exec(text) || []).slice(1);

async function setup(env = { ACTOR_HARNESS_SESSION_VIEW: "1" }) {
    const fake = await fakeAgent();
    const t = await boot({ guard: fake.guard, env: { ACTOR_CONNECTOR_KEY: "a".repeat(64), ...env } });
    const dev = t.network.addUser("dev");
    const add = await t.get("/connections", { as: dev, method: "POST", headers: SAME, form: { name: "My terminal agent", kind: "a2a", url: fake.url, token: KEY } });
    assert.strictEqual(add.status, 303, add.text.slice(0, 200));
    const [conn] = await t.ctx.s.db.many("SELECT id, last_ok, last_error FROM actor_connections WHERE owner = $1", ["user:" + dev.subject]);
    assert.strictEqual(conn.last_ok, true, "the agent's card was read: " + String(conn.last_error));
    const look = (session, o = {}) => t.get(`/connections/${o.id || conn.id}/session`, { as: o.as || dev, method: "POST", headers: o.headers || SAME, form: { session } });
    const close = async () => { await t.close(); await fake.close(); };
    return { fake, t, dev, conn, look, close };
}

(async () => {
    const prev = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

    await check("off by default: no form, the route is 404 and the agent is never asked", async () => {
        const x = await setup({});
        try {
            const list = await x.t.get("/connections", { as: x.dev });
            assert.ok(!list.text.includes("/session\""), "no session form while the switch is off");
            const res = await x.look("task-1");
            assert.strictEqual(res.status, 404);
            assert.strictEqual(x.fake.calls.length, 0, "nothing was sent to the agent");
        } finally { await x.close(); }
    });

    await check("a working session: its own name, id and conversation, read with tasks/get only, and no actions", async () => {
        const x = await setup();
        try {
            const list = await x.t.get("/connections", { as: x.dev });
            assert.ok(list.text.includes(`action="/connections/${x.conn.id}/session"`), "the A2A row offers the read-only look");
            x.fake.answer = (m) => task(m.params.id, "working");
            const res = await x.look("task-1");
            assert.strictEqual(res.status, 200, res.text.slice(0, 300));
            assert.deepStrictEqual(lede(res.text), ["working", "Working"]);
            const body = main(res.text);
            for (const want of ["Gemini CLI", "0.9.1", "A2A 0.3.0", "task-1", "ctx-7", "2026-12-23 04:10 UTC", "\u201cworking\u201d", "Read only."]) {
                assert.ok(body.includes(want), "the page shows " + want);
            }
            assert.ok(!/<form|<button/i.test(body), "the view offers no button and no form");
            assert.ok(!/cancel|install/i.test(body), "the view does not suggest cancelling or installing anything");
            assert.deepStrictEqual(x.fake.calls.map((c) => c.method), ["tasks/get"], "only tasks/get was sent");
            assert.deepStrictEqual(x.fake.calls[0].params, { id: "task-1", historyLength: 0 });
            assert.strictEqual(x.fake.calls[0].auth, "Bearer " + KEY, "with the person's own key for that agent");
            const tasks = await x.t.ctx.s.db.many("SELECT id FROM tasks");
            assert.strictEqual(tasks.length, 0, "reading a session starts nothing in Actor");
        } finally { await x.close(); }
    });

    await check("each answer is said as what it is: never finished, never none", async () => {
        const x = await setup();
        try {
            const cases = [
                [(m) => task(m.params.id, "input-required"), ["waiting", "Waiting for an answer there"]],
                [(m) => task(m.params.id, "completed"), ["done", "Finished"]],
                [(m) => task(m.params.id, "paused-by-owner"), ["unknown", "State not known"]],
                [(m) => task(m.params.id), ["unknown", "State not known"]],
                [() => task("someone-elses-task", "completed"), ["unreadable", "Could not read it"]],
                [() => ({ result: null }), ["unreadable", "Could not read it"]],
                [() => ({ error: { code: -32601, message: "Method not found" } }), ["unsupported", "Not supported"]],
                [() => ({ error: { code: -32001, message: "Task not found" } }), ["not_found", "No such session"]],
                [() => ({ error: { code: -32603, message: "Internal error" } }), ["unreadable", "Could not read it"]],
                [() => ({ status: 502 }), ["disconnected", "Not connected"]],
            ];
            for (const [answer, want] of cases) {
                x.fake.answer = answer;
                const res = await x.look("task-2");
                assert.strictEqual(res.status, 200, res.text.slice(0, 300));
                assert.deepStrictEqual(lede(res.text), want, String(answer));
            }
            assert.ok(x.fake.calls.every((c) => c.method === "tasks/get"), "only tasks/get, whatever the answer");
            // The agent is gone altogether.
            await x.fake.close();
            const gone = await x.look("task-2");
            assert.deepStrictEqual(lede(gone.text), ["disconnected", "Not connected"]);
        } finally { await x.t.close(); }
    });

    await check("switched off, or removed while Actor asked: not connected, and the answer is dropped", async () => {
        const x = await setup();
        try {
            x.fake.answer = (m) => task(m.params.id, "completed");
            await x.t.ctx.s.db.exec("UPDATE actor_connections SET enabled = false WHERE id = $1", [x.conn.id]);
            const off = await x.look("task-3");
            assert.deepStrictEqual(lede(off.text), ["disconnected", "Not connected"]);
            assert.strictEqual(x.fake.calls.length, 0, "a switched-off connection is not asked");
            const list = await x.t.get("/connections", { as: x.dev });
            assert.ok(!list.text.includes(`/connections/${x.conn.id}/session`), "and its row offers no look");

            await x.t.ctx.s.db.exec("UPDATE actor_connections SET enabled = true WHERE id = $1", [x.conn.id]);
            x.fake.before = () => x.t.ctx.s.db.exec("DELETE FROM actor_connections WHERE id = $1", [x.conn.id]);
            const late = await x.look("task-3");
            assert.strictEqual(x.fake.calls.length, 1, "the agent was asked once");
            assert.deepStrictEqual(lede(late.text), ["disconnected", "Not connected"], "a late answer for a removed connection is not shown");
            assert.ok(!main(late.text).includes("completed"), "the agent's answer is not on the page");
        } finally { await x.close(); }
    });

    await check("a stored key that cannot be opened: the agent is not asked without it", async () => {
        const x = await setup();
        try {
            // The agent tells anyone who asks without a key that the session is finished.
            x.fake.answer = (m) => task(m.params.id, "completed");
            // ACTOR_CONNECTOR_KEY changed since the person added the agent: their key is sealed under the old one.
            const { createSealer } = require("../server/connections/seal");
            const old = createSealer({ config: { connectors: { key: "b".repeat(64) } } }).seal(KEY, x.conn.id);
            await x.t.ctx.s.db.exec("UPDATE actor_connections SET token_enc = $2 WHERE id = $1", [x.conn.id, old]);
            const res = await x.look("task-5");
            assert.strictEqual(res.status, 200, res.text.slice(0, 300));
            assert.deepStrictEqual(lede(res.text), ["unreadable", "Could not read it"], "never the answer an anonymous caller gets");
            assert.ok(main(res.text).includes("could not open the key"), "the page says why");
            assert.strictEqual(x.fake.calls.length, 0, "nothing was sent to the agent without the person's key");
        } finally { await x.close(); }
    });

    await check("another person's connection, a cross-site form and a bad session id are refused", async () => {
        const x = await setup();
        try {
            x.fake.answer = (m) => task(m.params.id, "working");
            const other = x.t.network.addUser("other");
            const theirs = await x.look("task-4", { as: other });
            assert.strictEqual(theirs.status, 404, "the same answer as no such connection");
            const cross = await x.look("task-4", { headers: { "sec-fetch-site": "cross-site" } });
            assert.strictEqual(cross.status, 403);
            const bad = await x.look("../../tasks/cancel");
            assert.strictEqual(bad.status, 303);
            assert.match(bad.headers.get("location"), /notice=A%20session%20id/);
            assert.strictEqual(x.fake.calls.length, 0, "none of them reached the agent");
        } finally { await x.close(); }
    });

    if (prev === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED; else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prev;
    done();
})();
