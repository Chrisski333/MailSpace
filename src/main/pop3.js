'use strict';
/**
 * Minimal POP3 client (RFC 1939) with TLS / STARTTLS (RFC 2595 "STLS")
 * support. Only the commands needed by a mail client are implemented:
 * USER/PASS, STAT, UIDL, RETR, DELE and QUIT.
 */
const net = require('node:net');
const tls = require('node:tls');

class Pop3Client {
  /**
   * @param {{host:string, port:number, secure:boolean}} opts
   */
  constructor(opts) {
    this.opts = opts;
    this.socket = null;
    this.buffer = '';
    this.pending = null; // { multiline, resolve, reject }
  }

  /** Open the connection and wait for the server greeting. */
  async connect() {
    const { host, port, secure } = this.opts;
    this.socket = secure
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port });
    this._attach();
    await this._response(false);
    if (!secure) {
      // Upgrade plain connections with STLS whenever the server allows it -
      // passwords are never sent unencrypted if we can avoid it.
      try {
        await this.command('STLS');
        this.socket.removeAllListeners('data');
        this.socket = tls.connect({ socket: this.socket, servername: host });
        this._attach();
        await new Promise((res, rej) => { this.socket.once('secureConnect', res); this.socket.once('error', rej); });
      } catch { /* server does not support STLS; continue in plain text */ }
    }
  }

  /** Wire up socket events to the response parser. */
  _attach() {
    this.socket.setEncoding('latin1'); // keep raw bytes 1:1
    this.socket.setTimeout(60000, () => this.socket.destroy(Object.assign(new Error('POP3 timeout'), { code: 'ETIMEDOUT' })));
    this.socket.on('data', (d) => { this.buffer += d; this._process(); });
    this.socket.on('error', (e) => { if (this.pending) { this.pending.reject(e); this.pending = null; } });
  }

  /** Parse buffered data and settle the pending command if complete. */
  _process() {
    if (!this.pending) return;
    const lineEnd = this.buffer.indexOf('\r\n');
    if (lineEnd < 0) return;
    const status = this.buffer.slice(0, lineEnd);
    if (status.startsWith('-ERR')) {
      this.buffer = this.buffer.slice(lineEnd + 2);
      const p = this.pending; this.pending = null;
      p.reject(new Error(status.slice(5) || 'POP3 error'));
      return;
    }
    if (!this.pending.multiline) {
      this.buffer = this.buffer.slice(lineEnd + 2);
      const p = this.pending; this.pending = null;
      p.resolve(status);
      return;
    }
    // Multi-line response ends with CRLF.CRLF
    const end = this.buffer.indexOf('\r\n.\r\n', lineEnd);
    if (end < 0) return;
    const body = this.buffer.slice(lineEnd + 2, end + 2)
      .split('\r\n').map((l) => (l.startsWith('..') ? l.slice(1) : l)).join('\r\n');
    this.buffer = this.buffer.slice(end + 5);
    const p = this.pending; this.pending = null;
    p.resolve(body);
  }

  _response(multiline) {
    return new Promise((resolve, reject) => {
      this.pending = { multiline, resolve, reject };
      this._process();
    });
  }

  /** Send a command and wait for its (single or multi-line) response. */
  command(cmd, multiline = false) {
    const p = this._response(multiline);
    this.socket.write(cmd + '\r\n');
    return p;
  }

  async login(user, pass) {
    await this.command(`USER ${user}`);
    await this.command(`PASS ${pass}`);
  }

  /** @returns {Promise<Array<{num:number, uid:string}>>} */
  async uidl() {
    const body = await this.command('UIDL', true);
    return body.split('\r\n').filter(Boolean).map((l) => {
      const [num, uid] = l.split(' ');
      return { num: Number(num), uid };
    });
  }

  /** Retrieve a full message as a Buffer. */
  async retr(num) {
    return Buffer.from(await this.command(`RETR ${num}`, true), 'latin1');
  }

  dele(num) { return this.command(`DELE ${num}`); }

  async quit() {
    try { await this.command('QUIT'); } catch { /* ignore */ }
    this.socket?.end();
  }
}

module.exports = { Pop3Client };
