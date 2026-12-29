# Template releases

New store templates go live without anyone publishing them by hand.

1. **A pin moves, or a template changes.** The **Update pins** workflow (hourly, [`.github/pins/README.md`](../.github/pins/README.md)) moves
   the store template's pins to their newest releases: the AnyPress theme, AnyPress Blocks, AnyPress Client
   (`templates/anypress-store/CLIENT_VERSION`), WordPress and the wordpress.org plugins. Its pull request merges once
   CI passes. Any other pull request that changes a template (not only its README) counts the same.
2. **The template is built and checked.** A merge that changes `templates/` starts **Release templates**. It builds
   the store template, then runs it on WordPress Playground as every site type in `roles.json`: every wp-admin screen
   and the home page must load without a PHP error, with only that site type's plugins on. Then it restores the built
   zip as a new store gets it (`templates/anypress-store/restore-check.sh`: the store's own compose file in Docker,
   the agent's `restore`), and every site type must serve its pages, REST API and MCP server with no PHP error.
   Only then does it publish
   a `templates-v<version>` release, with `checks.txt` listing what passed.
3. **The API makes it production.** Every 15 minutes the API looks for a newer release that carries `checks.txt`
   (a release made without the checks is never published). It checks `anypress-store.zip` against `SHA256SUMS`,
   publishes it as the next version of the store template product (`STORE_TEMPLATE_PRODUCT_ID`, named after the
   product's highest version, e.g. v1.1.30 after v1.1.29) and, once built, makes it production. The product's stores
   move to it that night, at 11:00 UTC (3 am Pacific in winter, 4 am in summer), after the nightly backups: a move
   restarts each store and replaces its code, so it never happens while owners are working on their sites. A store
   whose move fails is put back. Storefronts that follow the product get a copy, and their stores move the same way.
   The previous production version stays, to go back to. WordPress doesn't update itself in stores (the template's
   `anypress-store.php` turns its background core updates off); a store's WordPress comes with its template version.

After each release, the **Dolt check** (`.github/workflows/dolt-check.yml`,
`templates/anypress-store/dolt-check/run.sh`) builds the new template as a store on Dolt, side by side with the same
store on MariaDB. Every site type gets an admin crawl of every REST route, page and main wp-admin screen; the
online-store type also gets a checkout in a real browser, and a preview branch published and undone while the live
store takes an order. Stores still run
MariaDB; the check tells us when a template or a Dolt release (its version is a pin) would break stores on Dolt.
Requests that fail only on Dolt are listed in `dolt-check/known.txt`, each with the Dolt issue that will fix it.

Without `STORE_TEMPLATE_PRODUCT_ID` the API publishes nothing by itself. The `template_releases` table keeps each
release the API published, its version and whether it became production.

## Previews

Each version on the dashboard's Templates page has a **Preview** menu with one entry per site type. It opens the
version on WordPress Playground at demo.anypress.site, as a new store of that type starts (the site type's blueprint
without the demo's sample business): the blueprint as of the `templates-v*` release the version was published from,
its template files (roles, presets, must-use plugins, CRM set-up, bundled plugin zips) as of that release, and the
AnyPress Client release the template pins (`CLIENT_VERSION`). The theme, Blocks and wordpress.org plugins are the
versions that blueprint names. A storefront's copy of a version previews as the version it was copied from.

- `POST /admin/products/{productId}/versions/{id}/preview/{siteType}` answers the link, or 409 when the version wasn't
  published from a template release (versions made by hand) or that release has no blueprint for the site type.
- `GET /demos/template-versions/{tag}/{siteType}` is the blueprint, and `/demos/template-versions/{tag}/files/<path>`
  the template files it loads, read from GitHub at the tag and kept in memory. Only releases the API published are
  served.
- `GET /branding/demo-files/anypress-client-<version>.zip` is one AnyPress Client release from the update channel.
