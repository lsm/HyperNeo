import { expect, test, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const disk = vi.hoisted(() => ({ ready: Promise.resolve() }));
vi.mock('node:fs/promises', async (load) => {
  const real = await load<typeof import('node:fs/promises')>();
  const access = async (path: string) => {
    const found = existsSync(path);
    await disk.ready;
    if (!found) throw new Error('missing');
  };
  return { ...real, access, default: { ...real, access } };
});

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

test('refresh waits for a read that starts after it was asked', async () => {
  const root = await mkdtemp(join(tmpdir(), 'file-presence-'));
  const path = join(root, 'history');
  try {
    const files = createFilePresence([path]);
    let release = () => {};
    disk.ready = new Promise((done) => (release = done));
    const background = files.check();
    await writeFile(path, '');
    const fresh = Promise.all([files.refresh(), files.refresh()]);
    release();
    await background;
    expect(files.has(path)).toBe(false);
    await fresh;
    expect(files.has(path)).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
