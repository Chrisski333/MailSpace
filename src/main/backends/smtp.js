'use strict';
/**
 * Sending through SMTP (used by the IMAP and POP3 backends).
 */
const nodemailer = require('nodemailer');
const { authFor } = require('./auth');

/** Create a Nodemailer transport for the account's outgoing server. */
async function transportFor(account) {
  const auth = await authFor(account);
  return nodemailer.createTransport({
    host: account.smtp.host,
    port: Number(account.smtp.port),
    secure: !!account.smtp.secure,
    requireTLS: !account.smtp.secure, // force STARTTLS on port 587
    auth: auth.accessToken ? { type: 'OAuth2', user: auth.user, accessToken: auth.accessToken } : auth
  });
}

/** Send a Nodemailer message object. */
async function send(account, message) {
  await (await transportFor(account)).sendMail(message);
}

/** Check that the server accepts the credentials. */
async function verify(account) {
  await (await transportFor(account)).verify();
}

module.exports = { send, verify };
