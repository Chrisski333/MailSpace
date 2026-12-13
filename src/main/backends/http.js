'use strict';
/**
 * fetch() with time limits that catch connections that hang, but never cut
 * off work that is merely slow (bad mobile connection, big attachments):
 *
 *  - The answer (status line and headers) must arrive within
 *    ANSWER_TIMEOUT - plus the time an upload of the request body may take
 *    at UPLOAD_MIN_RATE bytes per second (sending a mail with attachments).
 *  - The body is read completely here and only given up when NO data
 *    arrived for IDLE_TIMEOUT; there is no limit for the whole download.
 *
 * Used by the Microsoft Graph and Gmail API backends. A request that runs
 * into a limit fails with a TimeoutError (mail.js treats it like a missing
 * connection and falls back to the local cache).
 */

const ANSWER_TIMEOUT = 60 * 1000;
const IDLE_TIMEOUT = 60 * 1000;
const UPLOAD_MIN_RATE = 10 * 1024;

const timeoutError = () => Object.assign(new Error('The server did not answer in time.'), { name: 'TimeoutError', code: 'ETIMEDOUT' });

/** Size of a request body in bytes (strings, Buffers, typed arrays). */
function sizeOf(body) {
  if (body == null) return 0;
  if (typeof body === 'string') return Buffer.byteLength(body);
  return body.byteLength ?? body.length ?? 0;
}

/**
 * Like fetch(url, init), but with the time limits above. Returns a normal
 * Response whose body has already been received completely.
 * @param {string} url
 * @param {RequestInit} init
 * @param {{answer?: number, idle?: number}} [limits] smaller limits (tests)
 * @returns {Promise<Response>}
 */
async function timedFetch(url, init = {}, { answer = ANSWER_TIMEOUT, idle = IDLE_TIMEOUT } = {}) {
  const controller = new AbortController();
  let timer = null;
  const arm = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(timeoutError()), ms);
  };
  try {
    arm(answer + Math.round((sizeOf(init.body) / UPLOAD_MIN_RATE) * 1000));
    const res = await fetch(url, { ...init, signal: controller.signal });
    const chunks = [];
    if (res.body) {
      const reader = res.body.getReader();
      arm(idle);
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        arm(idle); // data arrived: the connection is alive
      }
    }
    // Statuses without a body (204 No Content, ...) must not get one.
    const empty = [101, 204, 205, 304].includes(res.status);
    return new Response(empty ? null : Buffer.concat(chunks), { status: res.status, statusText: res.statusText, headers: res.headers });
  } catch (err) {
    // An abort by the watchdog reports the TimeoutError given to abort().
    if (controller.signal.aborted && controller.signal.reason?.name === 'TimeoutError') throw controller.signal.reason;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { timedFetch, ANSWER_TIMEOUT, IDLE_TIMEOUT, UPLOAD_MIN_RATE };
