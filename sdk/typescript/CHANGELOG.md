# Changelog

All notable changes to `waas-provisioning-sdk` are listed here. Versions follow [Semantic Versioning](https://semver.org). Until 1.0.0, a minor version (0.x.0) may change the API.

## Unreleased

- `HeadlessTagNames`: the tag names type for a Headless store (the Back Office site type's new name). `BackOfficeTagNames` still works and means the same.
- `templateContent`: a storefront's own template per site type (`list`, `get`, `set`, `delete`), its Playground link (`preview`) and using it for the stores (`use`) (`/v1/template-content`).
- `pluginChoices`: plugins added to a storefront's stores or switched off (`list`, `search`, `set`, `delete`) (`/v1/plugin-choices`).

## 0.2.0

- `contactUpdateFromStripe()`, `sendContactUpdate()` and `tagTimes()`: keep a Back Office store's FluentCRM in step with payments your own app takes with Stripe (a late event leaves alone the tags a newer one already changed; paid, renewed, failed and past-due payments, plan changes, trials ending, abandoned checkouts, cancels, refunds and disputes become tags).
- `tenants.addEmailPack()`: emails on top of a store's monthly plan (`POST /v1/tenants/email-packs`).
- `tenants.goLive()`: makes a site moved in live (`POST /v1/tenants/go-live`); tenants have `onHold`.
- `tenants.getImport()`: how a move in went, with `siteReport`, what's on the moved site (`GET /v1/tenants/import`).

## 0.1.0

First published release.

- `WaasClient` with `tenants`, `domains`, `mailDomain`, `versions`, `snapshots`, `templates` and `webhooks`, plus `domainConnect()` and `waitForTenant()`.
- `WaasApiError` for any non-2xx answer, `TenantFailedError` when a store fails while you wait for it.
- `verifyWebhook()` to check signed webhook requests.
- Request and response types generated from the API's OpenAPI files.
- Needs Node 20 or newer (or Deno, Bun, or an edge runtime with `fetch` and Web Crypto).
