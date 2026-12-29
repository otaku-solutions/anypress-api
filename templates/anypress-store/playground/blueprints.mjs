// Writes one WordPress Playground blueprint per site type (<type>.json here), built like a real store of that type:
// the store template's theme, plugins and versions (build.sh, theme.sh), its must-use plugins, presets and CRM set-up,
// and AnyPress Client with ANYPRESS_TENANT_ROLES set, so only that type's plugins are on. Each one opens in the
// visitor's own browser ("Try it" on anypress.io and the dashboard's demo pages); nothing is made on the server.
//   node templates/anypress-store/playground/blueprints.mjs          write them
//   node templates/anypress-store/playground/blueprints.mjs --check  fail when one is out of date (CI)
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = resolve(HERE, '..');
/**
 * The template's own files, as of this repository's main branch, from demo.anypress.site (playground/files.sh), which
 * lets any site read them. Never raw.githubusercontent.com: it refuses requests at times, and the demo then doesn't start.
 */
const FILES = 'https://demo.anypress.site/files/anypress-api/templates/anypress-store';
/**
 * Release zips through the AnyPress API: GitHub's release downloads don't let a page read them, so Playground in a
 * browser can't, and AnyPress Client's releases are not GitHub downloads at all (it gets its latest stable release).
 */
const ZIPS = 'https://api.anypress.io/branding/demo-files';
const CLIENT_ZIP = `${ZIPS}/anypress-client.zip`;

/** The site types AnyPress sells (roles.json; `store` is the older name of `everything` and is not sold). */
export const SOLD_TYPES = ['website', 'bookings', 'online-store', 'community', 'everything', 'highlevel'];

/**
 * Industry demos: a site type set up for one trade (sample/business-<type>-<variant>.php), written as
 * <type>-<variant>.json and opened on anypress.io/try like a kit's example site.
 */
const VARIANTS = [{ type: 'bookings', variant: 'law-office', title: 'Law Office', business: 'a law office', booking: 'Booking three months of consultations' }];

const build = readFileSync(resolve(TEMPLATE, 'build.sh'), 'utf8');
const theme = readFileSync(resolve(TEMPLATE, 'theme.sh'), 'utf8');
const roles = JSON.parse(readFileSync(resolve(TEMPLATE, 'roles.json'), 'utf8'));
/**
 * The sample business is made in three runs of sample/run.php, each with only its parts, so the loader says what it is
 * adding while the visitor waits. More runs would say more but each boots WordPress again, which costs seconds.
 */
const SAMPLE_STEPS = [
  { parts: ['mail', 'look', 'blog', 'forms', 'support-setup'], caption: 'Writing six months of blog posts' },
  {
    parts: ['shop', 'bookings', 'routing', 'support', 'affiliates', 'community', 'events'],
    types: ['bookings', 'online-store', 'community', 'everything'],
    caption: (type) =>
      ({
        bookings: 'Booking three months of sessions',
        'online-store': 'Taking six months of orders',
        community: 'Filling the community',
        everything: 'Taking orders, bookings and members',
      })[type],
  },
  {
    parts: ['tables', 'extras', 'crm', 'automations', 'logins', 'newsletter', 'pages'],
    caption: (type) => (type === 'highlevel' ? "Building the business's pages" : "Sending the newsletter and building the pages"),
  },
];

/** Sample content for the demo (sample/, started by sample/run.php), so the visitor sees the site type working. */
const SAMPLE = resolve(HERE, 'sample');
const sample = readdirSync(SAMPLE)
  .filter((name) => name.endsWith('.php'))
  .sort()
  .map((name) => ({ step: 'writeFile', path: `/wordpress/anypress-sample/${name}`, data: readFileSync(resolve(SAMPLE, name), 'utf8') }));

const list = (name) =>
  build
    .match(new RegExp(`^${name}="\\n([\\s\\S]*?)\\n"`, 'm'))[1]
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/));
const pin = (source, name) => source.match(new RegExp(`^${name}=\\$\\{${name}:-([^}]+)\\}`, 'm'))[1];

const THEME_VERSION = pin(theme, 'THEME_VERSION');
const BLOCKS_VERSION = pin(build, 'BLOCKS_VERSION');
const PLUGINS = list('PLUGINS');
const OFF_PLUGINS = list('OFF_PLUGINS');
const VENDORED = list('VENDORED');

/** build.sh's install and configure commands, as PHP. */
const setup = (slugs) => `<?php
require '/wordpress/wp-load.php';
require_once ABSPATH . 'wp-admin/includes/plugin.php';
wp_set_current_user(1);
global $wp_rewrite;
$wp_rewrite->set_permalink_structure('/%postname%/');
// The MCP Adapter first, as AnyPress Client turns it on on every store: FluentToolkit loads its own copy of the adapter
// when the plugin isn't on yet, and the plugin's classes can't load after that.
if (file_exists(WP_PLUGIN_DIR . '/mcp-adapter/mcp-adapter.php')) activate_plugin('mcp-adapter/mcp-adapter.php');
$files = [];
foreach (get_plugins() as $file => $data) {
    if (in_array(dirname($file), ${JSON.stringify(['anypress-client', ...slugs])}, true)) $files[] = $file;
}
activate_plugins($files);
foreach (['hello-world' => 'post', 'sample-page' => 'page', 'privacy-policy' => 'page'] as $slug => $type) {
    $post = get_page_by_path($slug, OBJECT, $type);
    if ($post) wp_delete_post($post->ID, true);
}
foreach (get_comments(['fields' => 'ids']) as $id) wp_delete_comment($id, true);
update_option('wp_page_for_privacy_policy', 0);
(new \\FluentCart\\App\\CPT\\Pages())->createPages();
update_option('show_on_front', 'page');
update_option('page_on_front', get_page_by_path('shop')->ID);
foreach (get_posts(['post_type' => 'page', 'numberposts' => -1, 'fields' => 'ids']) as $id) update_post_meta($id, '_anypress_needs', 'fluent-cart/fluent-cart.php');
foreach (['blogname' => 'My Store', 'timezone_string' => 'UTC', 'gmt_offset' => 0, 'date_format' => 'F j, Y', 'time_format' => 'H:i', 'default_comment_status' => 'open', 'default_ping_status' => 'closed', 'default_pingback_flag' => 0, 'blog_public' => 0, 'users_can_register' => 0] as $name => $value) update_option($name, $value);
`;

/** The blueprint for one site type, or one of its industry demos (VARIANTS). */
export function blueprint(type, variant = null) {
  // Every plugin the template installs and turns on, as build.sh does, so its presets and CRM set-up run as they do there;
  // AnyPress Client then turns off the ones this site type doesn't list. The MCP Adapter is on on every store;
  // LeadConnector only matters on HighLevel sites.
  const org = [...PLUGINS, ...OFF_PLUGINS.filter(([slug]) => slug === 'mcp-adapter' || (slug === 'leadconnector' && type === 'highlevel'))];
  const install = (url, caption) => ({ step: 'installPlugin', pluginData: { resource: 'url', url, caption }, options: { activate: false } });
  const file = (path, name) => ({ step: 'writeFile', path, data: { resource: 'url', url: `${FILES}/${name}`, caption: 'Setting up the site' } });
  const slugs = [...PLUGINS.map(([slug]) => slug), ...VENDORED.map(([slug]) => slug), 'anypress-blocks'];

  return {
    $schema: 'https://playground.wordpress.net/blueprint-schema.json',
    meta: {
      title: `AnyPress: ${roles[type].title}${variant ? ` for ${variant.business}` : ''}`,
      author: 'otaku-solutions',
      description: `A new AnyPress ${roles[type].title.toLowerCase()} site${variant ? ` set up for ${variant.business}` : ', as a store of this type starts'}: the AnyPress theme, its plugins and settings. Runs in your browser; nothing is saved.`,
      categories: ['AnyPress'],
    },
    landingPage: '/',
    preferredVersions: { php: '8.3', wp: 'latest' },
    features: { networking: true },
    steps: [
      { step: 'login' },
      {
        step: 'installTheme',
        themeData: { resource: 'url', url: `${ZIPS}/anypress-theme-v${THEME_VERSION}.zip`, caption: 'Installing the AnyPress theme' },
        options: { activate: true, targetFolderName: 'anypress' },
      },
      ...org.map(([slug, version]) => install(`https://downloads.wordpress.org/plugin/${slug}.${version}.zip`, `Installing ${slug}`)),
      ...VENDORED.map(([slug, version]) => install(`${FILES}/plugins/${slug}-${version}.zip`, `Installing ${slug}`)),
      install(`${ZIPS}/anypress-blocks-v${BLOCKS_VERSION}.zip`, 'Installing AnyPress Blocks'),
      install(CLIENT_ZIP, 'Installing AnyPress Client'),
      { step: 'mkdir', path: '/wordpress/wp-content/plugins/anypress-client-data' },
      file('/wordpress/wp-content/plugins/anypress-client-data/roles.json', 'roles.json'),
      file('/wordpress/wp-content/mu-plugins/anypress-store.php', 'mu-plugins/anypress-store.php'),
      file('/wordpress/wp-content/mu-plugins/anypress-patterns.php', 'mu-plugins/anypress-patterns.php'),
      file('/wordpress/wp-content/mu-plugins/anypress-crm-lifecycle.php', 'mu-plugins/anypress-crm-lifecycle.php'),
      file('/wordpress/wp-content/mu-plugins/anypress-starter-forms.php', 'mu-plugins/anypress-starter-forms.php'),
      // As on a store: a tenant of this site type, so AnyPress Client turns off every plugin the type doesn't list.
      {
        step: 'writeFile',
        path: '/wordpress/wp-content/mu-plugins/0-anypress-store-env.php',
        data: `<?php putenv('ANYPRESS_IS_TENANT=true'); define('ANYPRESS_TENANT_ROLES', '${type}');`,
      },
      file('/wordpress/presets.php', 'presets.php'),
      { step: 'mkdir', path: '/wordpress/crm' },
      file('/wordpress/crm/setup.php', 'crm/setup.php'),
      file('/wordpress/crm/emails.json', 'crm/emails.json'),
      // What build.sh does on the template once, in the same order: pretty links, its plugins on, the sample content
      // gone, FluentCart's pages with the shop as home (hidden again on site types without it), the shared settings,
      // then presets.php and the CRM set-up.
      { step: 'runPHP', code: setup(slugs), progress: { caption: 'Setting up the site' } },
      { step: 'runPHP', code: "<?php require '/wordpress/wp-load.php'; wp_set_current_user(1); require '/wordpress/presets.php';", progress: { caption: 'Applying settings' } },
      { step: 'runPHP', code: "<?php require '/wordpress/wp-load.php'; wp_set_current_user(1); require '/wordpress/crm/setup.php'; flush_rewrite_rules();", progress: { caption: 'Setting up the CRM' } },
      // build.sh runs under WP-CLI, so a new store makes its starter pages on its first page load (anypress-patterns.php).
      // These steps are page loads of their own: start that over, so the visitor's first page makes them as a store does.
      { step: 'runPHP', code: "<?php require '/wordpress/wp-load.php'; foreach (get_posts(['post_type' => 'page', 'post_status' => 'any', 'numberposts' => -1, 'meta_query' => [['key' => '_anypress_needs', 'compare' => 'NOT EXISTS']]]) as $p) wp_delete_post($p->ID, true); delete_option('anypress_starter_pages_made'); delete_option('anypress_starter_pages_lock');" },
      // Not on a new store: a sample business for the demo only (posts, contacts, forms, orders, bookings, tickets,
      // affiliates, a community and a course), set up in the plugins this site type has on.
      { step: 'mkdir', path: '/wordpress/anypress-sample' },
      ...sample,
      ...SAMPLE_STEPS.filter((s) => !s.types || s.types.includes(type)).map((s) => ({
        step: 'runPHP',
        code: `<?php define('ANYPRESS_SAMPLE_PARTS', ${JSON.stringify(s.parts)});${variant ? ` define('ANYPRESS_SAMPLE_VARIANT', '${variant.variant}');` : ''} require '/wordpress/anypress-sample/run.php';`,
        progress: { caption: (s.types && variant?.booking) || (typeof s.caption === 'function' ? s.caption(type) : s.caption) },
      })),
    ],
  };
}

/**
 * Not AnyPress: WordPress with only the free WPManageNinja plugins this site type has, and the same sample business,
 * for anyone learning or testing the Fluent plugins (the Fluent Playground plugin in otaku-solutions/fluentsuite). WordPress's own
 * theme; no AnyPress theme, plugins, settings or starter pages. Written to plain/<type>.json.
 */
const NOT_FLUENT = ['anypress-blocks', 'seo-by-rank-math', 'automatorwp', 'wp-fusion-lite', 'leadconnector'];
const PLAIN_SKIP_PARTS = ['look', 'pages', 'prospect'];

export function plainBlueprint(type, variant = null) {
  const slugs = roles[type].plugins.map((file) => file.split('/')[0]).filter((slug) => !NOT_FLUENT.includes(slug));
  const install = (url, slug) => ({ step: 'installPlugin', pluginData: { resource: 'url', url, caption: `Installing ${slug}` }, options: { activate: false } });
  const org = new Map([...PLUGINS, ...OFF_PLUGINS].map(([slug, version]) => [slug, version]));
  const vendored = new Map(VENDORED.map(([slug, version]) => [slug, version]));
  // FluentHub (fluent-toolkit) loads its own copy of the MCP Adapter unless the plugin is on first.
  const withAdapter = slugs.includes('fluent-toolkit') ? ['mcp-adapter', ...slugs] : slugs;
  const name = sampleName(type, variant);
  return {
    $schema: 'https://playground.wordpress.net/blueprint-schema.json',
    meta: {
      title: `${name}: free Fluent plugins with sample data`,
      author: 'otaku-solutions',
      description: `WordPress with the free Fluent plugins of a ${roles[type].title.toLowerCase()} site, filled with a made-up business. Runs in your browser; nothing is saved.`,
      categories: ['Fluent'],
    },
    landingPage: '/wp-admin/',
    preferredVersions: { php: '8.3', wp: 'latest' },
    features: { networking: true },
    steps: [
      { step: 'login' },
      ...withAdapter.map((slug) =>
        vendored.has(slug)
          ? install(`${FILES}/plugins/${slug}-${vendored.get(slug)}.zip`, slug)
          : install(`https://downloads.wordpress.org/plugin/${slug}.${org.get(slug)}.zip`, slug),
      ),
      {
        step: 'runPHP',
        code: `<?php
require '/wordpress/wp-load.php';
require_once ABSPATH . 'wp-admin/includes/plugin.php';
wp_set_current_user(1);
global $wp_rewrite;
$wp_rewrite->set_permalink_structure('/%postname%/');
foreach (${JSON.stringify(withAdapter)} as $slug) {
    foreach (get_plugins() as $file => $data) {
        if (dirname($file) === $slug) activate_plugin($file);
    }
}
foreach (['hello-world' => 'post', 'sample-page' => 'page'] as $slug => $type) {
    $post = get_page_by_path($slug, OBJECT, $type);
    if ($post) wp_delete_post($post->ID, true);
}
foreach (get_comments(['fields' => 'ids']) as $id) wp_delete_comment($id, true);
if (class_exists('\\\\FluentCart\\\\App\\\\CPT\\\\Pages')) {
    (new \\FluentCart\\App\\CPT\\Pages())->createPages();
    // FluentCart's first admin visit would blank the store name and open its setup wizard; the pages above and
    // the sample shop do what that wizard does.
    update_option('fluent_cart_plugin_once_activated', '1');
    delete_option('fluent_cart_do_activation_redirect');
}
foreach (['timezone_string' => 'UTC', 'date_format' => 'F j, Y', 'time_format' => 'H:i', 'blog_public' => 0] as $option => $value) update_option($option, $value);
flush_rewrite_rules();
`,
        progress: { caption: 'Turning on the Fluent plugins' },
      },
      {
        // A new request, so the plugins turned on above have loaded their own functions.
        step: 'runPHP',
        code: `<?php
require '/wordpress/wp-load.php';
require_once ABSPATH . 'wp-admin/includes/plugin.php';
wp_set_current_user(1);
// FluentCRM's setup wizard: the sample business stands in for what it asks. The sample newsletter and its
// subscribers need the Newsletter list (on stores crm/setup.php makes it).
if (function_exists('fluentcrm_update_option')) {
    fluentcrm_update_option('fluentcrm_setup_wizard_ran', 'yes');
    \\FluentCrm\\App\\Models\\Lists::firstOrCreate(['slug' => 'newsletter'], ['title' => 'Newsletter']);
}
// FluentCommunity's FluentEvent feature is off by default; the sample events need it on (as presets.php does).
if (class_exists(\\FluentCommunity\\Modules\\Integrations\\Integrations::class) && is_plugin_active('fluent-event/fluent-event.php')) {
    \\FluentCommunity\\App\\Functions\\Utility::updateOption('_fluent_event_settings', array_merge(
        \\FluentCommunity\\Modules\\Integrations\\Integrations::getFluentEventSettings(),
        ['enable_fluent_event' => 'yes']
    ));
}
// FluentHub: every Fluent plugin opens in its one workspace, as on stores (mu-plugins/anypress-store.php).
if (is_plugin_active('fluent-toolkit/fluent-toolkit.php')) {
    $kit = get_option('_fluent_kit_settings', []);
    update_option('_fluent_kit_settings', array_merge(is_array($kit) ? $kit : [], ['uinified_ui' => 'yes', 'merge_admin_menus' => 'yes', 'hide_app_headers' => 'yes']));
}
`,
        progress: { caption: 'Finishing plugin setup' },
      },
      // run.php adds a must-use plugin (SQLite functions some plugins' queries need).
      { step: 'mkdir', path: '/wordpress/wp-content/mu-plugins' },
      // WordPress's own theme doesn't place FluentComments; this puts its block after the Comments block, as the AnyPress theme does.
      ...(slugs.includes('fluent-comments') ? [{ step: 'writeFile', path: '/wordpress/wp-content/mu-plugins/fluent-comments-in-templates.php', data: readFileSync(resolve(HERE, 'plain-mu', 'fluent-comments.php'), 'utf8') }] : []),
      { step: 'mkdir', path: '/wordpress/anypress-sample' },
      ...sample,
      ...SAMPLE_STEPS.filter((s) => !s.types || s.types.includes(type)).map((s) => ({
        step: 'runPHP',
        code: `<?php define('ANYPRESS_TENANT_ROLES', '${type}'); define('ANYPRESS_SAMPLE_PARTS', ${JSON.stringify(s.parts.filter((part) => !PLAIN_SKIP_PARTS.includes(part)))});${variant ? ` define('ANYPRESS_SAMPLE_VARIANT', '${variant.variant}');` : ''} require '/wordpress/anypress-sample/run.php';`,
        progress: { caption: (s.types && variant?.booking) || (typeof s.caption === 'function' ? s.caption(type) : s.caption).replace(' and building the pages', '') },
      })),
    ],
  };
}

/** The sample business's name, as sample/business-<type>[-<variant>].php gives it. */
function sampleName(type, variant) {
  const source = readFileSync(resolve(SAMPLE, `business-${type}${variant ? `-${variant.variant}` : ''}.php`), 'utf8');
  return source.match(/'name' => '([^']+)'/)?.[1] ?? roles[type].title;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const check = process.argv.includes('--check');
  let stale = 0;
  for (const [name, type, variant] of [...SOLD_TYPES.map((t) => [t, t, null]), ...VARIANTS.map((v) => [`${v.type}-${v.variant}`, v.type, v])]) {
    for (const [path, made] of [
      [resolve(HERE, `${name}.json`), blueprint(type, variant)],
      ...(type === 'highlevel' ? [] : [[resolve(HERE, 'plain', `${name}.json`), plainBlueprint(type, variant)]]),
    ]) {
      const json = `${JSON.stringify(made, null, '\t')}\n`;
      let current = '';
      try {
        current = readFileSync(path, 'utf8');
      } catch {}
      if (current === json) continue;
      if (check) {
        console.error(`${path} is out of date: run node templates/anypress-store/playground/blueprints.mjs`);
        stale++;
      } else writeFileSync(path, json);
    }
  }
  process.exit(stale ? 1 : 0);
}
