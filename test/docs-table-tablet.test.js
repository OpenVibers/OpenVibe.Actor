'use strict';
// Tables above a phone keep their words whole (2026-11-28, a tablet sweep of every site): the API reference at 820 px
// gave Capability 66 px ("actor. / task.c / reate") and broke routes inside a path, because every cell and code could
// break anywhere. Above 640 px a table's cells break only between words; on a phone the cards (2026-11-01) stay.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'actor.css'), 'utf8');
assert.ok(/@media \(min-width: 641px\) \{\n    \.page \.table-wrap :is\(td, th\), \.page \.table-wrap td code \{ overflow-wrap: normal; \}\n\}/.test(css), 'above a phone: words stay whole in tables');
assert.ok(css.includes('@media (max-width: 640px) {\n    .table-wrap:has(> table thead th:nth-child(3)):has(> table td[data-label]) { overflow: visible; }'), 'the phone cards are unchanged');
console.log('docs-table-tablet: tables above a phone keep their words whole');
