import { testDirectories } from '../../../helpers/temporary-directory';
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const createTestDirectory = testDirectories();

function runScenario(mode: 'recovery' | 'oversized') {
  const run = realpathSync(createTestDirectory(join(tmpdir(), 'neo-read-checkout-')));
  mkdirSync(join(run, 'home'));
  const helper = fileURLToPath(
    new URL('../../../../../../.claude/skills/verify/neo-read-checkout-sync.ts', import.meta.url)
  );
  const output = execFileSync('bun', [helper, mode, run], {
    env: {
      PATH: `${join(run, 'bin')}:${process.env.PATH}`,
      HOME: join(run, 'home'),
      NODE_ENV: 'test',
      HYPERNEO_DATA_DIR: join(run, 'data'),
      HYPERNEO_SPACE: 'on',
      HYPERNEO_USE_DEV_PROXY: '1',
      LOG_LEVEL: 'error',
    },
    encoding: 'utf8',
    timeout: 30_000,
  });
  return JSON.parse(output) as Record<string, unknown>;
}

describe('Neo reads a current default-branch checkout', () => {
  test('the poll RPC recovers from an interrupted fetch while human edits stay untouched', () => {
    const result = runScenario('recovery');
    expect(result.created).toBe(true);
    expect(result.failedClonePathsRemaining).toBe(0);
    expect(result.orphanClonePathsRemaining).toBe(0);
    expect(result.preservedCloneSiblings).toBe(3);
    expect(result.interruptedPackRemaining).toBe(0);
    expect(result.deadlinePackRemaining).toBe(0);
    expect(result.fetchChildStopped).toBe(true);
    expect(result.windowsTaskkillInvoked).toBe(true);
    expect(result.readHead).toBe(result.originAdvanced);
    expect(result.readHead).not.toBe(result.initial);
    expect(result.humanAfter).toEqual(result.humanBefore);
    expect(result.content).toBe('version two\n');
    expect(result.repeatedHeadGitCalls).toBe(0);
    expect(result.unsafeCheckoutRefused).toBe(true);
    expect(result.unsafeGitCalls).toBe(0);
    expect(result.verified).toBe(true);
  }, 30_000);

  test('the poll RPC keeps normal checkouts quiet and reports one note per oversized period', () => {
    const result = runScenario('oversized');
    expect(result.readHead).toBe(result.originAdvanced);
    expect(result.normalSizeAttentionNotes).toBe(0);
    expect(result.sizeWarning).toContain('Read checkout uses 100.0 GiB');
    expect(result.updatedSizeWarning).toContain('Read checkout uses 101.0 GiB');
    expect(result.sizeAttentionNotes).toBe(1);
    expect(result.recurringSizeAttentionNotes).toBe(2);
    expect(result.verified).toBe(true);
  }, 30_000);
});
