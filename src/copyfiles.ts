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

/** The name a copied file is kept under: the same address always gets the same name. */
export const COPY_FILE_NAME = /^copy-[0-9a-f]{16}\.(css|png|jpg|webp|gif|avif|svg|ico|woff2|woff|ttf|otf|mp4|webm|json)$/;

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

/** Every address a stylesheet points at (fonts, pictures), made whole. */
export function stylesheetFiles(css: string, from: string): string[] {
  const out = new Set<string>();
  for (const [, , ref] of css.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)) {
    if (!ref || ref.startsWith('data:') || ref.startsWith('#')) continue;
    try {
      out.add(new URL(ref, from).href);
    } catch {
      /* not an address */
    }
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
  const fetchOne = async (url: string): Promise<CopiedFile | null> => {
    if (url in map || missing.includes(url)) return null;
    await pace();
    try {
      const res = await get(url, { signal: AbortSignal.timeout(60_000) });
      const type = res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
      const ext = COPY_FILE_TYPES[type];
      const body = res.ok && ext ? new Uint8Array(await res.arrayBuffer()) : null;
      if (!body?.length || !ext || body.length > maxFile || total + body.length > maxTotal) throw new Error('not kept');
      total += body.length;
      const file = { url, name: nameOf(url, ext), body, type };
      files.push(file);
      map[url] = file.name;
      return file;
    } catch {
      missing.push(url);
      return null;
    }
  };
  const { css, media } = wanted(pages);
  for (const url of css) {
    const sheet = await fetchOne(url);
    if (!sheet) continue;
    for (const inner of stylesheetFiles(new TextDecoder().decode(sheet.body), url)) await fetchOne(inner);
  }
  for (const url of media) await fetchOne(url);
  return { files, map, missing };
}
