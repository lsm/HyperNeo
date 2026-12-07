import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  prepareWorkerSandbox,
  releaseWorkerSandbox,
} from '../../../../src/lib/drivers/worker-sandbox';

let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'worker-data-'));
  process.env.HYPERNEO_DATA_DIR = dataDir;
});
afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
  delete process.env.HYPERNEO_DATA_DIR;
});

test.skipIf(process.platform === 'win32').each(['file', 'symlink'])(
  'cleanup keeps the runtime %s and its target',
  async (kind) => {
    const fixture = mkdtempSync(join(tmpdir(), 'worker-runtime-entry-'));
    const root = join(fixture, 'clone');
    mkdirSync(join(root, '.git'), { recursive: true });
    const env = await prepareWorkerSandbox(root);
    const runtime = env.TMPDIR;
    const outside = join(fixture, 'outside');
    mkdirSync(outside, { mode: 0o755 });
    writeFileSync(join(outside, 'retained'), 'human bytes');
    rmSync(runtime, { recursive: true, force: true });
    if (kind === 'file') writeFileSync(runtime, 'unusable runtime');
    else symlinkSync(outside, runtime, 'dir');
    try {
      await releaseWorkerSandbox(root);
      expect(existsSync(runtime)).toBe(true);
      expect(readFileSync(join(outside, 'retained'), 'utf8')).toBe('human bytes');
      expect(statSync(outside).mode & 0o777).toBe(0o755);
    } finally {
      await releaseWorkerSandbox(root);
      rmSync(fixture, { recursive: true, force: true });
    }
  }
);
