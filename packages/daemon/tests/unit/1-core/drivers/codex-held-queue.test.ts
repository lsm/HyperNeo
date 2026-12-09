import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type CodexDesktopAdapterDeps,
  queueCodexMessage,
} from '../../../../src/lib/drivers/codex-desktop-adapter';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway';
import { WorkDeliveryInputRepository } from '../../../../src/storage/repositories/work-delivery-input-repository';
import {
  dropQueuedDeliveries,
  readQueuedDeliveries,
} from '../../../../src/storage/repositories/work-turn-todo-worker';
import { createTables, runMigrations } from '../../../../src/storage/schema/index';
import { Database } from '../../../../src/storage/sqlite-compat';

const THREAD = 'stopped-thread';
const ref = { adapter: 'codex-desktop', id: THREAD };

describe('a Codex follow-up after a stop', () => {
  let root = '';
  let db: Database | undefined;
  afterEach(() => {
    db?.close();
    db = undefined;
    if (root) rmSync(root, { recursive: true, force: true });
    root = '';
  });

  async function fixture(held: string[], options: { busy?: boolean; refuseStart?: boolean } = {}) {
    root = mkdtempSync(join(tmpdir(), 'codex-held-queue-'));
    mkdirSync(join(root, '.git'));
    db = new Database(join(root, 'daemon.db'));
    runMigrations(db, () => {});
    createTables(db);
    const inputs = new WorkDeliveryInputRepository(db);
    const receipts = new Map<string, string>();
    for (const clientMessageId of held.filter((id) => id.startsWith('daemon-'))) {
      const id = await inputs.accept(null, 'neo', { verb: 'send', ref }, clientMessageId, 1);
      await inputs.recordOutcome(
        id,
        {
          ref,
          delivery: {
            delivered: false,
            queuedSubmissionId: `q-${clientMessageId}`,
            clientMessageId,
          },
        },
        2
      );
      receipts.set(clientMessageId, id);
    }
    const queue = held.map((clientUserMessageId) => ({
      id: `q-${clientUserMessageId}`,
      clientUserMessageId,
      input: [],
    }));
    const started: string[] = [];
    const server = {
      call: async (method: string, params: Record<string, unknown>) => {
        if (method === 'thread/loaded/list') return { data: [THREAD], nextCursor: null };
        if (method === 'thread/turns/list')
          return {
            data: [
              {
                id: 'turn-0',
                status: options.busy || started.length ? 'inProgress' : 'interrupted',
              },
            ],
          };
        if (method === 'thread/queue/list') return { data: [...queue], nextCursor: null };
        if (method === 'thread/queue/add') {
          const item = {
            id: 'q-follow-up',
            clientUserMessageId: String(params.clientUserMessageId),
            input: [],
          };
          queue.push(item);
          return { queuedSubmission: item };
        }
        if (method === 'thread/queue/delete') {
          const at = queue.findIndex((item) => item.id === params.queuedSubmissionId);
          if (at >= 0) queue.splice(at, 1);
          return { deleted: at >= 0 };
        }
        if (method === 'thread/queue/start') {
          if (options.refuseStart) throw new Error('thread/queue/start: refused');
          const at = queue.findIndex((item) => item.id === params.queuedSubmissionId);
          started.push(...queue.splice(at, 1).map((item) => item.clientUserMessageId));
          return { turn: { id: 'turn-1', status: 'inProgress' } };
        }
        return {};
      },
      close: () => {},
    };
    const deps = {
      desktopRunning: async () => false,
      newId: () => 'follow-up',
      spawn: () => {
        throw new Error('unexpected CLI fallback');
      },
      appServer: async () => server,
      queuedInputs: {
        owned: async (id: string, clientMessageIds: readonly string[]) =>
          new Set(
            await gatewayFor(db!).run(readQueuedDeliveries, {
              ref: { adapter: 'codex-desktop', id },
              clientMessageIds,
            })
          ),
        drop: (id: string, clientMessageId: string, detail: string) =>
          gatewayFor(db!).run(dropQueuedDeliveries, {
            ref: { adapter: 'codex-desktop', id },
            clientMessageIds: [clientMessageId],
            detail,
            now: 3,
          }),
      },
    } as unknown as CodexDesktopAdapterDeps;
    const detail = {
      thread: {
        id: THREAD,
        folder: root,
        title: 'Stopped worker',
        archived: 0,
        updatedAt: 1,
        rolloutPath: join(root, 'rollout.jsonl'),
      },
      roots: [],
    };
    const send = () => queueCodexMessage(detail, 'carry on', deps);
    const receipt = (clientMessageId: string) =>
      inputs.list(ref).find((row) => row.id === receipts.get(clientMessageId))?.outcome;
    return { send, started, queue, receipt };
  }

  test('starts exactly one turn and marks older held messages not delivered', async () => {
    const f = await fixture(['daemon-1', 'daemon-2']);
    expect(await f.send()).toEqual({
      ok: true,
      value: {
        delivered: true,
        startedTurnId: 'turn-1',
        clientMessageId: 'follow-up',
      },
    });
    expect(f.started).toEqual(['follow-up']);
    expect(f.queue).toEqual([]);
    for (const id of ['daemon-1', 'daemon-2'])
      expect(f.receipt(id)).toEqual({
        failure: expect.stringContaining('stopped before this message ran'),
        reason: 'not_delivered',
        clientMessageId: id,
        notSent: true,
      });
  });

  test('starts the follow-up when nothing older is held', async () => {
    const f = await fixture([]);
    expect(await f.send()).toMatchObject({
      ok: true,
      value: { startedTurnId: 'turn-1' },
    });
    expect(f.started).toEqual(['follow-up']);
  });

  test('leaves the thread alone when the human has messages held', async () => {
    const f = await fixture(['daemon-1', 'typed-by-human']);
    expect(await f.send()).toMatchObject({
      ok: false,
      reason: 'not_delivered',
      notSent: true,
      detail: expect.stringContaining('typed by the human'),
    });
    expect(f.started).toEqual([]);
    expect(f.queue.map((item) => item.clientUserMessageId)).toEqual(['daemon-1', 'typed-by-human']);
    expect(f.receipt('daemon-1')).toMatchObject({
      delivery: { delivered: false },
    });
  });

  test('withdraws the follow-up and says so when Codex will not start it', async () => {
    const f = await fixture([], { refuseStart: true });
    expect(await f.send()).toMatchObject({
      ok: false,
      reason: 'not_delivered',
      notSent: true,
      detail: expect.stringContaining('refused'),
    });
    expect(f.queue).toEqual([]);
  });

  test('two follow-ups sent together after a stop start one turn and queue the other', async () => {
    const f = await fixture(['daemon-1']);
    const sent = await Promise.all([f.send(), f.send()]);
    expect(sent).toMatchObject([
      { ok: true, value: { startedTurnId: 'turn-1' } },
      { ok: true, value: { delivered: false, queuedSubmissionId: 'q-follow-up' } },
    ]);
    expect(f.started).toEqual(['follow-up']);
    expect(f.queue).toHaveLength(1);
  });

  test('queues behind a running turn without starting or dropping anything', async () => {
    const f = await fixture(['daemon-1'], { busy: true });
    expect(await f.send()).toEqual({
      ok: true,
      value: {
        delivered: false,
        queuedSubmissionId: 'q-follow-up',
        clientMessageId: 'follow-up',
      },
    });
    expect(f.started).toEqual([]);
    expect(f.queue.map((item) => item.clientUserMessageId)).toEqual(['daemon-1', 'follow-up']);
    expect(f.receipt('daemon-1')).toMatchObject({
      delivery: { delivered: false },
    });
  });
});
