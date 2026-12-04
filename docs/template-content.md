# Template content

Sellers and resellers can give their stores their own look and starter pages. A storefront's **template content** is,
for one site type, the pages, Site Editor styles, header, footer and menus that every new store of that type starts
with, on top of the template. It is the same shape a demo draft's content takes ([demo-drafts.md](demo-drafts.md)),
so an AI tool can build it on WordPress Playground and save it here.

Template content is content only. Plugins are [plugin choices](plugin-choices.md); code, users and settings never go
in it; and business details (what the business does, hours, contact) belong to each store, so they are left out.

## Calls

| Call | What it does |
|---|---|
| `GET /v1/template-content` | Every site type with content, its own and its reseller's: the kit, the pages' titles, slugs and status, whether it has styles, a header and a footer, and the menus' titles |
| `GET /v1/template-content/{siteType}` | One site type's content in full |
| `PUT /v1/template-content/{siteType}` `{"kit": "harbor", "content": {...}}` | Saves it, replacing what that site type had |
| `DELETE /v1/template-content/{siteType}` | Removes it. New stores of that type get the template's own look and pages again (or the reseller's content) |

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

## Resellers

A reseller's content applies to all its storefronts. A partner key without a `productId`, or with
`?productId=…&shared=true`, works on it; with a `productId`, on that storefront's own. When both have content for the
same site type, the storefront's wins; `shared` in the answer says which one a storefront gets.

The calls are described in [`openapi/template-content.yaml`](../openapi/template-content.yaml).
