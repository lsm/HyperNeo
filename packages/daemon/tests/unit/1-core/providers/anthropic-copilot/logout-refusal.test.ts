import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnthropicToCopilotBridgeProvider } from '../../../../../src/lib/providers/anthropic-copilot/provider.ts';

const root = mkdtempSync(join(tmpdir(), 'hyperneo-copilot-logout-'));
afterAll(() => rm(root, { recursive: true, force: true }));

function provider(env: NodeJS.ProcessEnv, gh?: string, hosts?: string) {
  const instance = new AnthropicToCopilotBridgeProvider(root, env, root);
  Object.assign(instance, {
    tryGhCliToken: async () => gh,
    tryGhHostsToken: async () => hosts,
  });
  return instance;
}

describe('Copilot logout with an outside credential', () => {
  test.each([
    ['COPILOT_GITHUB_TOKEN', { COPILOT_GITHUB_TOKEN: 'a', GH_TOKEN: 'b' }, undefined, undefined],
    ['GH_TOKEN environment', { GH_TOKEN: 'b' }, 'c', undefined],
    ['gh auth logout', {}, 'c', 'd'],
    ['hosts.yml', {}, undefined, 'd'],
  ])('names %s as the manager', async (name, env, gh, hosts) => {
    await expect(provider(env, gh, hosts).logout()).rejects.toThrow(name);
  });

  test.each([
    [{ GH_TOKEN: 'ghp_classic' }, 'c', undefined],
    [{}, 'ghp_classic', 'd'],
    [{}, undefined, 'ghp_classic'],
    [{}, undefined, undefined],
  ])('logs out when no usable outside token wins: %o %s %s', async (env, gh, hosts) => {
    await expect(provider(env, gh, hosts).logout()).resolves.toBeUndefined();
  });
});
