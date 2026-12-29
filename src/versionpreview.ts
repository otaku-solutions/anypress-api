import { Hono } from 'hono';
import type { AppEnv, Deps } from './app.ts';
import { badRequest, conflict, HttpError, notFound } from './errors.ts';
import { parseSiteType } from './templatecontent.ts';
import { BLUEPRINT_OF, PLAYGROUND_SITE, previewBlueprint, type Blueprint } from './templatepreview.ts';

/**
 * Playground previews of one store template version (docs/template-releases.md, "Previews"): the site type's blueprint
 * as of the templates-v* release the version was published from, so it runs that version's theme, Blocks, AnyPress
 * Client and plugin pins. The sample business is left out, as a new store of that type starts. Opens on
 * demo.anypress.site in the browser; nothing is made on the server. A storefront's copy of a version (one that follows
 * the store template) previews as the version it was copied from.
 */

const REPO = 'https://raw.githubusercontent.com/otaku-solutions/anypress-api';
const TEMPLATE = 'templates/anypress-store';
const TAG = /^templates-v\d{1,4}\.\d{1,4}\.\d{1,4}$/;
/** The template files a site-type blueprint loads by address (roles, presets, must-use plugins, CRM set-up, plugin zips). */
const FILE = /^(?:roles\.json|presets\.php|(?:mu-plugins|crm|plugins)\/[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*)$/;
/** Where a blueprint's template files were read from: GitHub (older releases) or demo.anypress.site, both as of main. */
const FILE_SOURCES = [`${REPO}/main/${TEMPLATE}/`, `${PLAYGROUND_SITE}/files/anypress-api/${TEMPLATE}/`];
/** AnyPress Client's newest stable release, which the blueprints load; a version preview loads the one its template pins. */
const LATEST_CLIENT = /^https:\/\/api\.anypress\.io\/branding\/demo-files\/anypress-client\.zip$/;
const CLIENT_VERSION = /^\d+\.\d+\.\d+$/;
const FILE_MAX = 20 * 1024 * 1024;
/** Release files never change, so they are kept; the oldest go once this many are held. */
const CACHE_ENTRIES = 300;

const CONTENT_TYPES: Record<string, string> = { json: 'application/json', zip: 'application/zip', php: 'text/plain; charset=utf-8' };
const PUBLIC_HEADERS = { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin', 'X-Robots-Tag': 'noindex, nofollow' };

/**
 * A file of the repository as of a release tag, kept in memory once read (a tag never moves). A plain download of a
 * public file: GitHub's SDK reads contents through its rate-limited API, which a few previews would use up. Null when
 * the tag has no such file.
 */
function releaseFiles(fetcher: typeof fetch) {
  const cache = new Map<string, Promise<Buffer | null>>();
  return (tag: string, path: string): Promise<Buffer | null> => {
    const key = `${tag}/${path}`;
    let file = cache.get(key);
    if (!file) {
      file = (async () => {
        for (let attempt = 0; attempt < 3; attempt++) {
          const response = await fetcher(`${REPO}/${tag}/${path}`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
          if (response?.status === 404) return null;
          if (response?.ok) {
            const bytes = Buffer.from(await response.arrayBuffer());
            if (bytes.length > FILE_MAX) return null;
            return bytes;
          }
        }
        throw new HttpError(503, "GitHub can't be read right now, so the preview can't start. Try again in a minute.");
      })();
      // A failed read is forgotten, so the next request tries again.
      file.catch(() => cache.delete(key));
      cache.set(key, file);
      if (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
    }
    return file;
  };
}

/** The templates-v* release a version was published from, or that the version it was copied from was. */
async function versionTag(deps: Pick<Deps, 'pool'>, versionId: string): Promise<string | null> {
  const { rows } = await deps.pool.query<{ tag: string }>(
    `SELECT r.tag FROM template_releases r WHERE r.version_id = $1
     UNION ALL
     SELECT r.tag FROM snapshots s JOIN snapshots src ON src.id = s.source_snapshot_id JOIN template_releases r ON r.version_id = src.version_id
      WHERE s.version_id = $1
     LIMIT 1`,
    [versionId],
  );
  return rows[0]?.tag ?? null;
}

async function isPublishedTag(deps: Pick<Deps, 'pool'>, tag: string): Promise<boolean> {
  return TAG.test(tag) && !!(await deps.pool.query('SELECT 1 FROM template_releases WHERE tag = $1 AND version_id IS NOT NULL', [tag])).rowCount;
}

/** Points a blueprint's template files and AnyPress Client at the release's own. */
function pinToRelease(value: unknown, files: string, client: string | null): unknown {
  if (typeof value === 'string') {
    if (client && LATEST_CLIENT.test(value)) return client;
    const source = FILE_SOURCES.find((s) => value.startsWith(s));
    return source ? files + value.slice(source.length) : value;
  }
  if (Array.isArray(value)) return value.map((v) => pinToRelease(v, files, client));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, pinToRelease(v, files, client)]));
  return value;
}

function versionPreviewService(deps: Deps) {
  const read = releaseFiles(deps.blueprintFetch ?? fetch);

  /** The site type's blueprint at the release, or null when the release has none for it. */
  async function blueprint(tag: string, siteType: string, base: string): Promise<Blueprint | null> {
    const name = BLUEPRINT_OF[siteType];
    if (!name) return null;
    const raw = await read(tag, `${TEMPLATE}/playground/${name}.json`);
    if (!raw) return null;
    let parsed: Blueprint;
    try {
      parsed = JSON.parse(raw.toString('utf8')) as Blueprint;
    } catch {
      return null;
    }
    if (!Array.isArray(parsed.steps) || !parsed.steps.every((s) => !!s && typeof s === 'object')) return null;
    const clientVersion = (await read(tag, `${TEMPLATE}/CLIENT_VERSION`))?.toString('utf8').trim();
    const client = clientVersion && CLIENT_VERSION.test(clientVersion) ? `${base}/branding/demo-files/anypress-client-${clientVersion}.zip` : null;
    const pinned = pinToRelease(parsed, `${base}/demos/template-versions/${tag}/files/`, client) as Blueprint;
    const preview = previewBlueprint(pinned, siteType, null, { add: [], off: [] });
    const meta = (pinned.meta ?? {}) as Record<string, unknown>;
    return {
      ...preview,
      meta: { ...meta, title: `${meta.title ?? 'AnyPress'} (${tag.slice('templates-'.length)})`, description: 'A new store of this site type on this template version. Runs in your browser; nothing is saved.' },
    };
  }

  /** The Playground link for one version and site type; 409 when the version has no release to preview. */
  async function link(productId: string, versionId: string, rawSiteType: string, base: string) {
    const siteType = parseSiteType(rawSiteType);
    if (!BLUEPRINT_OF[siteType]) throw badRequest(`${siteType} sites have no Playground preview`);
    const { rows } = await deps.pool.query<{ name: string }>('SELECT name FROM versions WHERE id = $1 AND product_id = $2', [versionId, productId]);
    if (!rows[0]) throw notFound(`Version ${versionId} not found`);
    const tag = await versionTag(deps, versionId);
    if (!tag) throw conflict(`${rows[0].name} wasn't published from a template release, so it has no Playground preview.`);
    if (!(await blueprint(tag, siteType, base))) throw conflict(`${rows[0].name} has no Playground preview for ${siteType} sites.`);
    const blueprintUrl = `${base}/demos/template-versions/${tag}/${siteType}`;
    return { siteType, tag, url: `${PLAYGROUND_SITE}/?mode=seamless&blueprint-url=${encodeURIComponent(blueprintUrl)}`, blueprintUrl };
  }

  return { read, blueprint, link };
}

const services = new WeakMap<Deps, ReturnType<typeof versionPreviewService>>();
/** One per app, so the release files it reads are kept between requests. */
export function versionPreviews(deps: Deps) {
  let service = services.get(deps);
  if (!service) services.set(deps, (service = versionPreviewService(deps)));
  return service;
}

/**
 * GET /demos/template-versions/:tag/:siteType, the blueprint demo.anypress.site reads, and
 * GET /demos/template-versions/:tag/files/<path>, the template files it loads. Public: releases are public, and only
 * releases the API published are served.
 */
export function publicVersionPreviewRoutes(deps: Deps, base: (c: any) => string) {
  const app = new Hono<AppEnv>();
  const previews = versionPreviews(deps);
  const missing = () => new Response(JSON.stringify({ statusCode: 404, message: 'Not found' }), { status: 404, headers: { ...PUBLIC_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

  app.get('/:tag/files/*', async (c) => {
    const tag = c.req.param('tag');
    const path = decodeURIComponent(c.req.path.slice(c.req.path.indexOf('/files/') + '/files/'.length));
    if (!FILE.test(path) || path.split('/').includes('..') || !(await isPublishedTag(deps, tag))) return missing();
    const file = await previews.read(tag, `${TEMPLATE}/${path}`);
    if (!file) return missing();
    return c.body(new Uint8Array(file), 200, {
      ...PUBLIC_HEADERS,
      'Content-Type': CONTENT_TYPES[path.split('.').pop()!] ?? 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'public, max-age=31536000, immutable',
    });
  });

  app.get('/:tag/:siteType', async (c) => {
    const tag = c.req.param('tag');
    if (!(await isPublishedTag(deps, tag))) return missing();
    const blueprint = await previews.blueprint(tag, c.req.param('siteType'), base(c));
    if (!blueprint) return missing();
    return c.json(blueprint, 200, { ...PUBLIC_HEADERS, 'Cache-Control': 'public, max-age=3600' });
  });

  return app;
}

