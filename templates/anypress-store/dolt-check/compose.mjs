// Prints a store's own compose file (src/provisioner/coolify/compose.ts) for the Dolt check, with Coolify's variables
// filled in:  node --experimental-strip-types compose.mjs <mariadb|dolt> <site type> <port>
// For dolt the database service runs Dolt's SQL server in place of MariaDB, and a second PHP and web server serve the
// database's "preview" branch on <port + 1>: the same code and uploads as the store, its own copy of the data.
const API = process.env.API;
const { parse, stringify } = await import(`${API}/node_modules/yaml/dist/index.js`);
const { renderCompose, encodeConstants } = await import(`${API}/src/provisioner/coolify/compose.ts`);
const [engine, type, port] = process.argv.slice(2);
const dolt = process.env.DOLT_VERSION;
const doc = parse(renderCompose({ wordPressVersion: '7.1', phpVersion: '8.3', size: 'small', cache: ['community', 'everything'].includes(type) }));
const constants = (extra = {}) => encodeConstants(Object.fromEntries(Object.entries({ ANYPRESS_TENANT_ROLES: type, ...extra }).map(([k, v]) => [k, { value: v }])));
const values = {
  SERVICE_PASSWORD_DB: 'check', SERVICE_PASSWORD_ROOT: 'check-root', WAAS_CONSTANTS_B64: constants(),
  // A key of 32 characters or more, so AnyPress Client's signed site routes answer (SignedRequest::key()).
  WAAS_SITE_KEY: 'dolt-check-site-key-0123456789abcdef',
};
for (const service of Object.values(doc.services)) {
  for (const [name, value] of Object.entries(service.environment ?? {})) {
    if (typeof value === 'string') service.environment[name] = value.replace(/\$\{(\w+)(:-)?\}/g, (_, v) => values[v] ?? '');
  }
}
doc.services.wordpress.ports = [`${port}:80`];
if (engine === 'dolt') {
  const db = doc.services.db;
  db.image = `dolthub/dolt-sql-server:${dolt}`;
  delete db.command;
  db.environment = { DOLT_ROOT_PASSWORD: 'check-root', DOLT_ROOT_HOST: '%', DOLT_DATABASE: 'wordpress', DOLT_USER: 'wordpress', DOLT_PASSWORD: 'check' };
  db.volumes = ['db:/var/lib/dolt', `${process.env.HERE}/dolt-config.yaml:/etc/dolt/servercfg.d/config.yaml:ro`];
  db.healthcheck = { ...db.healthcheck, test: ['CMD-SHELL', 'dolt --host 127.0.0.1 --port 3306 --no-tls -u root -p check-root sql -q "select 1" >/dev/null 2>&1'] };
  const php = structuredClone(doc.services.php);
  php.environment.WORDPRESS_DB_NAME = 'wordpress/preview';
  php.environment.WAAS_CONSTANTS_B64 = constants({ WP_HOME: `http://localhost:${Number(port) + 1}`, WP_SITEURL: `http://localhost:${Number(port) + 1}` });
  const web = structuredClone(doc.services.wordpress);
  web.ports = [`${Number(port) + 1}:80`];
  web.links = ['php_preview:php'];
  web.depends_on = { php_preview: { condition: 'service_healthy' } };
  doc.services.php_preview = php;
  doc.services.web_preview = web;
}
process.stdout.write(stringify(doc));
