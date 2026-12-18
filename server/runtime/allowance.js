'use strict';

// A 402 can also mean a hard run budget, a missing payer or no free capacity. Only the spent
// allowance permits a change of payer. Keep the older, message-only 402 for compatible servers.
function allowanceSpent(err) {
    if (!err || (err.status && err.status !== 402)) return false;
    if (err.upstreamCode) return err.upstreamCode === 'ai.allowance_spent';
    if (err.code === 'ai.allowance_spent') return true;
    return err.status === 402 && (!err.code || err.code === 'actor.provider.error')
        && /\bai\.allowance_spent\b|free AI allowance[^.]{0,80}\bspent\b/i.test(String(err.message || ''));
}

// Auto can use another road. A chosen model, credential, machine or private policy cannot.
const autoModel = (model) => !model || ['auto', 'openvibe', 'openvibe/auto'].includes(model);
const autoChoice = (choice) => !choice || (!choice.provider && !choice.target && autoModel(choice.model));
// Actor's own tier aliases implement Auto; an operator's pinned model is not a dynamic tier.
const autoTier = (tier, model) => tier !== 'private' && (autoModel(model) || ['openvibe/economy', 'openvibe/balanced', 'openvibe/fast'].includes(model));
// The model picked for this request replaces the default (including an explicit Auto).
const autoRoute = (tier, choice, defaultModel) => autoChoice(choice) && autoTier(tier, choice?.model || defaultModel);

module.exports = { allowanceSpent, autoModel, autoRoute };
