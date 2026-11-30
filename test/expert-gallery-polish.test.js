'use strict';
// openvibe.expert on a phone (11-30 audit): a face's glyph fills at least 40 % of its tile (it measured 40 % at 56 %
// of the tile, the wallet's own margins), the try button's glyph is a glyph beside words (18 px, not 14), and a trail
// of one crumb (the page's own name, already its title) is not drawn.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
assert.match(read('public/css/agents.css'), /\.ac-face svg \{ width: 62%; height: 62%;/, 'a face glyph at 62 % of its tile');
assert.match(read('public/css/experts.css'), /\.ex-try svg \{ width: 18px; height: 18px; flex: none; \}/, 'the try glyph at 18 px');

// Drawn for real: a page with one crumb has no trail; a page two deep has one that leads back.
const { renderPage, html } = require('../server/render/layout');
const draw = (crumbs) => String(renderPage({ title: 'Experts', path: '/experts', viewer: null, config: {}, body: html`<h1>Experts</h1>`, crumbs }));
assert.ok(!draw([{ label: 'Experts' }]).includes('class="crumbs"'), 'one crumb: no trail over the title');
assert.ok(!draw([]).includes('class="crumbs"'), 'no crumbs: no trail');
const deep = draw([{ label: 'Experts', href: '/experts' }, { label: 'Budget coach' }]);
assert.ok(deep.includes('<nav class="crumbs" aria-label="Breadcrumbs"><a href="/experts">Experts</a> / Budget coach</nav>'), 'two deep: the trail leads back');
console.log('expert gallery: faces fill their tiles, the try glyph is 18 px, no one-crumb trail');
