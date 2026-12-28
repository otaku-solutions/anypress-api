# Integrations

No-code apps for the API, so a form, a payment or a CRM step can create a site and a flow can start when it's ready.

| Folder | Platform | What it is | Published as |
|---|---|---|---|
| [`n8n-nodes-anypress`](https://github.com/hamchowderr/n8n-nodes-anypress) (its own repository) | n8n | Community node package: an **AnyPress** node and an **AnyPress Trigger** | `n8n-nodes-anypress` on npm, then n8n's verified list |
| [`zapier/`](zapier/) | Zapier | Zapier Platform CLI app | The AnyPress app on Zapier |
| [`make/`](make/) | Make | Custom app in the Make Apps local project format (`makecomapp.json`) | The AnyPress app on Make |
| [`highlevel/`](highlevel/) | HighLevel | Marketplace app: workflow actions and a trigger, served by the API itself (`src/highlevel.ts`) | The AnyPress app in HighLevel's Marketplace |

n8n, Make and Zapier have the same steps (HighLevel's are the same, through its own routes):

- **Create a site** (`POST /v1/tenants`), **get** it (`GET /v1/tenants`), **suspend**, **resume** and **delete** it, by the caller's own reference (`externalId`) or the site's id.
- **Site events**: a trigger that registers a webhook (`POST /v1/webhooks`) when the flow is turned on and removes it when it's turned off. Each event is one item with the site and its `url`.
- **Storefront keys and partner keys.** A partner key needs the storefront on each call (`productId`): n8n and Zapier show a storefront dropdown filled from `GET /v1/products`; Make keeps it on the connection, one connection per storefront.

## Checking webhook requests

n8n and Zapier check the Standard Webhooks signature on the raw body with the secret the API returned when the webhook was registered, and refuse a timestamp more than five minutes off (n8n answers 401; Zapier starts nothing). Make doesn't give a custom app the raw body, so Make's trigger reads the site back from the API with the connection's own key and passes that on, with `verified` set when it found it. A request that didn't come from the API can't put made-up site data into a scenario.

## Tests

`test/integrations.test.ts` drives the n8n node and the Zapier app against the real app over HTTP, real webhook deliveries included, and checks the Make app's files against the API's spec. The n8n node is the version published on npm, installed in `test/n8n-node`. It needs both packages installed first, as CI does:

```sh
(cd test/n8n-node && npm ci)
(cd integrations/zapier && npm ci && npm run validate)
npx vitest run test/integrations.test.ts
```

`npm run validate` is Zapier's schema check. The Make files also pass the JSON schemas of Make's VS Code extension (`integromat/vscode-apps-sdk`).

## Publishing

Each one is released by pushing a tag, or by running its workflow by hand on `main` (Actions, Run workflow), which releases the version in `package.json`. On a tag, the workflows check it matches the version.

| Tag | Workflow | Needs, once |
|---|---|---|
| `zapier-v1.0.0` | [`release-zapier.yml`](../.github/workflows/release-zapier.yml) | The app registered on Zapier's developer platform (its number goes in the repository variable `ZAPIER_APP_ID`) and a deploy key in the secret `ZAPIER_DEPLOY_KEY`. Making it public is a request on the developer platform once it has users |
| `make-v1.0.0` | [`release-make.yml`](../.github/workflows/release-make.yml) | A Make API token with `sdk-apps:read` and `sdk-apps:write` in the secret `MAKE_API_TOKEN`, and the variables `MAKE_ZONE` (such as `us1.make.com`) and `MAKE_APP_ID`. It deploys through Make's official SDK (`@makehq/sdk`), uploads the logo in `make/assets/icon.png` and sets the theme colour. The first run creates the app. Making it public is a review request to Make |

The n8n node is released from its own repository.
