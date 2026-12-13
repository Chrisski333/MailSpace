'use strict';
/**
 * File names that come from outside - attachment names in received mail -
 * turned into names that are safe to write on every platform.
 *
 * path.basename() alone is not enough: on Linux and macOS it keeps "\",
 * and on Windows a ":" in a name writes to an "alternate data stream" of
 * another file, while names such as "CON" or ones ending in a dot cannot
 * be created at all.
 */

/** Characters Windows does not allow in file names, and control characters. */
const FORBIDDEN = /[<>:"/\\|?*\u0000-\u001f\u007f]/g; // eslint-disable-line no-control-regex
/** Device names Windows reserves (also with an extension, e.g. "con.txt"). */
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
/** Longest name kept (most file systems allow 255 bytes). */
const MAX_LENGTH = 180;

/**
 * A safe file name for `name`.
 * @param {string} name name as given in the message (may contain a path)
 * @param {string} [fallback] used when nothing usable is left
 * @returns {string}
 */
function safeFileName(name, fallback = 'attachment') {
  // Only the last part of a path, whatever separator the sender used.
  let base = String(name || '').split(/[\\/]/).pop();
  base = base.replace(FORBIDDEN, '_').replace(/[. ]+$/, '').trim();
  // (".." and "." are empty by now: trailing dots are removed.)
  if (!base) base = fallback;
  else if (RESERVED.test(base)) base = `_${base}`;
  if (base.length > MAX_LENGTH) {
    // Shorten, but keep a short extension so the file still opens.
    const ext = (base.match(/\.[^.]{1,10}$/) || [''])[0];
    base = base.slice(0, MAX_LENGTH - ext.length) + ext;
  }
  return base;
}

module.exports = { safeFileName };
