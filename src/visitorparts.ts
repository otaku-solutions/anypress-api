// Make It Yours (anypress.io/try): what a visitor's website gave each part of their demo. The website is read with the
// full-site reader (src/referencesite.ts) and sorted here into one record per part, found or missing, with the pages
// each came from. The demo builds every part from this record alone (templates/anypress-store/playground/sample/
// prospect.php), and /try shows the visitor which parts came from their website and which weren't found.
import type { ReferenceBundle } from './referencesite.ts';

/** Every part of a demo, in the order the demo builds them. */
export type PartName = 'name' | 'tagline' | 'logo' | 'colours' | 'fonts' | 'hero' | 'offer' | 'about' | 'photos' | 'contact' | 'menu' | 'booking' | 'shop' | 'blog';

export interface PartStatus {
  status: 'found' | 'missing';
  /** The pages it came from. */
  from: string[];
}

/** What the read added to the home page's: the parts other pages hold. */
export interface VisitorExtras {
  /** The About page's own words. */
  about: { text: string; from: string } | null;
  emails: string[];
  phones: string[];
  /** The home page's menu, with the words each link shows. */
  menu: { url: string; text: string }[];
  /** Their latest posts: title and link, newest first. */
  posts: { title: string; url: string }[];
  /** Their own booking page, when the site has one. */
  bookingPage: string | null;
  /** Their products with a printed price (from a shop page or the platform's own data). */
  products: { name: string; description: string | null; price: string; image: string | null }[];
  /** Large photos from every page read, biggest first. */
  photos: string[];
}

/** How much of the website was read: pages found, read, failed and skipped, and the credits spent. */
export interface ReadSummary {
  found: number;
  read: number;
  failed: number;
  skipped: number;
  creditsUsed: number;
  /** True when the site was too big to read whole, so only its main pages were read. */
  mainPagesOnly: boolean;
  /** The pages read, the home page first: what "A copy of my website" copies (src/copyread.ts). */
  pages: string[];
}

const ABOUT_RE = /\/(about|about-us|our-story|story|who-we-are|team|our-team)\/?$/i;
const POSTS_RE = /\/(blog|news|journal|articles|stories|posts)\/[^/]+\/?$/i;
const BOOKING_RE = /\/(book|book-now|booking|bookings|appointments?|schedule|reserve|reservations)\/?$/i;
const MIN_PHOTO_WIDTH = 800;

const pathOf = (url: string) => {
  try {
    return new URL(url).pathname;
  } catch {
    return '';
  }
};

/** The first paragraphs of a page's own words (no headings, pictures, links lists or tables), up to `max` characters. */
export function wordsOf(markdown: string, max = 1000): string | null {
  const paragraphs = markdown
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter((p) => p.length >= 60 && !/^(#|!\[|\[|\||[-*+] |\d+\. |>)/.test(p) && !/\]\(/.test(p));
  let text = '';
  for (const p of paragraphs) {
    if (text && text.length + p.length + 1 > max) break;
    text = text ? `${text} ${p}` : p;
  }
  return text ? text.slice(0, max) : null;
}

/** Sorts a whole-site read into the parts the home page's read doesn't hold. */
export function extrasOf(bundle: ReferenceBundle): VisitorExtras {
  const aboutPage = bundle.pages.find((p) => ABOUT_RE.test(pathOf(p.url)));
  const aboutText = aboutPage ? wordsOf(aboutPage.text) : null;
  const nativePosts = bundle.items.filter((i) => (i.kind === 'post' || i.kind === 'blog') && i.title).map((i) => ({ title: i.title, url: i.url, date: i.date ?? '' }));
  const pagePosts = bundle.pages.filter((p) => POSTS_RE.test(pathOf(p.url)) && p.title).map((p) => ({ title: p.title!, url: p.url, date: '' }));
  const posts = (nativePosts.length ? nativePosts.sort((a, b) => b.date.localeCompare(a.date)) : pagePosts).slice(0, 3).map(({ title, url }) => ({ title, url }));
  const menu = bundle.pages[0]?.menuLinks ?? [];
  const bookingPage = [...menu.map((l) => l.url), ...bundle.pages.map((p) => p.url)].find((u) => BOOKING_RE.test(pathOf(u))) ?? null;
  const products = bundle.products
    .filter((p) => p.title && p.price)
    .slice(0, 8)
    .map((p) => ({ name: p.title, description: p.description ? p.description.slice(0, 300) : null, price: p.price!, image: p.images[0] ?? null }));
  const seen = new Set<string>();
  const photos = bundle.pages
    .flatMap((p) => p.imageDetails ?? [])
    .filter((i) => (i.width ?? 0) >= MIN_PHOTO_WIDTH && (i.height ?? 0) > 0 && !/logo|icon/i.test(`${i.url} ${i.alt ?? ''}`))
    .sort((a, b) => (b.width ?? 0) * (b.height ?? 0) - (a.width ?? 0) * (a.height ?? 0))
    .map((i) => i.url)
    .filter((u) => !seen.has(u) && seen.add(u));
  return {
    about: aboutText ? { text: aboutText, from: aboutPage!.url } : null,
    emails: bundle.contact?.emails ?? [],
    phones: bundle.contact?.phones ?? [],
    menu,
    posts,
    bookingPage,
    products,
    photos,
  };
}

export function summaryOf(bundle: ReferenceBundle): ReadSummary {
  const c = bundle.coverage;
  return {
    found: c?.found ?? bundle.pages.length,
    read: c?.read ?? bundle.pages.length,
    failed: c?.failed ?? 0,
    skipped: c?.skipped ?? 0,
    creditsUsed: c?.creditsUsed ?? 0,
    mainPagesOnly: !!c?.urls.some((u) => u.reason?.startsWith('not read: main pages only')),
    pages: bundle.pages.map((p) => p.url),
  };
}

/** The demo's brand, as the job keeps it: what each part is built from. */
interface BrandForParts {
  source: string;
  name: string | null;
  tagline: string | null;
  about: string | null;
  phone: string | null;
  address: string | null;
  hours: string[];
  colors: Record<string, string>;
  fonts: { heading: string | null; body: string | null };
  fontFaces?: unknown[];
  logo: string | null;
  photos: string[];
  items: { price: string | null }[];
  site?: { features: string[] };
  extras?: VisitorExtras;
}

/** Each part: found on their website (and where) or missing. */
export function partsOf(brand: BrandForParts): Record<PartName, PartStatus> {
  const home = brand.source;
  const x = brand.extras;
  const has = (found: boolean, from: string[] = [home]): PartStatus => (found ? { status: 'found', from } : { status: 'missing', from: [] });
  const contact = !!(brand.phone || brand.address || brand.hours.length || x?.emails.length || x?.phones.length);
  return {
    name: has(!!brand.name),
    tagline: has(!!brand.tagline),
    logo: has(!!brand.logo),
    colours: has(Object.keys(brand.colors).length > 0),
    fonts: has(!!brand.fontFaces?.length),
    hero: has(brand.photos.length > 0),
    offer: has(brand.items.length > 0),
    about: has(!!brand.about, x?.about ? [x.about.from] : [home]),
    photos: has(brand.photos.length >= 2),
    contact: has(contact),
    menu: has(!!x?.menu.length),
    booking: has(!!x?.bookingPage || !!brand.site?.features.includes('bookings'), x?.bookingPage ? [x.bookingPage] : [home]),
    shop: has(brand.items.some((i) => !!i.price)),
    blog: has(!!x?.posts.length, x?.posts.map((p) => p.url) ?? []),
  };
}

/**
 * The home page's offers with the priced products found on other pages added (once each, by name). Priced ones come
 * first, so the eight kept for the demo hold what its shop can sell.
 */
export function withProducts<T extends { name?: unknown; price?: unknown } | null | undefined>(items: T[], products: VisitorExtras['products']): (T | VisitorExtras['products'][number])[] {
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const names = new Set(items.map((i) => text(i?.name).toLowerCase()).filter(Boolean));
  const added = products.filter((p) => !names.has(p.name.toLowerCase()));
  const priced = (i: T) => text(i?.price) !== '';
  return [...items.filter(priced), ...added, ...items.filter((i) => !priced(i))];
}
