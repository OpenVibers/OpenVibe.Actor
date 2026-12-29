'use strict';

/**
 * Hand a tab to the person (plan 129, "hand a tab or file to the person"): the page open in the agent's browser on
 * its Link desk moves to the person's own browser, and the run is told, in the person's words, to leave that page to
 * them. Off unless ACTOR_DESK_HAND_TAB=1.
 *
 * The address is read fresh from the desk, never taken from the model or the task's old steps. It goes only to the
 * task's own person, and only when it is a plain http(s) address: an address holding a key, a code or a sign-in in
 * it (or any page of a key-setup task) is not handed over, because the steer below keeps it in the task's timeline.
 *
 * One press per task and page: a second press, or two at once, gets the first one's answer and steers nothing again,
 * until the agent uses the desk's page after it was told (then a press tells it again). A press that did not reach the
 * run is forgotten, so pressing again tries again. A parameter named as a code, a key or a session keeps it on the desk.
 */

const operator = require('openvibe-sdk/operator');
const setup = require('../setup/grants');

const MAX_URL = 2048;
const MAX_KEPT = 1000;
// A parameter of the address (its query, or a fragment a sign-in answers with) named as a secret: an OAuth code, a
// one-time code, a signature, a session. Its value can be too short for any token shape (a GitHub code is 20
// characters, a verify link's 6 digits), so the name decides: "code", "client_secret", "X-Amz-Signature", "otp".
const SECRET_PART = /^(?:code|otp|totp|pin|passcode|token|jwt|secret|password|passwd|pwd|pass|sig|signature|session|sessionid|sid|ticket|auth|authorization|credential|credentials|key|apikey|assertion|samlresponse)$/;
const secretName = (name) => String(name).toLowerCase().split(/[^a-z0-9]+/).some((part) => SECRET_PART.test(part));
function secretParams(u) {
    const hash = u.hash.replace(/^#/, '');
    const lists = [u.searchParams, new URLSearchParams(hash.includes('?') ? hash.slice(hash.indexOf('?') + 1) : hash)];
    return lists.some((list) => [...list.keys()].some(secretName));
}
// The desk's own tools that act on its page: once one ran after the run was told, the run's word no longer stands.
const DESK_ACTS = new Set(['computer_browser', 'computer_input', 'computer_page_check']);

/** The switch (ACTOR_DESK_HAND_TAB=1, server/config.js desks.handTab). */
const enabled = (config) => Boolean(config && config.desks && config.desks.handTab);

/** The page's address the person's browser may open: { url } or { why: 'none' | 'private' }. */
function pageAddress(raw, taskId) {
    const text = String(raw == null ? '' : raw);
    let u;
    try { u = new URL(text); } catch { return { why: 'none' }; }
    if (!/^https?:$/.test(u.protocol) || text.length > MAX_URL) return { why: 'none' };
    if (u.username || u.password || setup.guardFor(taskId)) return { why: 'private' };
    if (secretParams(u) || operator.maskDeep({ url: u.href }).url !== u.href) return { why: 'private' };
    return { url: u.href };
}

/** What the run hears: the person's own message, as the chat's composer would send it. */
const steerText = (url) => `I took the page ${url} into my own browser. Leave that page to me: do not act on it again unless I ask.`;

/** Whether the agent used the desk's page (its browser or its input) in these events, newer than the steer. */
const actedSince = (events) => (events || []).some((e) => e && e.kind === 'output' && (e.step === 'tool_call' || e.step === 'tool_result') && DESK_ACTS.has(e.tool));

/**
 * once(key, work, { stands }) runs work at most once per key while it is running or after it succeeded (status 200); a
 * failed answer is dropped, so a retry runs it again. A kept answer for which stands(answer) is not true (the agent
 * went back to the page since; or it could not be asked) is dropped too, and the work runs again.
 */
function createOnce(limit = MAX_KEPT) {
    const kept = new Map();
    return async function once(key, work, { stands = null } = {}) {
        if (kept.has(key)) {
            const p = kept.get(key);
            const prev = await p;
            const still = prev.status !== 200 || !stands || await Promise.resolve().then(() => stands(prev)).then(Boolean, () => false);
            if (still) return { ...prev, again: true };
            if (kept.get(key) === p) kept.delete(key);
            // Another press saw the same and already runs it again: that one's answer is this one's too.
            else if (kept.has(key)) return { ...(await kept.get(key)), again: true };
        }
        const p = Promise.resolve().then(work).catch(() => ({ status: 502, code: 'actor.task.page_not_handed', detail: 'That did not work. Nothing was handed to you.' }));
        kept.set(key, p);
        while (kept.size > limit) kept.delete(kept.keys().next().value);
        const out = await p;
        if (out.status !== 200) kept.delete(key);
        return out;
    };
}

module.exports = { enabled, pageAddress, steerText, actedSince, createOnce };
