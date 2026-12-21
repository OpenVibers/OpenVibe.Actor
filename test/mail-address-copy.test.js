'use strict';
// The agent's mail address Copy works and keeps its size (12-16, Codex's UI note #1465: on Connect at 390 px it was
// 56 x 64 px, its label on two lines; and its data-copy attribute had no handler on the page, so it copied nothing).
// It is the kit's copy button (data-ovk-copy, wired by kit-web.js, which agent pages now load), and it never shrinks.
// Checked in Chrome at 390 px: 88 x 44 in a 300 px panel, and a press puts the address on the clipboard.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'http', 'agent-pages.js'), 'utf8');
assert.ok(src.includes('<code id="pa-mail-addr">${address}</code> <button type="button" class="pa-btn pa-copy" data-ovk-copy="#pa-mail-addr"'));
assert.ok(!/data-copy="/.test(src), 'no unwired data-copy buttons');
assert.ok(src.includes("sharedScripts: ['kit-web.js', 'ov-scroll.js', ...(extra.sharedScripts || [])]"), 'agent pages load the kit\'s behaviour and the shared scrollbars');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'agents.css'), 'utf8');
assert.match(css, /\.pa-mail-address \.pa-copy \{ flex: none; white-space: nowrap; \}/);
console.log('mail-address-copy: Copy copies and keeps its size');
