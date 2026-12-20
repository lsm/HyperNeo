import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CodexAppServer } from '../../../../src/lib/drivers/codex-app-server.ts';
import { AnthropicToCodexBridgeProvider } from '../../../../src/lib/providers/anthropic-to-codex-bridge-provider.ts';

const loginDir = mkdtempSync(join(tmpdir(), 'hyperneo-codex-usage-'));
afterAll(() => rm(loginDir, { recursive: true, force: true }));

const reset5h = '2026-11-13T20:00:00.000Z';
const reset7d = '2026-11-20T20:00:00.000Z';
const epoch5h = Date.parse(reset5h) / 1000;
const epoch7d = Date.parse(reset7d) / 1000;

const fixture = (accountId: string | null) => ({
  ordinaryUsageAllowed: true,
  rateLimits: {
    limitId: 'codex',
    limitName: 'Codex' as string | null,
    normalModelSlug: null,
    primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: epoch5h },
    secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: epoch7d },
    credits: null,
    individualLimit: null,
    spendControlReached: null,
    planType: null,
    rateLimitReachedType: null,
  },
  rateLimitsByLimitId: {
    codex: {
      limitId: 'codex',
      limitName: 'Codex',
      normalModelSlug: null,
      primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: epoch5h },
      secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: epoch7d },
      credits: null,
      individualLimit: null,
      spendControlReached: null,
      planType: null,
      rateLimitReachedType: null,
    },
    codex_other: {
      limitId: 'codex_other',
      limitName: 'Codex Spark',
      normalModelSlug: null,
      primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: epoch5h },
      secondary: null,
      credits: null,
      individualLimit: null,
      spendControlReached: null,
      planType: null,
      rateLimitReachedType: null,
    },
  },
  rateLimitResetCredits: null,
  accountId,
  rateLimitUpsell: null,
});

function serverWith(result: unknown) {
  const calls: { method: string; params: unknown }[] = [];
  const server: Pick<CodexAppServer, 'call' | 'close'> = {
    call: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      return result;
    },
    close: () => {},
  };
  return { server, calls };
}

async function provider(server: Pick<CodexAppServer, 'call' | 'close'>, accountId = 'acct-1') {
  const bridge = new AnthropicToCodexBridgeProvider(
    {},
    loginDir,
    '/synthetic/codex-home',
    undefined,
    async () => server
  );
  await bridge.setCredentials({
    type: 'oauth',
    accessToken: 'synthetic-token',
    raw: { accountId },
  });
  return bridge;
}

describe('AnthropicToCodexBridgeProvider.getUsage', () => {
  test('reads account/rateLimits once and maps windows with limitName-prefixed buckets', async () => {
    const { server, calls } = serverWith(fixture('acct-1'));
    const result = await (await provider(server)).getUsage();
    expect(calls).toEqual([{ method: 'account/rateLimits/read', params: {} }]);
    expect(result).toEqual({
      supported: true,
      provider: 'anthropic-codex',
      windows: [
        { label: '5 hours', used: 42, limit: 100, resetAt: reset5h },
        { label: '7 days', used: 10, limit: 100, resetAt: reset7d },
        { label: 'Codex Spark 5 hours', used: 1, limit: 100, resetAt: reset5h },
      ],
    });
  });

  test('reports the mirrored bucket once when the map lacks limitName, and names other durations', async () => {
    const response = fixture('acct-1');
    response.rateLimits.limitName = null;
    const mirrored = {
      ...response,
      rateLimitsByLimitId: {
        codex: { ...response.rateLimits, limitName: null },
        odd: {
          ...response.rateLimits,
          limitId: 'odd',
          limitName: null,
          primary: { usedPercent: 3, windowDurationMins: 1440, resetsAt: epoch5h },
          secondary: null,
        },
      },
    };
    const { server } = serverWith(mirrored);
    expect(await (await provider(server)).getUsage()).toEqual({
      supported: true,
      provider: 'anthropic-codex',
      windows: [
        { label: '5 hours', used: 42, limit: 100, resetAt: reset5h },
        { label: '7 days', used: 10, limit: 100, resetAt: reset7d },
        { label: '1440 minutes', used: 3, limit: 100, resetAt: reset5h },
      ],
    });
  });

  test('reads the stored account from auth.json without setCredentials', async () => {
    const authDir = `${import.meta.dir}/.tmp-codex-usage-auth`;
    await mkdir(authDir, { recursive: true });
    await writeFile(
      `${authDir}/auth.json`,
      JSON.stringify({
        openai: { type: 'oauth', access: 'synthetic-token', accountId: 'acct-1' },
      })
    );
    try {
      const { server } = serverWith(fixture('acct-1'));
      const bridge = new AnthropicToCodexBridgeProvider(
        {},
        authDir,
        `${authDir}/codex-home`,
        undefined,
        async () => server
      );
      const result = await bridge.getUsage();
      expect(result.supported).toBe(true);
      if (result.supported) expect(result.windows[0].label).toBe('5 hours');
    } finally {
      await rm(authDir, { recursive: true, force: true });
    }
  });

  test('returns not_supported when the app-server account differs from the bridge account', async () => {
    const { server } = serverWith(fixture('cli-other-account'));
    expect(await (await provider(server, 'acct-1')).getUsage()).toEqual({
      supported: false,
      provider: 'anthropic-codex',
      reason: 'not_supported',
      detail: expect.stringContaining('different account'),
    });
  });

  test('returns not_supported when the bridge has no ChatGPT account id', async () => {
    const { server } = serverWith(fixture('acct-1'));
    const bridge = new AnthropicToCodexBridgeProvider(
      {},
      loginDir,
      '/synthetic/codex-home',
      undefined,
      async () => server
    );
    await bridge.setCredentials({ type: 'api_key', apiKey: 'synthetic-key' });
    expect(await bridge.getUsage()).toEqual({
      supported: false,
      provider: 'anthropic-codex',
      reason: 'not_supported',
    });
  });

  test('a failed request throws without credentials or response details', async () => {
    const secret = 'synthetic-token';
    const server: Pick<CodexAppServer, 'call' | 'close'> = {
      call: async () => {
        throw new Error(`app-server rejected the read for ${secret}`);
      },
      close: () => {},
    };
    await expect((await provider(server)).getUsage()).rejects.toThrow(/usage request failed/);
    await expect((await provider(server)).getUsage()).rejects.not.toThrow(new RegExp(secret));
  });
});
