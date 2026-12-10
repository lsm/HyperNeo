import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createClaudeLoginUsage,
  readDesktopOrganization,
} from '../../../../src/lib/drivers/claude-login-usage.ts';
import { discoverCredentials } from '../../../../src/lib/credential-discovery.ts';
import { createWorkVerbOperations } from '../../../../src/lib/drivers/work-operations.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';

const ORG = 'org-synthetic';
const login = { loggedIn: true, authMethod: 'claude.ai', orgId: ORG, email: 'person@example.test' };
const five = { utilization: 72, resets_at: '2026-12-10T05:00:00.000Z' };
const week = { utilization: 17, resets_at: '2026-12-16T13:00:00.000Z' };
const limits = (rate_limits: unknown) => ({ rate_limits_available: true, rate_limits });
const known = {
  fiveHour: { usedPercent: 72, resetAt: five.resets_at },
  weekly: { usedPercent: 17, resetAt: week.resets_at },
};

function fixture(overrides: Record<string, unknown> = {}) {
  const state = { now: 1_000, asked: 0 };
  const deps = {
    login: async () => login,
    usage: async () => {
      state.asked++;
      return limits({ five_hour: five, seven_day: week });
    },
    desktopOrganization: async () => ORG,
    now: () => state.now,
    ...overrides,
  } as unknown as Parameters<typeof createClaudeLoginUsage>[0];
  return { state, deps };
}

describe('createClaudeLoginUsage', () => {
  test('gives both Claude drivers the CLI windows when their organizations match', async () => {
    const usage = await createClaudeLoginUsage(fixture().deps)();
    expect(usage).toEqual({
      'claude-code': { ...known, checkedAt: 1_000 },
      'claude-desktop': { ...known, checkedAt: 1_000 },
    });
    expect(JSON.stringify(usage)).not.toContain('example.test');
    expect(JSON.stringify(usage)).not.toContain(ORG);
  });

  test.each([
    ['another organization', async () => 'org-other'],
    ['no Desktop session', async () => null],
    [
      'an unreadable folder',
      async () => {
        throw new Error('EACCES');
      },
    ],
  ])('leaves claude-desktop unknown with %s', async (_name, desktopOrganization) => {
    const usage = await createClaudeLoginUsage(fixture({ desktopOrganization }).deps)();
    expect(usage['claude-code']).toMatchObject(known);
    expect(usage['claude-desktop']).toMatchObject({ fiveHour: 'unknown', weekly: 'unknown' });
    expect(usage['claude-desktop'].reason).toContain('could not be matched');
  });

  test('leaves claude-desktop unknown when the CLI names no organization', async () => {
    const usage = await createClaudeLoginUsage(
      fixture({
        login: async () => ({ ...login, orgId: undefined }),
        desktopOrganization: async () => null,
      }).deps
    )();
    expect(usage['claude-code']).toMatchObject(known);
    expect(usage['claude-desktop']).toMatchObject({ fiveHour: 'unknown', weekly: 'unknown' });
  });

  test.each([undefined, null, { utilization: null, resets_at: null }])(
    'shows a missing 5-hour window (%p) as unknown beside the weekly figure',
    async (five_hour) => {
      const usage = await createClaudeLoginUsage(
        fixture({ usage: async () => limits({ five_hour, seven_day: week }) }).deps
      )();
      expect(usage['claude-code']).toEqual({
        fiveHour: 'unknown',
        weekly: known.weekly,
        reason: 'Claude returned no 5-hour window for this login.',
        checkedAt: 1_000,
      });
    }
  );

  test.each([{ loggedIn: false, authMethod: 'none' }, { ...login, authMethod: 'api_key' }, null])(
    'asks for no usage without a Claude login (%p)',
    async (value) => {
      const { deps, state } = fixture({ login: async () => value });
      const usage = await createClaudeLoginUsage(deps)();
      for (const driver of ['claude-code', 'claude-desktop'])
        expect(usage[driver]).toMatchObject({ fiveHour: 'unknown', weekly: 'unknown' });
      expect(state.asked).toBe(0);
    }
  );

  test('reports a failed usage request as unknown', async () => {
    const { deps } = fixture({
      usage: async () => {
        throw new Error('timeout');
      },
    });
    expect((await createClaudeLoginUsage(deps)())['claude-code']).toMatchObject({
      fiveHour: 'unknown',
      weekly: 'unknown',
    });
  });

  test('asks the CLI once within five minutes, and again afterwards', async () => {
    const { deps, state } = fixture();
    const read = createClaudeLoginUsage(deps);
    await Promise.all([read(), read()]);
    state.now += 299_999;
    expect((await read())['claude-code'].checkedAt).toBe(1_000);
    expect(state.asked).toBe(1);
    state.now += 1;
    expect((await read())['claude-code'].checkedAt).toBe(301_000);
    expect(state.asked).toBe(2);
  });
});

describe('createClaudeLoginUsage beside credential discovery', () => {
  const KEYS = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] as const;
  const original = KEYS.map((key) => [key, process.env[key]] as const);
  let claudeDir: string;
  beforeEach(() => {
    claudeDir = mkdtempSync(join(tmpdir(), 'claude-login-'));
    for (const key of KEYS) delete process.env[key];
  });
  afterEach(() => {
    rmSync(claudeDir, { recursive: true, force: true });
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const stored = JSON.stringify({ claudeAiOauth: { accessToken: 'synthetic-stored' } });
  const cli = (env: NodeJS.ProcessEnv) =>
    env.CLAUDE_CODE_OAUTH_TOKEN ? { loggedIn: true, authMethod: 'oauth_token' } : login;
  const readings = async () => {
    const tokens: unknown[] = [];
    const { deps } = fixture({
      login: async (env: NodeJS.ProcessEnv) => cli(env),
      usage: async (env: NodeJS.ProcessEnv) => {
        tokens.push(env.CLAUDE_CODE_OAUTH_TOKEN);
        return limits({ five_hour: five, seven_day: week });
      },
    });
    return { usage: await createClaudeLoginUsage(deps)(), tokens };
  };

  test.each([
    [
      'the credentials file',
      () => {
        writeFileSync(join(claudeDir, '.credentials.json'), stored);
        discoverCredentials(claudeDir, { platformName: 'linux' });
      },
    ],
    [
      'the keychain',
      () =>
        discoverCredentials(claudeDir, { platformName: 'darwin', keychainReader: () => stored }),
    ],
  ])('reads the CLI login after the daemon copied its token from %s', async (_name, discover) => {
    discover();
    expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('synthetic-stored');
    const { usage, tokens } = await readings();
    expect(usage['claude-code']).toMatchObject(known);
    expect(usage['claude-desktop']).toMatchObject(known);
    expect(tokens).toEqual([undefined]);
    expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('synthetic-stored');
  });

  test('leaves a login that is only a token unknown', async () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'synthetic-given';
    writeFileSync(join(claudeDir, '.credentials.json'), stored);
    discoverCredentials(claudeDir, { platformName: 'linux' });
    const { usage, tokens } = await readings();
    for (const driver of ['claude-code', 'claude-desktop'])
      expect(usage[driver]).toMatchObject({ fiveHour: 'unknown', weekly: 'unknown' });
    expect(tokens).toEqual([]);
  });
});

describe('readDesktopOrganization', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'claude-desktop-orgs-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const session = (path: string, at: number) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), '{}');
    utimesSync(join(root, path), at, at);
  };

  test('names the organization of the newest session', async () => {
    session('account/org-old/local_1.json', 100);
    session('account/org-new/local_2.json', 200);
    session('account/org-old/notes.json', 300);
    expect(await readDesktopOrganization(root)).toBe('org-new');
  });

  test('names none without sessions', async () => {
    expect(await readDesktopOrganization(root)).toBeNull();
    expect(await readDesktopOrganization(join(root, 'missing'))).toBeNull();
  });
});

describe('work.adapters usage', () => {
  const entry = { ...known, checkedAt: 1 };
  const forwarded: unknown[] = [];
  let reads = 0;
  const registry = createOperationRegistry(
    createWorkVerbOperations({
      adapters: () => [{ id: 'claude-code', capabilities: [] }],
      daemonName: 'local',
      usage: async () => {
        reads++;
        return { 'claude-code': entry, 'claude-desktop': entry };
      },
      remote: {
        list: () => [{ daemonId: 'other' }],
        invoke: async (...call: unknown[]) => {
          forwarded.push(call);
          return { ok: true, value: [{ id: 'claude-desktop', capabilities: [], usage: entry }] };
        },
      },
    } as unknown as Parameters<typeof createWorkVerbOperations>[0])
  );
  const list = (input: object) =>
    invokeOperation(registry, 'work.adapters', input, { source: 'rpc', principal: 'local' });

  test('is read only when asked for, on registered drivers', async () => {
    expect(await list({})).toMatchObject({
      value: { value: [{ id: 'claude-code', capabilities: [] }] },
    });
    expect(reads).toBe(0);
    expect(await list({ usage: true })).toMatchObject({
      value: { ok: true, value: [{ id: 'claude-code', capabilities: [], usage: entry }] },
    });
    expect(reads).toBe(1);
  });

  test('comes from the attached daemon named by daemon', async () => {
    expect(await list({ daemon: 'other', usage: true })).toMatchObject({
      value: { ok: true, value: [{ id: 'claude-desktop', usage: entry }] },
    });
    expect(forwarded).toEqual([['other', 'work.adapters', { usage: true }, { timeoutMs: 45_000 }]]);
  });
});
