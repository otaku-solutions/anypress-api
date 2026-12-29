import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/**
 * Start pin updates (.github/workflows/start-pin-updates.yml) runs after every theme, Blocks and plugin release. It
 * must pass without the pin-updates app, so a release never fails on it, and hand the app token action the
 * repositories comma-separated.
 */
type Step = { name?: string; id?: string; if?: string; uses?: string; run?: string; with?: Record<string, unknown> };

const workflow = parse(readFileSync(new URL('../.github/workflows/start-pin-updates.yml', import.meta.url), 'utf8'));
const steps: Step[] = workflow.jobs.start.steps;
const check = steps.find((s) => s.id === 'app');

function runCheck(env: Record<string, string>) {
  const output = join(mkdtempSync(join(tmpdir(), 'pins-')), 'out');
  execFileSync('bash', ['-e', '-c', check?.run ?? ''], {
    env: { PATH: process.env.PATH ?? '', GITHUB_OUTPUT: output, ...env },
  });
  return Object.fromEntries(
    readFileSync(output, 'utf8')
      .trim()
      .split('\n')
      .map((line) => line.split('=', 2)),
  );
}

describe('Start pin updates', () => {
  it('is a reusable workflow taking the repositories and the app key', () => {
    expect(workflow.on.workflow_call.inputs.repositories.required).toBe(true);
    expect(workflow.on.workflow_call.secrets.PINS_APP_PRIVATE_KEY.required).toBe(false);
  });

  it('passes and starts nothing when the app is not set up', () => {
    for (const env of [
      { CLIENT_ID: '', HAS_KEY: 'false', REPOS: 'anypress-api' },
      { CLIENT_ID: 'Iv23abc', HAS_KEY: 'false', REPOS: 'anypress-api' },
      { CLIENT_ID: '', HAS_KEY: 'true', REPOS: 'anypress-api' },
    ]) {
      expect(runCheck(env)).toEqual({ ready: 'false' });
    }
  });

  it('lists the repositories comma-separated for the token when the app is set up', () => {
    expect(runCheck({ CLIENT_ID: 'Iv23abc', HAS_KEY: 'true', REPOS: 'anypress-api anypress-plugins  anypress-dashboard' })).toEqual({
      ready: 'true',
      list: 'anypress-api,anypress-plugins,anypress-dashboard',
    });
  });

  it('fails before making a token when no repository is given', () => {
    for (const REPOS of ['', '   ']) {
      expect(() => runCheck({ CLIENT_ID: 'Iv23abc', HAS_KEY: 'true', REPOS })).toThrow();
    }
  });

  it('asks only for permission to run workflows, and only when the app is set up', () => {
    const token = steps.find((s) => s.id === 'token');
    expect(token?.uses).toBe('actions/create-github-app-token@v3');
    expect(token?.if).toBe("steps.app.outputs.ready == 'true'");
    expect(Object.keys(token?.with ?? {}).filter((k) => k.startsWith('permission-'))).toEqual(['permission-actions']);
    expect(token?.with?.['permission-actions']).toBe('write');
    expect(workflow.permissions).toEqual({});
  });

  it('starts each repository\'s update-pins.yml on main', () => {
    const start = steps.find((s) => s.name === 'Start Update pins');
    expect(start?.if).toBe("steps.app.outputs.ready == 'true'");
    expect(start?.run).toContain('gh workflow run update-pins.yml -R "$OWNER/$repo" --ref main');
  });
});
