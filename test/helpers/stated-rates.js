'use strict';
/**
 * Typed rate cards for stand-in model layers (USD per million tokens). A capped run sends a call only on a stated price
 * (a missing card is unknown and refused), so a stand-in that should run states one. One typical call (2000 tokens in,
 * 500 out) costs $0.0004 on fast, $0.004 on smart and $0.02 on every other tier.
 */
const STATED = Object.freeze({
    fast: Object.freeze({ input_usd_per_mtok: 0.1, output_usd_per_mtok: 0.4 }),
    smart: Object.freeze({ input_usd_per_mtok: 1, output_usd_per_mtok: 4 }),
    best: Object.freeze({ input_usd_per_mtok: 5, output_usd_per_mtok: 20 }),
});

/** The stated card for one tier. */
const statedRates = (tier) => STATED[tier] || STATED.best;

module.exports = { STATED, statedRates };
