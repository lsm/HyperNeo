import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import {
  ClaudeSettingsPolicyError,
  installClaudeNativeWrites,
  readClaudeWorkerSandbox,
} from '../../../../src/lib/drivers/claude-native-writes.ts';

vi.mock('../../../../src/lib/drivers/worker-sandbox.ts', async (original) => {
  const actual = await original<typeof import('../../../../src/lib/drivers/worker-sandbox.ts')>();
  return { ...actual, prepareWorkerSandbox: vi.fn(async () => ({})) };
});

let fixture: string;
let root: string;
let settings: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
const install = () => installClaudeNativeWrites(root, [join(fixture, 'source')]);
const refusal = () =>
  install().then(
    () => null,
    (error: unknown) => {
      expect(error).toBeInstanceOf(ClaudeSettingsPolicyError);
      return (error as Error).message;
    }
  );

beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), 'worker-tracking-'));
  root = join(fixture, 'worker');
  settings = join(root, '.claude/settings.local.json');
  mkdirSync(join(root, '.claude'), { recursive: true });
  git('init', '--quiet');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(fixture, { recursive: true, force: true });
});

test('a settings file Git does not track may be written', async () => {
  await install();
  expect(existsSync(settings)).toBe(true);
  expect((await readClaudeWorkerSandbox(root))?.sandbox.enabled).toBe(true);
});

test('a folder that is not a repository may be written', async () => {
  rmSync(join(root, '.git'), { recursive: true });
  mkdirSync(join(root, '.git/info'), { recursive: true });
  await install();
  expect(existsSync(settings)).toBe(true);
});

test('a settings file Git tracks is refused', async () => {
  writeFileSync(settings, '{}');
  git('add', '-f', '.claude/settings.local.json');
  expect(await refusal()).toMatch(/is tracked by Git/);
});

test('a checkout Git cannot read is refused', async () => {
  writeFileSync(join(root, '.git/index'), 'broken index');
  expect(await refusal()).toMatch(/could not verify/);
});

test('a missing git command is refused', async () => {
  vi.stubEnv('PATH', join(fixture, 'empty'));
  expect(await refusal()).toMatch(/could not verify/);
});

test('Git settings inherited from the daemon do not change the answer', async () => {
  writeFileSync(settings, '{}');
  git('add', '-f', '.claude/settings.local.json');
  vi.stubEnv('GIT_INDEX_FILE', join(fixture, 'other-index'));
  vi.stubEnv('LC_ALL', 'de_DE.UTF-8');
  expect(await refusal()).toMatch(/is tracked by Git/);
});
