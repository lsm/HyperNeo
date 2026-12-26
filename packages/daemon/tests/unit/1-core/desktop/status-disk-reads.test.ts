import { afterEach, expect, test, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const blocking = vi.hoisted(() => [] as string[]);
vi.mock('node:fs', async (load) => {
  const real = await load<Record<string, unknown>>();
  const watched = { ...real };
  for (const name of ['readdirSync', 'lstatSync', 'openSync', 'fstatSync', 'readFileSync']) {
    watched[name] = (...args: unknown[]) => {
      if (String(args[0]).includes('desktop/workers')) blocking.push(name);
      return (real[name] as (...input: unknown[]) => unknown)(...args);
    };
  }
  return { ...watched, default: watched };
});

import { createDesktopStatusOperation } from '../../../../src/lib/desktop/status-operation.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

let root = '';
afterEach(() => rm(root, { recursive: true, force: true }));

test('desktop.status reads driver folders without holding the request thread', async () => {
  root = await mkdtemp(join(tmpdir(), 'dst-disk-'));
  for (const worker of ['worker-a', 'worker-b'])
    await mkdir(join(root, 'desktop/workers', worker), { recursive: true, mode: 0o700 });
  await writeFile(
    join(root, 'desktop/workers/worker-a/driver.json'),
    JSON.stringify({
      pid: spawnSync(process.execPath, ['-e', '']).pid,
      startedAt: { seconds: 1, microseconds: 2 },
    }),
    { mode: 0o600 }
  );
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE neo_matters(id TEXT, status TEXT, desktop_apps TEXT, session_id TEXT);
    CREATE TABLE neo_todos(id TEXT, matter_id TEXT, title TEXT, state TEXT, approved_at INTEGER, named TEXT, desktop_apps TEXT);
    CREATE TABLE neo_todo_sessions(todo_id TEXT, ref TEXT);`);
  try {
    const registry = createOperationRegistry([
      createDesktopStatusOperation(db, {
        dataDir: root,
        readIdentity: async () => ({ seconds: 1, microseconds: 2 }),
      }),
    ]);
    const result = await invokeOperation(
      registry,
      'desktop.status',
      {},
      { source: 'rpc', principal: 'local' }
    );
    expect(result).toEqual({
      kind: 'completed',
      value: {
        workers: [
          { worker: 'worker-a', todo: null, state: 'running' },
          { worker: 'worker-b', todo: null, state: 'off' },
        ],
      },
    });
    expect(blocking).toEqual([]);
  } finally {
    db.close();
  }
});
