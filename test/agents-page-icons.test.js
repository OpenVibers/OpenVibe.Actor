'use strict';
// openvibe.actor/agents on a phone (11-30 audit): each way's glyph fills at least 40 % of its 44 px tile (24 px drew
// 38 %, the glyphs' own margins; 28 px draws about 44 %), and the footer's API path is 12 px, not 11.4.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'actor.css'), 'utf8');
assert.match(css, /\.aw-ic svg \{ width: 28px; height: 28px; \}/, 'a way glyph at 28 px in its 44 px tile');
assert.match(css, /\.aw-ic \{ display: grid; place-items: center; width: 44px; height: 44px;/, 'the tile stays 44 px');
assert.match(css, /\.aw-foot code \{ font-size: 12px; \}/, 'no text under 12 px');
console.log('agents page: way glyphs fill their tiles, no text under 12 px');
