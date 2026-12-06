import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import type { AppEnv, Deps } from './app.ts';
import { withTransaction } from './db.ts';
import { badRequest, HttpError } from './errors.ts';
import { readJson } from './http.ts';
import { choiceOwner, forVersion, pluginChoiceService, sameChoices, type ChoiceOwner } from './pluginchoices.ts';
import { templateContentService } from './templatecontent.ts';
import { enqueue } from './queue.ts';
import { versionService } from './routes/versions.ts';
import { Status } from './status.ts';
import { dnsSafeLabel } from './tenants.ts';

/**
 * "Use it for my stores" (docs/template-content.md): after the seller has tried the template on its Playground link
 * (src/templatepreview.ts), the storefront takes it up. Template content needs nothing built: what is saved becomes what
 * every new store of the site type gets (until now it was a draft only the preview showed). Plugin choices live in a version, so when the production version was built with
 * other choices, a new version is built from it with today's choices and becomes production once it is built. The
 * storefront's existing stores stay on their version unless `moveStores` is true, then they move in the nightly window.
 * A reseller's call does this for each of its storefronts.
 */

type Outcome = { productId: string; versionId: string | null; building: boolean; reason?: string };

export function templateUseRoutes(deps: Deps) {
  const { pool, boss, config } = deps;
  const choices = pluginChoiceService(deps);
  const versions = versionService(deps);
  const content = templateContentService(deps);
  const app = new Hono<AppEnv>();

  async function storefronts(owner: ChoiceOwner): Promise<string[]> {
    if (typeof owner === 'string') return [owner];
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM products WHERE reseller_id = $1 ORDER BY created_at', [owner.resellerId]);
    return rows.map((r) => r.id);
  }

  async function use(productId: string, moveStores: boolean | undefined): Promise<Outcome> {
    const plugins = forVersion(await choices.effective(productId));
    const { rows } = await pool.query(
      'SELECT id, status, is_production, promote_moves_stores, plugin_choices FROM versions WHERE product_id = $1 AND (is_production OR promote_when_done) AND status IN ($2, $3) ORDER BY is_production DESC',
      [productId, Status.Pending, Status.Done],
    );
    // Already built with these choices, or being built with them to take over.
    const same = rows.find((v) => sameChoices(v.plugin_choices ?? [], plugins));
    if (same) {
      const building = !same.is_production;
      // A version still building takes the latest answer; left out keeps what was asked before.
      if (building && moveStores !== undefined && moveStores !== same.promote_moves_stores) {
        await pool.query('UPDATE versions SET promote_moves_stores = $2 WHERE id = $1', [same.id, moveStores]);
      }
      return { productId, versionId: same.id, building };
    }
    let source: Awaited<ReturnType<typeof versions.productionSource>>;
    try {
      source = await versions.productionSource(productId);
    } catch {
      return { productId, versionId: null, building: false, reason: 'This storefront has no ready production version to build from' };
    }
    const id = randomUUID();
    const domain = `${dnsSafeLabel(`template-${id.slice(0, 8)}`, 'v')}.${config.versionsDomain}`;
    await withTransaction(pool, async (client) => {
      // Only the newest takes over; an older one still building stays an ordinary version.
      await client.query('UPDATE versions SET promote_when_done = false WHERE product_id = $1 AND promote_when_done', [productId]);
      await client.query(
        `INSERT INTO versions (id, product_id, name, domain, wordpress_version, php_version, status, plugin_choices, promote_when_done, promote_moves_stores)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, $9)`,
        [id, productId, `${source.name} with your template`, domain, source.wordpress_version, source.php_version, Status.Pending, JSON.stringify(plugins), moveStores === true],
      );
      await client.query('INSERT INTO snapshots (product_id, version_id, name, group_name, source_snapshot_id, status) VALUES ($1, $2, $3, $4, $5, $6)', [
        productId,
        id,
        source.snapshot_name,
        source.group_name,
        source.snapshot_id,
        Status.Pending,
      ]);
      await enqueue(boss, client, { type: 'version.create', versionId: id, source: { snapshotId: source.snapshot_id } });
    });
    return { productId, versionId: id, building: true };
  }

  app.post('/use', async (c) => {
    const body = await readJson(c);
    const raw = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const extra = Object.keys(raw).filter((k) => k !== 'moveStores');
    if (extra.length) throw badRequest(`Using a template takes only moveStores, not ${extra.join(', ')}`);
    if (raw.moveStores !== undefined && typeof raw.moveStores !== 'boolean') throw badRequest('moveStores must be true or false');
    const owner = choiceOwner(c);
    const ids = await storefronts(owner);
    if (!ids.length) throw new HttpError(404, 'This partner has no storefronts yet');
    // The saved content is a draft until now: from here on new stores of each site type get it.
    const contentInUse = await content.use(owner);
    const results: Outcome[] = [];
    for (const productId of ids) results.push(await use(productId, raw.moveStores as boolean | undefined));
    return c.json({ contentInUse, storefronts: results });
  });
  return app;
}
