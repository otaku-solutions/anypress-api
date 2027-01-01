// The files a copied website's pages need (its stylesheets and every file they point at, its pictures, videos and
// animations), kept with the copy. A demo on WordPress Playground runs in the visitor's browser, which may not download
// files from another website (the website would have to allow it, and most don't), so AnyPress Client's copy import
// takes these copies instead of the website's own addresses. Each file is fetched once, paced, and never from a
// private address.
import { createHash } from 'node:crypto';
import { pacer } from './copyread.ts';
import type { PageTree } from './copyread/reader.mjs';

/** A file kept with a copy: its name among the demo's files, and the address it came from. */
interface CopiedFile {
  url: string;
  name: string;
  body: Uint8Array;
  type: string;
}

/** The file types a copy keeps, by what the website says they are, with the extension each is kept under. */
export const COPY_FILE_TYPES: Record<string, string> = {
  'text/css': 'css',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
  'font/woff2': 'woff2',
  'font/woff': 'woff',
  'font/ttf': 'ttf',
  'font/otf': 'otf',
  'application/font-woff': 'woff',
  'application/font-woff2': 'woff2',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'application/json': 'json',
};

/** A copy's file as the demo keeps it: copy-<run>-<hash of its address>.<ext>, and the run's manifest, copy-<run>.json. */
export const COPY_FILE_NAME = /^copy-[0-9a-f]{12}(?:-[0-9a-f]{16}\.(?:css|png|jpg|webp|gif|avif|svg|ico|woff2|woff|ttf|otf|mp4|webm|json)|\.json)$/;

const nameOf = (url: string, ext: string) => `copy-${createHash('sha256').update(url).digest('hex').slice(0, 16)}.${ext}`;

/** The original file behind a resized copy from Next.js's picture route (/_next/image?url=...), as the import fetches it. */
export function original(url: string): string {
  try {
    const u = new URL(url);
    const inner = u.searchParams.get('url');
    return u.pathname.includes('/_next/image') && inner ? new URL(inner, u).href : url;
  } catch {
    return url;
  }
}

/** An address as a stylesheet writes it, made whole; null for inline data, an anchor or not an address. */
function absolute(ref: string, from: string): string | null {
  const bare = ref.trim().replace(/^(['"])(.*)\1$/s, '$2').trim();
  if (!bare || bare.startsWith('data:') || bare.startsWith('#')) return null;
  try {
    return new URL(bare, from).href;
  } catch {
    return null;
  }
}

/** Where a run of spaces after `at` ends. */
function skipSpace(css: string, at: number): number {
  while (at < css.length && /\s/.test(css[at]!)) at++;
  return at;
}

/** The address inside `url(` starting at `at` (quoted or bare), and where reading goes on; null when it never closes. */
function readUrl(css: string, at: number): { ref: string; next: number } | null {
  const start = skipSpace(css, at);
  const quote = css[start];
  if (quote === '"' || quote === "'") {
    const end = css.indexOf(quote, start + 1);
    const close = end < 0 ? -1 : css.indexOf(')', end + 1);
    return close < 0 ? null : { ref: css.slice(start + 1, end), next: close + 1 };
  }
  const close = css.indexOf(')', start);
  return close < 0 ? null : { ref: css.slice(start, close), next: close + 1 };
}

/** The quoted address after `@import` at `at`; null when it is written with url() (the scan finds that next). */
function readImport(css: string, at: number): { ref: string; next: number } | null {
  const start = skipSpace(css, at);
  const quote = css[start];
  if (quote !== '"' && quote !== "'") return null;
  const end = css.indexOf(quote, start + 1);
  return end < 0 ? null : { ref: css.slice(start + 1, end), next: end + 1 };
}

/** Where a string that starts at `at` ends (just past its closing quote), stepping over backslash escapes; -1 when it never closes. */
function skipString(css: string, quote: string, at: number): number {
  for (let i = at; i < css.length; i++) {
    if (css[i] === '\\') i++;
    else if (css[i] === quote) return i + 1;
  }
  return -1;
}

/** Where a comment or a string that starts at `at` ends (just past it); -1 when it never closes. */
function skipOver(css: string, open: string, at: number): number {
  if (open !== '/*') return skipString(css, open, at);
  const end = css.indexOf('*/', at);
  return end < 0 ? -1 : end + 2;
}

/**
 * Every address a stylesheet writes, in one pass that never reads a character twice. Comments and strings are stepped
 * over whole, so a `url(` written inside them is not an address.
 */
function* stylesheetRefs(css: string): Generator<string> {
  const token = /url\(|@import|\/\*|["']/gi;
  let m: RegExpExecArray | null;
  while ((m = token.exec(css))) {
    const tok = m[0].toLowerCase();
    if (tok !== 'url(' && tok !== '@import') {
      const next = skipOver(css, tok, token.lastIndex);
      if (next < 0) return; // an unclosed comment or string runs to the end of the sheet
      token.lastIndex = next;
      continue;
    }
    const found = tok === 'url(' ? readUrl(css, token.lastIndex) : readImport(css, token.lastIndex);
    if (found) {
      yield found.ref;
      token.lastIndex = found.next;
    } else if (tok === 'url(') {
      return; // an unclosed url( runs to the end of the sheet
    }
  }
}

/** Every address a stylesheet points at (fonts, pictures, the stylesheets it imports), made whole. */
export function stylesheetFiles(css: string, from: string): string[] {
  const out = new Set<string>();
  for (const ref of stylesheetRefs(css)) {
    const url = absolute(ref, from);
    if (url) out.add(url);
  }
  return [...out];
}

/** The addresses the pages' stylesheets and media come from, in the order the import asks for them. */
function wanted(pages: Record<string, PageTree>): { css: string[]; media: string[] } {
  const css = new Set<string>();
  const media = new Set<string>();
  for (const page of Object.values(pages)) {
    for (const url of page.css ?? []) css.add(url);
    for (const m of (page.media ?? []) as { url: string; kind?: string; svg?: string }[]) {
      // A drawing read with its markup needs no download.
      if (m.kind === 'svg' && m.svg) continue;
      media.add(original(m.url));
    }
  }
  return { css: [...css], media: [...media] };
}

export interface CopyFilesOptions {
  /** A GET that never reaches a private address (publicFetch with a large enough body cap). */
  get: typeof fetch;
  /** Milliseconds between two downloads. */
  paceMs?: number;
  /** The largest file kept. */
  maxFile?: number;
  /** The most all the files may add up to. */
  maxTotal?: number;
}

/** A response's body, or null once it is longer than `limit` bytes (read no further than one chunk past it). */
async function readUpTo(res: Response, limit: number): Promise<Uint8Array | null> {
  if (limit <= 0 || Number(res.headers.get('content-length') ?? 0) > limit) {
    await res.body?.cancel();
    return null;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.length;
  }
  return body;
}

/**
 * Downloads the files `pages` need, each once. `map` gives each address the name its copy is kept under; an address
 * whose file couldn't be kept (gone, too big, not a type a copy keeps) is in `missing` and the import tries the website.
 */
export async function copyFiles(pages: Record<string, PageTree>, { get, paceMs = 300, maxFile = 50 * 1024 ** 2, maxTotal = 300 * 1024 ** 2 }: CopyFilesOptions) {
  const pace = pacer(paceMs);
  const files: CopiedFile[] = [];
  const map: Record<string, string> = {};
  const missing: string[] = [];
  let total = 0;
  const keep = async (url: string): Promise<CopiedFile | null> => {
    await pace();
    const res = await get(url, { signal: AbortSignal.timeout(60_000) });
    const type = res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
    const ext = COPY_FILE_TYPES[type];
    const body = res.ok && ext ? await readUpTo(res, Math.min(maxFile, maxTotal - total)) : null;
    if (!body?.length || !ext) return null;
    total += body.length;
    return { url, name: nameOf(url, ext), body, type };
  };
  // Each address once; a stylesheet's own files (and the stylesheets it imports, and theirs) right after it.
  const fetchOne = async (url: string): Promise<void> => {
    if (url in map || missing.includes(url)) return;
    const file = await keep(url).catch(() => null);
    if (!file) {
      missing.push(url);
      return;
    }
    files.push(file);
    map[url] = file.name;
    if (file.type !== 'text/css') return;
    for (const inner of stylesheetFiles(new TextDecoder().decode(file.body), url)) await fetchOne(inner);
  };
  const { css, media } = wanted(pages);
  for (const url of [...css, ...media]) await fetchOne(url);
  return { files, map, missing };
}
