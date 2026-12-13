// The store template's site types (templates/anypress-store/roles.json): AnyPress Client turns off every plugin a
// site's type doesn't list, so the ones every site needs must stay in every type.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const roles = JSON.parse(readFileSync(new URL('../templates/anypress-store/roles.json', import.meta.url), 'utf8')) as Record<
  string,
  { title: string; plugins: string[] }
>;

// FluentAuth, FluentSnippets (code snippets and shortcodes), FluentHub (FluentToolkit) and AnyPress Blocks.
const EVERY_SITE = [
  'fluent-security/fluent-security.php',
  'easy-code-manager/easy-code-manager.php',
  'fluent-toolkit/fluent-toolkit.php',
  'anypress-blocks/anypress-blocks.php',
];

describe('store template site types', () => {
  it.each(Object.keys(roles))('%s keeps the plugins every site needs', (role) => {
    expect(roles[role]!.plugins).toEqual(expect.arrayContaining(EVERY_SITE));
  });

  it.each(Object.keys(roles))('%s says what each of its plugins is for (Your plan, and the dashboard)', (role) => {
    const { plugins, about } = roles[role] as unknown as { plugins: string[]; about?: Record<string, string> };
    for (const plugin of plugins) expect(about?.[plugin], plugin).toBeTruthy();
    expect(Object.keys(about ?? {}).sort()).toEqual([...plugins].sort());
  });

  it('HighLevel sites keep WP Fusion and LeadConnector, and no Fluent business plugin', () => {
    const plugins = roles.highlevel!.plugins;
    expect(plugins).toEqual(expect.arrayContaining(['wp-fusion-lite/wp-fusion-lite.php', 'leadconnector/leadconnector.php']));
    for (const p of ['fluent-crm/fluent-crm.php', 'fluentform/fluentform.php', 'fluent-cart/fluent-cart.php', 'fluent-booking/fluent-booking.php']) {
      expect(plugins).not.toContain(p);
    }
  });
});

describe('HighLevel site type', () => {
  it('lets owners add their own plugins and says what each included plugin is for', () => {
    const highlevel = roles.highlevel as unknown as { ownPlugins?: boolean; plugins: string[]; about?: Record<string, string> };
    expect(highlevel.ownPlugins).toBe(true);
    for (const plugin of highlevel.plugins) expect(highlevel.about?.[plugin], plugin).toBeTruthy();
  });
});

describe('FluentComments', () => {
  const store = new URL('../templates/anypress-store/', import.meta.url);
  const build = readFileSync(new URL('build.sh', store), 'utf8');
  const theme = readFileSync(new URL('theme.sh', store), 'utf8');
  const BLOG_TYPES = ['website', 'bookings', 'online-store', 'community', 'everything', 'store'];

  it('is on for every site type with a public blog, and not for back-office or HighLevel', () => {
    for (const role of BLOG_TYPES) expect(roles[role]!.plugins, role).toContain('fluent-comments/fluent-comments.php');
    for (const role of ['back-office', 'highlevel']) expect(roles[role]!.plugins, role).not.toContain('fluent-comments/fluent-comments.php');
  });

  // FluentComments doesn't place itself on block themes and turns away comments from WordPress's own form; the
  // AnyPress theme puts its block in the post templates from 0.25.0. An older theme would leave posts with a comment
  // form whose comments are all refused.
  it('ships with an AnyPress theme that places its block', () => {
    expect(build).toMatch(/^fluent-comments \S+ [0-9a-f]{64}$/m);
    const version = /^THEME_VERSION=\$\{THEME_VERSION:-(\d+)\.(\d+)\.(\d+)\}$/m.exec(theme);
    expect(version, 'THEME_VERSION in theme.sh').not.toBeNull();
    const [major, minor] = [Number(version![1]), Number(version![2])];
    expect(major > 0 || minor >= 25, `AnyPress theme ${version![0]} is older than 0.25.0`).toBe(true);
  });
});
