'use strict';
/**
 * What the preview of an attachment shows (point 15 of the feature list).
 * Kept apart from main.js so that it can be tested without Electron.
 *
 *  - pictures: a data: URL (the window's policy allows data: pictures)
 *  - PDF documents: shown in a viewer window by main.js
 *  - text files: the text (UTF-8, or Latin-1 when it is no valid UTF-8),
 *    at most PREVIEW_TEXT_MAX characters
 *  - audio and video: the bytes; the window plays them from a blob: URL
 *  - everything else: no preview (the window offers to save it)
 */

/** Longest text shown in a preview (the rest can be read after saving). */
const PREVIEW_TEXT_MAX = 1024 * 1024;
/** Largest audio or video file played in the preview. */
const PREVIEW_MEDIA_MAX = 200 * 1024 * 1024;

const IMAGE = /^image\/(png|jpe?g|gif|webp|bmp|avif)$/;
const TEXT_TYPES = /^(text\/(plain|csv|markdown|x-markdown|xml|x-log|tab-separated-values|calendar|vcard|x-vcard)|application\/(json|xml|x-yaml|yaml))$/;
const TEXT_NAMES = /\.(txt|log|csv|tsv|md|json|xml|ya?ml|ini|conf|cfg|vcf|ics)$/i;
const AUDIO_TYPES = /^audio\/(mpeg|mp3|mp4|x-m4a|aac|ogg|opus|wav|x-wav|wave|webm|flac|x-flac)$/;
const AUDIO_NAMES = { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', flac: 'audio/flac' };
const VIDEO_TYPES = /^video\/(mp4|webm|ogg|quicktime)$/;
const VIDEO_NAMES = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mov: 'video/mp4' };

/** Text of a file: UTF-8 when valid, else Latin-1 (old Windows files). */
function decodeText(buf) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return new TextDecoder('latin1').decode(buf); }
}

/**
 * The preview of an attachment ({ filename, contentType, content }).
 * @returns {{kind: string, filename: string, url?: string, text?: string,
 *            truncated?: boolean, data?: Buffer, contentType?: string}}
 */
function previewOf(att) {
  const type = String(att.contentType || '').toLowerCase().split(';')[0].trim();
  const name = String(att.filename || '');
  const ext = (name.match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase() || '';
  const base = { filename: name };
  if (IMAGE.test(type)) return { ...base, kind: 'image', url: `data:${type};base64,${att.content.toString('base64')}` };
  if (type === 'application/pdf' || ext === 'pdf') return { ...base, kind: 'pdf' };
  if (TEXT_TYPES.test(type) || ((!type || type === 'application/octet-stream') && TEXT_NAMES.test(name))) {
    const text = decodeText(att.content);
    return { ...base, kind: 'text', text: text.slice(0, PREVIEW_TEXT_MAX), truncated: text.length > PREVIEW_TEXT_MAX };
  }
  const media = (kind, contentType) => (att.content.length > PREVIEW_MEDIA_MAX ? { ...base, kind: 'none' }
    : { ...base, kind, contentType, data: att.content });
  if (AUDIO_TYPES.test(type)) return media('audio', type);
  if (VIDEO_TYPES.test(type)) return media('video', type === 'video/quicktime' ? 'video/mp4' : type);
  if (!type || type === 'application/octet-stream') {
    if (AUDIO_NAMES[ext]) return media('audio', AUDIO_NAMES[ext]);
    if (VIDEO_NAMES[ext]) return media('video', VIDEO_NAMES[ext]);
  }
  return { ...base, kind: 'none' };
}

module.exports = { previewOf, decodeText, PREVIEW_TEXT_MAX, PREVIEW_MEDIA_MAX };
