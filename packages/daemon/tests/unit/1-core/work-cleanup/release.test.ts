import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { worktreeKeptUnsaved } from '../../../../src/lib/drivers/work-placement.ts';
import { releaseWorkCleanup } from '../../../../src/lib/work-cleanup/release.ts';

const root = mkdtempSync(join(tmpdir(), 'cleanup-release-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('releaseWorkCleanup', () => {
  test('a successful archive that keeps the folder reports its reason and records no release', async () => {
    const recorded: string[] = [];
    const result = await releaseWorkCleanup(
      root,
      ['todo'],
      async () => true,
      async () => ({
        kind: 'completed',
        value: {
          ok: true,
          value: {
            archived: true,
            worktree: { directory: root, removed: false, reason: 'Unpublished branch; kept.' },
          },
        },
      }),
      async (id) => {
        recorded.push(id);
      }
    );
    expect(result).toEqual({ keep: 'Unpublished branch; kept.' });
    expect(existsSync(root)).toBe(true);
    expect(recorded).toEqual([]);
  });

  test('a recovered checkout surfaces its receipt and saves it in the release record', async () => {
    const directory = join(root, 'removed');
    const recoveryDirectory = join(root, 'recovery');
    const value = {
      ok: true,
      value: { archived: true, worktree: { directory, removed: true, recoveryDirectory } },
    };
    const recorded: unknown[] = [];
    const result = await releaseWorkCleanup(
      directory,
      ['todo'],
      async () => true,
      async () => ({ kind: 'completed', value }),
      async (id, receipt) => {
        recorded.push({ id, receipt });
      }
    );
    expect(result).toEqual({ recoveryDirectory });
    expect(recorded).toEqual([{ id: 'todo', receipt: value }]);
  });

  test('a lost fence never archives the worker', async () => {
    let archives = 0;
    expect(
      await releaseWorkCleanup(
        root,
        [],
        async () => false,
        async () => {
          archives++;
          return { kind: 'failed', code: 'execution_failed', message: 'Unexpected archive' };
        },
        async () => {}
      )
    ).toEqual({ keep: 'release_fence' });
    expect(archives).toBe(0);
  });

  test('a dirty folder is kept with its file list and counts as unsaved work', async () => {
    const recorded: string[] = [];
    const result = await releaseWorkCleanup(
      root,
      ['todo'],
      async () => true,
      async () => ({
        kind: 'completed',
        value: { ok: false, reason: 'worker_folder_dirty', detail: '1 file left: draft.txt' },
      }),
      async (id) => {
        recorded.push(id);
      }
    );
    expect(result).toEqual({ keep: 'worker_folder_dirty: 1 file left: draft.txt' });
    expect(result !== true && 'keep' in result && worktreeKeptUnsaved(result.keep)).toBe(true);
    expect(recorded).toEqual([]);
  });
});
