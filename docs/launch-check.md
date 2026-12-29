# Launch check

Once a store's main domain is its owner's own and points at the store server, the API checks the website once, the
way visitors and search engines see it, and tells the owner what to fix.

## When it runs

Every 10 minutes the API looks at live stores whose main domain is their own and not checked yet. A domain that
doesn't point only at the store server yet (its A record, and its AAAA record when it has one) waits for a later
round; so does one whose DNS lookup fails. Each round takes the stores it looked at longest ago first. The https certificate is made once the domain points here, so a website that doesn't open on https yet is
given two hours before https is reported as failed.

A new main domain is checked again, with its own email. Stores that were on their own domain before the check
existed are not checked until their owner presses **Check again**.

## What it checks

From outside, as a visitor:

| Check | Passes when |
|---|---|
| Secure address | `https://<domain>/` opens with a valid certificate and the home page doesn't answer with an error |
| http:// sends visitors to https:// | `http://<domain>/` redirects to `https://<domain>` |
| Old address sends visitors to the new one | the store's platform address redirects to `https://<domain>` |
| Search engines can list your pages | the home page and the published pages (up to 30) have no `noindex` in a robots meta tag or an `X-Robots-Tag` header; a page that doesn't open is listed to look at |

On the store, through AnyPress Client's signed site route `POST /site/launch-check`:

| Check | Passes when |
|---|---|
| A form's entries arrive | each published Fluent Forms form takes a test entry filled in from its own fields |
| ...and reach FluentCRM | a form with a FluentCRM link adds the test contact |
| Email from your website | the store sends the result email from its own sending address |

The test entries and test contacts are deleted again, and no email goes out for them (not the form's
notifications, not a double opt-in). Forms that take payments, need a file or a signed-in visitor are listed as not
tested, with what to try by hand. A store whose AnyPress Client doesn't have the launch check yet gets the outside
checks only, with the forms listed to look at.

## The result

The owner gets one email with the whole list: from the store itself, which proves its email works, or, when the
store can't send it, from the platform in the storefront's brand, with the email check failed. The same list shows
on the website's card in the shop account (AnyPress Host), with **Check again** for after a fix; a check run again
sends no email.

## API

For the storefront, with its API key and secret, naming the store by `externalId` (described in
`openapi/store-mail.yaml`):

- `GET /v1/tenants/launch-check`: `{ launchCheck }`, `null` while the store has no domain of its own. `status` is
  `waiting` or `done`; `items` lists each check with `status` (`pass`, `warn`, `fail`) and `detail`, which says
  what to fix.
- `POST /v1/tenants/launch-check`: asks for the check again, without the email. The next round (every 10 minutes)
  runs it once the domain points here and, for a new certificate, once https works or two hours have passed; until
  then `status` is `waiting`. A round already running when the request comes in doesn't count as the new check.
