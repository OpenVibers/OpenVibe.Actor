'use strict';
// Colours come from the theme's own tokens (12-13, Codex's Bright sweep, UI notes #924 #925 #930: text at 1.18:1 because
// var(--text, #e8ecf3), var(--muted, …) and var(--surface, …) name tokens no theme sets, so their dark-theme fallbacks
// showed in every theme). Themes set --text-primary, --text-secondary, --text-muted and --bg-card; no stylesheet here
// reads --text, --muted or --surface.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', 'public');
const files = [];
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!/node_modules|vendor/.test(p)) walk(p); } else if (e.name.endsWith('.css')) files.push(p);
});
walk(root);
const bad = [];
files.forEach((f) => {
    const css = fs.readFileSync(f, 'utf8');
    const m = css.match(/var\(--(?:text|muted|surface)[,)]/g);
    if (m) bad.push(`${path.relative(root, f)}: ${m.length}`);
});
assert.deepStrictEqual(bad, [], `tokens no theme sets:\n${bad.join('\n')}`);
console.log(`theme-tokens: ${files.length} stylesheets read only the theme's own colour tokens`);
