import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stat } from 'node:fs/promises';
import { vi } from 'vitest';
import { readCodexThreads } from '../../../../src/storage/codex-desktop-read';
import { Database } from '../../../../src/storage/sqlite-compat';
import {
  loadCodexSnapshot,
  readCodexThread,
  withCodexState,
  withCodexAppServer,
} from '../../../../src/lib/drivers/codex-desktop-adapter';

vi.mock('node:fs/promises', { spy: true });

describe('readCodexThreads', () => {
  let dir: string;

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('shares roots only within a single batch of thread reads', () => {
    dir = mkdtempSync(join(tmpdir(), 'codex-batch-'));
    const statePath = join(dir, 'state_5.sqlite');
    const db = new Database(statePath);
    db.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, updated_at_ms INTEGER);
      CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT);
      CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT, first_user_message TEXT,
        cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT);
      INSERT INTO threads VALUES ('t1', 'First', '', '', 'folder', 'desktop', 0, 1, '');
      INSERT INTO threads VALUES ('t2', 'Second', '', '', 'folder', 'desktop', 0, 2, '')`);
    db.exec("INSERT INTO projects VALUES ('p', 'First', 1)");
    db.exec("INSERT INTO project_roots VALUES ('p', 0, 'folder')");
    const [missing, first, second] = readCodexThreads(statePath, ['missing', 't1', 't2']);
    expect(missing).toBeNull();
    expect(first?.roots[0].name).toBe('First');
    expect(second?.roots).toBe(first?.roots);
    db.exec("UPDATE projects SET name = 'Second'");
    expect(readCodexThreads(statePath, ['t1'])[0]?.roots[0].name).toBe('Second');
    db.close();
  });
});

describe('withCodexState', () => {
  let dir: string;

  afterEach(() => {
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  });

  test('reads a WAL state file that Codex is not running against, from before thread branches', () => {
    dir = mkdtempSync(join(tmpdir(), 'codex-state-'));
    const statePath = join(dir, 'state_5.sqlite');
    const db = new Database(statePath);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, updated_at_ms INTEGER)`);
    db.exec(`CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT)`);
    db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT, first_user_message TEXT,
      cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT)`);
    db.exec(
      `INSERT INTO threads VALUES ('t1', 'loader', '', '', '/focus/dolmen', 'vscode', 0, 5, '/r.jsonl')`
    );
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    rmSync(`${statePath}-wal`, { force: true });
    rmSync(`${statePath}-shm`, { force: true });
    chmodSync(dir, 0o555);
    expect(existsSync(`${statePath}-shm`)).toBe(false);
    expect(readCodexThread(statePath, 't1')?.thread).toMatchObject({
      id: 't1',
      title: 'loader',
      branch: null,
    });
    expect(withCodexState(statePath, (state) => state.prepare('SELECT 1 AS one').get())).toEqual({
      one: 1,
    });
  });
});

describe('loadCodexSnapshot for the archive open-session check', () => {
  let dir: string;
  const query = { all: true, strict: true, includeClosed: false, limit: 1 } as const;

  afterEach(() => {
    vi.mocked(stat).mockRestore();
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  });

  function closedState(wal?: { mode?: number; link?: boolean }, prefix = 'codex-strict-') {
    dir = mkdtempSync(join(tmpdir(), prefix));
    const statePath = join(dir, 'state_5.sqlite');
    const db = new Database(statePath);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, updated_at_ms INTEGER)`);
    db.exec(`CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT)`);
    db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT, first_user_message TEXT,
      cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER)`);
    db.exec(`INSERT INTO threads VALUES ('t1', 'open', '', '', '/work/a', 'vscode', 0, 5)`);
    db.exec(
      `INSERT INTO threads VALUES ('t2', 'archived', '', '', '/work/archived', 'vscode', 1, 6)`
    );
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    rmSync(`${statePath}-wal`, { force: true });
    rmSync(`${statePath}-shm`, { force: true });
    if (wal?.link) symlinkSync(`${statePath}-wal`, `${statePath}-wal`);
    else if (wal) writeFileSync(`${statePath}-wal`, 'uncheckpointed frames', { mode: wal.mode });
    chmodSync(dir, 0o555);
    return statePath;
  }

  test('propagates a failed background check even when the local state is readable', async () => {
    const statePath = closedState();
    const readSnapshot = async () => {
      throw new Error('reader closed');
    };
    await expect(loadCodexSnapshot(query, { statePath, readSnapshot } as never)).rejects.toThrow(
      'reader closed'
    );
  });

  test('reads the open threads of a closed WAL database with no write-ahead log', async () => {
    const statePath = closedState();
    const snapshot = await loadCodexSnapshot(query, { statePath } as never);
    expect(snapshot.threads.map(({ id, folder }) => ({ id, folder }))).toEqual([
      { id: 't1', folder: '/work/a' },
    ]);
  });

  test('omits archived-only folders from open-session protection reads', async () => {
    const statePath = closedState();
    const snapshot = await loadCodexSnapshot(query, { statePath } as never);
    expect(snapshot.folders.map(({ folder }) => folder)).toEqual(['/work/a']);

    const browsing = await loadCodexSnapshot({ includeClosed: false, limit: 1 }, {
      statePath,
    } as never);
    expect(browsing.folders.map(({ folder }) => folder)).toEqual(['/work/a', '/work/archived']);
  });

  test('reads a closed database in a folder whose name holds URI delimiters', async () => {
    const statePath = closedState(undefined, 'codex-strict-?#-');
    const snapshot = await loadCodexSnapshot(query, { statePath } as never);
    expect(snapshot.threads.map(({ id }) => id)).toEqual(['t1']);
  });

  test('fails when Codex creates a write-ahead log while the closed database is read', async () => {
    const statePath = closedState();
    const actual = (await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises'))
      .stat;
    let mainChecks = 0;
    vi.mocked(stat).mockImplementation((async (...args: Parameters<typeof stat>) => {
      const result = await actual(...args);
      if (args[0] === statePath && ++mainChecks === 1) {
        chmodSync(dir, 0o755);
        writeFileSync(`${statePath}-wal`, '');
        chmodSync(dir, 0o555);
      }
      return result;
    }) as typeof stat);
    await expect(loadCodexSnapshot(query, { statePath } as never)).rejects.toThrow(
      /unable to open database file|readonly database/
    );
    expect(mainChecks).toBe(1);
  });

  test('still fails when the write-ahead log cannot be checked', async () => {
    const statePath = closedState({ link: true });
    await expect(loadCodexSnapshot(query, { statePath } as never)).rejects.toThrow(
      /unable to open database file/
    );
  });

  test.each([
    ['present', 0o644],
    ['present and unreadable', 0o000],
  ])('still fails when a write-ahead log with content is %s', async (_, mode) => {
    const statePath = closedState({ mode });
    await expect(loadCodexSnapshot(query, { statePath } as never)).rejects.toThrow(
      /unable to open database file/
    );
  });
});

describe('withCodexAppServer', () => {
  test('rejects unreachable when the app-server is down and always closes an open one', async () => {
    const down = await withCodexAppServer(
      { appServer: () => Promise.reject(new Error('no socket')) },
      async () => ({ ok: true as const, value: 1 })
    );
    expect(down).toEqual({
      ok: false,
      reason: 'unreachable',
      detail: 'The Codex app-server is not running: no socket',
    });
    let closed = 0;
    const server = { call: async () => ({}), close: () => void closed++ };
    await expect(
      withCodexAppServer({ appServer: async () => server as never }, async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    expect(closed).toBe(1);
  });
});
