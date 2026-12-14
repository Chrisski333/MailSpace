'use strict';
/**
 * Large attachments as links (point 27 of the feature list, like
 * Thunderbird's "Filelink"): a file is uploaded to a storage service and
 * the message carries a link to it instead of the file. Many mail servers
 * refuse messages above 20-25 MB; links have no such limit.
 *
 * Services:
 *  - Nextcloud (and ownCloud): upload with WebDAV, public read-only share
 *    link through the sharing API (OCS). An app password is recommended.
 *  - WebDAV: upload into a folder; the link is the folder's public web
 *    address + file name (for own web servers).
 *  - OneDrive: Microsoft Graph, folder "MailSpace" in the user's drive,
 *    upload in parts, "anyone with the link can view" link.
 *  - Google Drive: Drive API with the narrow "drive.file" permission (only
 *    files MailSpace created itself), "anyone with the link" reader link.
 *
 * Passwords and refresh tokens are stored encrypted (store.js
 * saveFilelink); the window never receives them. All addresses are https
 * (http only for this computer itself).
 */
const fs = require('node:fs');
const path = require('node:path');

/** Permissions of the lasting sign-ins. */
const ONEDRIVE_SCOPE = 'https://graph.microsoft.com/Files.ReadWrite offline_access openid email';
const GDRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file openid email';
/** Part size of uploads in parts: a multiple of 320 KiB (OneDrive) and 256 KiB (Google). */
const CHUNK = 320 * 1024 * 32; // 10 MiB
/** Longest time for one request (an upload part included). */
const TIMEOUT_MS = 5 * 60 * 1000;

const fail = (message, code = 'FILELINK_FAILED') => Object.assign(new Error(message), { code, vars: { detail: message } });

/** fetch with a time limit; errors carry the service's answer. */
async function request(url, init = {}, fetchFn = globalThis.fetch) {
  let res;
  try {
    res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    throw fail(err.cause?.message || err.message);
  }
  return res;
}
async function ensureOk(res, what) {
  if (res.ok) return res;
  let detail = `HTTP ${res.status}`;
  const text = await res.text().catch(() => '');
  try { const j = JSON.parse(text); detail = j.error?.message || j.ocs?.meta?.message || detail; } catch { /* not JSON */ }
  if (res.status === 401 || res.status === 403) throw Object.assign(fail(`${what}: ${detail}`, 'FILELINK_AUTH'), {});
  throw fail(`${what}: ${detail}`);
}

/** Basic authentication header. */
const basic = (user, pass) => `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
/** A path segment of a URL (file and folder names). */
const seg = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
/** A file name made unique with the time, so an upload never replaces another one. */
function uploadName(name) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)}_${stamp}${name.slice(dot)}` : `${name}_${stamp}`;
}

/** The whole file as a stream for fetch (no copy in memory). */
function fileBody(file) {
  const { Readable } = require('node:stream');
  return Readable.toWeb(fs.createReadStream(file));
}

/** Read one part of a file. */
function readPart(fd, start, length) {
  const buf = Buffer.alloc(length);
  const n = fs.readSync(fd, buf, 0, length, start);
  return buf.subarray(0, n);
}

/* --- WebDAV and Nextcloud ----------------------------------------------- */

/** Create a folder (an existing one is fine). */
async function mkcol(url, auth, fetchFn) {
  const res = await request(url, { method: 'MKCOL', headers: { Authorization: auth } }, fetchFn);
  if (res.ok || res.status === 405) return; // 405: exists already
  await ensureOk(res, 'MKCOL');
}

/** PUT a file to a WebDAV address. */
async function davPut(url, file, auth, fetchFn, onProgress) {
  const size = fs.statSync(file).size;
  const res = await request(url, {
    method: 'PUT', headers: { Authorization: auth, 'Content-Length': String(size) }, body: fileBody(file), duplex: 'half'
  }, fetchFn);
  await ensureOk(res, 'Upload');
  onProgress(size, size);
}

async function uploadWebdav(service, file, name, fetchFn, onProgress) {
  if (!service.url || !service.publicUrl) throw fail('Upload address and public address are needed.', 'FILELINK_CONFIG');
  const auth = basic(service.user, service.secret);
  const target = uploadName(name);
  await davPut(`${service.url}/${seg(target)}`, file, auth, fetchFn, onProgress);
  return `${service.publicUrl}/${seg(target)}`;
}

async function uploadNextcloud(service, file, name, fetchFn, onProgress) {
  if (!service.url || !service.user) throw fail('Server address and user name are needed.', 'FILELINK_CONFIG');
  const auth = basic(service.user, service.secret);
  const folder = service.folder || 'MailSpace';
  const dav = `${service.url}/remote.php/dav/files/${seg(service.user)}`;
  // The folder, step by step ("MailSpace/Anhänge").
  let sub = '';
  for (const part of folder.split('/').filter(Boolean)) {
    sub += `/${seg(part)}`;
    await mkcol(`${dav}${sub}`, auth, fetchFn);
  }
  const target = uploadName(name);
  await davPut(`${dav}${sub}/${seg(target)}`, file, auth, fetchFn, onProgress);
  // Public link, read only (shareType 3 = public link, permissions 1 = read).
  const res = await request(`${service.url}/ocs/v2.php/apps/files_sharing/api/v1/shares?format=json`, {
    method: 'POST',
    headers: { Authorization: auth, 'OCS-APIRequest': 'true', Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ path: `/${folder}/${target}`, shareType: '3', permissions: '1' })
  }, fetchFn);
  await ensureOk(res, 'Share');
  const json = await res.json();
  const url = json?.ocs?.data?.url;
  if (!url) throw fail('The server returned no link.');
  return url;
}

/** Check the connection of a WebDAV or Nextcloud service (when it is saved). */
async function testDav(service, fetchFn = globalThis.fetch) {
  const auth = basic(service.user, service.secret);
  if (service.type === 'nextcloud') {
    if (!service.url || !service.user) throw fail('Server address and user name are needed.', 'FILELINK_CONFIG');
    const dav = `${service.url}/remote.php/dav/files/${seg(service.user)}`;
    let sub = '';
    for (const part of (service.folder || 'MailSpace').split('/').filter(Boolean)) {
      sub += `/${seg(part)}`;
      await mkcol(`${dav}${sub}`, auth, fetchFn);
    }
    return;
  }
  if (!service.url || !service.publicUrl) throw fail('Upload address and public address are needed.', 'FILELINK_CONFIG');
  const res = await request(service.url, { method: 'PROPFIND', headers: { Authorization: auth, Depth: '0' } }, fetchFn);
  await ensureOk(res, 'WebDAV');
}

/* --- OneDrive --------------------------------------------------------------- */

async function uploadOneDrive(token, file, name, fetchFn, onProgress) {
  const auth = { Authorization: `Bearer ${token}` };
  const size = fs.statSync(file).size;
  const target = uploadName(name);
  const session = await ensureOk(await request(
    `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${seg(target)}:/createUploadSession`,
    { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'rename' } }) },
    fetchFn), 'OneDrive');
  const { uploadUrl } = await session.json();
  const fd = fs.openSync(file, 'r');
  let item = null;
  try {
    for (let start = 0; start < size || (size === 0 && start === 0); start += CHUNK) {
      const part = readPart(fd, start, Math.min(CHUNK, size - start));
      // The upload address itself carries the permission (no token).
      const res = await ensureOk(await request(uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Length': String(part.length), 'Content-Range': `bytes ${start}-${start + part.length - 1}/${size}` },
        body: part
      }, fetchFn), 'OneDrive');
      onProgress(Math.min(size, start + part.length), size);
      if (res.status === 200 || res.status === 201) item = await res.json();
      if (size === 0) break;
    }
  } finally { fs.closeSync(fd); }
  if (!item?.id) throw fail('OneDrive did not confirm the upload.');
  const link = await ensureOk(await request(`https://graph.microsoft.com/v1.0/me/drive/items/${seg(item.id)}/createLink`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'view', scope: 'anonymous' })
  }, fetchFn), 'OneDrive');
  return (await link.json()).link?.webUrl;
}

/* --- Google Drive ------------------------------------------------------------ */

/** The folder "MailSpace" created by MailSpace (drive.file sees only its own files). */
async function gdriveFolder(token, name, fetchFn) {
  const auth = { Authorization: `Bearer ${token}` };
  const q = `name = '${name.replace(/'/g, "\\'")}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
  const found = await (await ensureOk(await request(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id)`, { headers: auth }, fetchFn), 'Google Drive')).json();
  if (found.files?.[0]?.id) return found.files[0].id;
  const created = await ensureOk(await request('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder' })
  }, fetchFn), 'Google Drive');
  return (await created.json()).id;
}

async function uploadGDrive(token, file, name, folderName, fetchFn, onProgress) {
  const auth = { Authorization: `Bearer ${token}` };
  const size = fs.statSync(file).size;
  const parent = await gdriveFolder(token, folderName || 'MailSpace', fetchFn);
  const start = await ensureOk(await request('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,webViewLink', {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Length': String(size) },
    body: JSON.stringify({ name: uploadName(name), parents: [parent] })
  }, fetchFn), 'Google Drive');
  const uploadUrl = start.headers.get('location');
  if (!uploadUrl) throw fail('Google Drive returned no upload address.');
  const fd = fs.openSync(file, 'r');
  let item = null;
  try {
    for (let at = 0; at < size || (size === 0 && at === 0); at += CHUNK) {
      const part = readPart(fd, at, Math.min(CHUNK, size - at));
      const res = await request(uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Length': String(part.length), ...(size ? { 'Content-Range': `bytes ${at}-${at + part.length - 1}/${size}` } : {}) },
        body: part
      }, fetchFn);
      // 308: part received, more to come.
      if (res.status !== 308) item = await (await ensureOk(res, 'Google Drive')).json();
      onProgress(Math.min(size, at + part.length), size);
      if (size === 0) break;
    }
  } finally { fs.closeSync(fd); }
  if (!item?.id) throw fail('Google Drive did not confirm the upload.');
  await ensureOk(await request(`https://www.googleapis.com/drive/v3/files/${seg(item.id)}/permissions`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'reader', type: 'anyone' })
  }, fetchFn), 'Google Drive');
  return item.webViewLink || `https://drive.google.com/file/d/${seg(item.id)}/view`;
}

/* --- Entry point --------------------------------------------------------------- */

/** Access tokens of OneDrive / Google Drive services: id -> { token, expires }. */
const tokens = new Map();

/**
 * Upload a file and return its link.
 * @param {object} service the service with its secret (store.getFilelink)
 * @param {string} file path of the file
 * @param {object} deps { refresh(provider, refreshToken, scope) -> {accessToken, refreshToken, expires},
 *                        saveSecret(newRefreshToken), fetch?, onProgress?(done, total) }
 * @returns {Promise<{url: string, name: string, size: number}>}
 */
async function upload(service, file, deps) {
  const fetchFn = deps.fetch || globalThis.fetch;
  const onProgress = deps.onProgress || (() => {});
  const name = path.basename(file);
  const size = fs.statSync(file).size;
  let url;
  if (service.type === 'nextcloud') url = await uploadNextcloud(service, file, name, fetchFn, onProgress);
  else if (service.type === 'webdav') url = await uploadWebdav(service, file, name, fetchFn, onProgress);
  else {
    const provider = service.type === 'onedrive' ? 'microsoft' : 'google';
    const scope = service.type === 'onedrive' ? ONEDRIVE_SCOPE : GDRIVE_SCOPE;
    let token = tokens.get(service.id);
    if (!token || token.expires < Date.now()) {
      if (!service.secret) throw fail('Please sign in to the service again (Settings).', 'FILELINK_AUTH');
      const fresh = await deps.refresh(provider, service.secret, scope);
      if (fresh.refreshToken && fresh.refreshToken !== service.secret) deps.saveSecret(fresh.refreshToken);
      token = { token: fresh.accessToken, expires: fresh.expires };
      tokens.set(service.id, token);
    }
    url = service.type === 'onedrive'
      ? await uploadOneDrive(token.token, file, name, fetchFn, onProgress)
      : await uploadGDrive(token.token, file, name, service.folder, fetchFn, onProgress);
  }
  if (!url) throw fail('The service returned no link.');
  return { url, name, size };
}

module.exports = { upload, testDav, uploadName, ONEDRIVE_SCOPE, GDRIVE_SCOPE, CHUNK };
