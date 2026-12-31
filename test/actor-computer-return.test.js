'use strict';
// The return from Add changes the offered form values only. No account or machine is needed.
const assert = require('node:assert/strict');
const { render } = require('../server/day/page');
const id = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2A';
const old = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2B';
for (const computer of [{kind:'none'}, {kind:'openvibe'}, {kind:'link',machine_id:old}]) {
    const actor = {name:'Example', computer:Object.freeze(computer), caps:{}, brain:'auto'};
    for (const machine of [id, undefined, '', [id], id.slice(0,-1), id+'X', 'bad']) {
        const html = render({actor}, {machine});
        const selected = [...html.matchAll(/name="kind" value="([^"]+)" checked/g)].map(m => m[1]);
        assert.deepEqual(selected, [machine === id ? 'link' : computer.kind], 'only a returned device id opens Your computer');
        assert.equal(html.match(/data-ov-machines[^>]*data-value="([^"]*)"/)[1], machine === id ? id : computer.machine_id || '');
        assert.equal(actor.computer, computer, 'selection is not a saved change');
    }
}
console.log('actor-computer-return: display only, all three saved choices and malformed query controls passed');
