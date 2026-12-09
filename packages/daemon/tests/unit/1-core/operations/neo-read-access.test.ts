import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { vi } from 'vitest';
import { neoReadAccess } from '../../../../src/lib/neo/read-access.ts';

const roots: string[] = [];
beforeEach(() => {
  vi.stubEnv('GH_TOKEN', undefined);
  vi.stubEnv('GITHUB_TOKEN', undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test.each([
  ['synthetic-daemon-gh', 'synthetic-daemon-github', 'synthetic-daemon-gh'],
  [undefined, 'synthetic-daemon-github', 'synthetic-daemon-github'],
  [undefined, undefined, ''],
])('Neo uses the daemon GitHub token precedence (%s, %s)', async (gh, github, expected) => {
  vi.stubEnv('GH_TOKEN', gh);
  vi.stubEnv('GITHUB_TOKEN', github);
  const access = await neoReadAccess('synthetic-daemon-token', '/synthetic/Neo');
  roots.push(access.env.TMPDIR);
  expect(access.env.GH_TOKEN).toBe(expected);
  expect(access.env.GITHUB_TOKEN).toBe('');
});

test('Neo uses the poller existing credential-store token before its environment fallback', async () => {
  vi.stubEnv('GH_TOKEN', 'synthetic-environment-token');
  const get = vi.fn(async () => 'synthetic-poller-token');
  const access = await neoReadAccess('synthetic-poller-token', '/synthetic/Neo', get);
  roots.push(access.env.TMPDIR);
  expect(access.env.GH_TOKEN).toBe('synthetic-poller-token');
  expect(get).toHaveBeenCalled();
});

test('an unavailable poller store falls back to the daemon environment', async () => {
  vi.stubEnv('GH_TOKEN', 'synthetic-environment-token');
  const get = vi.fn(async () => {
    throw new Error('Synthetic locked store');
  });
  const access = await neoReadAccess('synthetic-poller-locked', '/synthetic/Neo', get);
  roots.push(access.env.TMPDIR);
  expect(access.env.GH_TOKEN).toBe('synthetic-environment-token');
  expect(get).toHaveBeenCalled();
});

test('a missing token leaves gh unauthenticated in an isolated config directory', async () => {
  const access = await neoReadAccess('synthetic-missing-token', '/synthetic/Neo', async () => null);
  roots.push(access.env.TMPDIR);
  expect(access.env).toMatchObject({
    GH_TOKEN: '',
    GITHUB_TOKEN: '',
    GH_ENTERPRISE_TOKEN: '',
    GITHUB_ENTERPRISE_TOKEN: '',
    GH_CONFIG_DIR: join(access.env.TMPDIR, 'gh'),
    ZDOTDIR: access.env.TMPDIR,
    BASH_ENV: '/dev/null',
    ENV: '/dev/null',
    GH_PROMPT_DISABLED: '1',
  });
});

test('a Neo session temp folder can go on PATH without splitting it', async () => {
  const first = await neoReadAccess('neo:synthetic-first', '/synthetic/Neo');
  const second = await neoReadAccess('neo:synthetic-second', '/synthetic/Neo');
  roots.push(first.env.TMPDIR, second.env.TMPDIR);
  expect(relative(tmpdir(), first.env.TMPDIR)).not.toContain(':');
  expect(existsSync(first.env.GH_CONFIG_DIR)).toBe(true);
  expect(second.env.TMPDIR).not.toBe(first.env.TMPDIR);
});

test('the runtime token provider can be swapped and unavailable providers stay unauthenticated', async () => {
  const access = await neoReadAccess(
    'synthetic-token',
    '/synthetic/Neo',
    async () => 'synthetic-readonly'
  );
  roots.push(access.env.TMPDIR);
  expect(access.env.GH_TOKEN).toBe('synthetic-readonly');
  const unavailable = await neoReadAccess('synthetic-token', '/synthetic/Neo', async () => {
    throw new Error('Synthetic store unavailable');
  });
  expect(unavailable.env.GH_TOKEN).toBe('');
});
