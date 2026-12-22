'use strict';
// link_terms: the registry linker as an Actor tool (plan-link-graph-1218 piece 6). It links a post's HTML or a
// message's text with the shared rules, reports the mentioned terms as DefinedTerm JSON-LD, skips the page's own
// subject, reuses the compiled registry, and fails cleanly when the registry does not answer usefully.
const assert = require('assert');
const tool = require('../server/runtime/tools/link_terms');

const TERMS = {
    version: 'reg-1',
    terms: [
        { id: 'connect', label: 'OpenVibe Connect', aliases: ['Connect'], url: 'https://connect.openvibe.link/', summary: 'Share one port', site: 'connect', kind: 'feature' },
        { id: 'whip', label: 'WHIP ingest', aliases: ['WHIP'], url: 'https://openvibe.live/docs/whip', summary: 'Publish with WHIP', site: 'live', kind: 'page' },
    ],
};

function fake(name, response = TERMS) {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        calls.push({ url: String(url), accept: init.headers && (init.headers.accept || init.headers.Accept), etag: init.headers && (init.headers['if-none-match'] || init.headers['If-None-Match']) });
        if (response === 'down') return new Response('nope', { status: 503 });
        if (response === 'bad') return Response.json({ nope: true });
        return Response.json(response);
    };
    return { calls, ctx: { config: { networkUrl: `https://${name}.test/` }, fetch: fetchImpl } };
}

function fakeStream(name, makeResponse) {
    return { ctx: { config: { networkUrl: `https://${name}.test/` }, fetch: async () => makeResponse() } };
}

(async () => {
    const f = fake('ok');
    const html = '<p>We use Connect here and again Connect.</p><blockquote><p>Connect said the quote</p></blockquote><pre>Connect</pre>';
    const out = await tool.run({ html }, f.ctx);
    assert.notStrictEqual(out.isError, true, out.text);
    assert.strictEqual(f.calls.length, 1);
    assert.strictEqual(f.calls[0].url, 'https://ok.test/api/v1/terms');
    assert.strictEqual(f.calls[0].accept, 'application/json');
    assert.strictEqual(out.data.html.match(/class="ov-term"/g).length, 1, 'the term links once per section');
    assert.ok(out.data.html.includes('<a class="ov-term" href="https://connect.openvibe.link/" data-ov-term="connect"'), 'links to the registry URL');
    assert.ok(out.data.html.includes('<blockquote><p>Connect said the quote</p></blockquote>'), 'quotes stay verbatim');
    assert.ok(out.data.html.includes('<pre>Connect</pre>'), 'code stays untouched');
    assert.deepStrictEqual(out.data.mentions, [{ '@type': 'DefinedTerm', name: 'OpenVibe Connect', url: 'https://connect.openvibe.link/', description: 'Share one port' }]);
    assert.deepStrictEqual(JSON.parse(out.text), out.data);

    await tool.run({ html: '<p>Connect</p>' }, f.ctx);
    assert.strictEqual(f.calls.length, 1, 'the compiled registry is reused until the five-minute TTL');

    const self = await tool.run({ html: '<p>Connect and WHIP</p>', self: 'connect' }, f.ctx);
    assert.ok(!self.data.html.includes('data-ov-term="connect"'), 'the page\'s own subject is not linked');
    assert.ok(self.data.html.includes('data-ov-term="whip"'));

    const t = await tool.run({ text: 'Connect then Connect then WHIP' }, f.ctx);
    assert.strictEqual(t.data.spans.map((s) => s.text).join(''), 'Connect then Connect then WHIP', 'text mode keeps every word');
    assert.deepStrictEqual(t.data.spans.filter((s) => s.term).map((s) => s.term.id), ['connect', 'whip'], 'links the mid-sentence Connect and WHIP once, not the sentence-opening Connect');
    assert.deepStrictEqual(t.data.mentions.map((m) => m.name), ['OpenVibe Connect', 'WHIP ingest']);

    assert.strictEqual((await tool.run({}, f.ctx)).isError, true, 'neither html nor text');
    assert.strictEqual((await tool.run({ html: 'x', text: 'y' }, f.ctx)).isError, true, 'both html and text');
    assert.strictEqual((await tool.run({ html: 'x'.repeat(60_001) }, f.ctx)).isError, true, 'oversized html');
    assert.strictEqual((await tool.run({ text: 'x'.repeat(10_001) }, f.ctx)).isError, true, 'oversized text');

    const bad = await tool.run({ html: '<p>Connect</p>' }, fake('bad', 'bad').ctx);
    assert.strictEqual(bad.isError, true);
    assert.match(bad.text, /unexpected document/);
    const down = await tool.run({ html: '<p>Connect</p>' }, fake('down', 'down').ctx);
    assert.strictEqual(down.isError, true);
    assert.match(down.text, /503/);

    const declared = await tool.run({ html: '<p>Connect</p>' }, fakeStream('declared', () => ({
        ok: true, status: 200, headers: new Headers({ 'content-length': String(2 * 1024 * 1024 + 1) }), body: null,
    })).ctx);
    assert.strictEqual(declared.isError, true, 'declared content length over the cap is refused');
    assert.match(declared.text, /more than/);

    let cancelled = false;
    const chunks = [];
    for (let i = 0; i < 12; i++) chunks.push(new Uint8Array(200 * 1024).fill(32));
    const streaming = await tool.run({ html: '<p>Connect</p>' }, fakeStream('stream', () => ({
        ok: true, status: 200, headers: new Headers(),
        body: new ReadableStream({
            pull(controller) { const next = chunks.shift(); if (next) controller.enqueue(next); else controller.close(); },
            cancel() { cancelled = true; },
        }),
    })).ctx);
    assert.strictEqual(streaming.isError, true, 'a streamed body over the cap is refused');
    assert.match(streaming.text, /more than/);
    assert.strictEqual(cancelled, true, 'the oversized stream is cancelled instead of drained');

    const manyTerms = { ...TERMS, terms: Array.from({ length: 10_001 }, (_, i) => ({ id: `t${i}`, label: `T${i}`, aliases: [], url: `https://openvibe.network/${i}` })) };
    const tooMany = await tool.run({ html: '<p>Connect</p>' }, fake('many', manyTerms).ctx);
    assert.strictEqual(tooMany.isError, true, 'term count over the cap is refused');
    assert.match(tooMany.text, /unexpected document/);

    const tooManyAliases = { ...TERMS, terms: [{ ...TERMS.terms[0], aliases: Array.from({ length: 33 }, (_, i) => `A${i}`) }] };
    const aliasOut = await tool.run({ html: '<p>Connect</p>' }, fake('aliases', tooManyAliases).ctx);
    assert.strictEqual(aliasOut.isError, true, 'alias count over the cap is refused');
    assert.match(aliasOut.text, /unexpected document/);

    const hugeLabel = { ...TERMS, terms: [{ ...TERMS.terms[0], label: 'L'.repeat(201) }] };
    const labelOut = await tool.run({ html: '<p>Connect</p>' }, fake('label', hugeLabel).ctx);
    assert.strictEqual(labelOut.isError, true, 'overlong term fields are refused before compile');
    assert.match(labelOut.text, /unexpected document/);

    console.log('link-terms-tool: HTML/text linking, DefinedTerm mentions, self skip, registry reuse, bounded responses and clean failures');
})().catch((err) => { console.error(err); process.exit(1); });
