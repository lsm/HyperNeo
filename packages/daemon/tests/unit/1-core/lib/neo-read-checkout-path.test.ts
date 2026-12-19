import { existsSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import {
  getNeoReadCheckoutPath,
  isNeoReadCheckoutPath,
} from '../../../../src/lib/neo/packs/coding/read-checkout-path.ts';

const priorWorkerRoot = process.env.HYPERNEO_WORKER_ROOT;

afterEach(() => {
  if (priorWorkerRoot === undefined) delete process.env.HYPERNEO_WORKER_ROOT;
  else process.env.HYPERNEO_WORKER_ROOT = priorWorkerRoot;
});

describe('Neo read checkout paths', () => {
  test('the daemon composes the coding-owned read checkout through the poller callback', () => {
    const app = readFileSync(new URL('../../../../src/app.ts', import.meta.url), 'utf8');
    expect(app.includes("from './lib/neo/packs/coding/read-checkout-sync.ts'")).toBe(true);
    expect(app).toContain('syncReadCheckout: createNeoReadCheckoutSync(');
    for (const name of ['read-checkout-sync.ts', 'read-checkout-path.ts'])
      expect(existsSync(new URL(`../../../../src/lib/neo/${name}`, import.meta.url))).toBe(false);
  });

  test('names one exact per-repository leaf inside the shared worktrees folder', () => {
    expect(getNeoReadCheckoutPath('LSM', 'HyperNeo', '/synthetic/data')).toBe(
      '/synthetic/data/worktrees/lsm/hyperneo/neo-read'
    );
    expect(getNeoReadCheckoutPath('other', 'HyperNeo', '/synthetic/data')).toBe(
      '/synthetic/data/worktrees/other/hyperneo/neo-read'
    );
  });

  test('uses the configured worker root by default', () => {
    process.env.HYPERNEO_WORKER_ROOT = '/synthetic/custom-workers';
    expect(getNeoReadCheckoutPath('lsm', 'research')).toBe(
      join(process.env.HYPERNEO_WORKER_ROOT, 'worktrees', 'lsm', 'research', 'neo-read')
    );
  });

  test('recognises the read mirror and any folder inside it, and nothing else', () => {
    const data = '/synthetic/data';
    for (const folder of [
      '/synthetic/data/worktrees/lsm/hyperneo/neo-read',
      '/synthetic/data/worktrees/lsm/hyperneo/neo-read/packages',
    ])
      expect(isNeoReadCheckoutPath(folder, data)).toBe(true);
    for (const folder of [
      '/synthetic/data/worktrees/lsm/hyperneo',
      '/synthetic/data/worktrees/lsm/hyperneo/fix-branch',
      '/synthetic/elsewhere/lsm/hyperneo/neo-read',
      '/synthetic/data/worktrees/../other/lsm/neo-read',
      '/projects/hyperneo',
    ])
      expect(isNeoReadCheckoutPath(folder, data)).toBe(false);
  });

  test('recognises a legacy data-root read checkout beside the worker-root mirror', () => {
    expect(
      isNeoReadCheckoutPath(
        '/synthetic/legacy/worktrees/lsm/hyperneo/neo-read',
        '/synthetic/workers',
        '/synthetic/legacy'
      )
    ).toBe(true);
    expect(
      isNeoReadCheckoutPath(
        '/synthetic/elsewhere/worktrees/lsm/hyperneo/neo-read',
        '/synthetic/workers',
        '/synthetic/legacy'
      )
    ).toBe(false);
  });

  test('cannot turn a repository identifier into an ancestor or sibling grant', () => {
    for (const value of ['', '.', '..', '../worker', 'owner/repo', '/absolute', 'a\\b']) {
      expect(() => getNeoReadCheckoutPath(value, 'repo', '/synthetic/data')).toThrow();
      expect(() => getNeoReadCheckoutPath('owner', value, '/synthetic/data')).toThrow();
    }
  });
});
