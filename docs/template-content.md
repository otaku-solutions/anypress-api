# Template content

Sellers and resellers can give their stores their own look and starter pages. A storefront's **template content** is,
for one site type, the pages, Site Editor styles, header, footer and menus that every new store of that type starts
with, on top of the template. It is the same shape a demo draft's content takes ([demo-drafts.md](demo-drafts.md)),
so an AI tool can build it on WordPress Playground and save it here. Through the AnyPress connector, the AI tool does
all of it with the `store_template` tool: save the content and plugins, give the Playground link, and use it for the
stores when the seller says so.

Saved content is a draft: the [preview](#trying-it-on-playground) shows it, and new stores get it once you
[use it](#using-it-for-your-stores) (until then, what you last used). Each new store of that site type gets it once it
is built: the styles, header and footer, then the pages (a page
with the slug of a starter page replaces it) and the menus, through the store's site routes, as the store's owner
would make them. Stores that already exist keep what they have. A store made from a [demo draft](demo-drafts.md)
gets the demo instead, and a store sold as more than one site type gets the template's own pages.

Template content is content only. Plugins are [plugin choices](plugin-choices.md); code, users and settings never go
in it; and business details (what the business does, hours, contact) belong to each store, so they are left out.

## Calls

| Call | What it does |
|---|---|
| `GET /v1/template-content` | Every site type with content, its own and its reseller's: the kit, the pages' titles, slugs and status, whether it has styles, a header and a footer, and the menus' titles |
| `GET /v1/template-content/{siteType}` | One site type's content in full |
| `PUT /v1/template-content/{siteType}` `{"kit": "harbor", "content": {...}}` | Saves it, replacing what that site type had |
| `DELETE /v1/template-content/{siteType}` | Removes it. New stores of that type get the template's own look and pages again (or the reseller's content) |
| `POST /v1/template-content/use` `{"moveStores": false}` | Uses the template for the storefront's stores, building a version when the plugin choices changed |
| `POST /v1/template-content/{siteType}/preview` | A private link that opens the template in WordPress Playground, to try it before using it for stores |

`siteType` is one of the template's site types: `website`, `bookings`, `online-store`, `community`, `everything`,
`back-office`, `store` or `highlevel`. `kit` is the kit the look started from, when there is one.

`content` holds:

- `pages` (1 to 30): `title`, `slug` (lowercase letters, digits and `-`, each page its own), `content` (block markup)
  and `status` (`publish`, the default, or `draft`). A page with the slug of one the template already has replaces
  it; any other page is added.
- `styles`: Site Editor global styles, `settings` and `styles`, as `PATCH /v1/tenants/site/styles` takes them.
- `header` and `footer`: the template parts' block markup.
- `menus` (up to 5): `title` and the navigation block markup.

Build pages from the AnyPress theme's sections and its `theme.json` colour, font and spacing slugs, so store owners
can restyle them in the Site Editor. The whole content of one site type is at most 2 MB as JSON.

```sh
curl -u "$KEY:$SECRET" -X PUT "$API/v1/template-content/bookings" \
  -H 'Content-Type: application/json' \
  -d '{"kit": "harbor", "content": {"pages": [{"title": "Home", "slug": "home", "content": "<!-- wp:heading --><h2 class=\"wp-block-heading\">Gentle care for the whole family</h2><!-- /wp:heading -->"}]}}'
```

## Trying it on Playground

`POST /v1/template-content/{siteType}/preview` answers a link to WordPress Playground on demo.anypress.site. It opens
a new store of that site type as the template makes it, then adds the [plugin choices](plugin-choices.md) for that
site type and puts the template content on it the way a store gets it: the starter pages first, then the styles,
header and footer, the pages (replacing the starter page with the same slug) and the menus. Everything runs in the
browser and nothing is saved.

```json
{
  "siteType": "bookings",
  "url": "https://demo.anypress.site/?mode=seamless&blueprint-url=...",
  "blueprintUrl": "https://api.anypress.io/demos/templates/t_...",
  "leftOut": ["premium-forms"]
}
```

The link stays the same and always shows what is saved now, so save a change and reload it. Premium plugins you
uploaded are not public, so the preview leaves them out and `leftOut` names them; they are still added to your stores.
Back-office sites have no preview. Anyone with the link can open the preview, so share it only with people who
should see the template.

## Using it for your stores

Once the preview looks right, `POST /v1/template-content/use`. Template content needs nothing built: what is saved
now is what the next store of the site type gets (`contentInUse` lists those site types, and each one's `inUse` says
whether it changed since). [Plugin choices](plugin-choices.md) live in a version, so when the production version was
built with other choices, a new version is built from it with today's choices and becomes production once it is built
(poll `GET /v1/versions?versionId=...`). Your existing stores stay on their version; send `{"moveStores": true}` to move
them to the new one in the nightly window (while it is still building, `{"moveStores": false}` calls the move off). When
production already has today's choices nothing is built and no store moves; move stores one by one if you want them on
it. A storefront with no ready production version answers `versionId: null` and a `reason`. With a partner key and no
`productId` it does this for each storefront.

```json
{ "contentInUse": ["website"], "storefronts": [{ "productId": "...", "versionId": "...", "building": true }] }
```

## Resellers

A reseller's content applies to all its storefronts. A partner key without a `productId`, or with
`?productId=…&shared=true`, works on it; with a `productId`, on that storefront's own. When both have content for the
same site type, the storefront's wins for its new stores once it is used; until then they keep getting the reseller's.
Using the reseller's template (a partner key without a `productId`) makes its content what its storefronts' new stores
get, except for site types where a storefront has used its own. `shared` in an answer says whose content that answer
holds: `GET` and the list show what is saved, so a storefront's unused draft shows there with `shared: false` while
its new stores still get the reseller's.

The calls are described in [`openapi/template-content.yaml`](../openapi/template-content.yaml).
