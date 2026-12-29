// Opens every demo anypress.io links to, as a visitor would, with raw.githubusercontent.com blocked, and fails when one
// doesn't start. Run daily by .github/workflows/demos.yml, which opens them in parallel:
//   node playground/demos-check.mjs --list   the /try links: each site type, each industry demo and each kit and block
//                                            demo linked from /designs and /designs/blocks, as JSON
//   node playground/demos-check.mjs <link>   opens one in Chromium (Playwright) and waits until it is ready; exits 75
//                                            when this machine can't load anypress.io at all
import { chromium } from 'playwright';

const SITE = process.env.DEMOS_SITE ?? 'https://anypress.io';
/** A demo that takes longer than this has failed for a visitor too. */
const READY_MS = 8 * 60_000;
/** Exit code when this machine couldn't load the site's page at all. */
const UNREACHED = 75;

/** Reads a page of the site, trying three times so one dropped connection doesn't fail the whole check. */
async function page(path) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(`${SITE}${path}`, { headers: { 'user-agent': 'AnyPress demo check' } });
      if (!res.ok) {
        // A missing or refused page won't come back on a second try; a server error or rate limit can.
        const error = new Error(`${path}: ${res.status}`);
        error.permanent = res.status < 500 && res.status !== 408 && res.status !== 429;
        throw error;
      }
      return await res.text();
    } catch (error) {
      if (attempt === 3 || error.permanent) throw error;
      console.warn(`${path}: ${error.cause?.code ?? error.message}, trying again`);
      await new Promise((resolve) => setTimeout(resolve, attempt * 5000));
    }
  }
}

/** HTML attribute entities, in one pass so an unescaped '&' is never read again. */
const ENTITIES = { '&quot;': '"', '&#038;': '&', '&amp;': '&' };
const unescape = (s) => s.replace(/&quot;|&#038;|&amp;/g, (entity) => ENTITIES[entity]);

async function list() {
  const tryPage = await page('/try/');
  const config = JSON.parse(unescape(tryPage.match(/data-config="([^"]*)"/)[1]));
  const links = [...Object.keys(config.types).map((type) => `/try?type=${type}`), ...Object.keys(config.demos ?? {}).map((demo) => `/try?demo=${demo}`)];
  for (const path of ['/designs/', '/designs/blocks/']) {
    for (const [, href] of (await page(path)).matchAll(/href="(\/try\?blueprint=[^"]*)"/g)) links.push(unescape(href));
  }
  return [...new Set(links)];
}

async function open(link) {
  const browser = await chromium.launch();
  const tab = await browser.newPage();
  const githubAsked = [];
  // The demos must start without GitHub, which refuses requests at times.
  await tab.context().route(/^https:\/\/raw\.githubusercontent\.com\//, (route) => {
    githubAsked.push(route.request().url());
    return route.abort();
  });
  const errors = [];
  tab.on('console', (msg) => msg.type() === 'error' && errors.push(msg.text()));
  tab.on('pageerror', (err) => errors.push(String(err)));
  const started = Date.now();
  try {
    // As with page(), one slow connection to the site is not a demo that fails: load the page twice before giving up.
    const load = () => tab.goto(`${SITE}${link}`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    const reached = await load()
      .catch((error) => {
        console.warn(`${link}: ${error.message.split('\n')[0]}, trying again`);
        return load();
      })
      .then(
        () => true,
        (error) => {
          console.warn(`${link}: ${error.message.split('\n')[0]}`);
          return false;
        },
      );
    if (!reached) {
      // Some of GitHub's runners can't connect to the site at all. That says nothing about the demo, so the workflow
      // opens it again on another runner (demos.yml).
      console.warn(`${link}: this machine couldn't reach ${SITE}`);
      process.exitCode = UNREACHED;
      return;
    }
    const outcome = await Promise.race([
      tab.waitForSelector('.wp-block-anypress-io-try.is-ready', { timeout: READY_MS }).then(() => 'ready'),
      tab.waitForSelector('.wp-block-anypress-io-try__failed:not([hidden])', { timeout: READY_MS }).then(() => 'failed'),
    ]).catch(() => 'timed out');
    const seconds = Math.round((Date.now() - started) / 1000);
    if (outcome !== 'ready') {
      console.error(`${link}: ${outcome === 'failed' ? "the page said the demo didn't start" : 'not ready'} after ${seconds}s`);
      for (const url of new Set(githubAsked)) console.error(`  asked GitHub for ${url}`);
      for (const text of errors.slice(-10)) console.error(`  ${text}`);
      process.exitCode = 1;
    } else {
      console.log(`${link}: ready in ${seconds}s`);
      for (const url of new Set(githubAsked)) console.log(`  still asks GitHub for ${url} (blocked)`);
    }
  } finally {
    await browser.close();
  }
}

const arg = process.argv[2];
if (arg === '--list') console.log(JSON.stringify(await list()));
else if (arg?.startsWith('/try?')) await open(arg);
else {
  console.error('Usage: node playground/demos-check.mjs --list | <link>');
  process.exitCode = 2;
}
