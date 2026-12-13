'use strict';
/**
 * Which backend an account uses, and the few facts about the backends the
 * main process needs without loading them (they run in the account
 * processes, see workers/account-service.js).
 */

/** Backend name of an account: the API it uses, else its protocol. */
function backendName(account) {
  return account.api === 'graph' || account.api === 'gmail' ? account.api : (account.protocol === 'pop3' ? 'pop3' : 'imap');
}

/**
 * Fixed facts per backend: `TRASH` is the trash folder of the APIs, used
 * when the folder list does not name one (see mail.deleteMessage).
 * Must match the backends' own exports (checked by the tests).
 */
const META = {
  imap: { name: 'imap', TRASH: undefined },
  pop3: { name: 'pop3', TRASH: undefined },
  graph: { name: 'graph', TRASH: 'deleteditems' },
  gmail: { name: 'gmail', TRASH: 'TRASH' }
};

module.exports = { backendName, META };
