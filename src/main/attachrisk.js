'use strict';
/**
 * Dangerous attachments (point 21 of the feature list).
 *
 * Mail is the most common way to deliver malware: programs and scripts
 * disguised as invoices ("Rechnung.pdf.exe"), Office documents with macros,
 * archives that contain a program, disk images that escape the "downloaded
 * from the internet" protection, HTML files that imitate a sign-in page.
 *
 * MailSpace never runs an attachment itself (it shows previews of pictures,
 * PDF, text and media only), but the user may save one and open it. So:
 *  - every attachment gets a risk assessment that the reading pane shows
 *    (red: programs and disguised files, orange: macros, archives with a
 *    password, disk images, HTML pages);
 *  - saving a risky attachment asks first (renderer);
 *  - every saved attachment is marked as coming from the internet
 *    (markDownloaded): Windows "Mark of the Web" (Zone.Identifier) and the
 *    macOS quarantine flag, so SmartScreen, Gatekeeper and Office's
 *    Protected View apply to it like to a download from a browser.
 *
 * The check only looks at names and the first bytes of the content; it
 * cannot recognise every harmful file and is not a virus scanner.
 */
const fs = require('node:fs');
const { execFile } = require('node:child_process');

/**
 * Extensions of programs, scripts and shortcuts that run code when opened
 * (Windows, macOS and Linux). Based on the lists of Outlook's "Level 1"
 * blocked attachments and of Gmail.
 */
const EXECUTABLE = new Set([
  // Windows programs and installers
  'exe', 'com', 'scr', 'pif', 'cpl', 'msi', 'msp', 'mst', 'msix', 'msixbundle', 'appx', 'appxbundle', 'dll', 'sys', 'ocx', 'drv',
  'application', 'appref-ms', 'gadget', 'xbap', 'vxd', 'diagcab', 'msh', 'msh1', 'msh2', 'mshxml', 'msh1xml', 'msh2xml',
  // Windows scripts and shortcuts
  'bat', 'cmd', 'vb', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'ws', 'wsc', 'hta', 'ps1', 'ps1xml', 'ps2', 'ps2xml', 'psc1', 'psc2', 'psm1', 'psd1',
  'lnk', 'url', 'scf', 'inf', 'ins', 'isp', 'reg', 'msc', 'chm', 'hlp', 'sct', 'shb', 'shs', 'jar', 'jnlp', 'settingcontent-ms',
  'library-ms', 'search-ms', 'searchconnector-ms', 'xll', 'ade', 'adp', 'mde', 'mda', 'accde', 'mdb', 'mdw', 'mam', 'maq', 'mar', 'mas', 'mat', 'mav', 'maw',
  'pcd', 'prf', 'prg', 'grp', 'hpj', 'its', 'mcf', 'plg', 'vsmacros', 'vsw', 'website', 'wiz',
  // macOS
  'app', 'command', 'tool', 'pkg', 'mpkg', 'scpt', 'scptd', 'applescript', 'workflow', 'action', 'terminal', 'webloc', 'inetloc',
  // Linux and others
  'sh', 'bash', 'zsh', 'csh', 'ksh', 'run', 'elf', 'appimage', 'desktop', 'deb', 'rpm', 'flatpakref', 'snap',
  'apk', 'xapk', 'py', 'pyc', 'pyw', 'pl', 'rb', 'php', 'lua', 'ipa'
]);

/** Office formats that carry macros (by name). */
const MACRO = new Set(['docm', 'dotm', 'xlsm', 'xltm', 'xlam', 'xla', 'xlsb', 'pptm', 'potm', 'ppam', 'ppsm', 'sldm', 'ppa', 'wbk', 'xlm']);

/** Older Office formats that may contain macros (checked by content). */
const LEGACY_OFFICE = new Set(['doc', 'dot', 'xls', 'xlt', 'ppt', 'pot', 'pps', 'rtf']);

/** New Office formats (ZIP); a renamed macro file still has vbaProject.bin. */
const OOXML = new Set(['docx', 'dotx', 'xlsx', 'xltx', 'pptx', 'potx', 'ppsx']);

/**
 * Disk images and containers: opening them shows the files inside without
 * the "downloaded from the internet" mark (a common way around it).
 */
const CONTAINER = new Set(['iso', 'img', 'vhd', 'vhdx', 'dmg', 'udf', 'one', 'onepkg', 'cab']);

/** HTML pages: often fake sign-in pages that send passwords away. */
const PAGE = new Set(['htm', 'html', 'xhtml', 'shtml', 'mht', 'mhtml', 'svg', 'svgz', 'xht']);

/** Archives (their content is checked for ZIP files). */
const ARCHIVE = new Set(['zip', 'rar', '7z', 'gz', 'tgz', 'bz2', 'xz', 'tar', 'z', 'lzh', 'ace', 'arj']);

/** Harmless-looking extensions used as the first part of a double one. */
const DECOY = new Set([
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'rtf', 'txt', 'csv', 'jpg', 'jpeg', 'png', 'gif',
  'bmp', 'tif', 'tiff', 'heic', 'mp3', 'mp4', 'mov', 'avi', 'wav', 'zip', 'eml', 'msg', 'htm', 'html', 'xml', 'json'
]);

/** Characters that change how a file name is displayed (right-to-left override etc.). */
const BIDI = /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/;

/** Lower-case extensions of a file name, last one last: "a.pdf.exe" -> ['pdf', 'exe']. */
function extensions(name) {
  const clean = String(name || '').toLowerCase().replace(/[\s.]+$/, '');
  const parts = clean.split('.');
  return parts.length > 1 ? parts.slice(1).map((p) => p.trim()) : [];
}

/**
 * Kind of program by its first bytes: 'pe' (Windows), 'elf' (Linux),
 * 'macho' (macOS), 'script' ("#!"), or ''.
 */
function programKind(buf) {
  if (!buf || buf.length < 4) return '';
  if (buf[0] === 0x4d && buf[1] === 0x5a) return 'pe';
  if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return 'elf';
  const magic = buf.readUInt32BE(0);
  if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(magic)) return 'macho';
  if (buf[0] === 0x23 && buf[1] === 0x21) return 'script';
  return '';
}

/** Is the content a ZIP archive? */
const isZip = (buf) => !!buf && buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 3 || buf[2] === 5 || buf[2] === 7);

/**
 * Names in a ZIP archive and whether entries are protected with a password.
 * Read from the central directory at the end of the file (the local
 * headers in front may lie); at most 2000 names.
 * @returns {{names:string[], encrypted:boolean}|null}
 */
function zipEntries(buf) {
  if (!isZip(buf)) return null;
  // End of central directory: signature 0x06054b50 within the last 64 KiB.
  const start = Math.max(0, buf.length - 65557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= start; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  const out = { names: [], encrypted: false };
  if (eocd < 0) return out;
  let pos = buf.readUInt32LE(eocd + 16);
  const count = Math.min(buf.readUInt16LE(eocd + 10), 2000);
  for (let n = 0; n < count && pos + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const flags = buf.readUInt16LE(pos + 8);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    if (flags & 1) out.encrypted = true;
    out.names.push(buf.subarray(pos + 46, pos + 46 + nameLen).toString(flags & 0x800 ? 'utf8' : 'latin1'));
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** Does an old Office file (OLE compound file) contain a macro project? */
function oleHasMacros(buf) {
  if (!buf || buf.length < 8 || buf.readUInt32BE(0) !== 0xd0cf11e0) return false;
  // Stream names are stored in UTF-16: "_VBA_PROJECT" / "Macros" / "VBA".
  const hay = buf.subarray(0, Math.min(buf.length, 20 * 1024 * 1024));
  return hay.includes(Buffer.from('_VBA_PROJECT', 'utf16le')) || hay.includes(Buffer.from('Macros', 'utf16le'));
}

/**
 * Risk of one attachment.
 * @param {string} filename
 * @param {Buffer} [content] the attachment's bytes (more checks when given)
 * @param {string} [contentType]
 * @returns {{level:'danger'|'warn', reason:string, detail?:string}|null}
 *   reasons (danger): 'executable', 'doubleExt', 'bidi', 'disguised', 'archiveExec'
 *   reasons (warn):   'macro', 'container', 'page', 'encryptedArchive'
 */
function assess(filename, content, contentType = '') {
  const name = String(filename || '');
  const exts = extensions(name);
  const ext = exts[exts.length - 1] || '';
  // A name that is displayed differently from what it is ("…fdp.exe" shown
  // as "…exe.pdf") is always an attack.
  if (BIDI.test(name)) return { level: 'danger', reason: 'bidi' };
  if (EXECUTABLE.has(ext)) {
    // "Invoice.pdf.exe", "photo.jpg      .scr"
    if (exts.length > 1 && DECOY.has(exts[exts.length - 2])) return { level: 'danger', reason: 'doubleExt', detail: ext };
    if (/\s{3,}\.[a-z0-9-]+$/i.test(name)) return { level: 'danger', reason: 'doubleExt', detail: ext };
    return { level: 'danger', reason: 'executable', detail: ext };
  }
  const kind = programKind(content);
  // A program behind a harmless name or type ("scan.pdf" that is an .exe).
  if (kind && kind !== 'script') return { level: 'danger', reason: 'disguised', detail: kind };
  if (/^application\/(x-msdownload|x-msdos-program|x-ms-installer|x-executable|x-sh|x-msi|vnd\.microsoft\.portable-executable)$/i.test(contentType)) {
    return { level: 'danger', reason: 'disguised', detail: contentType };
  }
  if (ARCHIVE.has(ext) || isZip(content)) {
    const zip = zipEntries(content);
    if (zip) {
      const bad = zip.names.find((n) => {
        const e = extensions(n.split('/').pop());
        return EXECUTABLE.has(e[e.length - 1]) || MACRO.has(e[e.length - 1]) || CONTAINER.has(e[e.length - 1]) || BIDI.test(n);
      });
      // Office files are ZIP archives too: a macro project inside counts as macro.
      if (OOXML.has(ext) || MACRO.has(ext)) {
        if (zip.names.some((n) => /(^|\/)vbaProject\.bin$/i.test(n))) return { level: 'warn', reason: 'macro' };
      } else if (bad) {
        return { level: 'danger', reason: 'archiveExec', detail: bad.split('/').pop() };
      } else if (zip.encrypted) {
        // Password protected archives hide their content from virus scanners;
        // the password usually stands in the mail.
        return { level: 'warn', reason: 'encryptedArchive' };
      }
    }
  }
  if (MACRO.has(ext)) return { level: 'warn', reason: 'macro' };
  if (LEGACY_OFFICE.has(ext) && oleHasMacros(content)) return { level: 'warn', reason: 'macro' };
  if (CONTAINER.has(ext)) return { level: 'warn', reason: 'container', detail: ext };
  if (PAGE.has(ext) || /^text\/html$/i.test(contentType)) return { level: 'warn', reason: 'page' };
  return null;
}

/**
 * Mark a saved attachment as downloaded from the internet, as browsers do:
 *  - Windows: the "Zone.Identifier" stream (Mark of the Web, zone 3 =
 *    internet). Windows SmartScreen warns before running the file and
 *    Office opens documents in Protected View.
 *  - macOS: the quarantine attribute; Gatekeeper checks the file when it
 *    is opened.
 *  - Linux has no such mark.
 * Failures are ignored (e.g. FAT file systems without streams).
 * @param {string} file absolute path of the written file
 */
function markDownloaded(file) {
  try {
    if (process.platform === 'win32') {
      fs.writeFileSync(`${file}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n');
    } else if (process.platform === 'darwin') {
      const value = `0081;${Math.floor(Date.now() / 1000).toString(16)};MailSpace;`;
      execFile('/usr/bin/xattr', ['-w', 'com.apple.quarantine', value, file], () => {});
    }
  } catch { /* the file is saved anyway */ }
}

module.exports = { assess, markDownloaded, extensions, zipEntries, programKind, oleHasMacros, EXECUTABLE, MACRO };
