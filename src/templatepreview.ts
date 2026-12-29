import { randomBytes } from 'node:crypto';
import { Hono, type Context } from 'hono';
import type { AppEnv, Deps } from './app.ts';
import type { DemoContent } from './demodrafts.ts';
import { badRequest, HttpError } from './errors.ts';
import { publicBase } from './oauth.ts';
import { choiceOwner, pluginChoiceService, type ChoiceOwner } from './pluginchoices.ts';
import { parseSiteType, templateContentService } from './templatecontent.ts';

/**
 * Playground previews of a storefront's template (docs/template-content.md): its site type as a new store of that
 * type starts (the template's own Playground blueprint, without the demo's sample business), then its plugin choices
 * and template content, put on the site the way a store gets them. Opens in the seller's browser on demo.anypress.site;
 * nothing is made on the server. The link holds a code, made once per storefront (or reseller) and site type, and the
 * blueprint is made each time it is opened, so it always shows what is saved now.
 */

/** Our own WordPress Playground, which opens a blueprint from an address (blueprint-url). */
export const PLAYGROUND_SITE = 'https://demo.anypress.site';
/** The site types' blueprints (templates/anypress-store/playground), as of this repository's main branch (playground/files.sh). */
const BLUEPRINTS = `${PLAYGROUND_SITE}/files/anypress-api/templates/anypress-store/playground`;
/** The site types with a blueprint; `store` is the older name of `everything`. Back-office sites have no front end to try. */
export const BLUEPRINT_OF: Record<string, string> = {
  website: 'website',
  bookings: 'bookings',
  'online-store': 'online-store',
  community: 'community',
  everything: 'everything',
  store: 'everything',
  highlevel: 'highlevel',
};
const CODE = /^t_[A-Za-z0-9_-]{16}$/;
/** Where the demo's sample business starts in a site type's blueprint: everything from there on is left out. */
const SAMPLE_DIR = '/wordpress/anypress-sample';
const TEMPLATE_FILE = '/wordpress/anypress-template.json';
const BLUEPRINT_CACHE_MS = 10 * 60_000;

export type Blueprint = { steps?: unknown[] } & Record<string, unknown>;
type Step = Record<string, unknown>;

/** Plugin choices as a version build applies them: wordpress.org plugins added to this site type, plugins switched off. */
const PLUGINS_PHP = `<?php
// Not the starter pages yet: they are made from the plugins this step leaves on (CONTENT_PHP).
$GLOBALS['wp_filter']['pre_option_anypress_starter_pages_made'][10][] = ['function' => fn () => 1, 'accepted_args' => 1];
require '/wordpress/wp-load.php';
require_once ABSPATH . 'wp-admin/includes/plugin.php';
wp_set_current_user(1);
$t = json_decode((string) file_get_contents('${TEMPLATE_FILE}'), true);
$file = WP_CONTENT_DIR . '/plugins/anypress-client-data/roles.json';
$roles = json_decode((string) file_get_contents($file), true);
$list = (array) ($roles[$t['type']]['plugins'] ?? []);
$on = [];
$off = [];
foreach (array_keys(get_plugins()) as $main) {
    if (in_array(dirname($main), $t['add'], true)) {
        $on[] = $main;
        if (!in_array($main, $list, true)) $list[] = $main;
    }
    if (in_array(dirname($main), $t['off'], true)) $off[] = $main;
}
$roles[$t['type']]['plugins'] = array_values(array_diff($list, $off));
file_put_contents($file, json_encode($roles, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES) . "\\n");
if ($off) deactivate_plugins($off, true);
$activated = $on ? activate_plugins($on) : true;
if (is_wp_error($activated)) throw new RuntimeException('Plugin choices: ' . $activated->get_error_message());
`;

/**
 * The template content, through AnyPress Client's own site routes (the ones the API calls on a store): the starter
 * pages first, as a new store makes them, then styles, header and footer, pages (the one with the same slug, else a
 * new one) and menus with the same title.
 */
const CONTENT_PHP = `<?php
require '/wordpress/wp-load.php';
wp_set_current_user(1);
$t = json_decode((string) file_get_contents('${TEMPLATE_FILE}'), true);
if (!get_option('anypress_starter_pages_made') && function_exists('anypress_make_starter_pages')) {
    anypress_make_starter_pages((string) get_option('admin_email'));
    update_option('anypress_starter_pages_made', time(), true);
}
$c = $t['content'];
if (!$c) return;
$site = new \\AnyPressClient\\Api\\SiteController();
$call = function (string $method, array $params = []) use ($site) {
    $request = new WP_REST_Request('POST');
    foreach ($params as $key => $value) $request->set_param($key, $value);
    $out = $site->$method($request);
    if (is_wp_error($out)) throw new RuntimeException("Template content: $method: " . $out->get_error_message());
    return $out instanceof WP_REST_Response ? $out->get_data() : $out;
};
if (!empty($c['styles'])) $call('update_styles', $c['styles']);
foreach (['header', 'footer'] as $area) if (isset($c[$area])) $call('update_part', ['area' => $area, 'content' => $c[$area]]);
$pages = $call('list_pages');
foreach ($c['pages'] as $page) {
    $match = array_values(array_filter($pages, fn ($p) => $p['slug'] === $page['slug']))[0] ?? null;
    $match ? $call('update_page', ['id' => $match['id']] + $page) : $call('create_page', $page);
}
$menus = !empty($c['menus']) ? $call('list_menus') : [];
foreach ($c['menus'] ?? [] as $menu) {
    $match = array_values(array_filter($menus, fn ($m) => $m['title'] === $menu['title']))[0] ?? null;
    if ($match) $call('update_menu', ['id' => $match['id'], 'content' => $menu['content']]);
}
`;

/** The blueprints from demo.anypress.site, cached for a while: they change only when the template does. */
function blueprintSource(fetcher: typeof fetch) {
  const cache = new Map<string, { at: number; blueprint: Blueprint }>();
  return async (name: string): Promise<Blueprint> => {
    const hit = cache.get(name);
    if (hit && Date.now() - hit.at < BLUEPRINT_CACHE_MS) return hit.blueprint;
    const response = await fetcher(`${BLUEPRINTS}/${name}.json`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (!response?.ok) throw new HttpError(503, "The site type's Playground blueprint can't be read right now. Try again in a minute.");
    const blueprint: unknown = await response.json().catch(() => null);
    if (!blueprint || typeof blueprint !== 'object' || !Array.isArray((blueprint as Blueprint).steps) || !(blueprint as Blueprint).steps!.every((s) => !!s && typeof s === 'object')) {
      throw new HttpError(503, "The site type's Playground blueprint can't be read right now. Try again in a minute.");
    }
    cache.set(name, { at: Date.now(), blueprint: blueprint as Blueprint });
    return blueprint as Blueprint;
  };
}

/** The site type's blueprint up to its sample business, then the plugin choices and template content. */
export function previewBlueprint(base: Blueprint, siteType: string, content: DemoContent | null, plugins: { add: { slug: string; version: string }[]; off: string[] }): Blueprint {
  const steps = (base.steps ?? []) as Step[];
  const sample = steps.findIndex((s) => s.step === 'mkdir' && s.path === SAMPLE_DIR);
  const meta = (base.meta ?? {}) as Record<string, unknown>;
  const type = BLUEPRINT_OF[siteType];
  return {
    ...base,
    meta: { ...meta, title: `${meta.title ?? 'AnyPress'}: your template`, description: 'A new store of this site type with your template: your plugins, look and starter pages. Runs in your browser; nothing is saved.' },
    steps: [
      ...(sample === -1 ? steps : steps.slice(0, sample)),
      ...plugins.add.map(({ slug, version }) => ({
        step: 'installPlugin',
        pluginData: { resource: 'url', url: `https://downloads.wordpress.org/plugin/${slug}.${version}.zip`, caption: `Installing ${slug}` },
        options: { activate: false },
      })),
      { step: 'writeFile', path: TEMPLATE_FILE, data: JSON.stringify({ type, add: plugins.add.map((p) => p.slug), off: plugins.off, content }) },
      { step: 'runPHP', code: PLUGINS_PHP, progress: { caption: 'Adding your plugins' } },
      { step: 'runPHP', code: CONTENT_PHP, progress: { caption: 'Putting on your look and pages' } },
    ],
  };
}

const ownerColumns = (owner: ChoiceOwner) => (typeof owner === 'string' ? [owner, null] : [null, owner.resellerId]);

/**
 * The private Playground link for one site type's template: made once per storefront (or reseller) and site type,
 * with the premium plugins the preview leaves out. `base` is the API's public address.
 */
export async function templatePreview(deps: Deps, owner: ChoiceOwner, rawSiteType: string, base: string) {
  const siteType = parseSiteType(rawSiteType);
  if (!BLUEPRINT_OF[siteType]) throw badRequest(`${siteType} sites have no Playground preview`);
  const [productId, resellerId] = ownerColumns(owner);
  const conflict = productId ? '(product_id, site_type) WHERE product_id IS NOT NULL' : '(reseller_id, site_type) WHERE reseller_id IS NOT NULL';
  const { rows } = await deps.pool.query<{ code: string }>(
    `INSERT INTO template_previews (code, product_id, reseller_id, site_type) VALUES ($1, $2, $3, $4)
     ON CONFLICT ${conflict} DO UPDATE SET site_type = EXCLUDED.site_type RETURNING code`,
    [`t_${randomBytes(12).toString('base64url')}`, productId, resellerId, siteType],
  );
  const blueprintUrl = `${base}/demos/templates/${rows[0]!.code}`;
  // What the preview leaves out: premium plugins are the seller's own uploads, which aren't public.
  const leftOut = (await pluginChoiceService(deps).effective(owner))
    .filter((p) => p.action === 'add' && p.source === 'upload' && applies(p.siteTypes, siteType))
    .map((p) => p.slug);
  return { siteType, url: `${PLAYGROUND_SITE}/?mode=seamless&blueprint-url=${encodeURIComponent(blueprintUrl)}`, blueprintUrl, leftOut };
}

/** POST /v1/template-content/:siteType/preview: the private Playground link for one site type's template. */
export function templatePreviewRoutes(deps: Deps) {
  const app = new Hono<AppEnv>();
  app.post('/:siteType/preview', async (c) =>
    c.json(await templatePreview(deps, choiceOwner(c), c.req.param('siteType'), publicBase(c, deps.config.publicUrl))),
  );
  return app;
}

const applies = (siteTypes: string[], siteType: string) => !siteTypes.length || siteTypes.includes(siteType);

const PUBLIC_HEADERS = { 'Access-Control-Allow-Origin': '*', 'X-Robots-Tag': 'noindex, nofollow' };

/** GET /demos/templates/:code: the preview's blueprint, which demo.anypress.site reads. Public; the code is the only key. */
export function publicTemplatePreviewRoutes(deps: Deps) {
  const app = new Hono<AppEnv>();
  const source = blueprintSource(deps.blueprintFetch ?? fetch);
  const content = templateContentService(deps);
  const plugins = pluginChoiceService(deps);
  const notFound = (c: Context<AppEnv>) => c.json({ statusCode: 404, message: 'Not found' }, 404, { ...PUBLIC_HEADERS, 'Cache-Control': 'no-store' });
  app.get('/:code', async (c) => {
    const code = c.req.param('code');
    const { rows } = CODE.test(code) ? await deps.pool.query('SELECT * FROM template_previews WHERE code = $1', [code]) : { rows: [] };
    const row = rows[0];
    if (!row) return notFound(c);
    const owner: ChoiceOwner = row.product_id ?? { resellerId: row.reseller_id };
    const siteType = row.site_type as string;
    const saved = (await content.effective(owner)).find((t) => t.siteType === siteType);
    const choices = (await plugins.effective(owner)).filter((p) => applies(p.siteTypes, siteType));
    const blueprint = previewBlueprint(await source(BLUEPRINT_OF[siteType]!), siteType, saved?.content ?? null, {
      add: choices.filter((p) => p.action === 'add' && p.source === 'wporg').map((p) => ({ slug: p.slug, version: p.version })),
      off: choices.filter((p) => p.action === 'off').map((p) => p.slug),
    });
    return c.json(blueprint, 200, { ...PUBLIC_HEADERS, 'Cache-Control': 'no-store' });
  });
  return app;
}
