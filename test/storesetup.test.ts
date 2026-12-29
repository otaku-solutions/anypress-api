import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { renderCompose } from '../src/provisioner/coolify/compose.ts';
import { STORE_SETUP } from '../src/provisioner/coolify/provisioner.ts';

/**
 * A change to the store compose file reaches live stores only at the next STORE_SETUP, and then restarts every store.
 * So a change ships with its own STORE_SETUP bump, rolled out at the deploy that expects it, not by surprise with a
 * later unrelated bump (2026-12-28: #521 changed every store's compose without one, and setup 27 restarted all
 * stores). This test keeps the compose file of each kind of store in test/store-compose/setup-<STORE_SETUP>.yaml.
 * When it fails:
 * - the compose changed: raise STORE_SETUP (with its line in provisioner.ts), then run `npx vitest run
 *   test/storesetup.test.ts -u`, which writes the new setup's file, and delete the old one;
 * - STORE_SETUP was raised: run the same command and delete the old setup's file.
 * CI fails a pull request that edits an existing setup's file (.github/workflows/ci.yml): that is the compose changing
 * without a bump. Left out, as swapAgent puts them into a running store without a restart: the agent's script and
 * start command. Left out too: image tags, which the Update pins workflow moves and which reach stores with the next
 * setup.
 */
const DIR = new URL('./store-compose/', import.meta.url);

const KINDS = {
  'small store': { size: 'small' },
  'medium store': { size: 'medium' },
  'large store': { size: 'large' },
  'store with object cache': { size: 'small', cache: true },
  'store with History': { size: 'small', database: 'dolt' },
  'version site': {},
} as const;

const assistant = { router: 'store-0b8f6a0e-assistant', domains: ['shop.example.com', 't-0b8f6a0e.stores.example.com'] };

function normalized(compose: string): unknown {
  const parsed = parse(compose) as { services: Record<string, { image?: string; command?: unknown; environment?: Record<string, unknown> }> };
  for (const service of Object.values(parsed.services)) {
    if (service.image) service.image = service.image.replace(/:[^:/]+$/, ':<tag>');
  }
  const agent = parsed.services.agent;
  if (agent) {
    delete agent.command;
    if (agent.environment) delete agent.environment.WAAS_AGENT_GZ;
  }
  return parsed;
}

describe('store compose file', () => {
  it(`is the one recorded for STORE_SETUP ${STORE_SETUP}`, async () => {
    const text = Object.entries(KINDS)
      .map(([kind, input]) => {
        const compose = renderCompose({ wordPressVersion: '7.1', phpVersion: '8.3', ...input, ...('size' in input && { assistant }) });
        return `# ${kind}\n${stringify(normalized(compose), { lineWidth: 0 })}`;
      })
      .join('---\n');
    await expect(text).toMatchFileSnapshot(new URL(`setup-${STORE_SETUP}.yaml`, DIR).pathname);
  });

  it('keeps only the current setup', () => {
    expect(readdirSync(DIR)).toEqual([`setup-${STORE_SETUP}.yaml`]);
  });
});
