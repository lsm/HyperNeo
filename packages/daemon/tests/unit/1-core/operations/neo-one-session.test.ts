import { approveMatter } from '../../helpers/approved-matter.ts';
import { todoWork } from '../../helpers/todo-work.ts';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { MessageHub } from '@hyperneo/shared';
import { vi } from 'vitest';
import {
  type DaemonInternalEventMap,
  InternalEventBus,
} from '../../../../src/lib/internal-event-bus.ts';
import { createNeoOperations } from '../../helpers/neo-service.ts';
import { createNeoService } from '../../helpers/neo-service.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry.ts';
import type { SessionManager } from '../../../../src/lib/session/session-manager.ts';
import { createTestDb, createTestSession } from '../../../helpers/database.ts';

const root = 'neo:00000000-0000-4000-8000-000000000001';
const holder = 'neo:holder:web';

describe('Neo as one session', () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  let service: ReturnType<typeof createNeoService>;
  const told: { sessionId: string; messageId: string }[] = [];
  const createSession = vi.fn();

  beforeEach(async () => {
    told.length = 0;
    createSession.mockReset();
    db = await createTestDb();
    service = createNeoService(
      db,
      {
        createSession,
        getSessionAsync: vi.fn(),
        updateSession: async (id: string, updates: Parameters<typeof db.updateSession>[1]) => {
          await db.updateSession(id, updates);
        },
      } as unknown as SessionManager,
      { event: vi.fn() } as unknown as MessageHub,
      new InternalEventBus<DaemonInternalEventMap>()
    );
    for (const id of [root, holder]) await db.createSession(createTestSession(id));
    service.repo.saveProject({ id: 'web', title: 'Web', summary: '', context: '' }, 0);
    service.repo.reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
    db.getDatabase()
      .prepare(
        "INSERT INTO neo_session_bindings (session_id, concern_id, kind) VALUES (?, 'web', 'project')"
      )
      .run(holder);
    Object.assign(service, {
      deliverForward: async (sessionId: string, messageId: string) => {
        told.push({ sessionId, messageId });
      },
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    service.dispose();
    db.close();
  });

  const openMatter = (id: string, sessionId: string) =>
    approveMatter(
      service.todos,
      service.todos.openMatter({
        id,
        projectId: 'web',
        sessionId,
        originMessageId: null,
        title: id,
        sourcePlan: null,
        request: id,
        createdAt: 1,
      })
    );
  const caller = (sessionId: string): OperationCaller => ({
    source: 'mcp',
    sessionId,
    role: 'neo',
  });

  test('a failed todo on an ask reaches root in an attention round', async () => {
    openMatter('open', root);
    const invoke = (name: string, input: unknown, as: OperationCaller) =>
      invokeOperation(createOperationRegistry(createNeoOperations(service)), name, input, as);
    const todo = {
      title: 'Fix header',
      instruction: 'Fix the header.',
      check: { pack: 'core', kind: 'evidence', params: { path: '/synthetic/pending' } },
    };
    const added = await invoke(
      'neo.todo.add',
      { ...todoWork, plan: false, after: [], askId: 'open', ...todo },
      caller(root)
    );
    expect(added).toMatchObject({ value: { ok: true } });
    const id = (added as { value: { todo: { id: string } } }).value.todo.id;

    await service.todoRunner.recompute(service.todos.getTodo(id)!, {}, 6, {
      state: 'failed',
      reason: 'The worker refused the start.',
    });
    expect(service.todos.getTodo(id)).toMatchObject({ state: 'blocked', blockedBy: 'failure' });
    expect(told).toEqual([]);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60_000);
    await service.sweepPacks();
    expect(
      db
        .getJobQueueRepo()
        .listActiveByPayload('mailbox', { 'to.sessionId': root })
        .map((job) => JSON.stringify(job.payload.message))
        .filter((text) => text.includes('# Neo attention round'))
    ).toEqual([expect.stringContaining(`(${id}): it failed`)]);
  });

  test('opening Neo always returns root and never creates a holder session', async () => {
    expect(await Promise.all([service.open(), service.open()])).toEqual([root, root]);
    expect(createSession).not.toHaveBeenCalled();
    db.getDatabase().exec("DELETE FROM neo_session_bindings WHERE kind = 'neo'");
    const fresh = await service.open();
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(service.repo.defaultBinding()).toMatchObject({ sessionId: fresh, kind: 'neo' });
  });
});
