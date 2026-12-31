import { describe, expect, it } from 'vitest';
import { copyFiles, original, stylesheetFiles } from '../src/copyfiles.ts';
import type { PageTree } from '../src/copyread/reader.mjs';

const page = (css: string[], media: { url: string; kind?: string; svg?: string }[]): PageTree => ({ url: 'https://s.example/', title: '', css, blocks: [], menus: {}, media: media.map((m) => ({ kind: 'image', ...m })), left: [] });

/** A stand-in website that counts what it is asked for. */
function site(files: Record<string, [string, string | Uint8Array<ArrayBuffer>]>) {
  const asked: string[] = [];
  const get = (async (input: string | URL | Request) => {
    asked.push(String(input));
    const hit = files[String(input)];
    return hit ? new Response(hit[1], { headers: { 'content-type': hit[0] } }) : new Response('gone', { status: 404 });
  }) as typeof fetch;
  return { get, asked };
}

describe("a copied website's files", () => {
  it('finds the original picture behind a resized Next.js one', () => {
    expect(original('https://s.example/_next/image?url=%2Fa%2Fb.png&w=640&q=75')).toBe('https://s.example/a/b.png');
    expect(original('https://s.example/a.png?w=1')).toBe('https://s.example/a.png?w=1');
  });

  it("lists every file a stylesheet points at, made whole, leaving out inline data", () => {
    const css = `a{background:url('../img/a.png')}b{src:url("https://cdn.example/f.woff2")}c{background:url(data:image/png;base64,AA)}d{mask:url(#m)}`;
    expect(stylesheetFiles(css, 'https://s.example/css/site.css')).toEqual(['https://s.example/img/a.png', 'https://cdn.example/f.woff2']);
  });

  it('keeps each file once, names it by its address, and lists what it could not keep', async () => {
    const { get, asked } = site({
      'https://s.example/a.css': ['text/css', 'x{background:url(/bg.png)}y{background:url(/bg.png)}z{background:url(/gone.png)}'],
      'https://s.example/b.css': ['text/css', 'x{background:url(/bg.png)}'],
      'https://s.example/bg.png': ['image/png', 'bg'],
      'https://s.example/hero.jpg': ['image/jpeg', 'hero'],
      'https://s.example/page.html': ['text/html', '<p>'],
      'https://s.example/big.mp4': ['video/mp4', new Uint8Array(new ArrayBuffer(2048))],
    });
    const pages = {
      home: page(['https://s.example/a.css', 'https://s.example/b.css'], [{ url: 'https://s.example/hero.jpg' }, { url: 'https://s.example/d.svg', kind: 'svg', svg: '<svg/>' }, { url: 'https://s.example/page.html' }]),
      about: page(['https://s.example/a.css'], [{ url: 'https://s.example/_next/image?url=%2Fhero.jpg&w=640' }, { url: 'https://s.example/big.mp4', kind: 'video' }]),
    };
    const { files, map, missing } = await copyFiles(pages, { get, paceMs: 0, maxFile: 1024 });
    expect(Object.keys(map).sort()).toEqual(['https://s.example/a.css', 'https://s.example/b.css', 'https://s.example/bg.png', 'https://s.example/hero.jpg']);
    expect(Object.values(map).every((n) => /^copy-[0-9a-f]{16}\.(css|png|jpg)$/.test(n))).toBe(true);
    expect(map['https://s.example/hero.jpg']).toMatch(/\.jpg$/);
    // Not a type a copy keeps, gone, or bigger than a file may be: the import tries the website for these.
    expect(missing.sort()).toEqual(['https://s.example/big.mp4', 'https://s.example/gone.png', 'https://s.example/page.html']);
    expect(files).toHaveLength(4);
    // Each address asked for once, and the drawing read with its markup not at all.
    expect(asked.length).toBe(new Set(asked).size);
    expect(asked).not.toContain('https://s.example/d.svg');
  });

  it('stops keeping files once they add up to the most a copy may hold', async () => {
    const { get } = site({ 'https://s.example/1.png': ['image/png', 'aaaa'], 'https://s.example/2.png': ['image/png', 'bbbb'] });
    const { map, missing } = await copyFiles({ home: page([], [{ url: 'https://s.example/1.png' }, { url: 'https://s.example/2.png' }]) }, { get, paceMs: 0, maxTotal: 6 });
    expect(Object.keys(map)).toEqual(['https://s.example/1.png']);
    expect(missing).toEqual(['https://s.example/2.png']);
  });
});
