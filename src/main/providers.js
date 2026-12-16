'use strict';
/**
 * Provider presets.
 *
 * Each preset describes the default server settings for a well-known mail
 * provider so that the user only has to enter an e-mail address (and a
 * password or an OAuth2 sign-in). Generic IMAP / POP3 accounts and on-premise
 * Microsoft Exchange servers use the "custom" style presets, where the user
 * supplies host names and ports manually. JMAP accounts (protocol 'jmap')
 * need no SMTP server: JMAP sends messages itself (backends/jmap.js).
 *
 * NOTE: No personal data or credentials are stored here - only public,
 * documented server host names of the providers.
 */

/** @typedef {{host:string, port:number, secure:boolean}} ServerConfig */

const PROVIDERS = {
  gmail: {
    label: 'Gmail',
    protocol: 'imap',
    // Gmail supports OAuth2 (XOAUTH2) and app passwords.
    auth: ['oauth2', 'password'],
    oauthProvider: 'google',
    incoming: { host: 'imap.gmail.com', port: 993, secure: true },
    smtp: { host: 'smtp.gmail.com', port: 465, secure: true }
  },
  outlook: {
    label: 'Outlook.com / Hotmail',
    protocol: 'imap',
    // Microsoft switched off password (basic) authentication for Outlook.com
    // on 16 September 2024 and recommends OAuth2. Whether app passwords still
    // work is not documented officially (users report that they stopped
    // working), so they remain available as a fallback with a warning.
    auth: ['oauth2', 'password'],
    oauthProvider: 'microsoft',
    incoming: { host: 'outlook.office365.com', port: 993, secure: true },
    smtp: { host: 'smtp-mail.outlook.com', port: 587, secure: false }
  },
  exchange: {
    label: 'Microsoft Exchange (Microsoft 365)',
    protocol: 'imap',
    // Exchange Online switched off basic authentication for IMAP/POP in
    // 2022, so only OAuth2 is offered.
    auth: ['oauth2'],
    oauthProvider: 'microsoft',
    incoming: { host: 'outlook.office365.com', port: 993, secure: true },
    smtp: { host: 'smtp.office365.com', port: 587, secure: false }
  },
  exchangeServer: {
    label: 'Microsoft Exchange Server (on-premises)',
    protocol: 'imap',
    // On-premise Exchange servers expose IMAP/SMTP; host names are
    // organisation specific and must be entered by the user.
    auth: ['password'],
    custom: true,
    incoming: { host: '', port: 993, secure: true },
    smtp: { host: '', port: 587, secure: false }
  },
  icloud: {
    label: 'iCloud Mail',
    protocol: 'imap',
    // iCloud requires an app-specific password.
    auth: ['password'],
    incoming: { host: 'imap.mail.me.com', port: 993, secure: true },
    smtp: { host: 'smtp.mail.me.com', port: 587, secure: false }
  },
  imap: {
    label: 'IMAP (other provider)',
    protocol: 'imap',
    auth: ['password'],
    custom: true,
    incoming: { host: '', port: 993, secure: true },
    smtp: { host: '', port: 465, secure: true }
  },
  fastmail: {
    label: 'Fastmail (JMAP)',
    protocol: 'jmap',
    // Fastmail lets third-party programs use JMAP with an API token
    // (Settings > Privacy & Security > Integrations > API tokens). The
    // token goes into the password field and is sent as "Bearer" token.
    auth: ['token'],
    incoming: { host: 'api.fastmail.com', port: 443, secure: true },
    smtp: { host: '', port: 0, secure: true }
  },
  jmap: {
    label: 'JMAP (other provider)',
    protocol: 'jmap',
    // Any JMAP server (Stalwart, Cyrus, Apache James, ...): server name or
    // URL of the session resource, user name and password or API token.
    auth: ['password', 'token'],
    custom: true,
    incoming: { host: '', port: 443, secure: true },
    smtp: { host: '', port: 0, secure: true }
  },
  pop3: {
    label: 'POP3 (other provider)',
    protocol: 'pop3',
    auth: ['password'],
    custom: true,
    incoming: { host: '', port: 995, secure: true },
    smtp: { host: '', port: 465, secure: true }
  }
};

/**
 * Try to guess a provider preset from the domain part of an address.
 * @param {string} email
 * @returns {string|null} provider key
 */
function guessProvider(email) {
  const domain = String(email || '').split('@')[1]?.toLowerCase() || '';
  if (['gmail.com', 'googlemail.com'].includes(domain)) return 'gmail';
  if (/^(outlook|hotmail|live|msn)\.[a-z.]+$/.test(domain)) return 'outlook';
  if (['icloud.com', 'me.com', 'mac.com'].includes(domain)) return 'icloud';
  if (['fastmail.com', 'fastmail.fm', 'fastmail.de', 'messagingengine.com'].includes(domain)) return 'fastmail';
  return null;
}

module.exports = { PROVIDERS, guessProvider };
