'use strict';
// Text on the accent colour comes from Shared's --on-accent (the theme loader derives it for every theme). --accent-contrast
// is set by nothing: alone, its #fff fallback drew white words on the black theme's white accent, so the primary button
// and the selected chip were blank white shapes (Codex's UI notes #158 and #65, 12-08). It may only stand behind
// --on-accent.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', 'public');
const files = [];
(function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== 'vendor' && e.name !== 'node_modules') walk(p); } else if (/\.(css|js|html)$/.test(e.name)) files.push(p);
    }
})(root);
let uses = 0;
for (const f of files) {
    const s = fs.readFileSync(f, 'utf8');
    for (const m of s.matchAll(/var\(--accent-contrast\b/g)) {
        uses++;
        const before = s.slice(Math.max(0, m.index - 20), m.index);
        assert.ok(/var\(--on-accent,\s*$/.test(before), `${path.relative(root, f)}: --accent-contrast without --on-accent in front of it`);
    }
}
console.log(`on-accent: ${uses} accent-contrast use(s), each behind --on-accent`);
