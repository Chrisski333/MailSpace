'use strict';
/**
 * Credentials for IMAP, POP3 and SMTP connections.
 */
const oauth = require('../oauth');

/** Build ImapFlow/Nodemailer compatible auth options for an account. */
async function authFor(account) {
  if (account.authType === 'oauth2') {
    // For OAuth2 the user name must be the address the token was issued for.
    return { user: account.username || account.email, accessToken: await oauth.getAccessToken(account) };
  }
  return { user: account.username || account.email, pass: account.secret };
}

module.exports = { authFor };
