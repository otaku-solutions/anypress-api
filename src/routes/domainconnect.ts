import { Hono } from 'hono';
import type { AppEnv, Deps } from '../app.ts';
import { domainConnectLink, parseService, storeVariables, websiteSetup, type DomainConnectLink } from '../domainconnect.ts';
import { badRequest } from '../errors.ts';
import { getLaunchCheck, recheckLaunch } from '../launchcheck.ts';
import { findTenant } from '../tenants.ts';

/**
 * The Domain Connect link for one of a store's domains, or for its sending domain, given its id.
 * Shared by the storefront route below and the admin API.
 */
export async function storeDomainConnect(deps: Deps, tenantId: string, domainName: string | undefined, serviceName: string | undefined): Promise<DomainConnectLink> {
  const { pool, config } = deps;
  if (!config.domainConnect) throw badRequest('Domain Connect is off: PLATFORM_DOMAIN is not set on the API');
  if (!domainName?.trim()) throw badRequest('domainName is required');
  const service = parseService(serviceName);
  const { domain, variables, conflict } = await storeVariables(
    pool, config.sendingDomains, config.storesDomain, tenantId, domainName, service, deps.domainConnectNet, config.domainConnect.ipv6,
  );
  const link = await domainConnectLink(config.domainConnect, domain, service, variables, deps.domainConnectNet);
  return conflict && link.supported ? { ...link, supported: false, url: null, conflict } : link;
}

/**
 * For the storefront plugin's customer account page, described in openapi/store-mail.yaml:
 * GET /v1/tenants/domain-connect?externalId=&domainName=&service=website|email, the one-click link;
 * GET /v1/tenants/domain-setup?externalId=&domainName=, the records a domain needs, who runs its DNS,
 * what it points at now and whether it points here yet;
 * GET /v1/tenants/launch-check?externalId=, the launch check of its own domain (src/launchcheck.ts), and POST to run
 * it again.
 */
export function domainConnectRoutes(deps: Deps) {
  const app = new Hono<AppEnv>();
  app.get('/domain-connect', async (c) => {
    const tenant = await findTenant(deps.pool, c);
    return c.json(await storeDomainConnect(deps, tenant.id, c.req.query('domainName'), c.req.query('service')));
  });
  app.get('/domain-setup', async (c) => {
    const tenant = await findTenant(deps.pool, c);
    const domainName = c.req.query('domainName');
    if (!domainName?.trim()) throw badRequest('domainName is required');
    return c.json(await websiteSetup(deps.pool, deps.config, tenant.id, domainName, deps.domainConnectNet));
  });
  app.get('/launch-check', async (c) => {
    const tenant = await findTenant(deps.pool, c);
    return c.json({ launchCheck: await getLaunchCheck(deps.pool, tenant.id) });
  });
  app.post('/launch-check', async (c) => {
    const tenant = await findTenant(deps.pool, c);
    return c.json({ launchCheck: await recheckLaunch(deps.pool, tenant.id) });
  });
  return app;
}
