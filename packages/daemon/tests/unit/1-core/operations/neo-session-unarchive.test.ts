import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { MessageHub, RequestHandler } from '@hyperneo/shared';
import { createNeoSessionUnarchiveOperation } from '../../../../src/lib/neo/session-unarchive-operation.ts';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import { setupOperationHandlers } from '../../../../src/lib/rpc-handlers/operation-handlers.ts';
import type { Result, WorkRef, WorkUnarchived } from '../../../../src/lib/drivers/types.ts';

describe('neo.session.unarchive', () => {
  const ref = { adapter: 'hyperneo', id: 'archived-chat' };
  const user: OperationCaller = { source: 'rpc', principal: 'local' };
  const neo: OperationCaller = { source: 'mcp', role: 'neo', sessionId: 'neo-root' };
  const unarchive = mock(
    async (_ref: WorkRef): Promise<Result<WorkUnarchived>> => ({
      ok: true,
      value: { unarchived: true, worktreeBaseBranch: 'dev' },
    })
  );
  const remote = {
    list: () => [],
    invoke: mock(async (): Promise<unknown> => ({ ok: true, value: { unarchived: true } })),
  };
  let capable = true;
  const registry = () =>
    createOperationRegistry([
      createNeoSessionUnarchiveOperation({
        invalidateArchiveProof: async () => {},
        daemonName: 'here',
        remote,
        readBinding: (sessionId) =>
          sessionId === 'neo-root' ? ({ sessionId, kind: 'neo', projectId: null } as never) : null,
        adapters: () => [
          {
            id: 'hyperneo',
            capabilities: capable ? ['find', 'unarchive'] : ['find'],
            unsupportedCapabilities: capable
              ? undefined
              : { unarchive: 'Unarchive this chat in its own app.' },
            find: () => [],
            unarchive: capable ? unarchive : undefined,
          },
        ],
      }),
    ]);
  const invoke = (target: WorkRef = ref, who = user) =>
    invokeOperation(registry(), 'neo.session.unarchive', { ref: target }, who);

  beforeEach(() => {
    capable = true;
    unarchive.mockClear();
    remote.invoke.mockClear();
  });

  test('restores a local session by ref for the user and a bound Neo session', async () => {
    expect(await invoke(ref, user)).toMatchObject({
      kind: 'completed',
      value: { ok: true, value: { unarchived: true, worktreeBaseBranch: 'dev' } },
    });
    expect(await invoke(ref, neo)).toMatchObject({ value: { ok: true } });
    expect(unarchive).toHaveBeenCalledWith(ref);
    expect(unarchive).toHaveBeenCalledTimes(2);
  });

  test('reports an already open session as not unarchived', async () => {
    unarchive.mockImplementationOnce(async () => ({
      ok: true as const,
      value: { unarchived: false },
    }));
    expect(await invoke()).toMatchObject({ value: { ok: true, value: { unarchived: false } } });
  });

  test.each([
    ['unbound Neo', { source: 'mcp', role: 'neo', sessionId: 'worker' }],
    ['sessionless Neo', { source: 'mcp', role: 'neo' }],
    ['untrusted RPC', { source: 'rpc' }],
  ] as const)('refuses %s before any driver or remote effect', async (_label, who) => {
    expect(await invoke(ref, who as OperationCaller)).toMatchObject({
      value: { ok: false, reason: 'human_only' },
    });
    expect(await invoke({ ...ref, daemon: 'paired' }, who as OperationCaller)).toMatchObject({
      value: { ok: false, reason: 'human_only' },
    });
    expect(unarchive).not.toHaveBeenCalled();
    expect(remote.invoke).not.toHaveBeenCalled();
  });

  test('forwards a paired-daemon ref once with only its adapter and id', async () => {
    expect(await invoke({ ...ref, daemon: 'paired' }, neo)).toMatchObject({
      value: { ok: true, value: { unarchived: true } },
    });
    expect(remote.invoke).toHaveBeenCalledWith(
      'paired',
      'neo.session.unarchive',
      { ref },
      undefined
    );
    expect(unarchive).not.toHaveBeenCalled();
  });

  test('reports an old paired daemon reply as unreachable instead of trying locally', async () => {
    remote.invoke.mockImplementationOnce(async () => ({ success: true }));
    expect(await invoke({ ...ref, daemon: 'paired' }, neo)).toMatchObject({
      value: { ok: false, reason: 'unreachable' },
    });
    expect(unarchive).not.toHaveBeenCalled();
  });

  test('refuses an adapter without unarchive with its explanation', async () => {
    capable = false;
    expect(await invoke(ref, neo)).toMatchObject({
      value: {
        ok: false,
        reason: 'unsupported',
        detail: 'Unarchive this chat in its own app.',
      },
    });
  });

  test('reports a thrown driver fault as unreachable', async () => {
    unarchive.mockImplementationOnce(async () => {
      throw new Error('offline');
    });
    expect(await invoke(ref, neo)).toMatchObject({
      value: { ok: false, reason: 'unreachable', detail: 'offline' },
    });
  });

  test('accepts the hop a paired daemon forwards', async () => {
    const handlers = new Map<string, RequestHandler>();
    const hub = {
      onRequest: (name: string, handler: RequestHandler) => {
        handlers.set(name, handler);
        return () => {};
      },
    } as unknown as MessageHub;
    setupOperationHandlers(hub, registry(), () => ({ kind: 'daemon' }) as never);
    expect(
      await handlers.get('operation.invoke')!({ name: 'neo.session.unarchive', input: { ref } }, {
        clientId: 'peer-daemon',
      } as never)
    ).toEqual({ ok: true, value: { unarchived: true, worktreeBaseBranch: 'dev' } });
    expect(unarchive).toHaveBeenCalledWith(ref);
  });

  describe('session.unarchive RPC', () => {
    const rpc = async (sessionId: string) => {
      const handlers = new Map<string, RequestHandler>();
      const hub = {
        onRequest: (name: string, handler: RequestHandler) => {
          handlers.set(name, handler);
          return () => {};
        },
      } as unknown as MessageHub;
      setupOperationHandlers(hub, registry(), () => ({ kind: 'human' }) as never);
      return handlers.get('session.unarchive')!({ sessionId }, {
        clientId: 'web',
      } as never);
    };

    test('keeps the human reply shape for a restored HyperNeo session', async () => {
      expect(await rpc('archived-chat')).toEqual({ success: true, worktreeBaseBranch: 'dev' });
      expect(unarchive).toHaveBeenCalledWith({ adapter: 'hyperneo', id: 'archived-chat' });
      unarchive.mockImplementationOnce(async () => ({
        ok: true as const,
        value: { unarchived: false },
      }));
      expect(await rpc('archived-chat')).toEqual({ success: true });
    });

    test('keeps the human failure shape', async () => {
      unarchive.mockImplementationOnce(async () => ({
        ok: false as const,
        reason: 'not_found' as const,
        detail: 'Session not found',
      }));
      expect(await rpc('missing')).toEqual({ success: false, reason: 'Session not found' });
    });
  });
});
