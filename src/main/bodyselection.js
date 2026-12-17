'use strict';
/**
 * The text the user marked in a message body ("quote only the selection"
 * when replying).
 *
 * Message bodies are shown in a sandboxed iframe that may not run scripts
 * and comes from another origin (bodyview.js). Neither the window nor the
 * usual frame.executeJavaScript can read its selection: page scripts are
 * switched off there, so such a call never returns.
 *
 * The browser's debugging interface (Chrome DevTools Protocol) can still
 * create an *isolated world* in the frame - a separate script context that
 * the message cannot see or influence, the same mechanism browser
 * extensions use. MailSpace attaches to its own window for a moment, reads
 * `getSelection()` there and detaches again. The message itself still
 * runs no script at all.
 *
 * Sandboxed frames of another origin usually live in a process of their own
 * ("out-of-process iframe"); they are a separate debugging target that is
 * reached through Target.attachToTarget.
 */

const TIMEOUT = 3000;

/** The script run in the isolated world: selection as HTML and as text. */
const READ = `(() => {
  const s = document.getSelection();
  if (!s || s.isCollapsed || !s.rangeCount) return null;
  const box = document.createElement('div');
  for (let i = 0; i < s.rangeCount; i++) box.appendChild(s.getRangeAt(i).cloneContents());
  return { html: box.innerHTML, text: s.toString() };
})()`;

/** Reject after `ms` milliseconds. */
const withTimeout = (promise, ms) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);

/** Depth-first search of a CDP frame tree for a frame with this URL. */
function findFrame(tree, url) {
  if (!tree) return null;
  if (tree.frame?.url === url) return tree.frame;
  for (const child of tree.childFrames || []) {
    const hit = findFrame(child, url);
    if (hit) return hit;
  }
  return null;
}

/**
 * Read the selection of the frame showing `url` in `contents`.
 * @param {Electron.WebContents} contents the window
 * @param {string} url the address of the message body (mailspace-view://…)
 * @returns {Promise<{html:string, text:string}|null>}
 */
async function readSelection(contents, url) {
  const dbg = contents.debugger;
  // DevTools of the window are open (development): leave them alone.
  if (dbg.isAttached()) return null;
  try {
    dbg.attach('1.3');
  } catch {
    return null;
  }
  const send = (method, params = {}, sessionId) => withTimeout(dbg.sendCommand(method, params, sessionId), TIMEOUT);
  let session;
  try {
    // 1. The frame in the window's own process?
    let frame = findFrame((await send('Page.getFrameTree')).frameTree, url);
    if (!frame) {
      // 2. An out-of-process iframe: its own target.
      const { targetInfos } = await send('Target.getTargets');
      const target = targetInfos.find((x) => x.type === 'iframe' && x.url === url);
      if (!target) return null;
      ({ sessionId: session } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true }));
      frame = (await send('Page.getFrameTree', {}, session)).frameTree.frame;
    }
    const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'mailspace-selection' }, session);
    const res = await send('Runtime.evaluate', { expression: READ, contextId: executionContextId, returnByValue: true }, session);
    const value = res?.result?.value;
    if (!value || typeof value.text !== 'string' || !value.text.trim()) return null;
    // The HTML is sanitised again by the composer (DOMPurify) before use.
    return { html: String(value.html || '').slice(0, 2_000_000), text: value.text.slice(0, 1_000_000) };
  } catch {
    return null;
  } finally {
    if (session) await send('Target.detachFromTarget', { sessionId: session }).catch(() => {});
    try { dbg.detach(); } catch { /* already detached */ }
  }
}

module.exports = { readSelection, findFrame };
