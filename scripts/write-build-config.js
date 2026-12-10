'use strict';
/**
 * Writes src/main/build-config.json for release builds (called by the
 * GitHub workflow). The OAuth client ids come from the repository's
 * Actions variables/secrets - they are never stored in the repository:
 *
 *   MAILSPACE_MS_CLIENT_ID          (variable) Microsoft Entra application id
 *   MAILSPACE_GOOGLE_CLIENT_ID      (variable) Google OAuth client id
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
let failed = false;
for (const [key, env] of Object.entries(SOURCES)) {
  const value = String(process.env[env] || '').trim();
  if (!value) { console.log(`${env}: not set`); continue; }
  if (!FORMATS[key].test(value)) { console.error(`${env}: invalid format`); failed = true; continue; }
  config[key] = value;
  console.log(`${env}: set`);
}
if (failed) process.exit(1);
const file = path.join(__dirname, '..', 'src', 'main', 'build-config.json');
fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
console.log(`Wrote ${path.relative(process.cwd(), file)} with ${Object.keys(config).length} value(s).`);
