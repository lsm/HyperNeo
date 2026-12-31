import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SPACE_DB_OPS } from '../../../../../space/src/storage/db-ops';
import type {
  DbGatewayReply,
  DbGatewayRequest,
} from '../../../../src/storage/db-gateway/db-gateway';
import { DB_OPS } from '../../helpers/db-ops.ts';
import { Database } from '../../../../src/storage/sqlite-compat';
import { createSpaceTables } from '../../helpers/space-test-db';

type WorkerScope = {
  onmessage: ((event: { data: DbGatewayRequest }) => void) | undefined;
  postMessage: ((reply: DbGatewayReply) => void) | undefined;
};

const scope = globalThis as unknown as WorkerScope;
const workerFile = '../../../../src/storage/db-gateway/db-gateway-worker.ts';

describe('Space database operations', () => {
  const { onmessage, postMessage } = scope;
  const space = process.env.HYPERNEO_SPACE;
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'space-db-ops-'));
    dbPath = join(dir, 'daemon.db');
    const db = new Database(dbPath);
    createSpaceTables(db);
    db.close();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    scope.onmessage = onmessage;
    scope.postMessage = postMessage;
    if (space === undefined) delete process.env.HYPERNEO_SPACE;
    else process.env.HYPERNEO_SPACE = space;
    rmSync(dir, { recursive: true, force: true });
  });

  async function listSpacesInWorker(setting: 'on' | 'off'): Promise<DbGatewayReply[]> {
    process.env.HYPERNEO_SPACE = setting;
    const replies: DbGatewayReply[] = [];
    const closed = Promise.withResolvers<void>();
    scope.postMessage = (reply) => {
      replies.push(reply);
      if ('id' in reply && reply.id === 2) closed.resolve();
    };
    vi.resetModules();
    const freshWorker = `${workerFile}?space=${setting}`;
    await import(freshWorker);
    scope.onmessage?.({
      data: {
        id: 1,
        dbPath,
        lane: 'read',
        op: 'space.list.read',
        args: { method: 'listSpaces', args: [true] },
      },
    });
    scope.onmessage?.({ data: { id: 2, dbPath, lane: 'read', op: null } });
    await closed.promise;
    return replies;
  }

  test('run in the database worker when Space is on', async () => {
    expect(await listSpacesInWorker('on')).toEqual([
      { ready: true },
      { id: 1, result: [], changes: [] },
      { id: 2, result: null },
    ]);
  });

  test('are unknown to the database worker when Space is off', async () => {
    expect(await listSpacesInWorker('off')).toEqual([
      { ready: true },
      { id: 1, error: 'Unknown read DB op: space.list.read' },
      { id: 2, result: null },
    ]);
  });

  test('follow the startup decision in a worker opened after the setting changed', async () => {
    const opened: { env?: Record<string, string> }[] = [];
    vi.stubGlobal(
      'Worker',
      class {
        constructor(_url: string, options: { env?: Record<string, string> }) {
          opened.push(options);
          throw new Error('not started');
        }
      }
    );
    async function openLane(startedWithSpace: boolean) {
      vi.resetModules();
      const extensions = await import('../../../../src/storage/schema/extensions');
      if (startedWithSpace) extensions.registerSchemaExtension({ id: 'space', tables: () => {} });
      const { DbGateway } = await import('../../../../src/storage/db-gateway/db-gateway');
      process.env.HYPERNEO_SPACE = startedWithSpace ? 'off' : 'on';
      const op = { name: 'space.list.read', mode: 'read' as const, run: () => null };
      await expect(new DbGateway(dbPath, null).run(op, null)).rejects.toThrow('not started');
    }
    await openLane(true);
    await openLane(false);
    expect(opened.map(({ env }) => env?.HYPERNEO_SPACE)).toEqual(['on', 'off']);
  });

  test('never share a name with a daemon operation', () => {
    expect([...SPACE_DB_OPS.keys()].filter((name) => DB_OPS.has(name))).toEqual([]);
  });
});
