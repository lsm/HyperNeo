import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it } from 'bun:test';
import {
  buildFlagSettings,
  createFlagSettingsFileWriter,
} from '../../../../src/lib/agent/flag-settings-file.ts';

const SECRET = 'sk-ant-oat01-flag-settings-secret';

describe('SDK flag settings file', () => {
  const roots: string[] = [];
  const newRoot = () => {
    const root = mkdtempSync(join(tmpdir(), 'flag-settings-test-'));
    roots.push(root);
    return root;
  };
  const writer = () => createFlagSettingsFileWriter(newRoot());

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('keeps credential env out of the options the SDK turns into argv', async () => {
    const options: Options = {
      settings: { cleanupPeriodDays: 3650, env: { CLAUDE_CODE_OAUTH_TOKEN: SECRET } },
      sandbox: { enabled: true },
    };
    await writer()(options, 'session/1');

    expect(JSON.stringify(options)).not.toContain(SECRET);
    expect(options.sandbox).toBeUndefined();
    const path = options.settings as string;
    expect(path).toMatch(/session_1-[\w-]+\.json$/);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      cleanupPeriodDays: 3650,
      env: { CLAUDE_CODE_OAUTH_TOKEN: SECRET },
      sandbox: { enabled: true, failIfUnavailable: true },
    });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
  });

  it('keeps an explicit failIfUnavailable and shares one directory across concurrent writes', async () => {
    const write = writer();
    const first: Options = {
      settings: { env: { ANTHROPIC_API_KEY: SECRET } },
      sandbox: { enabled: true, failIfUnavailable: false },
    };
    const second: Options = { settings: { env: { ANTHROPIC_API_KEY: SECRET } } };
    await Promise.all([write(first, 'a'), write(second, 'b')]);

    expect(JSON.parse(readFileSync(first.settings as string, 'utf8')).sandbox).toEqual({
      enabled: true,
      failIfUnavailable: false,
    });
    expect(JSON.parse(readFileSync(second.settings as string, 'utf8'))).toEqual({
      env: { ANTHROPIC_API_KEY: SECRET },
    });
    expect(dirname(first.settings as string)).toBe(dirname(second.settings as string));
  });

  it('leaves settings without env inline', async () => {
    const options: Options = { settings: { cleanupPeriodDays: 3650 }, sandbox: { enabled: true } };
    await writer()(options, 'a');
    expect(options).toEqual({
      settings: { cleanupPeriodDays: 3650 },
      sandbox: { enabled: true },
    });
  });

  it('removes the file when its attempt ends', async () => {
    const options: Options = { settings: { env: { ANTHROPIC_AUTH_TOKEN: SECRET } } };
    const remove = await writer()(options, 'a');
    const path = options.settings as string;
    expect(existsSync(path)).toBe(true);
    await remove?.();
    expect(existsSync(path)).toBe(false);
  });

  it('removes directories left by daemons that are no longer running', async () => {
    const root = newRoot();
    const abandoned = join(root, 'hyperneo-settings-999999999-abc');
    const live = join(root, `hyperneo-settings-${process.ppid}-abc`);
    const unrelated = join(root, 'other-dir');
    for (const dir of [abandoned, live, unrelated]) mkdirSync(dir);
    await createFlagSettingsFileWriter(root)(
      { settings: { env: { ANTHROPIC_API_KEY: SECRET } } },
      'a'
    );
    expect(existsSync(abandoned)).toBe(false);
    expect(existsSync(live)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
  });

  it('keeps its directories in an own folder and never scans the shared temp root', async () => {
    const shared = newRoot();
    const foreign = join(shared, 'hyperneo-settings-999999999-abc');
    mkdirSync(foreign);
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = shared;
    try {
      const options: Options = { settings: { env: { ANTHROPIC_API_KEY: SECRET } } };
      await createFlagSettingsFileWriter()(options, 'a');
      expect(dirname(dirname(options.settings as string))).toBe(join(shared, 'hyperneo-settings'));
      expect(statSync(join(shared, 'hyperneo-settings')).mode & 0o777).toBe(0o700);
      expect(existsSync(foreign)).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    }
  });
});

describe('buildFlagSettings', () => {
  const env = { A: '1' };
  it.each([
    ['no settings', {}, null],
    ['a settings path', { settings: '/tmp/settings.json' }, null],
    ['settings without env', { settings: { model: 'x' } }, null],
    ['settings with env', { settings: { env } }, { env }],
    [
      'an enabled sandbox that must fail closed',
      { settings: { env }, sandbox: { enabled: true } },
      { env, sandbox: { enabled: true, failIfUnavailable: true } },
    ],
    [
      'an explicit failIfUnavailable',
      { settings: { env }, sandbox: { enabled: true, failIfUnavailable: false } },
      { env, sandbox: { enabled: true, failIfUnavailable: false } },
    ],
    [
      'a disabled sandbox',
      { settings: { env }, sandbox: { enabled: false } },
      { env, sandbox: { enabled: false } },
    ],
  ] as const)('%s', (_label, options, expected) => {
    expect(buildFlagSettings(options as Parameters<typeof buildFlagSettings>[0])).toEqual(expected);
  });
});
