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
 * One press per task and page: a second press, or two at once, gets the first one's answer and steers nothing again.
 * A press that did not reach the run is forgotten, so pressing again tries again.
 */

const operator = require('openvibe-sdk/operator');
const setup = require('../setup/grants');

const MAX_URL = 2048;
const MAX_KEPT = 1000;

/** The switch (ACTOR_DESK_HAND_TAB=1, server/config.js desks.handTab). */
const enabled = (config) => Boolean(config && config.desks && config.desks.handTab);

/** The page's address the person's browser may open: { url } or { why: 'none' | 'private' }. */
function pageAddress(raw, taskId) {
    const text = String(raw == null ? '' : raw);
    let u;
    try { u = new URL(text); } catch { return { why: 'none' }; }
    if (!/^https?:$/.test(u.protocol) || text.length > MAX_URL) return { why: 'none' };
    if (u.username || u.password || setup.guardFor(taskId)) return { why: 'private' };
    if (operator.maskDeep({ url: u.href }).url !== u.href) return { why: 'private' };
    return { url: u.href };
}

/** What the run hears: the person's own message, as the chat's composer would send it. */
const steerText = (url) => `I took the page ${url} into my own browser. Leave that page to me: do not act on it again unless I ask.`;

/**
 * once(key, work) runs work at most once per key while it is running or after it succeeded (status 200); a failed
 * answer is dropped, so a retry runs it again.
 */
function createOnce(limit = MAX_KEPT) {
    const kept = new Map();
    return async function once(key, work) {
        if (kept.has(key)) return { ...(await kept.get(key)), again: true };
        const p = Promise.resolve().then(work).catch(() => ({ status: 502, code: 'actor.task.page_not_handed', detail: 'That did not work. Nothing was handed to you.' }));
        kept.set(key, p);
        while (kept.size > limit) kept.delete(kept.keys().next().value);
        const out = await p;
        if (out.status !== 200) kept.delete(key);
        return out;
    };
}

module.exports = { enabled, pageAddress, steerText, createOnce };
