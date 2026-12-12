'use strict';
/**
 * The four pages a person keeps their agents with, under one shared tab bar (12-12, the owner's phone on /me/agents:
 * "use shared tab system" for the old "Approvals · Memory · Skills" link line). The kit's tabs are plain links, so
 * each page draws the same bar with its own tab current; Approvals carries the count still waiting.
 */
const kit = require('openvibe-shared/kit');

const SECTIONS = Object.freeze([
    { key: 'agents', label: 'Agents', icon: 'robot', href: '/me/agents' },
    { key: 'approvals', label: 'Approvals', icon: 'shield', href: '/me/approvals' },
    { key: 'memory', label: 'Memory', icon: 'memory', href: '/memory' },
    { key: 'skills', label: 'Skills', icon: 'zap', href: '/skills' },
]);

/** The bar, with active current; waiting: how many approvals wait (a number, 0 hides the count). */
function agentsNav(active, { waiting = 0 } = {}) {
    const n = Number(waiting) || 0;
    return kit.tabs({
        items: SECTIONS.map((t) => ({ ...t, count: t.key === 'approvals' && n > 0 ? `${n} waiting` : '' })),
        active,
        label: 'Your agents',
    });
}

module.exports = { agentsNav, SECTIONS };
