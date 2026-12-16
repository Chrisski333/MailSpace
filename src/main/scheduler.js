'use strict';
/**
 * "Send later" and "Remind me" (snooze).
 *
 * Jobs are kept in <userData>/scheduled.json so that they survive a restart;
 * jobs that became due while MailSpace was closed run at the next start.
 *
 *  - send:   { id, type:'send', accountId, at, mail, subject }
 *            Attachments are copied to <userData>/outbox/<id>/ because the
 *            original files might be moved or deleted in the meantime.
 *            With `undo: true` it is a message held back for "Undo send"
 *            (a few seconds, see takeBack()); those jobs are not shown in
 *            the "Scheduled" list. Keeping them here as well means that a
 *            held message is still sent when MailSpace is closed during the
 *            wait (at the next start).
 *  - snooze: { id, type:'snooze', accountId, at, messageId, folder, returnTo, subject }
 *            The message waits in the "Snoozed" folder and is moved back to
 *            `returnTo` (normally the inbox) as unread when it is due.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { app } = require('electron');
const mail = require('./mail');
const { safeFileName } = require('./filenames');

const file = () => path.join(app.getPath('userData'), 'scheduled.json');
const outbox = (id) => path.join(app.getPath('userData'), 'outbox', id);

let jobs = null;
let timer = null;
let running = false;
let listener = () => {};
/** Id of the job being run right now (it can no longer be taken back). */
let current = null;

function load() {
  if (jobs) return jobs;
  try { jobs = JSON.parse(fs.readFileSync(file(), 'utf8')); } catch { jobs = []; }
  return jobs;
}

function save() {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(jobs, null, 2), { mode: 0o600 });
  listener({ type: 'changed' });
}

/** All jobs (for the "Scheduled" list in the window); held messages are left out. */
function list() {
  return load().filter((j) => !j.undo).map(({ mail: m, ...job }) => ({ ...job, to: m?.to || '' }));
}

/**
 * Schedule a message to be sent at `at` (ms since epoch). With
 * `{ undo: true }` the message is only held back for "Undo send".
 * @returns {string} id of the job
 */
function scheduleSend(accountId, message, at, { undo = false } = {}) {
  const id = crypto.randomUUID();
  const dir = outbox(id);
  const attachments = (message.attachments || []).map((a, i) => {
    fs.mkdirSync(dir, { recursive: true });
    const name = a.name || path.basename(a.path);
    const copy = path.join(dir, `${i}-${safeFileName(name)}`);
    fs.copyFileSync(a.path, copy);
    return { path: copy, name };
  });
  load().push({ id, type: 'send', accountId, at, subject: message.subject || '', mail: { ...message, attachments }, ...(undo ? { undo: true } : {}) });
  save();
  arm();
  return id;
}

/**
 * Snooze a message: move it to the "Snoozed" folder and remember when it
 * should come back.
 */
async function snooze(accountId, folder, uid, at, { messageId, subject } = {}) {
  if (!messageId) throw Object.assign(new Error('This message has no Message-ID and cannot be snoozed.'), { code: 'NO_MESSAGE_ID' });
  const target = await mail.ensureFolder(accountId, mail.SNOOZE_FOLDER);
  await mail.moveMessage(accountId, folder, uid, target);
  load().push({ id: crypto.randomUUID(), type: 'snooze', accountId, at, messageId, folder: target, returnTo: folder, subject: subject || '' });
  save();
  arm();
}

/** Remove a job; for snoozed messages "cancel" means "return now". */
async function cancel(id) {
  const job = load().find((j) => j.id === id);
  if (!job) return;
  if (job.type === 'snooze') {
    job.at = 0;
    save();
    await runDue();
    return;
  }
  jobs = jobs.filter((j) => j.id !== id);
  fs.rmSync(outbox(id), { recursive: true, force: true });
  save();
}

/**
 * "Undo send": take a held message back before it is sent. Returns
 * { accountId, mail } so the composer can open it again, or null when it is
 * gone already (sent, being sent right now, or unknown). The copies of the
 * attachments stay in the outbox folder: the composer sends them from
 * there (old copies are removed at the next start, see cleanOutbox()).
 */
function takeBack(id) {
  const job = load().find((j) => j.id === id && j.type === 'send' && j.undo);
  if (!job || current === id) return null;
  jobs = jobs.filter((j) => j.id !== id);
  save();
  const attachments = (job.mail.attachments || []).map((a) => {
    let size = 0;
    try { size = fs.statSync(a.path).size; } catch { /* missing: shown as small */ }
    return { ...a, size };
  });
  return { accountId: job.accountId, mail: { ...job.mail, attachments } };
}

/** Are messages held back for "Undo send" right now? */
const hasHeld = () => load().some((j) => j.type === 'send' && j.undo);

/**
 * MailSpace is quitting: send the held messages now instead of after the
 * wait (the user pressed "Send" and expects them to go out).
 */
async function sendHeldNow() {
  for (const j of load()) if (j.type === 'send' && j.undo) j.at = 0;
  save();
  // A run in progress may skip the jobs just made due: wait and run again.
  for (let i = 0; i < 100 && running; i++) await new Promise((r) => setTimeout(r, 100));
  await runDue();
}

/**
 * Remove attachment copies of messages that are neither waiting nor were
 * taken back recently (older than a week).
 */
function cleanOutbox() {
  const root = path.join(app.getPath('userData'), 'outbox');
  let dirs = [];
  try { dirs = fs.readdirSync(root); } catch { return; }
  const waiting = new Set(load().map((j) => j.id));
  for (const d of dirs) {
    if (waiting.has(d)) continue;
    try {
      if (Date.now() - fs.statSync(path.join(root, d)).mtimeMs > 7 * 86400000) fs.rmSync(path.join(root, d), { recursive: true, force: true });
    } catch { /* try again next time */ }
  }
}

/** Run one due job. */
async function run(job) {
  if (job.type === 'send') {
    await mail.sendMail(job.accountId, job.mail);
    fs.rmSync(outbox(job.id), { recursive: true, force: true });
    listener({ type: 'sent', subject: job.subject, id: job.id, undo: !!job.undo });
  } else if (job.type === 'snooze') {
    const uid = await mail.findByMessageId(job.accountId, job.folder, job.messageId);
    if (uid != null) {
      const newUid = await mail.moveMessage(job.accountId, job.folder, uid, job.returnTo);
      // Graph and Gmail return the (possibly new) id; IMAP servers do not.
      const back = newUid ?? await mail.findByMessageId(job.accountId, job.returnTo, job.messageId).catch(() => null);
      if (back != null) await mail.setFlags(job.accountId, job.returnTo, back, { seen: false }).catch(() => {});
    }
    listener({ type: 'returned', subject: job.subject, accountId: job.accountId });
  }
}

/** Run all jobs that are due. Failed jobs are retried five minutes later. */
async function runDue() {
  if (running) return;
  running = true;
  try {
    for (const job of load().filter((j) => j.at <= Date.now())) {
      current = job.id;
      try {
        await run(job);
        jobs = jobs.filter((j) => j.id !== job.id);
      } catch (err) {
        job.at = Date.now() + 5 * 60 * 1000;
        job.error = err.message;
        // A held message that failed becomes an ordinary scheduled one, so
        // it shows up in the "Scheduled" list (retry or cancel there).
        delete job.undo;
        listener({ type: 'error', subject: job.subject, error: err.message, id: job.id });
      } finally {
        current = null;
      }
      save();
    }
  } finally {
    running = false;
    arm();
  }
}

/** Set the timer for the next due job (checked at least every minute). */
function arm() {
  clearTimeout(timer);
  if (stopped) return;
  const next = Math.min(...load().map((j) => j.at), Date.now() + 60 * 1000);
  timer = setTimeout(runDue, Math.max(1000, next - Date.now()));
}

/** Stop the timers (when the program ends, and in tests). */
let stopped = false;
function stop() {
  stopped = true;
  clearTimeout(timer);
  clearTimeout(startTimer);
}
let startTimer = null;

/** Start the scheduler; `onEvent` receives { type, subject, ... }. */
function init(onEvent) {
  listener = onEvent;
  load();
  cleanOutbox();
  stopped = false;
  startTimer = setTimeout(runDue, 5000); // let the window start first
}

module.exports = { init, list, scheduleSend, snooze, cancel, takeBack, hasHeld, sendHeldNow, stop };
