import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import fs, { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testDirectories } from '../../../helpers/temporary-directory';
import { createCodexStateSource } from '../../../../src/lib/drivers/codex-state-source';

const directory = testDirectories();
const restores: (() => void)[] = [];
afterEach(() => {
  for (const restore of restores.splice(0)) restore();
  syncBuiltinESMExports();
});

function fixture(...versions: number[]) {
  const home = directory(join(tmpdir(), 'codex-source-'));
  const state = (version: number) => join(home, '.codex', `state_${version}.sqlite`);
  mkdirSync(join(home, '.codex'));
  for (const version of versions) writeFileSync(state(version), '');
  const changes: (string | null)[] = [];
  return { home, state, changes, changed: (path: string | null) => void changes.push(path) };
}

async function until(done: () => boolean) {
  const deadline = Date.now() + 2_000;
  while (!done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
}

describe('createCodexStateSource', () => {
  test('checking again never lists the Codex folder on the calling thread', async () => {
    const { home, state, changes, changed } = fixture(5);
    const source = createCodexStateSource(home, changed);
    const list = spyOn(fs, 'readdirSync');
    const exists = spyOn(fs, 'existsSync');
    restores.push(
      () => list.mockRestore(),
      () => exists.mockRestore()
    );
    syncBuiltinESMExports();
    writeFileSync(state(6), '');
    source.check();
    expect(source.path()).toBe(state(5));
    await until(() => changes.length > 0);
    expect(source.path()).toBe(state(6));
    expect(changes).toEqual([state(6)]);
    expect(list).not.toHaveBeenCalled();
    expect(exists).not.toHaveBeenCalled();
  });

  test('an unchanged database reports no change', async () => {
    const { home, state, changes, changed } = fixture(5, 6);
    const source = createCodexStateSource(home, changed);
    await source.refresh();
    expect(source.path()).toBe(state(6));
    expect(changes).toEqual([]);
  });

  test('a removed and a newly installed database are both noticed', async () => {
    const { home, state, changes, changed } = fixture(5);
    const source = createCodexStateSource(home, changed);
    rmSync(state(5));
    await source.refresh();
    expect(source.path()).toBeNull();
    writeFileSync(state(7), '');
    await source.refresh();
    expect(changes).toEqual([null, state(7)]);
  });

  test('an exact refresh sees a file added while an earlier check is running', async () => {
    const { home, state, changed } = fixture(5);
    const source = createCodexStateSource(home, changed);
    source.check();
    writeFileSync(state(8), '');
    await source.refresh();
    expect(source.path()).toBe(state(8));
  });

  test('an exact refresh fails when the folder cannot be listed, and keeps the known path', async () => {
    const { home, state, changes, changed } = fixture(5);
    const source = createCodexStateSource(home, changed);
    rmSync(join(home, '.codex'), { recursive: true });
    writeFileSync(join(home, '.codex'), 'Not a directory');
    await expect(source.refresh()).rejects.toThrow();
    expect(source.path()).toBe(state(5));
    expect(changes).toEqual([]);
  });

  test('a closed source reports nothing', async () => {
    const { home, state, changes, changed } = fixture(5);
    const source = createCodexStateSource(home, changed);
    writeFileSync(state(6), '');
    source.check();
    source.close();
    await source.refresh();
    expect(changes).toEqual([]);
  });
});
