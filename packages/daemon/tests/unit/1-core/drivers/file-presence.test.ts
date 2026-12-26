import { expect, test } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFilePresence } from '../../../../src/lib/drivers/file-presence.ts';

test('createFilePresence knows files at the start and learns later changes on check', async () => {
  const root = await mkdtemp(join(tmpdir(), 'file-presence-'));
  const [first, second] = [join(root, 'first'), join(root, 'second')];
  try {
    await writeFile(first, '');
    const files = createFilePresence([first, second]);
    expect([files.has(first), files.has(second)]).toEqual([true, false]);
    await rm(first);
    await writeFile(second, '');
    expect([files.has(first), files.has(second)]).toEqual([true, false]);
    await files.check();
    expect([files.has(first), files.has(second)]).toEqual([false, true]);
    await rm(second);
    await files.check();
    expect(files.has(second)).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
