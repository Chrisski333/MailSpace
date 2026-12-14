'use strict';
/**
 * A small ManageSieve client (RFC 5804): reading and storing the Sieve
 * scripts that a mail server runs when messages arrive. MailSpace uses it
 * for the out-of-office reply of IMAP and POP3 accounts (see vacation.js),
 * so the reply also goes out while MailSpace is not running.
 *
 * Security: the password is only sent over TLS. The connection starts in
 * plain text (port 4190) and is upgraded with STARTTLS; a server without
 * STARTTLS is refused - except on this computer itself (tests).
 *
 * Only what MailSpace needs is implemented: CAPABILITY, STARTTLS,
 * AUTHENTICATE PLAIN, LISTSCRIPTS, GETSCRIPT, PUTSCRIPT, SETACTIVE, LOGOUT.
 */
const net = require('node:net');
const tls = require('node:tls');

/** Standard port of ManageSieve. */
const SIEVE_PORT = 4190;
/** Longest time for connecting and for each answer. */
const TIMEOUT_MS = 20000;

const isLoopback = (host) => ['127.0.0.1', '::1', 'localhost'].includes(String(host).toLowerCase());

/** An error with a code the window can translate. */
const sieveError = (message, code = 'SIEVE_ERROR', vars = null) => Object.assign(new Error(message), { code, vars: vars || { detail: message } });

/**
 * Reader of the server's answers: lines and literals ({n} followed by n
 * bytes), as ManageSieve sends them.
 */
class Reader {
  constructor() { this.buf = Buffer.alloc(0); this.waiters = []; this.error = null; }
  push(chunk) { this.buf = Buffer.concat([this.buf, chunk]); this.wake(); }
  fail(err) { this.error = err; this.wake(); }
  wake() { const w = this.waiters; this.waiters = []; w.forEach((f) => f()); }
  wait() { return new Promise((resolve) => this.waiters.push(resolve)); }

  /** Next line without CRLF. */
  async line() {
    for (;;) {
      const at = this.buf.indexOf('\r\n');
      if (at >= 0) {
        const line = this.buf.subarray(0, at).toString('utf8');
        this.buf = this.buf.subarray(at + 2);
        return line;
      }
      if (this.error) throw this.error;
      await this.wait();
    }
  }

  /** Next n bytes (the content of a literal). */
  async bytes(n) {
    while (this.buf.length < n) {
      if (this.error) throw this.error;
      await this.wait();
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out.toString('utf8');
  }
}

/**
 * Read one complete answer: the data lines (with literals resolved) up to
 * the final OK, NO or BYE.
 * @returns {Promise<{status: string, text: string, lines: string[]}>}
 */
async function readResponse(reader) {
  const lines = [];
  for (;;) {
    let line = await reader.line();
    // A line that ends with a literal {n} or {n+}: n bytes follow.
    let m = line.match(/\{(\d+)\+?\}$/);
    while (m) {
      const data = await reader.bytes(Number(m[1]));
      line = line.slice(0, m.index) + JSON.stringify(data);
      const rest = await reader.line();
      line += rest;
      m = rest.match(/\{(\d+)\+?\}$/);
    }
    const status = line.match(/^(OK|NO|BYE)\b\s*(.*)$/i);
    if (status) return { status: status[1].toUpperCase(), text: status[2] || '', lines };
    lines.push(line);
  }
}

/** A Sieve/ManageSieve quoted string. */
const quote = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
/** A literal for any text (also with line breaks): {n+}CRLF text. */
const literal = (s) => `{${Buffer.byteLength(s, 'utf8')}+}\r\n${s}`;

/** Text of a quoted string or literal in a data line (literals came back as JSON strings). */
function unquote(s) {
  s = String(s || '').trim();
  if (s.startsWith('"')) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1).replace(/\\(.)/g, '$1'); }
  }
  return s;
}

/**
 * Open a session: connect, upgrade to TLS, sign in.
 * @param {{host: string, port?: number, user: string, pass: string, rejectUnauthorized?: boolean}} opts
 * @returns {Promise<object>} session with listScripts, getScript, putScript, setActive, capabilities, close
 */
async function connect(opts) {
  const host = opts.host;
  const port = Number(opts.port) || SIEVE_PORT;
  let socket = await new Promise((resolve, reject) => {
    const s = net.connect({ host, port });
    s.setTimeout(TIMEOUT_MS, () => s.destroy(sieveError(`No answer from ${host}:${port}.`, 'SIEVE_CONNECT', { host: `${host}:${port}` })));
    s.once('connect', () => resolve(s));
    s.once('error', (err) => reject(sieveError(err.message, 'SIEVE_CONNECT', { host: `${host}:${port}` })));
  });
  let reader = new Reader();
  const attach = (s) => {
    s.on('data', (d) => reader.push(d));
    s.on('error', (err) => reader.fail(err));
    s.on('close', () => reader.fail(sieveError('The connection was closed.', 'SIEVE_CONNECT', { host: `${host}:${port}` })));
  };
  attach(socket);
  const send = async (command) => {
    socket.write(`${command}\r\n`);
    return readResponse(reader);
  };
  const capabilitiesOf = (lines) => {
    const caps = {};
    for (const l of lines) {
      const m = l.match(/^"([^"]+)"(?:\s+"([^"]*)")?/);
      if (m) caps[m[1].toUpperCase()] = m[2] ?? true;
    }
    return caps;
  };
  try {
    let greeting = await readResponse(reader);
    if (greeting.status !== 'OK') throw sieveError(greeting.text);
    let caps = capabilitiesOf(greeting.lines);
    if (caps.STARTTLS) {
      const res = await send('STARTTLS');
      if (res.status !== 'OK') throw sieveError(res.text);
      socket.removeAllListeners('data');
      socket.removeAllListeners('close');
      socket.removeAllListeners('error');
      socket = await new Promise((resolve, reject) => {
        const s = tls.connect({ socket, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: opts.rejectUnauthorized !== false });
        s.once('secureConnect', () => resolve(s));
        s.once('error', (err) => reject(sieveError(err.message, 'SIEVE_CONNECT', { host: `${host}:${port}` })));
      });
      reader = new Reader();
      attach(socket);
      // After STARTTLS the server sends its capabilities again.
      greeting = await readResponse(reader);
      caps = capabilitiesOf(greeting.lines);
    } else if (!isLoopback(host)) {
      throw sieveError('The server does not offer an encrypted connection (STARTTLS).', 'SIEVE_NO_TLS');
    }
    if (!/\bPLAIN\b/i.test(String(caps.SASL || ''))) throw sieveError('The server does not accept a password sign-in (SASL PLAIN).', 'SIEVE_AUTH');
    const token = Buffer.from(`\0${opts.user}\0${opts.pass}`, 'utf8').toString('base64');
    const auth = await send(`AUTHENTICATE "PLAIN" ${quote(token)}`);
    if (auth.status !== 'OK') throw sieveError(auth.text || 'Sign-in failed.', 'SIEVE_AUTH');
    // Some servers send the capabilities after the sign-in again.
    if (auth.lines.length) caps = { ...caps, ...capabilitiesOf(auth.lines) };
    const extensions = String(caps.SIEVE || '').toLowerCase().split(/\s+/).filter(Boolean);
    const ok = (res) => { if (res.status !== 'OK') throw sieveError(res.text || 'The server refused the command.'); return res; };
    return {
      extensions,
      /** [{ name, active }] */
      async listScripts() {
        const res = ok(await send('LISTSCRIPTS'));
        return res.lines.map((l) => {
          const m = l.match(/^("(?:[^"\\]|\\.)*"|\S+)(\s+ACTIVE)?/i);
          return m ? { name: unquote(m[1]), active: !!m[2] } : null;
        }).filter(Boolean);
      },
      async getScript(name) {
        const res = ok(await send(`GETSCRIPT ${quote(name)}`));
        return unquote(res.lines.join('\r\n'));
      },
      async putScript(name, text) { ok(await send(`PUTSCRIPT ${quote(name)} ${literal(text)}`)); },
      async setActive(name) { ok(await send(`SETACTIVE ${quote(name)}`)); },
      async close() {
        try { socket.write('LOGOUT\r\n'); } catch { /* already closed */ }
        socket.end();
      }
    };
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

module.exports = { connect, quote, literal, unquote, readResponse, Reader, SIEVE_PORT };
