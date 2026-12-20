import { describe, expect, test } from 'bun:test';
import type { ClaudeDesktopAdapterDeps } from '../../../../src/lib/drivers/claude-desktop-adapter';
import { createHelper } from '../../../../src/lib/drivers/claude-remote-control';

describe('createHelper', () => {
  test('a test daemon never launches claude, so no Desktop record appears', async () => {
    const launched: string[][] = [];
    const deps = {
      newId: () => 'id-1',
      helperDir: '/scratch/helper',
      createsHelpers: false,
      spawn: (args: string[]) => {
        launched.push(args);
        throw new Error('spawned');
      },
    } as unknown as ClaudeDesktopAdapterDeps;
    const made = await createHelper(deps);
    expect(launched).toEqual([]);
    expect('reason' in made).toBe(true);
  });
});
