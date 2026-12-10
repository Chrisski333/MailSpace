'use strict';
/**
 * Writes src/main/build-config.json for release builds (called by the
 * GitHub workflow). The OAuth client ids come from the repository's
 * Actions variables/secrets - they are never stored in the repository:
 *
 *   MAILSPACE_MS_CLIENT_ID          (variable or secret) Microsoft Entra application id
 *   MAILSPACE_GOOGLE_CLIENT_ID      (variable or secret) Google OAuth client id
 *   MAILSPACE_GOOGLE_CLIENT_SECRET  (secret)   Google "secret" of the desktop client
 *
 * Values with a wrong format are rejected, so a typo cannot end up in a
 * release. The values themselves are never printed.
 */
const fs = require('node:fs');
const path = require('node:path');

const FORMATS = {
  microsoftClientId: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  googleClientId: /^[\w-]+\.apps\.googleusercontent\.com$/,
  googleClientSecret: /^[\w-]{10,100}$/
};
const SOURCES = {
  microsoftClientId: 'MAILSPACE_MS_CLIENT_ID',
  googleClientId: 'MAILSPACE_GOOGLE_CLIENT_ID',
  googleClientSecret: 'MAILSPACE_GOOGLE_CLIENT_SECRET'
};

const config = {};
// A Google secret without its client id cannot be used.
if (!String(process.env.MAILSPACE_GOOGLE_CLIENT_ID || '').trim()) delete process.env.MAILSPACE_GOOGLE_CLIENT_SECRET;
let failed = false;
for (const [key, env] of Object.entries(SOURCES)) {
  const value = String(process.env[env] || '').trim();
  if (!value) {
    // "::warning::" shows up in the summary of the workflow run, so a
    // release without built-in sign-in does not go unnoticed.
    console.log(`::warning::${env} is not set - this build has no built-in value for it.`);
    continue;
  }
  if (!FORMATS[key].test(value)) { console.error(`${env}: invalid format`); failed = true; continue; }
  config[key] = value;
  console.log(`${env}: set`);
}
if (failed) process.exit(1);
const file = path.join(__dirname, '..', 'src', 'main', 'build-config.json');
fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
console.log(`Wrote ${path.relative(process.cwd(), file)} with ${Object.keys(config).length} value(s).`);
