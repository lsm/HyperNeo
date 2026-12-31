import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { vi } from 'vitest';
import { testDirectories } from '../../../helpers/temporary-directory.ts';

const directories = testDirectories();
const probes = vi.hoisted((): string[] => []);
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const existsSync = actual.existsSync;
  return {
    ...actual,
    existsSync: (path: string) => {
      probes.push(path);
      return existsSync(path);
    },
  };
});
const { createDriverHealthProbe } = await import(
  '../../../../src/lib/drivers/driver-health-probes.ts'
);
const { claudeLoginUsageSource } = await import(
  '../../../../src/lib/drivers/claude-login-usage.ts'
);
const { detectOxapExecutable } = await import('../../../../src/lib/oxap/oxap-settings.ts');

function binary(folder: string, name: string, output: string) {
  mkdirSync(folder, { recursive: true });
  const path = join(folder, name);
  writeFileSync(path, `#!/bin/sh\necho '${output}'\n`, { mode: 0o700 });
  return path;
}

describe('PATH lookups after startup', () => {
  let home: string;
  let first: string;
  let second: string;
  beforeEach(() => {
    home = directories(join(tmpdir(), 'find-executable-'));
    first = join(home, 'first');
    second = join(home, 'second');
    mkdirSync(first);
    vi.stubEnv('PATH', ['', first, second].join(delimiter));
    probes.length = 0;
  });
  afterEach(() => vi.unstubAllEnvs());

  test('driver health finds the client without a synchronous file check', async () => {
    binary(second, 'claude', '2.1.0');
    const probe = createDriverHealthProbe({ home, adapters: () => [] });
    expect((await probe('claude-code')).clientVersions).toEqual({ cli: '2.1.0' });
    expect(probes.filter((path) => path.startsWith(home))).toEqual([]);
  });

  test('driver health still reports a client missing from PATH', async () => {
    const probe = createDriverHealthProbe({ home, adapters: () => [] });
    expect((await probe('claude-code')).reason).toBe(
      'Client: claude-code client is not installed on PATH.'
    );
  });

  test('the Claude login check finds the client without a synchronous file check', async () => {
    binary(second, 'claude', '{"loggedIn":false}');
    const source = claudeLoginUsageSource(home);
    expect(await source.login(process.env)).toEqual({ loggedIn: false });
    expect(probes.filter((path) => path.startsWith(home))).toEqual([]);
  });

  test('OXAP takes the first match on PATH without a synchronous file check', async () => {
    const path = binary(first, 'copilot', 'first');
    binary(second, 'copilot', 'second');
    expect(await detectOxapExecutable('oxap-copilot')).toBe(path);
    expect(probes.filter((entry) => entry.startsWith(home))).toEqual([]);
  });
});
