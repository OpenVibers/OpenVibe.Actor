'use strict';

const { serviceFor, json, personOf } = require('./_openvibe');

const machine = (what) => ({ type: 'string', description: `the machine id (dev_…) from list_my_computers ${what}` });
const switchedOn = (ctx) => Boolean(ctx.config && ctx.config.computerFileCopy === true);

/**
 * Plan 129 (deliberately transfer a selected file between placements): one file from one of the person's computers
 * to another, behind ACTOR_COMPUTER_FILE_COPY (off by default). The file's bytes never reach the model; the answer
 * says only where it went and its size. The other computer's level decides as for any write: at "ask" the person
 * approves it there.
 */
module.exports = {
    name: 'computer_copy_file',
    description: 'Copy one file (at most 256 KB, text or not) from one of the person\'s computers to another of theirs, when they ask to move or hand a file over. You never see the file\'s content: read it first with computer_read if you need to. It never replaces a file: to_path must not exist yet. At level "ask" the person approves the write on the other computer.',
    input: { type: 'object', properties: { from: machine('the file is on'), from_path: { type: 'string', description: 'the file\'s full path there' }, to: machine('to copy it to'), to_path: { type: 'string', description: 'the full path for the copy (a new file)' } }, required: ['from', 'from_path', 'to', 'to_path'] },
    scope: 'person',
    needs: { files: 'write', network: false },   // plan 11c: the run's files and network settings gate it
    connector: 'computers',
    acts: true,
    costUsd: 0,
    timeoutMs: 300_000,   // four 64 KB reads and one write that may wait for the person's approval
    available: (ctx) => switchedOn(ctx) && Boolean(ctx.config.services && ctx.config.services.botUrl && personOf(ctx.requester)),
    async run(input, ctx) {
        // The list leaves it out with the switch off; a call that names it anyway (an old checkpoint, a stray call) too.
        if (!switchedOn(ctx)) return { text: json({ error: 'copying files between computers is off on this site' }), isError: true };
        const core = serviceFor(ctx);
        const person = personOf(ctx.requester);
        if (!core.pcs.enabled || !person) return { text: json({ error: 'computers are only for a signed-in person\'s task' }), isError: true };
        const data = await core.pcs.copy(person, input.from, input.from_path, input.to, input.to_path, { signal: ctx.signal });
        return data.error ? { text: json(data), isError: true } : { text: json({ copied: true, ...data }), data };
    },
};
