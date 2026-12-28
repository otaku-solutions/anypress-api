import { Hono } from 'hono';
import type { AppEnv, Deps } from './app.ts';
import type { Pool } from 'pg';
import { KIT, parseDemoContent, putContent, SITE_TYPES, type CallSite, type DemoContent } from './demodrafts.ts';
import { badRequest, HttpError } from './errors.ts';
import { readJson } from './http.ts';
import { choiceOwner, type ChoiceOwner } from './pluginchoices.ts';

/**
 * Template content (docs/template-content.md): the look and starter pages a storefront gives every new store of one
 * site type, on top of its template. The same shape as a demo draft's content (pages, Site Editor styles, header,
 * footer, menus), so a seller's AI tool can build it on WordPress Playground and save it here. Never code, plugins,
 * users or business details: plugins are plugin choices (src/pluginchoices.ts), and business details belong to each
 * store. A reseller's content applies to all its storefronts; a storefront's own content for a site type wins.
 */

/** The whole content of one site type as JSON. */
const MAX_CONTENT_CHARS = 2 * 1024 ** 2;
const BODY_FIELDS = ['kit', 'content'];

export function parseSiteType(raw: string): string {
  if (!(SITE_TYPES as readonly string[]).includes(raw)) throw badRequest(`The site type must be one of ${SITE_TYPES.join(', ')}`);
  return raw;
}

function parseBody(body: unknown) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw badRequest('Send the template content as a JSON object');
  const raw = body as Record<string, unknown>;
  const extra = Object.keys(raw).filter((k) => !BODY_FIELDS.includes(k));
  if (extra.length) throw badRequest(`Template content takes only ${BODY_FIELDS.join(', ')}, not ${extra.join(', ')}`);
  if (JSON.stringify(raw).length > MAX_CONTENT_CHARS) throw new HttpError(413, 'This content is too large. Remove some pages and try again.');
  const kit = raw.kit ?? null;
  if (kit !== null && (typeof kit !== 'string' || !KIT.test(kit))) throw badRequest('kit can only hold lowercase letters, digits, - and /');
  return { kit, content: parseDemoContent(raw.content, { business: false }) };
}

function toContent(row: any, shared: boolean) {
  return {
    siteType: row.site_type as string,
    kit: row.kit as string | null,
    content: row.content,
    shared,
    // Whether new stores get what is saved now: it was used after its last change.
    inUse: row.date_used !== null && row.date_used >= row.date_changed,
    dateChanged: row.date_changed.toISOString(),
  };
}

/** What new stores get: the content as it was last used, or nothing before the first use. */
function toLive(row: any, shared: boolean) {
  return row.live_content === null ? null : { ...toContent(row, shared), kit: row.live_kit as string | null, content: row.live_content };
}

type TemplateContent = ReturnType<typeof toContent>;

export function templateContentService({ pool }: Pick<Deps, 'pool'>) {
  const ownerWhere = (owner: ChoiceOwner) =>
    typeof owner === 'string' ? (['product_id = $1', owner] as const) : (['reseller_id = $1', owner.resellerId] as const);

  async function rows(owner: ChoiceOwner) {
    const [where, id] = ownerWhere(owner);
    return (await pool.query(`SELECT * FROM template_content WHERE ${where} ORDER BY site_type`, [id])).rows;
  }

  /**
   * A storefront's content with its reseller's under it (its own win per site type), or a reseller's own: as saved
   * (what the preview shows), or with `live` as last used (what new stores get).
   */
  async function effective(owner: ChoiceOwner, { live = false } = {}): Promise<TemplateContent[]> {
    const read = (r: any, shared: boolean) => (live ? toLive(r, shared) : toContent(r, shared));
    const of = async (o: ChoiceOwner, shared: boolean) => (await rows(o)).map((r) => read(r, shared)).filter((c): c is TemplateContent => c !== null);
    if (typeof owner !== 'string') return of(owner, true);
    const reseller = (await pool.query('SELECT reseller_id FROM products WHERE id = $1', [owner])).rows[0]?.reseller_id;
    const own = await of(owner, false);
    const shared = reseller ? await of({ resellerId: reseller }, true) : [];
    return [...own, ...shared.filter((s) => !own.some((o) => o.siteType === s.siteType))].sort((a, b) => a.siteType.localeCompare(b.siteType));
  }

  /** Makes what is saved the content new stores get (POST /v1/template-content/use). Answers the site types now in use. */
  async function use(owner: ChoiceOwner): Promise<string[]> {
    const [where, id] = ownerWhere(owner);
    const { rows: used } = await pool.query<{ site_type: string }>(
      `UPDATE template_content SET live_content = content, live_kit = kit, date_used = now() WHERE ${where} RETURNING site_type`,
      [id],
    );
    return used.map((r) => r.site_type).sort();
  }

  /** What list answers: each site type without its pages' markup, which can be large. */
  async function list(owner: ChoiceOwner) {
    return (await effective(owner)).map(({ content, ...rest }) => ({
      ...rest,
      pages: (content.pages as { title: string; slug: string; status: string }[]).map(({ title, slug, status }) => ({ title, slug, status })),
      hasStyles: Boolean(content.styles),
      hasHeader: content.header !== undefined,
      hasFooter: content.footer !== undefined,
      menus: (content.menus ?? []).map((m: { title: string }) => m.title),
    }));
  }

  async function get(owner: ChoiceOwner, siteType: string) {
    parseSiteType(siteType);
    const found = (await effective(owner)).find((c) => c.siteType === siteType);
    if (!found) throw new HttpError(404, `No template content for ${siteType}`);
    return found;
  }

  async function set(owner: ChoiceOwner, siteType: string, body: unknown) {
    parseSiteType(siteType);
    const { kit, content } = parseBody(body);
    const [productId, resellerId] = typeof owner === 'string' ? [owner, null] : [null, owner.resellerId];
    const conflict = productId ? '(product_id, site_type) WHERE product_id IS NOT NULL' : '(reseller_id, site_type) WHERE reseller_id IS NOT NULL';
    const { rows } = await pool.query(
      `INSERT INTO template_content (product_id, reseller_id, site_type, kit, content) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT ${conflict} DO UPDATE SET kit = EXCLUDED.kit, content = EXCLUDED.content, date_changed = now()
       RETURNING *`,
      [productId, resellerId, siteType, kit, JSON.stringify(content)],
    );
    return toContent(rows[0], typeof owner !== 'string');
  }

  async function remove(owner: ChoiceOwner, siteType: string) {
    parseSiteType(siteType);
    const [where, id] = ownerWhere(owner);
    const { rowCount } = await pool.query(`DELETE FROM template_content WHERE ${where} AND site_type = $2`, [id, siteType]);
    if (!rowCount) throw new HttpError(404, `No template content for ${siteType}`);
    return { siteType };
  }

  return { effective, list, get, set, remove, use };
}

/**
 * Puts the storefront's template content for the store's site type on a new store, through its site routes, as a demo
 * draft's is (src/demodrafts.ts): styles, header and footer, pages (replacing the starter page with the same slug, else
 * added) and menus with the same title. Only for a store of one site type; a combined plan has no one template content.
 * A failure is logged, and the store stays as its template made it. Answers whether there was content to apply.
 */
export async function applyTemplateContent(pool: Pool, tenantId: string, productId: string, siteTypes: string[], call: CallSite): Promise<boolean> {
  if (siteTypes.length !== 1) return false;
  const found = (await templateContentService({ pool }).effective(productId, { live: true })).find((c) => c.siteType === siteTypes[0]);
  if (!found) return false;
  try {
    await putContent(call, found.content as DemoContent);
  } catch (err) {
    console.error(`Store ${tenantId}: template content for ${found.siteType} not applied: ${(err as Error).message.slice(0, 1000)}`);
  }
  return true;
}

/**
 * /v1/template-content. A partner key without a productId, or with ?shared=true, works on the reseller's content for
 * all its storefronts; with a productId, on that storefront's own.
 */
export function templateContentRoutes(deps: Deps) {
  const service = templateContentService(deps);
  const app = new Hono<AppEnv>();
  const owner = choiceOwner;

  app.get('/', async (c) => c.json(await service.list(owner(c))));
  app.get('/:siteType', async (c) => c.json(await service.get(owner(c), c.req.param('siteType'))));
  app.put('/:siteType', async (c) => c.json(await service.set(owner(c), c.req.param('siteType'), await readJson(c))));
  app.delete('/:siteType', async (c) => c.json(await service.remove(owner(c), c.req.param('siteType'))));
  return app;
}
