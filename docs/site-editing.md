# Site editing

An AI agent connected to the API's MCP server (`/mcp`, or `/mcp/site` for a website's own owner) can change a store's pages and design: add a page, put a ready-made section on it, rewrite its text, change the site's colours and fonts, edit the header, footer and menus, and undo through revisions. The store's own plugin, AnyPress Client (2.3.0 or newer), does the work in WordPress; the API passes each request on, signed for that store only.

## How a request reaches the store

1. The agent calls an MCP tool, e.g. `page_section` with action `add` for the store `store-1042`.
2. The tool calls `POST /v1/tenants/site?externalId=store-1042` with `{ "method": "POST", "path": "/pages/12/sections", "body": { "pattern": "anypress/hero-statement" } }`.
3. The API checks the caller owns the store and that it is Done and not suspended, signs the request with the store's **site key** and sends it to `https://<main domain>/wp-json/anypress-client/v1/site/pages/12/sections`.
4. AnyPress Client checks the signature and makes the change as the store's first administrator. Its answer comes back as `{ status, body }`.

The routes AnyPress Client answers, the signature format and its safety rules are in anypress-plugins' [docs/site-editing-api.md](https://github.com/otaku-solutions/anypress-plugins/blob/main/docs/site-editing-api.md).

## Inviting people

`POST /v1/tenants/invite?externalId=store-1042` with `{ "name", "email", "role": "editor" | "administrator" }` gives a person a WordPress login on the store and has the store send WordPress's own email with a link to set their password (AnyPress Client 2.59.0 or newer). It answers 201 with the login and `emailed` (false when the store made the login but could not send the email; the person can then use "Lost your password?" on its sign-in page), and 409 when the email already has one. Adding people goes only through this route: `POST /v1/tenants/site` refuses the store's `/users` path, so an AI app connected to the site can't add people.

## Site keys

Each store's key is derived from `SECRETS_KEY` and the store's id (HKDF, then HMAC-SHA256), so the API stores no keys and can always derive one again. The Coolify provisioner gives each store its key as the `WAAS_SITE_KEY` variable: new stores when they are created, existing stores on the API's next start (store setup 4, which re-renders the store's compose file and restarts it once).

Changing `SECRETS_KEY` changes every store's site key; stores then refuse site requests until they get the new key (bump `STORE_SETUP` to hand it out).

## Sign in with your website

A store owner who isn't on a product's team can still connect an AI app to their own site. On the dashboard's Connect page (where an app connecting to `/mcp/site` sends them, no sign-in needed) they type the website's address, which the page sends to `POST /oauth/site/start` with the page's signed request. The website assistant's own form posts the same to `/oauth/authorize` with `action=site`. The API finds the store by any of its domains and sends them to `https://<main domain>/wp-admin/admin.php?page=waas-connect` with a link signed with the store's site key, naming the app, where it returns to and the API's answer URL.

AnyPress Client's page (2.3.0) shows that to the website's administrators, and Allow or Cancel goes back to `/oauth/site/answer` signed with the same key. The API checks the signature, uses the request once, and gives the app a code for that store only (the store signs in as its own user, so the token carries its `tenant_id`), with the scope `site:read`, plus `site:write` when the owner allowed changes. That connection gets only the site tools, and every call goes to its own store whatever store the agent names. The token stops working when the store is deleted.

### Signed in by the storefront

A storefront that has already signed in the store's owner (its customer account page) can skip that step for the website assistant. It calls `POST /v1/tenants/site/handoff?externalId=…` with the storefront's key and the assistant's `assistantUrl`, and the answer is the assistant's address with a one-time handoff. The assistant trades that handoff at `POST /oauth/site/handoff`, with its registered `client_id`, `redirect_uri` (which must be `<assistantUrl>/callback`) and PKCE `code_challenge`, for the same code the website's own answer gives: `site:read site:write`, this store only. It finishes the code at `/oauth/token` with its verifier. A handoff works once, for 2 minutes. The storefront's key can already edit the site through `/v1/tenants/site`, so this reaches nothing new.

### Signed in by the website itself

The website assistant beside the page editor (AnyPress Client 2.8.0) uses the same handoff, asked for by the store instead of a storefront. AnyPress Client calls `POST /oauth/site/store-handoff` with `{ "site": "<the store's host>", "assistantUrl": "…" }`, signed in `X-AnyPress-Signature` with the store's site key over the route `/oauth/site/store-handoff` (the same form the API uses to sign its calls to the store, good for 5 minutes either way). The API finds the store by any of its domains, checks the signature, and answers with the assistant's address and a one-time handoff, as above. Only that store's own site key can ask, and AnyPress Client asks only for administrators who can edit the site's design.

`POST /v1/tenants/site/sign-in` (the storefront passes the app's own `clientId`, `redirectUri` and `codeChallenge`, and gets the code back) still works for apps that send the owner to the storefront first.

### The website assistant's monthly allowance

Each store gets a number of website assistant messages a month by its size: 150 for small, 300 for medium and 600 for large (`assistantMessagesPerMonth` in [`src/plans.ts`](../src/plans.ts)). A month is a calendar month in UTC. The assistant counts each message the owner sends with `POST /oauth/site/assistant-usage` and the owner's website sign-in token. The answer is `{ used, limit, resetsAt }`, or a 429 with the same fields when the month's messages are used up, and then the message isn't counted. `GET` on the same address reads the count without changing it.

## MCP tools

Most site tools take an `action`; read actions need the `site:read` scope and write actions `site:write`.

| Tool | Actions |
|---|---|
| `get_site` | Name, tagline, address, theme, home page |
| `site_pages` | `list`, `read` (one page's numbered sections and block markup), `revisions`, `create` (a draft unless asked to publish), `update` (title, slug, status or whole content), `translate` (a draft copy in another of the site's languages, linked to the original), `restore_revision` (undo) |
| `page_section` | `add`, `replace`, `remove`: one section at a time, from a pattern or blocks |
| `site_patterns` | `categories`, `find`, `get`, `blocks`: the theme's ready-made sections, starter pages and kit sections by category, and the interactive blocks (AnyPress Blocks) with their settings; `preview`: a link, good for 15 minutes, to a page showing a pattern in the site's look or a variation, on the store's platform address so app screens can frame it |
| `show_looks` | A screen (MCP App) of the theme's kits and other looks with their colours and fonts, a live preview of each kit's home page in its look, every section by category previewed in the chosen look, and a button to switch a look on |
| `site_styles` | `get`, `update`, `variations`, `apply`: colours, fonts, sizes; site-wide style changes; the theme's kits, palettes, font sets and section styles, and switching one on |
| `header_footer` | `get`, `update`: the header and footer every page shows |
| `site_menus` | `list`, `update`: navigation menus |
| `add_image` | Copies an image from a link into the media library |
| `business_profile` | `read`, `save`, `undo`: what the site says about its business (name, place, language, products, booking types, forms) and what the owner has said about it (what it does, who it is for, hours, voice). AnyPress Client 2.11.0 or newer |
| `site_languages` | `read`, `on`, `off`: the site in more than one language (Polylang). When on, each page has a copy per language, visitors pick a language in the menu, and addresses look like `/es/`. Plugins' buttons and screens follow the visitor's language; text typed into the shop, forms and emails is not translated. AnyPress Client 2.25.0 or newer |
| `site_redirects` | `list`, `add`: redirects from an old site's page addresses to the store's new pages, kept in Rank Math's Redirections (each a 301; the owner can change or delete them under Rank Math > Redirections). `add` takes `redirects` (`from`: an old path or full link, `to`: a page id or a path on the site) and answers what was added and what was skipped and why. Needs AnyPress Client 2.62 or later |

The read-only server (`/mcp/read-only`) offers only the actions that read.

## Try the abilities on a demo

The same site tools are WordPress abilities in AnyPress Client (category `anypress`), so an agent can try them on a demo website in its own browser, with no store and no AnyPress account, through WordPress Playground's MCP server ([`@wp-playground/mcp`](https://www.npmjs.com/package/@wp-playground/mcp)):

1. Open a site type's demo on demo.anypress.site, for example `https://demo.anypress.site/?blueprint-url=https://raw.githubusercontent.com/otaku-solutions/anypress-api/main/templates/anypress-store/playground/website.json`, and let it finish building.
2. Save it in the browser (Playground's **Save** button, then **Save in browser storage**). Playground then opens it at `?site-slug=<name>`.
3. Add Playground's MCP server to the agent, pointed at demo.anypress.site. In Claude Code: `claude mcp add --transport stdio wordpress-playground -- npx -y @wp-playground/mcp --url=https://demo.anypress.site/ --port=9777`. The port is fixed here so the address in the next step stays the same.
4. Open the saved demo again with the MCP port added: `https://demo.anypress.site/?site-slug=<name>&mcp-port=9777`. The page connects to the MCP server on your computer.
5. The agent lists the abilities with `playground_request` `GET /wp-json/wp-abilities/v1/abilities?category=anypress` and runs one with `GET` (read-only) or `POST` (changes) on `/wp-json/wp-abilities/v1/abilities/<name>/run`, for example `anypress/get-site`.

Playground refuses to build from a Blueprint while the MCP server is connected (`blueprint-url` together with `mcp-port`), to keep an agent's tools away from a Blueprint someone else wrote. That is why the demo is built and saved first. The demo lives only in that browser; nothing reaches a real store. The Build Playground workflow checks this route on each Playground build (`playground/mcp-check.mjs`).
