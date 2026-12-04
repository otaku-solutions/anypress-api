// A shopper buys the product in a real browser: add to cart, fill the checkout, pay with Cash, place the order.
//   node checkout.mjs <store url> <product path> <checkout path> <email>
// Prints one JSON line: whether the shopper reached the receipt, and the failed requests on the way. Playwright comes
// from the machine (npx playwright install chromium), as for the agent's browser test.
import { existsSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');
const [base, productPath, checkoutPath, email] = process.argv.slice(2);
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
const failed = [];
page.on('response', (r) => { if (r.status() >= 500) failed.push(`${r.status()} ${new URL(r.url()).pathname}${new URL(r.url()).search}`); });
const started = Date.now();
try {
    await page.goto(base + productPath);
    const add = page.locator('[data-fluent-cart-add-to-cart-button], .fct-add-to-cart-btn, button:has-text("Add To Cart"), button:has-text("Buy Now")').first();
    await add.waitFor({ timeout: 30000 });
    await add.click();
    await page.waitForFunction(() => document.cookie.includes('fct_cart_hash'), null, { timeout: 30000 });
    await page.goto(base + checkoutPath);
    await page.waitForSelector('text=Sourdough Loaf', { timeout: 30000 });
    const fill = async (selector, value) => { const el = page.locator(selector).first(); if (await el.count()) await el.fill(value); };
    // FluentCart keeps the country select hidden behind its own picker, and redraws the state field after a change.
    const country = async () => {
        await page.selectOption('select[name="billing_country"]', 'US', { force: true });
        await page.waitForLoadState('networkidle');
        await page.waitForTimeout(1500);
        await page.evaluate(() => {
            const el = document.querySelector('select[name="billing_state"]');
            if (el) { el.value = 'OR'; el.dispatchEvent(new Event('change', { bubbles: true })); }
        });
    };
    await country();
    await fill('input[name="billing_email"], input[type="email"]', email);
    await fill('input[name="billing_full_name"], input[name="billing_first_name"]', 'Test Shopper');
    await fill('input[name="billing_last_name"]', 'Shopper');
    await fill('input[name="billing_address_1"]', '1 Main Street');
    await fill('input[name="billing_city"]', 'Portland');
    await fill('input[name="billing_postcode"]', '97201');
    await fill('input[name="billing_state"]', 'OR');
    await country();
    await page.locator('text=Cash').first().click().catch(() => {});
    const offline = page.locator('input[value="offline_payment"]').first();
    if (await offline.count()) await offline.check({ force: true }).catch(() => {});
    await page.locator('#agree_terms').check({ force: true }).catch(() => {});
    // HOLD=<file>: say we're ready (<file>.ready) and wait for <file> before placing the order, so run.sh can place it
    // while a publish is open.
    if (process.env.HOLD) {
        writeFileSync(`${process.env.HOLD}.ready`, '');
        for (let i = 0; i < 600 && !existsSync(process.env.HOLD); i++) await page.waitForTimeout(200);
    }
    await page.locator('.fct_place_order_btn, button:has-text("Place Order")').first().click();
    await page.waitForURL(/receipt|order_hash|trx_hash/, { timeout: 45000 });
    console.log(JSON.stringify({ ok: true, seconds: (Date.now() - started) / 1000, failed }));
} catch (error) {
    console.log(JSON.stringify({ ok: false, error: String(error.message).split('\n')[0], url: page.url(), failed }));
} finally {
    await browser.close();
}
