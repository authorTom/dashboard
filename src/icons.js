import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { dataDir } from './store.js';

/**
 * Favicons are fetched once, when an admin saves a link, and cached on disk.
 * The dashboard itself then serves them from /icons/*, so loading the page
 * never touches the network. Fetching is best-effort: if everything fails the
 * client falls back to a coloured monogram, which needs no request at all.
 */

const ICON_DIR = path.join(dataDir(), 'icons');
const FETCH_TIMEOUT_MS = 5000;
const MAX_ICON_BYTES = 256 * 1024;
const MAX_HTML_BYTES = 128 * 1024;
const GC_GRACE_MS = 60 * 1000;

export const MAX_UPLOAD_BYTES = 512 * 1024;

const MIME_EXT = new Map([
  ['image/png', 'png'],
  ['image/x-icon', 'ico'],
  ['image/vnd.microsoft.icon', 'ico'],
  ['image/svg+xml', 'svg'],
  ['image/jpeg', 'jpg'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
]);

/** What an admin may upload by hand. A subset of MIME_EXT, by design. */
const UPLOAD_MIME_EXT = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/gif', 'gif'],
  ['image/svg+xml', 'svg'],
]);

/** Content-addressed names written by save(). Nothing else may be referenced. */
const CACHED_NAME = /^[0-9a-f]{32}\.(png|jpg|gif|svg|ico|webp)$/;

export async function init() {
  await fs.mkdir(ICON_DIR, { recursive: true });
}

/**
 * Reads at most `maxBytes` of a response body, chunk by chunk, so a server
 * that streams without a Content-Length cannot make us buffer an unbounded
 * amount. Past the cap it returns null — or, with `truncate`, what it has.
 */
async function readCapped(body, maxBytes, truncate) {
  if (!body) return Buffer.alloc(0);
  const chunks = [];
  let total = 0;
  // Leaving the loop early cancels the stream, so the rest is never fetched.
  for await (const chunk of body) {
    const room = maxBytes - total;
    if (chunk.byteLength > room) {
      if (!truncate) return null;
      chunks.push(Buffer.from(chunk.subarray(0, room)));
      total += room;
      break;
    }
    chunks.push(Buffer.from(chunk));
    total += chunk.byteLength;
  }
  return Buffer.concat(chunks, total);
}

async function fetchWithTimeout(url, { accept, maxBytes, truncate = false }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: { accept, 'user-agent': 'Mozilla/5.0 (compatible; Dashboard/1.0)' },
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }

    const declared = Number(res.headers.get('content-length'));
    if (!truncate && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      return null;
    }

    const buffer = await readCapped(res.body, maxBytes, truncate);
    if (!buffer || buffer.byteLength === 0) return null;

    return {
      buffer,
      type: (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase(),
      // Where we ended up after redirects; relative hrefs resolve against it.
      url: res.url || url,
    };
  } catch {
    return null; // Timeout, DNS failure, bad TLS — all mean "no icon".
  } finally {
    clearTimeout(timer);
  }
}

/** Each is fetched in turn with its own timeout, so keep the list short. */
const MAX_CANDIDATES = 4;
const LARGE_ICON = 120;

/**
 * Reads one attribute from a tag: double-quoted, single-quoted or bare. The
 * leading whitespace stops "href" from matching inside "data-href".
 */
function attr(tag, name) {
  const match = tag.match(
    new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i')
  );
  const value = match ? (match[1] ?? match[2] ?? match[3]) : undefined;
  return value?.replace(/&amp;/gi, '&');
}

/** Pulls icon hrefs out of <link rel="...icon..."> tags, largest hint first. */
function iconHrefsFromHtml(html, base) {
  const candidates = [];
  const tagPattern = /<link\b[^>]*>/gi;

  for (const [tag] of html.matchAll(tagPattern)) {
    const rel = attr(tag, 'rel')?.toLowerCase();
    if (!rel || !/\bicon\b/.test(rel)) continue;
    if (rel.includes('mask-icon')) continue; // A single-colour silhouette.

    const href = attr(tag, 'href')?.trim();
    if (!href) continue;

    const size = Number(attr(tag, 'sizes')?.match(/^\d+/)?.[0] ?? 0);
    // Prefer apple-touch-icon: it is reliably a large, square PNG.
    // An SVG comes next: it has no size hint but is sharp at any size.
    const isSvg = /svg/i.test(attr(tag, 'type') ?? '') || /\.svg(?:[?#]|$)/i.test(href);
    const bonus = rel.includes('apple-touch-icon') ? 180 : isSvg ? 150 : 0;

    try {
      candidates.push({ url: new URL(href, base).href, score: size + bonus });
    } catch {
      // Malformed href — skip it.
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  // Tiles show icons large. If the page only offers small ones, try the
  // conventional location of the big one, which many apps do not advertise.
  if (!(candidates[0]?.score >= LARGE_ICON)) {
    candidates.unshift({ url: new URL('/apple-touch-icon.png', base).href });
  }
  return [...new Set(candidates.map((c) => c.url))].slice(0, MAX_CANDIDATES);
}

/** A fetched icon worth keeping: a type we serve, and a harmless SVG. */
function usable(icon) {
  if (!icon || !MIME_EXT.has(icon.type)) return false;
  return icon.type !== 'image/svg+xml' || checkSvg(icon.buffer) === null;
}

async function save(buffer, type) {
  const ext = MIME_EXT.get(type);
  if (!ext) return null;

  const name = `${createHash('sha256').update(buffer).digest('hex').slice(0, 32)}.${ext}`;
  const file = path.join(ICON_DIR, name);
  try {
    // Already cached: identical bytes, identical name. Touch it anyway, so the
    // garbage collector's grace period covers it until the link is stored.
    const now = new Date();
    await fs.utimes(file, now, now);
  } catch {
    await fs.writeFile(file, buffer);
  }
  return name;
}

/**
 * Resolves the best icon for a site and caches it.
 * Returns { type: 'file', value } on success, or null if nothing was found.
 */
export async function fetchFavicon(siteUrl) {
  let origin;
  try {
    const parsed = new URL(siteUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    origin = parsed.origin;
  } catch {
    return null;
  }

  const sources = [];

  // Icon <link>s live in <head>, so the first MAX_HTML_BYTES is plenty; a
  // bigger page is cut short rather than given up on.
  const page = await fetchWithTimeout(siteUrl, {
    accept: 'text/html,application/xhtml+xml',
    maxBytes: MAX_HTML_BYTES,
    truncate: true,
  });
  if (page?.type.startsWith('text/html')) {
    sources.push(...iconHrefsFromHtml(page.buffer.toString('utf8'), page.url));
  }

  sources.push(new URL('/favicon.ico', origin).href);

  for (const source of new Set(sources)) {
    const icon = await fetchWithTimeout(source, {
      accept: 'image/*',
      maxBytes: MAX_ICON_BYTES,
    });
    if (!usable(icon)) continue;
    const name = await save(icon.buffer, icon.type);
    if (name) return { type: 'file', value: name };
  }

  return null;
}

/** Caches an icon the admin supplied by URL, so it is served locally too. */
export async function cacheFromUrl(iconUrl) {
  try {
    const parsed = new URL(iconUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  } catch {
    return null;
  }

  const icon = await fetchWithTimeout(iconUrl, {
    accept: 'image/*',
    maxBytes: MAX_ICON_BYTES,
  });
  if (!usable(icon)) return null;

  const name = await save(icon.buffer, icon.type);
  return name ? { type: 'file', value: name } : null;
}

// ------------------------------------------------------------------ uploads

/** Content types the upload endpoint accepts, for express.raw(). */
export function uploadTypes() {
  return [...UPLOAD_MIME_EXT.keys()];
}

/**
 * An SVG is the one image that is also a document: served from /icons it is
 * same-origin, so a hostile one could try to script. /icons is served with a
 * sandboxing CSP (see server.js), which is the real guarantee; this check is
 * the second line. An icon has no legitimate need for any of this, so
 * anything active is rejected outright rather than stripped. Element names
 * may carry a namespace prefix ("svg:script"), so the patterns allow one.
 */
const SVG_FORBIDDEN = [
  [/<\s*([\w.-]+:)?script/i, 'scripts'],
  [/<\s*([\w.-]+:)?foreignObject/i, 'embedded HTML'],
  [
    /<\s*([\w.-]+:)?(iframe|embed|object|animate\w*|set|handler|listener)\b/i,
    'embedded or animated content',
  ],
  // "/" and quotes also end an attribute name: <g/onload=…> is an attribute.
  [/[\s/"']on[a-z]+\s*=/i, 'event handlers'],
  [/<!ENTITY/i, 'entity definitions'],
];

/**
 * Links an icon may contain: a fragment within itself ("#shape", for <use>)
 * or an embedded raster image. Matching what is allowed rather than what is
 * not is what defeats encodings like "jav&#x61;script:".
 */
const SVG_SAFE_LINK = /^(#[\w.:-]*|data:image\/(png|jpeg|gif|webp);base64,[a-z0-9+/=\s]*)$/i;
const SVG_LINK_ATTR = /[\s/"'](?:[\w.-]+:)?(href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;

function checkSvg(buffer) {
  const text = buffer.toString('utf8');
  if (!/<svg[\s/>]/i.test(text)) return 'That file is not a valid SVG.';
  for (const [pattern, what] of SVG_FORBIDDEN) {
    if (pattern.test(text)) return `That SVG contains ${what}, which is not allowed in an icon.`;
  }
  for (const match of text.matchAll(SVG_LINK_ATTR)) {
    const value = (match[2] ?? match[3] ?? match[4]).trim();
    if (!SVG_SAFE_LINK.test(value)) {
      return 'That SVG links to other content, which is not allowed in an icon.';
    }
  }
  return null;
}

/** Guards against a mislabelled — or disguised — upload. */
function checkMagic(ext, buffer) {
  if (ext === 'png') {
    return buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  }
  if (ext === 'jpg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (ext === 'gif') {
    return /^GIF8[79]a$/.test(buffer.subarray(0, 6).toString('latin1'));
  }
  return true; // SVG is text; checkSvg() covers it.
}

/**
 * Stores a PNG, JPG, GIF or SVG the admin uploaded. Returns
 * { icon } on success or { error } with a message fit to show them.
 */
export async function saveUpload(buffer, contentType) {
  const type = (contentType ?? '').split(';')[0].trim().toLowerCase();
  const ext = UPLOAD_MIME_EXT.get(type);
  if (!ext) return { error: 'Icons must be a PNG, JPG, GIF or SVG.' };

  if (!Buffer.isBuffer(buffer) || buffer.byteLength === 0) {
    return { error: 'That file is empty.' };
  }
  if (buffer.byteLength > MAX_UPLOAD_BYTES) {
    return { error: `Icons must be ${Math.round(MAX_UPLOAD_BYTES / 1024)} kB or smaller.` };
  }
  if (!checkMagic(ext, buffer)) {
    return { error: `That file is not really a ${ext === 'jpg' ? 'JPG' : ext.toUpperCase()}.` };
  }
  if (ext === 'svg') {
    const problem = checkSvg(buffer);
    if (problem) return { error: problem };
  }

  const name = await save(buffer, type);
  if (!name) return { error: 'Could not store that icon.' };
  reserve(name);
  return { icon: { type: 'file', value: name } };
}

/**
 * Uploads land on disk before the link that references them is saved, so the
 * collector has to be told to leave them alone in between — the admin may sit
 * on a half-filled form for a while, and an unrelated edit runs a GC pass.
 */
const RESERVE_MS = 30 * 60 * 1000;
const reserved = new Map(); // name -> expiry

function reserve(name) {
  reserved.set(name, Date.now() + RESERVE_MS);
}

/** True if `name` is one of our cached icons and still on disk. */
export async function isCached(name) {
  if (typeof name !== 'string' || !CACHED_NAME.test(name)) return false;
  try {
    await fs.access(path.join(ICON_DIR, name));
    return true;
  } catch {
    return false;
  }
}

/**
 * Deletes cached icons no link references any more. Runs after deletes and
 * edits so data/icons/ cannot grow without bound.
 */
export async function collectGarbage(links) {
  const inUse = new Set(
    links.filter((l) => l.icon?.type === 'file').map((l) => l.icon.value)
  );
  const now = Date.now();

  for (const [name, expiry] of reserved) {
    if (expiry <= now) reserved.delete(name);
    else inUse.add(name);
  }

  try {
    const files = await fs.readdir(ICON_DIR);
    await Promise.all(
      files.map(async (file) => {
        if (inUse.has(file)) return;
        // A concurrent save may have just written this icon and not yet stored
        // the link that references it. Leave anything recent alone; it will be
        // collected on a later pass if it really is unused.
        const full = path.join(ICON_DIR, file);
        const stat = await fs.stat(full).catch(() => null);
        if (!stat || now - stat.mtimeMs < GC_GRACE_MS) return;
        await fs.unlink(full).catch(() => {});
      })
    );
  } catch {
    // Cache directory missing or unreadable — nothing to clean.
  }
}

export function iconDir() {
  return ICON_DIR;
}
