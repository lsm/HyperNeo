import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type CodexDesktopAdapterDeps,
  queueCodexMessage,
} from '../../../../src/lib/drivers/codex-desktop-adapter';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway';
import {
  recordWorkDeliveryOutcome,
  WorkDeliveryInputRepository,
} from '../../../../src/storage/repositories/work-delivery-input-repository';
import { readQueuedDeliveries } from '../../../../src/storage/repositories/work-turn-todo-worker';
import { runMigration431 } from '../../../../src/storage/schema/m431-work-delivery-inputs';
import { runMigration475 } from '../../../../src/storage/schema/m475-work-delivery-optional-todo';
import { runMigration552 } from '../../../../src/storage/schema/m552-work-delivery-change-seq';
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

  async function fixture(
    held: string[],
    options: {
      busy?: boolean;
      refuseStart?: boolean;
      deleteFaults?: Record<string, ('refused' | 'lost-reply' | 'already-gone')[]>;
      dropFaults?: Record<string, number>;
      beforeDrop?: (clientMessageId: string) => void;
    } = {}
  ) {
    root = mkdtempSync(join(tmpdir(), 'codex-held-queue-'));
    mkdirSync(join(root, '.git'));
    db = new Database(join(root, 'daemon.db'));
    for (const migrate of [runMigration431, runMigration475, runMigration552]) migrate(db);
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
          const fault = options.deleteFaults?.[String(params.queuedSubmissionId)]?.shift();
          if (fault === 'refused') throw new Error('delete refused');
          const at = queue.findIndex((item) => item.id === params.queuedSubmissionId);
          if (at >= 0) queue.splice(at, 1);
          if (fault === 'lost-reply') throw new Error('delete reply lost');
          if (fault === 'already-gone') return { deleted: false };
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
        read: (id, clientMessageIds) =>
          gatewayFor(db!).run(readQueuedDeliveries, {
            ref: { adapter: 'codex-desktop', id },
            clientMessageIds,
          }),
        drop: async (id, { reason, detail, clientMessageId, notSent }) => {
          options.beforeDrop?.(clientMessageId);
          if (options.dropFaults?.[clientMessageId]) {
            options.dropFaults[clientMessageId] -= 1;
            throw new Error('database unavailable');
          }
          await gatewayFor(db!).run(recordWorkDeliveryOutcome, {
            id,
            outcome: { failure: `${reason}: ${detail}`, reason, clientMessageId, notSent },
            now: 3,
            replacesQueued: true,
          });
        },
      } satisfies CodexDesktopAdapterDeps['queuedInputs'],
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

  test('clears the rest and says which message is still held when one cannot be removed', async () => {
    const f = await fixture(['daemon-1', 'daemon-2', 'daemon-3'], {
      deleteFaults: { 'q-daemon-2': ['refused', 'refused'] },
    });
    const sent = await f.send();
    expect(sent).toMatchObject({ ok: false, reason: 'not_delivered', notSent: true });
    const { detail } = sent as { detail: string };
    expect(detail).toContain('daemon-2 may still be held');
    expect(detail).not.toContain('daemon-1');
    expect(detail).not.toContain('daemon-3');
    expect(f.started).toEqual([]);
    expect(f.queue.map((item) => item.clientUserMessageId)).toEqual(['daemon-2']);
    expect(f.receipt('daemon-2')).toMatchObject({ delivery: { delivered: false } });
    for (const id of ['daemon-1', 'daemon-3'])
      expect(f.receipt(id)).toMatchObject({ reason: 'not_delivered', notSent: true });

    expect(await f.send()).toMatchObject({ ok: true, value: { startedTurnId: 'turn-1' } });
    expect(f.started).toEqual(['follow-up']);
    expect(f.receipt('daemon-2')).toMatchObject({ reason: 'not_delivered', notSent: true });
  });

  test.each([
    ['the reply to its removal was lost', 'lost-reply'],
    ['another client already removed it', 'already-gone'],
  ] as const)('does not promise a message never ran when %s', async (_why, fault) => {
    const f = await fixture(['daemon-1', 'daemon-2'], {
      deleteFaults: { 'q-daemon-1': [fault] },
    });
    expect(await f.send()).toMatchObject({ ok: true, value: { startedTurnId: 'turn-1' } });
    expect(f.started).toEqual(['follow-up']);
    const unsure = f.receipt('daemon-1') as { failure: string; notSent?: true };
    expect(unsure.failure).toContain('cannot confirm');
    expect(unsure.notSent).toBeUndefined();
    expect(f.receipt('daemon-2')).toMatchObject({ notSent: true });
  });

  test('keeps an outcome recorded while clearing and still starts the follow-up', async () => {
    const recorded = { ref, delivery: { delivered: true, clientMessageId: 'daemon-1' } };
    const f = await fixture(['daemon-1', 'daemon-2'], {
      beforeDrop: (id) => {
        if (id === 'daemon-1')
          db!
            .prepare(`UPDATE work_delivery_inputs SET outcome = ?
              WHERE json_extract(outcome, '$.delivery.clientMessageId') = 'daemon-1'`)
            .run(JSON.stringify(recorded));
      },
    });
    expect(await f.send()).toMatchObject({ ok: true, value: { startedTurnId: 'turn-1' } });
    expect(f.receipt('daemon-1')).toEqual(recorded as never);
    expect(f.receipt('daemon-2')).toMatchObject({ notSent: true });
  });

  test('names a cleared message whose receipt could not be updated', async () => {
    const f = await fixture(['daemon-1', 'daemon-2', 'daemon-3'], {
      dropFaults: { 'daemon-1': 2, 'daemon-3': 1 },
    });
    const sent = await f.send();
    expect(sent).toMatchObject({ ok: false, reason: 'not_delivered', notSent: true });
    expect((sent as { detail: string }).detail).toContain('daemon-1 has left the Codex queue');
    expect(f.started).toEqual([]);
    expect(f.queue).toEqual([]);
    for (const id of ['daemon-2', 'daemon-3'])
      expect(f.receipt(id)).toMatchObject({ reason: 'not_delivered', notSent: true });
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
    const started = sent.filter((reply) => reply.ok && 'startedTurnId' in reply.value);
    const queued = sent.filter((reply) => !started.includes(reply));
    expect(started).toMatchObject([{ ok: true, value: { startedTurnId: 'turn-1' } }]);
    expect(queued).toMatchObject([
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
