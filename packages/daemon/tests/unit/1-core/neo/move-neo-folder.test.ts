import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { moveNeoFolder, neoFolderPath } from '../../../../src/lib/neo/folder';

const runs: string[] = [];

function freshRun() {
  const run = mkdtempSync(join(tmpdir(), 'move-neo-folder.'));
  runs.push(run);
  const dataDir = join(run, 'data');
  const workerRootDir = join(run, 'workers');
  mkdirSync(dataDir);
  return {
    run,
    dataDir,
    workerRootDir,
    oldFolder: join(dataDir, 'Neo'),
    newFolder: join(workerRootDir, 'Neo'),
  };
}

function fakeDb(workspacePath: string | null, failUpdate = false) {
  const session = { id: 'neo:root', workspacePath };
  const updated: { id: string; updates: Record<string, unknown> }[] = [];
  return {
    updated,
    calls: {
      getSession: (id: string) =>
        id === 'neo:root' ? (workspacePath === null ? null : { ...session }) : null,
      updateSession: async (id: string, updates: Record<string, unknown>) => {
        if (failUpdate) throw new Error('record write refused');
        updated.push({ id, updates });
        workspacePath = (updates as { workspacePath?: string }).workspacePath ?? workspacePath;
      },
    },
  };
}

afterEach(() => {
  while (runs.length) rmSync(runs.pop()!, { recursive: true, force: true });
});

describe('moveNeoFolder', () => {
  test('renames the old folder and awaits the record update when only the old folder exists', async () => {
    const { dataDir, workerRootDir, oldFolder, newFolder } = freshRun();
    mkdirSync(oldFolder);
    writeFileSync(join(oldFolder, 'session-file.md'), 'keep');
    const db = fakeDb(oldFolder);
    await moveNeoFolder({
      db: db.calls,
      bindingSessionId: 'neo:root',
      homeConflictCardOpen: false,
      warn: () => {},
      dataDir,
      workerRootDir,
    });
    expect(existsSync(oldFolder)).toBe(false);
    expect(existsSync(join(newFolder, 'session-file.md'))).toBe(true);
    expect(db.updated).toEqual([{ id: 'neo:root', updates: { workspacePath: newFolder } }]);
  });

  test('only updates the record when only the new folder exists', async () => {
    const { dataDir, workerRootDir, oldFolder, newFolder } = freshRun();
    mkdirSync(newFolder, { recursive: true });
    const db = fakeDb(oldFolder);
    await moveNeoFolder({
      db: db.calls,
      bindingSessionId: 'neo:root',
      homeConflictCardOpen: false,
      warn: () => {},
      dataDir,
      workerRootDir,
    });
    expect(existsSync(newFolder)).toBe(true);
    expect(db.updated).toEqual([{ id: 'neo:root', updates: { workspacePath: newFolder } }]);
  });

  test('warns and keeps the old folder when both exist', async () => {
    const { dataDir, workerRootDir, oldFolder, newFolder } = freshRun();
    mkdirSync(oldFolder);
    mkdirSync(newFolder, { recursive: true });
    const warnings: string[] = [];
    const db = fakeDb(oldFolder);
    await moveNeoFolder({
      db: db.calls,
      bindingSessionId: 'neo:root',
      homeConflictCardOpen: false,
      warn: (message) => warnings.push(message),
      dataDir,
      workerRootDir,
    });
    expect(existsSync(oldFolder)).toBe(true);
    expect(db.updated).toEqual([]);
    expect(warnings).toEqual([
      `Neo folder exists at both ${oldFolder} and ${newFolder}; keeping ${oldFolder}`,
    ]);
  });

  test('warns and keeps the old folder when the rename fails', async () => {
    const { run, dataDir, oldFolder } = freshRun();
    mkdirSync(oldFolder);
    const blocker = join(run, 'blocker');
    writeFileSync(blocker, 'file');
    const warnings: string[] = [];
    const db = fakeDb(oldFolder);
    await moveNeoFolder({
      db: db.calls,
      bindingSessionId: 'neo:root',
      homeConflictCardOpen: false,
      warn: (message) => warnings.push(message),
      dataDir,
      workerRootDir: blocker,
    });
    expect(existsSync(oldFolder)).toBe(true);
    expect(db.updated).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('could not move');
  });

  test('renames the folder back when the record update fails', async () => {
    const { dataDir, workerRootDir, oldFolder, newFolder } = freshRun();
    mkdirSync(oldFolder);
    writeFileSync(join(oldFolder, 'session-file.md'), 'keep');
    const warnings: string[] = [];
    const db = fakeDb(oldFolder, true);
    await moveNeoFolder({
      db: db.calls,
      bindingSessionId: 'neo:root',
      homeConflictCardOpen: false,
      warn: (message) => warnings.push(message),
      dataDir,
      workerRootDir,
    });
    expect(existsSync(join(oldFolder, 'session-file.md'))).toBe(true);
    expect(existsSync(newFolder)).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('record could not move');
  });

  test('defers while a Neo home-conflict card is open', async () => {
    const { dataDir, workerRootDir, oldFolder } = freshRun();
    mkdirSync(oldFolder);
    const db = fakeDb(oldFolder);
    await moveNeoFolder({
      db: db.calls,
      bindingSessionId: 'neo:root',
      homeConflictCardOpen: true,
      warn: () => {},
      dataDir,
      workerRootDir,
    });
    expect(existsSync(oldFolder)).toBe(true);
    expect(db.updated).toEqual([]);
  });

  test('acts only when the record still points at the legacy data-root folder', async () => {
    const { dataDir, workerRootDir, newFolder } = freshRun();
    mkdirSync(newFolder, { recursive: true });
    const elsewhere = join(dataDir, 'elsewhere');
    const db = fakeDb(elsewhere);
    await moveNeoFolder({
      db: db.calls,
      bindingSessionId: 'neo:root',
      homeConflictCardOpen: false,
      warn: () => {},
      dataDir,
      workerRootDir,
    });
    expect(db.updated).toEqual([]);
    await moveNeoFolder({
      db: fakeDb(newFolder).calls,
      bindingSessionId: 'neo:root',
      homeConflictCardOpen: false,
      warn: () => {},
      dataDir,
      workerRootDir,
    });
  });

  test('does nothing without a binding session', async () => {
    const { dataDir, workerRootDir, oldFolder } = freshRun();
    mkdirSync(oldFolder);
    const db = fakeDb(oldFolder);
    await moveNeoFolder({
      db: db.calls,
      bindingSessionId: undefined,
      homeConflictCardOpen: false,
      warn: () => {},
      dataDir,
      workerRootDir,
    });
    expect(existsSync(oldFolder)).toBe(true);
    expect(db.updated).toEqual([]);
  });
});

describe('neoFolderPath', () => {
  test('returns the Neo folder under the worker root', () => {
    expect(neoFolderPath().endsWith(join('HyperNeo', 'Workers', 'Neo'))).toBe(true);
  });

  test('keeps a custom data directory off the default worker root', () => {
    const previousDataDir = process.env.HYPERNEO_DATA_DIR;
    const previousWorkerRoot = process.env.HYPERNEO_WORKER_ROOT;
    const dataDir = mkdtempSync(join(tmpdir(), 'neo-folder-isolation-'));
    try {
      process.env.HYPERNEO_DATA_DIR = dataDir;
      delete process.env.HYPERNEO_WORKER_ROOT;
      expect(neoFolderPath()).toBe(join(dataDir, 'Neo'));
      process.env.HYPERNEO_WORKER_ROOT = join(dataDir, 'Workers');
      expect(neoFolderPath()).toBe(join(dataDir, 'Workers', 'Neo'));
    } finally {
      if (previousDataDir === undefined) delete process.env.HYPERNEO_DATA_DIR;
      else process.env.HYPERNEO_DATA_DIR = previousDataDir;
      if (previousWorkerRoot === undefined) delete process.env.HYPERNEO_WORKER_ROOT;
      else process.env.HYPERNEO_WORKER_ROOT = previousWorkerRoot;
    }
  });
});
