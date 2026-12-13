'use strict';
// Touch targets on Actor's tasks (12-13, Codex's notes #725/#726): the filters and the strategy choices are 44 px tall
// on a coarse pointer (they were 40).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'actor.css'), 'utf8');
assert.ok(/@media \(pointer: coarse\) \{ \.tk-chip, \.mode span \{ min-height: 44px; \} \}/.test(css), 'filters and strategy choices reach 44 px on touch');
console.log('touch-44: the task filters and strategy choices are 44 px on touch');
