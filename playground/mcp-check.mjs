// Checks that an agent can use a demo website's abilities through Playground's own MCP server (@wp-playground/mcp),
// the route docs/site-editing.md describes: open a site-type demo, save it in the browser, open the saved copy with
// ?mcp-port, then list the anypress abilities and run a read-only one. Playground refuses a Blueprint while the MCP
// server is connected, which is why the demo is saved first.
//
//   node playground/mcp-check.mjs <Playground address> <Blueprint address>
//
// Needs @modelcontextprotocol/client, playwright (with Chromium) and @wp-playground/mcp installed beside it; the Build
// Playground workflow runs it against each new build.
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const [site, blueprint] = process.argv.slice(2);
if (!site || !blueprint) {
  console.error('Usage: node mcp-check.mjs <Playground address> <Blueprint address>');
  process.exit(2);
}
const port = 9777;
const mcpServer = fileURLToPath(import.meta.resolve('@wp-playground/mcp'));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const browser = await chromium.launch();
const page = await browser.newPage();
const mcp = new Client({ name: 'anypress-mcp-check', version: '1.0.0' });
try {
  // 1. The demo, as a visitor opens it.
  await page.goto(`${site}/?blueprint-url=${encodeURIComponent(blueprint)}`);
  await page.waitForFunction(() => window.playgroundSites, null, { timeout: 120_000 });
  await page.evaluate(() => window.playgroundSites.isReady());
  const { slug } = await page.evaluate(() => window.playgroundSites.saveInBrowser('AnyPress demo'));

  // 2. The saved copy can't open until its first copy into browser storage has finished.
  const copying = () =>
    page.evaluate(async (wanted) => {
      const find = async (dir, depth) => {
        for await (const [name, handle] of dir.entries()) {
          if (handle.kind === 'file' && name === 'wp-runtime.json') {
            const text = await (await handle.getFile()).text();
            if (text.includes(wanted)) return JSON.parse(text);
          } else if (handle.kind === 'directory' && depth < 3 && name !== 'wordpress') {
            const found = await find(handle, depth + 1);
            if (found) return found;
          }
        }
        return null;
      };
      const saved = await find(await navigator.storage.getDirectory(), 0);
      return saved?.metadata?.initialOpfsSyncPending !== false;
    }, slug);
  for (let i = 0; (await copying()) && i < 60; i++) await wait(5_000);

  // 3. The saved copy with Playground's MCP server connected.
  await mcp.connect(
    new StdioClientTransport({ command: process.execPath, args: [mcpServer, `--url=${site}/`, `--port=${port}`] }),
  );
  await page.goto(`${site}/?site-slug=${slug}&mcp-port=${port}`);
  await page.waitForFunction(() => window.playgroundSites, null, { timeout: 120_000 });
  await page.evaluate(() => window.playgroundSites.isReady());
  const text = async (name, args) => {
    const result = await mcp.callTool({ name, arguments: { siteId: slug, ...args } });
    const out = result.content?.[0]?.text ?? '';
    if (result.isError) throw new Error(`${name}: ${out}`);
    return out;
  };
  for (let i = 0; !(await text('playground_list_sites', {})).includes(slug) && i < 20; i++) await wait(3_000);

  // 4. What an agent does: list the anypress abilities and run a read-only one.
  const body = (out) => JSON.parse(JSON.parse(out).text ?? out);
  const abilities = body(
    await text('playground_request', {
      url: '/wp-json/wp-abilities/v1/abilities?category=anypress&per_page=100&_fields=name',
      method: 'GET',
    }),
  );
  const names = abilities.map(({ name }) => name);
  if (!names.includes('anypress/get-site')) throw new Error(`No anypress/get-site among: ${names.join(', ')}`);
  const info = body(
    await text('playground_request', { url: '/wp-json/wp-abilities/v1/abilities/anypress/get-site/run', method: 'GET' }),
  );
  if (!info.name || !Array.isArray(info.pages)) throw new Error(`anypress/get-site answered ${JSON.stringify(info)}`);
  console.log(`${names.length} anypress abilities; anypress/get-site: "${info.name}", ${info.pages.length} pages`);
} finally {
  await mcp.close().catch(() => {});
  await browser.close();
}
