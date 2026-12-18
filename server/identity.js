'use strict';

const { usernames } = require('openvibe-contracts');

// The fallback is for legacy package pins. Signed display names used to allow unrelated text.
function accountLabel(username, displayName) {
    if (!username) return null;
    if (usernames) return usernames.displayUsername(username, displayName);
    return typeof displayName === 'string' && /^[A-Za-z0-9_.-]+$/.test(displayName)
        && displayName.toLowerCase() === username.toLowerCase() ? displayName : username;
}

module.exports = { accountLabel };
