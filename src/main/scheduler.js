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

/** All jobs (for the "Scheduled" list in the window). */
function list() {
  return load().map(({ mail: m, ...job }) => ({ ...job, to: m?.to || '' }));
}

/** Schedule a message to be sent at `at` (ms since epoch). */
function scheduleSend(accountId, message, at) {
  const id = crypto.randomUUID();
  const dir = outbox(id);
  const attachments = (message.attachments || []).map((a, i) => {
    fs.mkdirSync(dir, { recursive: true });
    const name = a.name || path.basename(a.path);
    const copy = path.join(dir, `${i}-${safeFileName(name)}`);
    fs.copyFileSync(a.path, copy);
    return { path: copy, name };
  });
  load().push({ id, type: 'send', accountId, at, subject: message.subject || '', mail: { ...message, attachments } });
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

/** Run one due job. */
async function run(job) {
  if (job.type === 'send') {
    await mail.sendMail(job.accountId, job.mail);
    fs.rmSync(outbox(job.id), { recursive: true, force: true });
    listener({ type: 'sent', subject: job.subject });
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
      try {
        await run(job);
        jobs = jobs.filter((j) => j.id !== job.id);
      } catch (err) {
        job.at = Date.now() + 5 * 60 * 1000;
        job.error = err.message;
        listener({ type: 'error', subject: job.subject, error: err.message });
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
  const next = Math.min(...load().map((j) => j.at), Date.now() + 60 * 1000);
  timer = setTimeout(runDue, Math.max(1000, next - Date.now()));
}

/** Start the scheduler; `onEvent` receives { type, subject, ... }. */
function init(onEvent) {
  listener = onEvent;
  load();
  setTimeout(runDue, 5000); // let the window start first
}

module.exports = { init, list, scheduleSend, snooze, cancel };
