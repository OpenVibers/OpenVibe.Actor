'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Build the prefixes rather than storing the forbidden spelling in this test itself.
const prefixes = ['home', 'Users'].map(name => Buffer.from('/' + name + '/'));
const hasHomePath = bytes => prefixes.some(prefix => bytes.includes(prefix));

// A path to a developer's machine is not a portable test dependency.
for (const prefix of prefixes) {
    assert.equal(hasHomePath(Buffer.concat([Buffer.from('require("'), prefix, Buffer.from('example/browser.js")')])), true);
}
assert.equal(hasHomePath(Buffer.from('require("./helpers/browser.js")')), false);
assert.equal(hasHomePath(Buffer.from('require("openvibe-shared/browser-harness")')), false);
assert.equal(hasHomePath(Buffer.from('browser home page')), false);

const root = __dirname;
const failures = [];
function scan(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const filename = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            scan(filename);
        } else if (entry.isFile() || entry.isSymbolicLink()) {
            // Inspect a link's spelling, not its target: do not read outside the test tree.
            const bytes = entry.isSymbolicLink() ? Buffer.from(fs.readlinkSync(filename)) : fs.readFileSync(filename);
            if (hasHomePath(bytes)) failures.push(path.relative(root, filename).split(path.sep).join('/'));
        }
    }
}
scan(root);

if (failures.length) {
    console.error('Tests must not name a developer home folder:');
    for (const filename of failures.sort()) console.error('test/' + filename);
    process.exitCode = 1;
} else {
    console.log('test source portability: no developer home folder references');
}
