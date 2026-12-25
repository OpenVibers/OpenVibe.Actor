'use strict';
/**
 * The Feed Source's one outbound read (plan new 124): Network's public Feed, newest posts first. It goes only to the
 * configured Network base, on a fixed path with fixed parameters; nothing from a card, a task or a model reaches the
 * address. No credentials go with it (no one's token, no cookie), so only public cards come back; a redirect is
 * refused, the read gives up after 8 s and an answer over 1 MB is refused as it streams in (readBounded). Only the items array goes on, and
 * service.js checks each card as feed.item@1 before anything is stored.
 */
const LIMIT = 50;
const MAX_BYTES = 1024 * 1024;
const TIMEOUT_MS = 8000;
function feedUrl(networkUrl) {
    const base = new URL(String(networkUrl || ''));
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
        throw new Error('Fabric Feed Source needs a plain Network base');
    }
    return `${base.origin}${base.pathname.replace(/\/+$/, '')}/api/v1/feed?kind=post&limit=${LIMIT}`;
}
const drop = async (r) => { try { if (r.body && typeof r.body.cancel === 'function') await r.body.cancel(); } catch { /* already closed */ } };
/**
 * The answer is read chunk by chunk and counted as it comes: past MAX_BYTES the stream is cancelled at once, so an
 * answer without a length (or with a false one) never sits whole in memory before it is refused.
 */
async function readBounded(r) {
    if (!r.body || typeof r.body.getReader !== 'function') throw new Error('Fabric Feed Source read has no body');
    const reader = r.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BYTES) {
            try { await reader.cancel(); } catch { /* already closed */ }
            throw new Error('Fabric Feed Source read answered too much');
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    return Buffer.concat(chunks, size).toString('utf8');
}
function createFeedReader({ fetchImpl = globalThis.fetch, networkUrl }) {
    return async function readFeed() {
        const r = await fetchImpl(feedUrl(networkUrl), {
            method: 'GET', headers: { Accept: 'application/json' }, credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!r.ok) { await drop(r); throw new Error(`Fabric Feed Source read answered ${r.status}`); }
        const size = Number(r.headers && typeof r.headers.get === 'function' ? r.headers.get('content-length') : 0) || 0;
        if (size > MAX_BYTES) { await drop(r); throw new Error('Fabric Feed Source read answered too much'); }
        const body = JSON.parse(await readBounded(r));
        return Array.isArray(body && body.items) ? body.items.slice(0, LIMIT) : [];
    };
}
module.exports = { createFeedReader, feedUrl, readBounded, LIMIT, MAX_BYTES };
