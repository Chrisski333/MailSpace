'use strict';
/**
 * Messages between MailSpace's processes.
 *
 * MailSpace runs its mail work in separate background processes (Electron
 * "utility processes", see host.js): one per account, one for the cache,
 * one for the search and one for import/export. This module is the small
 * request/answer protocol they speak with the main process and with each
 * other. It works over any "link" - an object with send(message) and
 * onMessage(fn) - so the same code serves
 *  - the main process talking to a utility process (UtilityProcess object),
 *  - a utility process talking to the main process (process.parentPort),
 *  - two utility processes talking directly (MessagePortMain), and
 *  - an in-process stand-in used when no utility processes are available
 *    (unit tests in plain Node.js), see memoryPair().
 *
 * Messages:
 *   { t: 'q', id, m, a }        request: call method m with arguments a
 *   { t: 'r', id, ok, v | e }   answer: value v or error e
 *   { t: 'e', n, d }            event n with data d (no answer)
 *   { t: 'p', n }               a MessagePort named n is attached
 *
 * Values are copied with the structured clone algorithm. Buffers arrive as
 * plain Uint8Arrays, so revive() turns them back into Buffers. Errors lose
 * their extra properties when cloned, so they are packed into plain
 * objects (packError) and rebuilt on the other side (unpackError) - the
 * error codes are what the window uses to show a translated message.
 */

/** Properties of an error that are carried to the other process. */
const ERROR_FIELDS = ['code', 'vars', 'explained', 'responseText', 'response', 'responseCode', 'serverResponseCode',
  'authenticationFailed', 'syscall', 'hostname', 'errno', 'command', 'detail'];

/** Turn an error into a plain object that survives structured cloning. */
function packError(err) {
  if (!(err instanceof Error) && (typeof err !== 'object' || err === null)) return { name: 'Error', message: String(err) };
  const out = { name: err.name || 'Error', message: String(err.message || err) };
  for (const k of ERROR_FIELDS) {
    const v = err[k];
    if (v === undefined || typeof v === 'function') continue;
    // Only simple values: a server response object could hold anything.
    if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) out[k] = v;
    else if (k === 'vars' && typeof v === 'object') out[k] = { ...v };
  }
  if (err.cause && typeof err.cause === 'object') out.cause = { code: err.cause.code, message: String(err.cause.message || '') };
  return out;
}

/** Rebuild an Error from packError()'s object. */
function unpackError(o) {
  const err = new Error(o?.message || 'Unknown error');
  if (o?.name && o.name !== 'Error') err.name = o.name;
  for (const k of ERROR_FIELDS) if (o && o[k] !== undefined) err[k] = o[k];
  if (o?.cause) err.cause = o.cause;
  return err;
}

/**
 * Turn Uint8Arrays (structured clones of Buffers) back into Buffers -
 * without copying - inside arrays and plain objects.
 */
function revive(v, depth = 0) {
  if (v instanceof Uint8Array) return Buffer.isBuffer(v) ? v : Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  if (depth > 6 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) v[i] = revive(v[i], depth + 1);
    return v;
  }
  if (Object.getPrototypeOf(v) === Object.prototype) {
    for (const k of Object.keys(v)) v[k] = revive(v[k], depth + 1);
  }
  return v;
}

/**
 * One side of a connection: sends requests and answers those of the other
 * side with its handlers.
 */
class Endpoint {
  /**
   * @param {{send:(msg:any, ports?:any[]) => void, onMessage:(fn:(msg:any, ports?:any[]) => void) => void}} link
   * @param {Object<string, Function>} [handlers] methods the other side may call
   */
  constructor(link, handlers = {}) {
    this.link = link;
    this.handlers = handlers;
    this.pending = new Map();
    this.listeners = new Map();
    this.nextId = 1;
    this.closed = null;
    this.onPort = null;
    link.onMessage((msg, ports) => this.receive(msg, ports));
  }

  /** Set the methods this side offers (when they need the endpoint itself). */
  serve(handlers) { this.handlers = handlers; return this; }

  /** Call a method of the other side. */
  call(method, ...args) {
    if (this.closed) return Promise.reject(this.closed);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.link.send({ t: 'q', id, m: method, a: args });
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  /** Send an event (no answer). */
  emit(name, data) {
    if (this.closed) return;
    try { this.link.send({ t: 'e', n: name, d: data }); } catch { /* the other side is gone */ }
  }

  /** Listen to events of the other side. */
  on(name, fn) {
    if (!this.listeners.has(name)) this.listeners.set(name, []);
    this.listeners.get(name).push(fn);
    return this;
  }

  /** The other side is gone: every waiting call fails with `err`. */
  fail(err) {
    this.closed = err;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  async receive(msg, ports) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'r') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.ok) p.resolve(revive(msg.v)); else p.reject(unpackError(msg.e));
    } else if (msg.t === 'q') {
      let reply;
      try {
        const fn = this.handlers[msg.m];
        if (typeof fn !== 'function') throw Object.assign(new Error(`Unknown method: ${msg.m}`), { code: 'NO_METHOD' });
        reply = { t: 'r', id: msg.id, ok: true, v: await fn(...revive(msg.a || [])) };
      } catch (err) {
        reply = { t: 'r', id: msg.id, ok: false, e: packError(err) };
      }
      if (this.closed) return;
      try {
        this.link.send(reply);
      } catch (err) {
        // The value could not be cloned: answer with the error instead.
        try { this.link.send({ t: 'r', id: msg.id, ok: false, e: packError(err) }); } catch { /* gone */ }
      }
    } else if (msg.t === 'e') {
      for (const fn of this.listeners.get(msg.n) || []) {
        try { fn(revive(msg.d)); } catch { /* a listener must not break the connection */ }
      }
    } else if (msg.t === 'p' && this.onPort && ports?.[0]) {
      this.onPort(msg.n, ports[0]);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Links                                                               */
/* ------------------------------------------------------------------ */

/** Link over an Electron MessagePortMain (main process or utility process). */
function portLink(port) {
  return {
    send: (msg) => port.postMessage(msg),
    onMessage: (fn) => { port.on('message', (e) => fn(e.data, e.ports)); port.start(); },
    close: () => { try { port.close(); } catch { /* closed */ } }
  };
}

/** Link of a utility process to the main process. */
function parentLink() {
  const parent = process.parentPort;
  return {
    send: (msg) => parent.postMessage(msg),
    onMessage: (fn) => parent.on('message', (e) => fn(e.data, e.ports))
  };
}

/** Link of the main process to a UtilityProcess. */
function childLink(child) {
  return {
    send: (msg, ports) => child.postMessage(msg, ports),
    onMessage: (fn) => child.on('message', (data) => fn(data))
  };
}

/**
 * Two connected in-process links, used when no utility processes can be
 * started (plain Node.js). Messages are cloned and delivered
 * asynchronously, exactly like between processes, so the same code runs.
 */
function memoryPair() {
  const make = () => ({ fn: null, queue: [] });
  const a = make();
  const b = make();
  const deliver = (to, msg) => {
    const copy = structuredClone(msg); // throws like postMessage() for values that cannot be sent
    setImmediate(() => { if (to.fn) to.fn(copy); });
  };
  const link = (self, other) => ({
    send: (msg) => deliver(other, msg),
    onMessage: (fn) => { self.fn = fn; }
  });
  return [link(a, b), link(b, a)];
}

module.exports = { Endpoint, portLink, parentLink, childLink, memoryPair, packError, unpackError, revive };
