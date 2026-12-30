// Make It Yours (anypress.io/try): a visitor's website read by the whole-site reader by the owner's page rule, then
// sorted into the demo's parts.
import { describe, expect, it } from 'vitest';
import { mainPagesOf, readWebsite, type ReferenceBundle, type SiteFirecrawl } from '../src/referencesite.ts';
import { extrasOf, partsOf, summaryOf, withProducts, wordsOf } from '../src/visitorparts.ts';

const ABOUT = 'We are a family bakery on Main Street. We have baked sourdough every morning since 1998, with flour from local mills.';

function fakeSite(paths: string[]) {
  const batches: string[][] = [];
  const crawls: { url: string; limit: number }[] = [];
  const scraped: string[] = [];
  const page = (url: string) => {
    const path = new URL(url).pathname;
    return {
      markdown: path === '/about' ? `# About us\n\n${ABOUT}\n\n![team](https://cdn.example/team.jpg)` : `# ${path}`,
      metadata: { title: path === '/blog/first-loaf' ? 'Our first loaf of the year' : `Page ${path}`, sourceURL: url, statusCode: 200 },
      imageDetails: path === '/about' ? [{ url: 'https://cdn.example/team.jpg', alt: 'Our team', width: 1600, height: 1000 }, { url: 'https://cdn.example/logo.png', alt: 'logo', width: 1200, height: 300 }] : [],
    };
  };
  const firecrawl = {
    scrape: async (url: string, options: any) => {
      scraped.push(`${url} ${options.mobile ? 'phone' : 'desktop'}`);
      return {
        ...page(url),
        branding: { brandName: 'Bakery', colors: { primary: '#c87e1e' } },
        linksWithText: [
          { url: 'https://bakery.example/about', text: 'About' },
          { url: 'https://bakery.example/menu', text: 'Menu' },
          { url: 'https://bakery.example/catering', text: 'Catering' },
          { url: 'https://bakery.example/book', text: 'Book a table' },
        ],
        emails: ['hello@bakery.example'],
        phoneNumbers: ['+1 555 010 2000'],
      };
    },
    map: async () => ({ links: paths.map((p) => ({ url: `https://bakery.example${p}` })) }),
    startCrawl: async (url: string, options: any) => {
      crawls.push({ url, limit: options.limit });
      return { id: 'crawl', url };
    },
    getCrawlStatus: async () => {
      const data = paths.slice(0, crawls.at(-1)!.limit).map((p) => page(`https://bakery.example${p}`));
      return { id: 'crawl', status: 'completed', total: data.length, completed: data.length, creditsUsed: data.length, data };
    },
    getCrawlErrors: async () => ({ errors: [], robotsBlocked: [] }),
    cancelCrawl: async () => true,
    startBatchScrape: async (urls: string[]) => {
      batches.push(urls);
      return { id: `batch:${batches.length - 1}`, url: '' };
    },
    getBatchScrapeStatus: async (id: string) => {
      const data = batches[Number(id.slice(6))]!.map(page);
      return { status: 'completed', total: data.length, completed: data.length, creditsUsed: data.length, data };
    },
    getBatchScrapeErrors: async () => ({ errors: [], robotsBlocked: [] }),
    cancelBatchScrape: async () => true,
  };
  const get = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === '/') return new Response('<p>a bakery</p>', { headers: { 'content-type': 'text/html' } });
    return new Response('not found', { status: 404, headers: { 'content-type': 'text/html' } });
  }) as typeof fetch;
  return { firecrawl: firecrawl as unknown as SiteFirecrawl, get, batches, crawls, scraped };
}

const products = Array.from({ length: 24 }, (_, i) => `/products/loaf-${i + 1}`);
const big = ['/', '/about', '/contact', '/menu', '/catering', '/book', '/blog', '/blog/first-loaf', '/careers', ...products];
const small = ['/', '/about', '/contact', '/menu', '/blog/first-loaf'];

describe('a visitor website read by the owner page rule', () => {
  it('reads a site of 20 pages or fewer whole, without the phone picture', async () => {
    const site = fakeSite(small);
    const spend = { credits: 0 };
    const bundle = await readWebsite('https://bakery.example/', { maxPages: 21, credits: 25, wholeUpTo: 20, phonePicture: false }, { firecrawl: site.firecrawl, get: site.get, pollMs: 1 }, spend);
    expect(site.crawls).toHaveLength(1);
    expect(site.scraped).toEqual(['https://bakery.example/ desktop']);
    expect(bundle.pages.map((p) => new URL(p.url).pathname).sort()).toEqual(['/', '/about', '/blog/first-loaf', '/contact', '/menu']);
    expect(summaryOf(bundle)).toMatchObject({ mainPagesOnly: false, skipped: 0 });
  });

  it('reads only the main pages of a bigger site and says why the rest were left', async () => {
    const site = fakeSite(big);
    const spend = { credits: 0 };
    const bundle = await readWebsite('https://bakery.example/', { maxPages: 21, credits: 25, wholeUpTo: 20, phonePicture: false }, { firecrawl: site.firecrawl, get: site.get, pollMs: 1 }, spend);
    expect(site.crawls).toHaveLength(0);
    expect(site.batches).toHaveLength(1);
    expect(site.batches[0]!.map((u) => new URL(u).pathname)).toEqual(['/about', '/contact', '/menu', '/book', '/blog', '/catering']);
    const loaf = bundle.coverage!.urls.find((u) => u.url.endsWith('/products/loaf-3'));
    expect(loaf).toMatchObject({ status: 'skipped', reason: 'not read: main pages only, the site has 32 pages to read' });
    expect(summaryOf(bundle)).toMatchObject({ mainPagesOnly: true, read: 7 });
    expect(spend.credits).toBeLessThanOrEqual(25);
  });

  it('picks one of each kind of main page, then the menu top-level pages', () => {
    const home = new URL('https://x.example/');
    const urls = ['/blog/post', '/about-us', '/team', '/shop', '/store', '/pricing', '/services', '/menu', '/gallery', '/contact-us'].map((p) => `https://x.example${p}`);
    expect(mainPagesOf(urls, [{ url: '/gallery' }, { url: '/blog/post' }], home).map((u) => new URL(u).pathname)).toEqual(['/about-us', '/shop', '/pricing', '/services', '/contact-us', '/gallery']);
  });
});

describe('the parts a read gives a demo', () => {
  const bundle = (over: Partial<ReferenceBundle> = {}): ReferenceBundle => ({
    kind: 'website',
    source: 'https://bakery.example/',
    title: 'Bakery',
    platform: 'wordpress',
    design: { colors: {}, fonts: { heading: null, body: null, all: [] }, fontSizes: {}, radius: null, colorScheme: null, logo: null, spacing: null } as unknown as ReferenceBundle['design'],
    pages: [
      { url: 'https://bakery.example/', title: 'Home', text: '# Home', sections: [], screenshot: null, mobileScreenshot: null, images: [], links: [], menuLinks: [{ url: 'https://bakery.example/book', text: 'Book' }], seo: null },
      {
        url: 'https://bakery.example/about',
        title: 'About',
        text: `# About\n\nShort.\n\n${ABOUT}\n\n- a list item that is long enough to count as a paragraph if lists were kept\n\n[Read more](https://bakery.example/x)`,
        sections: [],
        screenshot: null,
        mobileScreenshot: null,
        images: [],
        links: [],
        imageDetails: [
          { url: 'https://cdn.example/small.jpg', alt: null, width: 300, height: 200 },
          { url: 'https://cdn.example/oven.jpg', alt: 'The oven', width: 1200, height: 800 },
          { url: 'https://cdn.example/hero.jpg', alt: null, width: 2400, height: 1200 },
          { url: 'https://cdn.example/site-logo.png', alt: null, width: 1200, height: 400 },
        ],
        seo: null,
      },
    ],
    items: [
      { kind: 'post', url: 'https://bakery.example/old', title: 'Old news', text: '', date: '2025-01-01', images: [] },
      { kind: 'post', url: 'https://bakery.example/new', title: 'New rye', text: '', date: '2026-12-01', images: [] },
      { kind: 'page', url: 'https://bakery.example/p', title: 'A page', text: '', date: null, images: [] },
    ],
    products: [{ url: null, title: 'Sourdough', handle: 'sourdough', description: 'Our loaf', vendor: null, type: null, tags: [], price: '9.00', compareAtPrice: null, images: ['https://cdn.example/loaf.jpg'], variants: [] }],
    collections: [],
    coverage: null,
    verification: {},
    contact: { emails: ['hello@bakery.example'], phones: [] },
    notes: [],
    ...over,
  });

  it('keeps a page own words: paragraphs only, no lists, links or pictures', () => {
    expect(wordsOf(`# Title\n\n${ABOUT}\n\n![x](y)\n\n- ${ABOUT}`)).toBe(ABOUT);
    expect(wordsOf('# Only a heading')).toBeNull();
  });

  it('sorts a read into About, posts, booking, products, big photos and contact', () => {
    const extras = extrasOf(bundle());
    expect(extras.about).toEqual({ text: ABOUT, from: 'https://bakery.example/about' });
    expect(extras.posts).toEqual([
      { title: 'New rye', url: 'https://bakery.example/new' },
      { title: 'Old news', url: 'https://bakery.example/old' },
    ]);
    expect(extras.bookingPage).toBe('https://bakery.example/book');
    expect(extras.products).toEqual([{ name: 'Sourdough', description: 'Our loaf', price: '9.00', image: 'https://cdn.example/loaf.jpg' }]);
    expect(extras.photos).toEqual(['https://cdn.example/hero.jpg', 'https://cdn.example/oven.jpg']);
    expect(extras.emails).toEqual(['hello@bakery.example']);
  });

  it('marks each part found, with where it came from, or missing', () => {
    const extras = extrasOf(bundle({ items: [], products: [], pages: [bundle().pages[0]!] }));
    const parts = partsOf({
      source: 'https://bakery.example/',
      name: 'Bakery',
      tagline: null,
      about: null,
      phone: null,
      address: null,
      hours: [],
      colors: { primary: '#c87e1e' },
      fonts: { heading: null, body: null },
      logo: null,
      photos: ['photo-1.jpg'],
      items: [],
      extras,
    });
    expect(parts.name).toEqual({ status: 'found', from: ['https://bakery.example/'] });
    expect(parts.booking).toEqual({ status: 'found', from: ['https://bakery.example/book'] });
    expect(parts.contact.status).toBe('found');
    for (const missing of ['tagline', 'logo', 'about', 'offer', 'shop', 'blog', 'photos', 'fonts'] as const) expect(parts[missing]).toEqual({ status: 'missing', from: [] });
  });

  it('adds the priced products found on other pages to the home page offers, priced first, once each', () => {
    const home = [{ name: 'Sourdough', price: null }, { name: 'Rye', price: '$8' }];
    const products = [
      { name: 'rye', description: null, price: '$8', image: null },
      { name: 'Seeded loaf', description: 'Seeds', price: '$9', image: 'https://cdn.example/seeded.jpg' },
    ];
    expect(withProducts(home, products).map((i) => i?.name)).toEqual(['Rye', 'Seeded loaf', 'Sourdough']);
    expect(withProducts([], products)).toHaveLength(2);
  });
});
