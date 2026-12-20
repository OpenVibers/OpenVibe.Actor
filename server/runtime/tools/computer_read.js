'use strict';

const { serviceFor, json, personOf } = require('./_openvibe');

const machine = { type: 'string', description: 'the machine id (dev_…) from list_my_computers' };

module.exports = {
    name: 'computer_read',
    description: 'Read a file on one of the person\'s computers, as text (64 KB at a time; offset reads further).',
    input: { type: 'object', properties: { machine, path: { type: 'string' }, offset: { type: 'integer' } }, required: ['machine', 'path'] },
    scope: 'person',
    needs: { files: 'read', network: false },   // plan 11c: the run's files and network settings gate it
    connector: 'computers',
    costUsd: 0,
    timeoutMs: 20_000,
    available: (ctx) => Boolean(ctx.config && ctx.config.services && ctx.config.services.botUrl && personOf(ctx.requester)),
    async run(input, ctx) {
        const core = serviceFor(ctx);
        const person = personOf(ctx.requester);
        if (!core.pcs.enabled || !person) return { text: json({ error: 'computers are only for a signed-in person\'s task' }), isError: true };
        const data = await core.pcs.read(person, input.machine, input.path, { offset: input.offset, signal: ctx.signal });
        // The file by name (its watching label when the machine sends one, else its basename), for the Now card.
        // The name rides as watching, apart from sources: a local path is not a URL citation.
        const label = data && !data.error ? ((data.watching && data.watching.label) || String(input.path || '').split(/[\\/]/).pop() || '') : '';
        return { text: json(data), data, sources: [], watching: label ? { surface: 'file', label, detail: '' } : null };
    },
};
