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

  it('finds quoted @import stylesheets, and reads a long run of url( in one pass', () => {
    const css = `@import "theme.css";@import url(print.css) print;a{background:url( "b.png" )}`;
    expect(stylesheetFiles(css, 'https://s.example/css/site.css')).toEqual(['https://s.example/css/theme.css', 'https://s.example/css/print.css', 'https://s.example/css/b.png']);
    const started = performance.now();
    stylesheetFiles('url('.repeat(200_000), 'https://s.example/');
    stylesheetFiles('url("'.repeat(200_000), 'https://s.example/');
    stylesheetFiles('@import '.repeat(200_000), 'https://s.example/');
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('reads a quoted address with brackets in its name', () => {
    const css = `a{background:url("image(1).png")}b{background:url('x(2.png')}c{background:URL(plain.png)}`;
    expect(stylesheetFiles(css, 'https://s.example/css/')).toEqual(['https://s.example/css/image(1).png', 'https://s.example/css/x(2.png', 'https://s.example/css/plain.png']);
  });

  it('steps over comments and strings that write url( or @import', () => {
    const css = `/* url( */ a{background:url(hero.png)} b{content:"url(fake.png)"} /* @import "no.css"; */ c{background:url(two.png)}`;
    expect(stylesheetFiles(css, 'https://s.example/css/')).toEqual(['https://s.example/css/hero.png', 'https://s.example/css/two.png']);
    const started = performance.now();
    stylesheetFiles('/*'.repeat(200_000), 'https://s.example/');
    stylesheetFiles('"'.repeat(200_000), 'https://s.example/');
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('steps over an escaped quote inside a string, so the address after it is kept or listed missing', async () => {
    const css = 'a::before{content:"\\""} b{background:url(hero.png)} c{content:\'it\\\'s\'} d{background:url(gone.png)}';
    expect(stylesheetFiles(css, 'https://s.example/css/')).toEqual(['https://s.example/css/hero.png', 'https://s.example/css/gone.png']);
    const { get } = site({
      'https://s.example/a.css': ['text/css', css.replaceAll('url(', 'url(css/')],
      'https://s.example/css/hero.png': ['image/png', 'PNG'],
    });
    const { map, missing } = await copyFiles({ home: page(['https://s.example/a.css'], []) }, { get, paceMs: 0 });
    expect(Object.keys(map)).toContain('https://s.example/css/hero.png');
    expect(missing).toEqual(['https://s.example/css/gone.png']);
    const started = performance.now();
    stylesheetFiles('"' + '\\"'.repeat(200_000), 'https://s.example/');
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("keeps the files a stylesheet's imported stylesheets point at", async () => {
    const { get } = site({
      'https://s.example/a.css': ['text/css', '@import "b.css";'],
      'https://s.example/b.css': ['text/css', '@import url(c.css);'],
      'https://s.example/c.css': ['text/css', 'x{src:url(f.woff2)}'],
      'https://s.example/f.woff2': ['font/woff2', 'wOF2'],
    });
    const { map } = await copyFiles({ home: page(['https://s.example/a.css'], []) }, { get, paceMs: 0 });
    expect(Object.keys(map).sort()).toEqual(['https://s.example/a.css', 'https://s.example/b.css', 'https://s.example/c.css', 'https://s.example/f.woff2']);
  });

  it('stops reading a file as soon as it is bigger than a file may be', async () => {
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({ pull: (c) => { sent += 1024; c.enqueue(new Uint8Array(1024)); } });
    const get = (async () => new Response(endless, { headers: { 'content-type': 'video/mp4' } })) as typeof fetch;
    const { missing } = await copyFiles({ home: page([], [{ url: 'https://s.example/v.mp4', kind: 'video' }]) }, { get, paceMs: 0, maxFile: 4096 });
    expect(missing).toEqual(['https://s.example/v.mp4']);
    expect(sent).toBeLessThan(16 * 1024);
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
