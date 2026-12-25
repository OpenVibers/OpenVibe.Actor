'use strict';
// link_terms is wired to the shared server-side linker (openvibe-shared/ov-terms-linker, which has its own long
// test): it reads Network's registry once, says the page's own subject, keeps a private page unchanged, caps a
// plain-text message at one link, and reports a registry that never answered as an error, not as "nothing to link".
const assert = require('assert');
const tool = require('../server/runtime/tools/link_terms');

const TERMS = {
    version: 'reg-1',
    count: 2,
    terms: [
        { id: 'connect', label: 'OpenVibe Connect', aliases: ['Connect'], url: 'https://connect.openvibe.link/', summary: 'Share one port', site: 'connect', kind: 'feature' },
        { id: 'whip', label: 'WHIP ingest', aliases: ['WHIP'], url: 'https://openvibe.live/docs/whip', summary: 'Publish with WHIP', site: 'live', kind: 'page' },
    ],
};

function fake(name, up = true) {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        calls.push({ url: String(url), ua: init.headers && init.headers['User-Agent'] });
        return up ? Response.json(TERMS) : new Response('nope', { status: 503 });
    };
    return { calls, ctx: { config: { networkUrl: `https://${name}.test`, networkInternalUrl: `http://${name}.internal:4000` }, fetch: fetchImpl, log: { warn() {} } } };
}

const FILL = ' and then some more plain words'.repeat(12);

(async () => {
    const f = fake('ok');
    const [out, again] = await Promise.all([
        tool.run({ html: `<p>We use Connect${FILL} and WHIP, see https://connect.openvibe.link/Connect</p>`, self: 'whip' }, f.ctx),
        tool.run({ html: '<p>Connect</p>' }, f.ctx),
    ]);
    assert.notStrictEqual(out.isError, true, out.text);
    assert.notStrictEqual(again.isError, true, again.text);
    assert.deepStrictEqual(f.calls, [{ url: 'http://ok.internal:4000/api/v1/terms', ua: 'OpenVibe.actor terms-linker' }], 'one shared registry read, on the internal URL');
    assert.strictEqual(out.data.html.match(/class="ov-term"/g).length, 1);
    assert.ok(out.data.html.includes('data-ov-term="connect"'));
    assert.ok(!out.data.html.includes('data-ov-term="whip"'), 'the page\'s own subject is not linked');
    assert.ok(out.data.html.endsWith('see https://connect.openvibe.link/Connect</p>'), 'a raw URL stays byte for byte');
    assert.deepStrictEqual(out.data.mentions, [{ '@type': 'DefinedTerm', name: 'OpenVibe Connect', url: 'https://connect.openvibe.link/', description: 'Share one port' }]);

    const priv = `<p>We use Connect${FILL} and WHIP</p>`;
    assert.deepStrictEqual((await tool.run({ html: priv, public: false }, f.ctx)).data, { html: priv, mentions: [] }, 'a private page is unchanged');

    const msg = await tool.run({ text: `try <b> it: we use Connect${FILL} and WHIP` }, f.ctx);
    assert.strictEqual(msg.data.html.match(/class="ov-term"/g).length, 1, 'a message gets at most one link');
    assert.ok(msg.data.html.startsWith('try &lt;b&gt; it'), 'message text is escaped');
    assert.strictEqual(f.calls.length, 1, 'the compiled registry is reused');

    const down = await tool.run({ html: '<p>Connect</p>' }, fake('down', false).ctx);
    assert.strictEqual(down.isError, true, 'a registry that never answered is an error');
    assert.match(down.text, /unavailable/);
    assert.strictEqual((await tool.run({ html: 'x', text: 'y' }, f.ctx)).isError, true, 'both html and text');

    console.log('link-terms-tool: wired to the shared linker (internal registry URL, self, private, short message, registry down)');
})().catch((err) => { console.error(err); process.exit(1); });
