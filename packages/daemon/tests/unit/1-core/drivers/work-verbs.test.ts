import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { RemoteDaemonRegistry } from '../../../../src/lib/remote-daemons/registry';
import { describe, expect, test } from 'bun:test';
import { createCopilotDesktopAdapter } from '../../../../src/lib/drivers/copilot-desktop-adapter';
import {
  annotateUnreachable,
  SendWorkResultSchema,
  WorkStatusInputSchema,
  WorkStatusResultSchema,
  createWorkVerbOperations,
  type WorkVerbDeps,
} from '../../../../src/lib/drivers/work-operations';
import type { WorkAdapter, WorkSummary, WorkDetail } from '../../../../src/lib/drivers/types';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry';
import { invokeOperation } from '../../../../src/lib/operations/invoke';
import { listOperationSummaries } from '../../../../src/lib/operations/discovery';

const place = { machine: 'imac', folder: '/focus/dolmen', name: 'dolmen' };

function summary(adapter: string, id: string): WorkSummary {
  return {
    ref: { adapter, id },
    title: 'loader',
    place,
    status: 'running',
    lastActivityAt: 1,
  };
}

let origin = 'chat';

const hyperneo: WorkAdapter = {
  id: 'hyperneo',
  capabilities: ['find', 'start', 'send', 'status', 'stop'],
  find: () => [],
  start: async (request) => ({
    ok: true,
    value: { ...summary('hyperneo', 's1'), title: request.title },
  }),
  send: async (ref, _message, context) =>
    ref.id === 'gone' || context.from !== origin
      ? { ok: false, reason: 'not_open', detail: 'archived' }
      : { ok: true, value: { delivered: true } },
  status: async (ref, since) => ({
    ok: true,
    value: {
      ...summary('hyperneo', ref.id),
      lastReply: since === undefined ? 'done' : `done since ${since}`,
    },
  }),
  stop: async () => ({ ok: true, value: { stopped: true } }),
};

const desktop: WorkAdapter = {
  id: 'claude-desktop',
  capabilities: ['find', 'send'],
  find: () => [],
  send: async () => ({ ok: true, value: { delivered: false } }),
};

const codexCatalogEntry = {
  id: 'codex-desktop',
  capabilities: ['start'],
  identity: { fixedProvider: 'openai', configurable: true },
};

type Invoke = (
  daemonId: string,
  name: string,
  input: unknown,
  options?: { timeoutMs?: number }
) => Promise<unknown>;

async function call(
  name: string,
  input: unknown,
  invoke: Invoke = async () => ({}),
  caller: OperationCaller = { source: 'rpc' },
  adapters: readonly WorkAdapter[] = [hyperneo, desktop],
  extra?: Pick<WorkVerbDeps, 'preparePlanCheck' | 'syncSessions'>
) {
  const registry = createOperationRegistry(
    createWorkVerbOperations({
      adapters: () => adapters,
      remote: { list: () => [{ daemonId: 'laptop' }], invoke },
      daemonName: 'imac',
      isOpenTodo: (todoId) => todoId === 'open-todo',
      acceptedTodo: (todoId) => todoId === 'open-todo',
      noticeReply: () => true,
      ...extra,
    })
  );
  const outcome = await invokeOperation(registry, name, input, caller);
  if (outcome.kind !== 'completed') throw new Error(outcome.message);
  return outcome.value;
}

describe('work verb operations', () => {
  test('work naming guidance is domain-neutral', () => {
    const operations = createWorkVerbOperations({
      adapters: () => [],
      remote: { list: () => [], invoke: async () => ({}) },
      daemonName: 'imac',
      isOpenTodo: () => false,
    });
    for (const name of ['work.rename', 'work.start']) {
      const description = operations.find((operation) => operation.name === name)!.description;
      expect(description).not.toContain('project and a number');
      expect(description).not.toContain('neo-ios dev 1');
      expect(description).toContain('never a task title');
    }
  });

  test.each(['legacy', 'cli-only', 'both'] as const)(
    'starts on a remote Desktop only when the server advertises that choice (%s)',
    async (availability) => {
      const copilotClients =
        availability === 'legacy'
          ? undefined
          : availability === 'cli-only'
            ? ['cli']
            : ['desktop', 'cli'];
      const forwarded: { name: string; input: unknown }[] = [];
      const remote: Invoke = async (_daemon, name, input) => {
        forwarded.push({ name, input });
        return name === 'work.adapters'
          ? {
              ok: true,
              value: [
                {
                  id: 'copilot-cli',
                  capabilities: ['start'],
                  copilotClients,
                  identity: { fixedProvider: 'github-copilot', configurable: true },
                },
              ],
            }
          : {
              ok: true,
              value: { ...summary('copilot-cli', 'desktop-session'), copilotClient: 'desktop' },
            };
      };
      const result = await call(
        'work.start',
        {
          adapter: 'copilot-cli',
          copilotClient: 'desktop',
          place: { ...place, daemon: 'laptop' },
          title: 'Copilot work',
          message: 'Start here',
          model: 'gpt-5.4',
          effort: 'high',
        },
        remote
      );
      if (copilotClients?.includes('desktop')) {
        expect(result).toMatchObject({
          ok: true,
          value: { copilotClient: 'desktop', ref: { daemon: 'laptop' } },
        });
        expect(forwarded[1]).toMatchObject({
          name: 'work.start',
          input: { copilotClient: 'desktop', model: 'gpt-5.4', effort: 'high' },
        });
      } else {
        expect(result).toMatchObject({
          ok: false,
          notSent: true,
          reason: copilotClients ? 'unreachable' : 'unsupported',
        });
        expect(forwarded.map(({ name }) => name)).toEqual(['work.adapters']);
      }
    }
  );

  test.each(['before-connect', 'after-dispatch'] as const)(
    'remote work.send preserves certainty for a failure %s',
    async (phase) => {
      const server = createServer();
      const sockets = new WebSocketServer({
        server,
        verifyClient: (_info, accept) => setTimeout(() => accept(true), 250),
      });
      let received = 0;
      sockets.on('connection', (socket) =>
        socket.on('message', () => {
          received++;
          socket.close();
        })
      );
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No synthetic address');
      const url = `ws://127.0.0.1:${address.port}`;
      if (phase === 'before-connect')
        await new Promise<void>((resolve) => server.close(() => resolve()));
      const daemons = new RemoteDaemonRegistry({ connectTimeoutMs: 100 });
      await daemons.attach('laptop', url);
      try {
        const result = await call(
          'work.send',
          { ref: { adapter: 'codex-desktop', id: 'worker', daemon: 'laptop' }, message: 'answer' },
          (daemon, name, input) => daemons.invoke(daemon, name, input, { timeoutMs: 100 }),
          { source: 'rpc' },
          []
        );
        expect(result).toMatchObject({ ok: false, reason: 'unreachable' });
        if (phase === 'before-connect') {
          expect(result).toHaveProperty('notSent', true);
          expect((result as { detail: string }).detail).not.toContain(
            'may still have been delivered'
          );
          expect(received).toBe(0);
        } else {
          expect(result).not.toHaveProperty('notSent');
          expect((result as { detail: string }).detail).toContain('may still have been delivered');
          expect(received).toBe(1);
        }
      } finally {
        await daemons.detach('laptop');
        for (const socket of sockets.clients) socket.terminate();
        sockets.close();
        if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  );

  test('work.send preserves explicit no-send evidence across its operation result', async () => {
    const failure = {
      ok: false as const,
      reason: 'not_delivered' as const,
      detail: 'No transport request made',
      notSent: true as const,
    };
    const adapter: WorkAdapter = { ...desktop, send: async () => failure };
    expect(
      await call(
        'work.send',
        { ref: { adapter: adapter.id, id: 'worker' }, message: 'answer' },
        undefined,
        { source: 'rpc' },
        [adapter]
      )
    ).toEqual(failure);
    expect(SendWorkResultSchema.parse(failure)).toEqual(failure);
  });

  test.each(['steer', 'queue'] as const)('work.send honors explicit %s intent', async (mode) => {
    const adapter: WorkAdapter = {
      ...desktop,
      capabilities: ['find', 'send', 'steer', 'queue'],
      steer: async () => ({ ok: true, value: { delivered: true, steeredIntoTurnId: 'active' } }),
      queue: async () => ({ ok: true, value: { delivered: false, queuedSubmissionId: 'next' } }),
    };
    expect(
      await call(
        'work.send',
        { ref: { adapter: adapter.id, id: 'busy' }, message: 'intent', mode },
        undefined,
        { source: 'rpc' },
        [adapter]
      )
    ).toEqual({
      ok: true,
      value:
        mode === 'steer'
          ? { delivered: true, steeredIntoTurnId: 'active' }
          : { delivered: false, queuedSubmissionId: 'next' },
    });
  });

  test('forwards send intent to the owning daemon', async () => {
    const forwarded: unknown[] = [];
    const result = await call(
      'work.send',
      {
        ref: { adapter: 'codex-desktop', id: 'busy', daemon: 'laptop' },
        message: 'now',
        mode: 'steer',
      },
      async (_daemon, name, input) => {
        forwarded.push({ name, input });
        return { ok: false, reason: 'not_delivered', detail: 'NoActiveTurn' };
      },
      { source: 'rpc', principal: 'local' }
    );
    expect(result).toMatchObject({ ok: false, reason: 'not_delivered' });
    expect(forwarded).toEqual([
      {
        name: 'work.send',
        input: {
          ref: { adapter: 'codex-desktop', id: 'busy' },
          message: 'now',
          mode: 'steer',
          from: 'chat',
        },
      },
    ]);
  });

  test('rename refuses an adapter without a supported API', async () => {
    expect(
      await call('work.rename', {
        ref: { adapter: 'claude-desktop', id: 'existing' },
        title: 'ops',
      })
    ).toMatchObject({ ok: false, reason: 'not_supported' });
  });

  test('forwards rename to the owning daemon without losing the title', async () => {
    const calls: unknown[] = [];
    expect(
      await call(
        'work.rename',
        {
          ref: { adapter: 'codex-desktop', id: 'busy', daemon: 'laptop' },
          title: ' HyperNeo backend ',
        },
        async (_daemon, name, input) => {
          calls.push({ name, input });
          return { ok: true, value: { renamed: true, title: 'HyperNeo backend' } };
        },
        { source: 'mcp', role: 'neo', sessionId: 'neo' }
      )
    ).toEqual({ ok: true, value: { renamed: true, title: 'HyperNeo backend' } });
    expect(calls).toEqual([
      {
        name: 'work.rename',
        input: { ref: { adapter: 'codex-desktop', id: 'busy' }, title: 'HyperNeo backend' },
      },
    ]);
  });

  test.each(['', 'x'.repeat(201), 'two\nlines', 'control\u0000name'])(
    'rejects invalid rename title without calling the adapter: %j',
    async (title) => {
      let renamed = false;
      const adapter: WorkAdapter = {
        ...desktop,
        capabilities: ['find', 'rename'],
        rename: async (_ref, title) => {
          renamed = true;
          return { ok: true, value: { renamed: true, title } };
        },
      };
      const registry = createOperationRegistry(
        createWorkVerbOperations({
          adapters: () => [adapter],
          remote: { list: () => [], invoke: async () => ({}) },
          daemonName: 'imac',
        })
      );
      const outcome = await invokeOperation(
        registry,
        'work.rename',
        { ref: { adapter: adapter.id, id: 'busy' }, title },
        { source: 'mcp', role: 'neo' }
      );
      expect(outcome).toMatchObject({ kind: 'failed', code: 'invalid_input' });
      expect(renamed).toBe(false);
    }
  );

  test('a non-Neo remote worker cannot rename another daemon’s work', async () => {
    let forwarded = false;
    expect(
      await call(
        'work.rename',
        { ref: { adapter: 'codex-desktop', id: 'busy', daemon: 'laptop' }, title: 'ops' },
        async () => {
          forwarded = true;
          return {};
        },
        { source: 'mcp', sessionId: 'worker', role: 'direct_task_worker' }
      )
    ).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(forwarded).toBe(false);
  });

  test('keeps delivery facts in driver result schemas', () => {
    for (const fact of [{ queuedSubmissionId: 'q1' }, { steeredIntoTurnId: 't1' }]) {
      const result = { ok: true, value: { delivered: false, ...fact } };
      expect(SendWorkResultSchema.parse(result)).toMatchObject(result);
    }
  });

  test.each([undefined, 'best_effort'] as const)(
    'advertises implemented steer locally and remotely with behavior %s',
    async (steerBehavior) => {
      const adapter: WorkAdapter = {
        ...desktop,
        capabilities: ['find', 'send', 'steer'],
        steerBehavior,
        steer: async () => ({ ok: true, value: { delivered: false } }),
      };
      const expected = {
        ok: true,
        value: [
          {
            id: adapter.id,
            capabilities: ['find', 'send', 'steer'],
            ...(steerBehavior ? { steerBehavior } : {}),
          },
        ],
      };
      expect(await call('work.adapters', {}, undefined, { source: 'rpc' }, [adapter])).toEqual(
        expected
      );
      expect(await call('work.adapters', { daemon: 'laptop' }, async () => expected)).toEqual(
        expected
      );
    }
  );

  test('operation discovery omits unrouted or unimplemented driver capabilities', async () => {
    const adapter: WorkAdapter = {
      ...desktop,
      capabilities: ['find', 'send', 'steer', 'queue', 'withdraw', 'compact'],
      compact: async () => ({ ok: true, value: { compacted: true } }),
    };
    expect(
      await call('work.adapters', {}, undefined, { source: 'rpc', principal: 'local' }, [adapter])
    ).toEqual({
      ok: true,
      value: [{ id: adapter.id, capabilities: ['find', 'send'] }],
    });
    expect(adapter.capabilities).toContain('steer');
  });

  test('lists a disconnected Copilot Desktop as read-only', async () => {
    const adapter = createCopilotDesktopAdapter(
      async () => [],
      'imac',
      '/fixture',
      () => false
    );
    expect(await call('work.adapters', {}, undefined, { source: 'rpc' }, [adapter])).toEqual({
      ok: true,
      value: [
        {
          id: 'copilot-cli',
          displayName: 'Copilot',
          copilotClients: [],
          capabilities: ['find', 'status', 'turns'],
          identity: { fixedProvider: 'github-copilot', configurable: true },
          unsupportedCapabilities: expect.objectContaining({ steer: expect.any(String) }),
        },
      ],
    });
  });

  test('queue/withdraw are discoverable routes and preserve the authoritative caller origin', async () => {
    const received: unknown[] = [];
    const adapter: WorkAdapter = {
      ...desktop,
      capabilities: ['find', 'queue', 'withdraw'],
      queue: async (ref, message, context) => {
        received.push([ref, message, context]);
        return {
          ok: true,
          value: { delivered: false, unconfirmed: true, queuedSubmissionId: 'q1' },
        };
      },
      withdraw: async (ref, id, context) => {
        received.push([ref, id, context]);
        return {
          ok: true,
          value: { queuedSubmissionId: id, withdrawn: false, reason: 'not_queued' },
        };
      },
    };
    const ref = { adapter: adapter.id, id: 'd1' };
    const caller: OperationCaller = { source: 'mcp', role: 'neo', sessionId: 'self' };
    const registry = createOperationRegistry(
      createWorkVerbOperations({
        adapters: () => [adapter],
        isOpenTodo: (id) => id === 'open-todo',
        acceptedTodo: (id) => id === 'open-todo',
        noticeReply: () => true,
        daemonName: 'imac',
        remote: { list: () => [], invoke: async () => ({}) },
      })
    );
    expect(listOperationSummaries(registry, caller).map((entry) => entry.name)).toEqual(
      expect.arrayContaining(['work.queue', 'work.withdraw'])
    );
    expect(await call('work.adapters', {}, undefined, caller, [adapter])).toEqual({
      ok: true,
      value: [{ id: adapter.id, capabilities: ['find', 'queue', 'withdraw'] }],
    });
    expect(
      await call(
        'work.queue',
        { ref, message: ' next ', from: 'session:forged', todoId: 'open-todo' },
        undefined,
        caller,
        [adapter]
      )
    ).toEqual({
      ok: true,
      value: { delivered: false, unconfirmed: true, queuedSubmissionId: 'q1' },
    });
    expect(
      await call(
        'work.withdraw',
        { ref, queuedSubmissionId: 'q1', from: 'session:forged' },
        undefined,
        caller,
        [adapter]
      )
    ).toEqual({
      ok: true,
      value: { queuedSubmissionId: 'q1', withdrawn: false, reason: 'not_queued' },
    });
    expect(received).toEqual([
      [
        ref,
        'next\n\nMessage Neo only at milestones (PR opened, merged or closed; blocked; a question; done; failed), with no acknowledgments and no progress pings. Use: hyperneo send self --from claude-desktop:d1 --kind <kind> "<text>" (not SendMessage). Choose kind done, blocked, question or failed; use done for a PR milestone. Keep working after you send.',
        { from: 'session:self', caller },
      ],
      [ref, 'q1', { from: 'session:self', caller }],
    ]);
  });

  test.each(['queue', 'withdraw'] as const)(
    '%s does not fall back to send on an unsupported adapter',
    async (verb) => {
      const input = {
        ref: { adapter: desktop.id, id: 'd1' },
        ...(verb === 'queue'
          ? { message: 'next', todoId: 'open-todo' }
          : { queuedSubmissionId: 'q1' }),
      };
      expect(await call(`work.${verb}`, input)).toMatchObject({ ok: false, reason: 'unsupported' });
    }
  );

  test.each(['queue', 'withdraw'] as const)(
    '%s retains remote caller restrictions and origin qualification',
    async (verb) => {
      const asked: unknown[] = [];
      const remote: Invoke = async (...args) => {
        asked.push(args);
        return verb === 'queue'
          ? { ok: true, value: { delivered: false, queuedSubmissionId: 'q1' } }
          : { ok: true, value: { queuedSubmissionId: 'q1', withdrawn: true } };
      };
      const input = {
        ref: { adapter: desktop.id, id: 'd1', daemon: 'laptop' },
        ...(verb === 'queue'
          ? { message: 'next', todoId: 'open-todo' }
          : { queuedSubmissionId: 'q1' }),
      };
      expect(
        await call(`work.${verb}`, input, remote, {
          source: 'mcp',
          role: 'workflow_worker',
          sessionId: 'worker',
        })
      ).toMatchObject({ ok: false, reason: 'unsupported' });
      expect(asked).toEqual([]);
      const caller: OperationCaller = { source: 'mcp', role: 'neo', sessionId: 'self' };
      expect(await call(`work.${verb}`, input, remote, caller)).toMatchObject({ ok: true });
      expect(asked[0]).toEqual([
        'laptop',
        `work.${verb}`,
        {
          ...input,
          ...(verb === 'queue'
            ? {
                message:
                  'next\n\nMessage Neo only at milestones (PR opened, merged or closed; blocked; a question; done; failed), with no acknowledgments and no progress pings. Use: hyperneo send daemon:imac::session:self --from claude-desktop:d1 --kind <kind> "<text>" (not SendMessage). Choose kind done, blocked, question or failed; use done for a PR milestone. Keep working after you send.',
              }
            : {}),
          ref: { adapter: desktop.id, id: 'd1' },
          from: 'daemon:imac::session:self',
        },
        { timeoutMs: 180_000 },
      ]);
    }
  );

  test.each(['queue', 'withdraw'] as const)(
    '%s reports remote transport failure as uncertain',
    async (verb) => {
      const input = {
        ref: { adapter: desktop.id, id: 'd1', daemon: 'laptop' },
        ...(verb === 'queue'
          ? { message: 'next', todoId: 'open-todo' }
          : { queuedSubmissionId: 'q1' }),
      };
      expect(
        await call(`work.${verb}`, input, async () => {
          throw new Error('disconnected');
        })
      ).toMatchObject({
        ok: false,
        reason: 'unreachable',
        detail: expect.stringContaining('may already have been'),
      });
    }
  );

  test('syncs the local adapter right after a verb changes work, never for a failure or a remote ref', async () => {
    const synced: string[] = [];
    const extra = { syncSessions: (adapter: string) => void synced.push(adapter) };
    const local = { adapter: 'hyperneo', id: 's1' };
    const remote: Invoke = async () => ({ ok: true, value: { stopped: true } });
    await call(
      'work.start',
      { adapter: 'hyperneo', place, title: 't', message: 'go' },
      undefined,
      undefined,
      undefined,
      extra
    );
    await call('work.send', { ref: local, message: 'hi' }, undefined, undefined, undefined, extra);
    await call('work.stop', { ref: local }, undefined, undefined, undefined, extra);
    expect(synced).toEqual(['hyperneo', 'hyperneo', 'hyperneo']);
    expect(
      await call(
        'work.send',
        { ref: { ...local, id: 'gone' }, message: 'hi' },
        undefined,
        undefined,
        undefined,
        extra
      )
    ).toMatchObject({ ok: false });
    expect(
      await call(
        'work.stop',
        { ref: { ...local, daemon: 'laptop' } },
        remote,
        undefined,
        undefined,
        extra
      )
    ).toEqual({ ok: true, value: { stopped: true } });
    expect(synced).toHaveLength(3);
  });

  test('runs each verb on the adapter named by the ref', async () => {
    expect(
      await call('work.send', { ref: { adapter: 'hyperneo', id: 's1' }, message: 'hi' })
    ).toEqual({
      ok: true,
      value: { delivered: true },
    });
    expect(await call('work.status', { ref: { adapter: 'hyperneo', id: 's1' } })).toMatchObject({
      ok: true,
      value: { ref: { id: 's1' }, lastReply: 'done' },
    });
    expect(await call('work.stop', { ref: { adapter: 'hyperneo', id: 's1' } })).toEqual({
      ok: true,
      value: { stopped: true },
    });
    expect(
      await call('work.start', { adapter: 'hyperneo', place, title: 'font size', message: 'go' })
    ).toMatchObject({ ok: true, value: { title: 'font size' } });
  });

  test.each([true, false])(
    'preserves accepted input receipts locally and remotely: delivered=%s',
    async (delivered) => {
      const receipt = { executionId: 'opaque-execution', inputId: 'opaque-input' };
      const result = { ok: true as const, value: { delivered, receipt } };
      const adapter: WorkAdapter = { ...hyperneo, send: async () => result };
      const ref = { adapter: adapter.id, id: 'work' };
      expect(
        await call('work.send', { ref, message: 'next' }, undefined, undefined, [adapter])
      ).toMatchObject(result);
      const forwarded: unknown[] = [];
      expect(
        await call(
          'work.send',
          { ref: { ...ref, daemon: 'laptop' }, message: 'next' },
          async (daemon, name, input) => {
            forwarded.push({ daemon, name, input });
            return result;
          }
        )
      ).toMatchObject(result);
      expect(forwarded).toEqual([
        {
          daemon: 'laptop',
          name: 'work.send',
          input: { ref, message: 'next', from: 'chat' },
        },
      ]);
    }
  );

  test.each([
    { executionId: '', inputId: 'input' },
    { executionId: 'execution', inputId: '' },
    { executionId: 'execution' },
    { inputId: 'input' },
    null,
  ])('rejects malformed receipt %j rather than stripping it', (receipt) => {
    expect(
      SendWorkResultSchema.safeParse({ ok: true, value: { delivered: true, receipt } }).success
    ).toBe(false);
  });

  test('forwards preparation requirements with model and effort only to an opted-in adapter', async () => {
    const received: unknown[] = [];
    const capable: WorkAdapter = {
      ...hyperneo,
      supportsStartPreparation: true,
      start: async (request) => {
        received.push(request);
        return { ok: true, value: summary('hyperneo', 's1') };
      },
    };
    const preparation = {
      pack: 'coding',
      parameters: { target: 'dev', prerequisiteCommits: ['a'.repeat(40)] },
    };
    const result = await call(
      'work.start',
      {
        adapter: capable.id,
        place,
        title: 't',
        message: 'm',
        preparation,
        model: 'sol 6.1',
        effort: 'medium',
      },
      undefined,
      undefined,
      [capable]
    );
    expect(result).toMatchObject({ ok: true });
    expect(received).toEqual([
      expect.objectContaining({ preparation, model: 'sol 6.1', effort: 'medium' }),
    ]);
  });

  test.each([false, undefined, 'remote'] as const)(
    'refuses unsupported preparation on route %s before any dispatch',
    async (support) => {
      let starts = 0;
      let forwards = 0;
      const adapter: WorkAdapter = {
        ...hyperneo,
        supportsStartPreparation: support === 'remote' ? true : support,
        start: async () => {
          starts++;
          return { ok: true, value: summary('hyperneo', 's1') };
        },
      };
      expect(
        await call(
          'work.start',
          {
            adapter: adapter.id,
            place: support === 'remote' ? { ...place, daemon: 'laptop' } : place,
            title: 't',
            message: 'm',
            preparation: { pack: 'coding', parameters: { target: 'dev' } },
            provider: 'kimi',
            model: 'kimi-for-coding',
            effort: 'high',
          },
          async (_daemon, name) => {
            if (name === 'work.adapters')
              return {
                ok: true,
                value: [
                  { id: 'hyperneo', capabilities: ['start'], identity: { configurable: true } },
                ],
              };
            forwards++;
            return { ok: true, value: summary('hyperneo', 's1') };
          },
          undefined,
          [adapter]
        )
      ).toMatchObject({ ok: false, reason: 'unsupported_preparation' });
      expect(starts).toBe(0);
      expect(forwards).toBe(0);
    }
  );

  test.each([
    ['an adapter without it', undefined, false],
    ['an adapter that lists other modes', ['bypassPermissions'] as const, false],
    ['a remote daemon', ['acceptEdits'] as const, true],
  ])('refuses a permission mode on %s before any dispatch', async (_case, modes, remote) => {
    let starts = 0;
    let forwards = 0;
    const adapter: WorkAdapter = {
      ...hyperneo,
      permissionModes: modes,
      start: async () => {
        starts++;
        return { ok: true, value: summary('hyperneo', 's1') };
      },
    };
    expect(
      await call(
        'work.start',
        {
          adapter: adapter.id,
          place: remote ? { ...place, daemon: 'laptop' } : place,
          title: 't',
          message: 'm',
          permissionMode: 'acceptEdits',
          provider: 'kimi',
          model: 'kimi-for-coding',
          effort: 'high',
        },
        async (_daemon, name) => {
          if (name === 'work.adapters')
            return {
              ok: true,
              value: [
                { id: 'hyperneo', capabilities: ['start'], identity: { configurable: true } },
              ],
            };
          forwards++;
          return { ok: true, value: summary('hyperneo', 's1') };
        },
        undefined,
        [adapter]
      )
    ).toMatchObject({ ok: false, reason: 'unsupported', notSent: true });
    expect(starts).toBe(0);
    expect(forwards).toBe(0);
  });

  test('passes a permission mode the adapter lists and returns the applied mode', async () => {
    const received: unknown[] = [];
    const adapter: WorkAdapter = {
      ...hyperneo,
      permissionModes: ['acceptEdits'],
      start: async (request) => {
        received.push(request);
        return { ok: true, value: { ...summary('hyperneo', 's1'), permissionMode: 'acceptEdits' } };
      },
    };
    expect(
      await call(
        'work.start',
        {
          adapter: adapter.id,
          place,
          title: 't',
          message: 'm',
          permissionMode: 'acceptEdits',
          provider: 'kimi',
          model: 'kimi-for-coding',
          effort: 'high',
        },
        undefined,
        undefined,
        [adapter]
      )
    ).toMatchObject({ ok: true, value: { permissionMode: 'acceptEdits' } });
    expect(received).toMatchObject([{ permissionMode: 'acceptEdits' }]);
  });

  test('passes explicit effort only to an opted-in local adapter and retains its receipt', async () => {
    const received: unknown[] = [];
    const capable: WorkAdapter = {
      ...hyperneo,
      id: 'codex-desktop',
      start: async (request) => {
        received.push(request);
        return {
          ok: true,
          value: { ...summary('codex-desktop', 't1'), model: 'gpt-6.1-sol', effort: 'medium' },
        };
      },
    };
    expect(
      await call(
        'work.start',
        {
          adapter: capable.id,
          place,
          title: 't',
          message: 'm',
          model: 'sol 6.1',
          effort: ' medium ',
        },
        undefined,
        undefined,
        [capable]
      )
    ).toMatchObject({
      ok: true,
      value: { model: 'gpt-6.1-sol', effort: 'medium' },
    });
    expect(received).toEqual([expect.objectContaining({ model: 'sol 6.1', effort: 'medium' })]);
  });

  test('lets a non-Neo caller pass effort to an adapter that never advertised it', async () => {
    let starts = 0;
    const plain: WorkAdapter = {
      ...hyperneo,
      start: async () => {
        starts++;
        return { ok: true, value: summary('hyperneo', 's1') };
      },
    };
    expect(
      await call(
        'work.start',
        { adapter: plain.id, place, title: 't', message: 'm', effort: 'medium' },
        undefined,
        undefined,
        [plain]
      )
    ).toMatchObject({ ok: true });
    expect(starts).toBe(1);
  });

  test('refuses remote effort without forwarding when that daemon advertises no identity facts', async () => {
    let forwarded = 0;
    const remote: Invoke = async (_daemon, name) => {
      if (name === 'work.adapters')
        return { ok: true, value: [{ id: 'codex-desktop', capabilities: ['start'] }] };
      forwarded++;
      return { ok: true, value: summary('codex-desktop', 't1') };
    };
    expect(
      await call(
        'work.start',
        {
          adapter: 'codex-desktop',
          place: { ...place, daemon: 'laptop' },
          title: 't',
          message: 'm',
          effort: 'medium',
        },
        remote,
        undefined,
        [{ ...hyperneo, id: 'codex-desktop' }]
      )
    ).toMatchObject({
      ok: false,
      reason: 'unsupported_model',
    });
    expect(forwarded).toBe(0);
  });

  test.each([{ source: 'rpc' } as const, { source: 'internal', role: 'neo' } as const])(
    'refuses a bare remote start without forwarding when that daemon advertises no identity facts (%o)',
    async (caller) => {
      const names: string[] = [];
      const remote: Invoke = async (_daemon, name) => {
        names.push(name);
        return name === 'work.adapters'
          ? { ok: true, value: [{ id: 'hyperneo', capabilities: ['start'] }] }
          : { ok: true, value: summary('hyperneo', 'remote') };
      };
      expect(
        await call(
          'work.start',
          { adapter: 'hyperneo', place: { ...place, daemon: 'laptop' }, title: 't', message: 'm' },
          remote,
          caller,
          []
        )
      ).toMatchObject({ ok: false, reason: 'unsupported_model' });
      expect(names).toEqual(['work.adapters']);
    }
  );

  test.each([undefined, 'medium'])(
    'refuses an unverified remote model with effort %s before forwarding',
    async (effort) => {
      let forwarded = 0;
      let started = 0;
      const capable: WorkAdapter = {
        ...hyperneo,
        id: 'codex-desktop',
        start: async () => {
          started++;
          return { ok: true, value: summary('codex-desktop', 'local') };
        },
      };
      expect(
        await call(
          'work.start',
          {
            adapter: capable.id,
            place: { ...place, daemon: 'laptop' },
            title: 't',
            message: 'm',
            model: 'gpt-6.1-sol',
            ...(effort ? { effort } : {}),
          },
          async (_daemon, name) => {
            if (name === 'work.adapters')
              return { ok: true, value: [{ id: 'codex-desktop', capabilities: ['start'] }] };
            forwarded++;
            return { ok: true, value: summary('codex-desktop', 'remote') };
          },
          undefined,
          [capable]
        )
      ).toMatchObject({ ok: false, reason: 'unsupported_model' });
      expect(forwarded).toBe(0);
      expect(started).toBe(0);
    }
  );

  test.each([
    [{ configurable: true }, { provider: 'kimi' }, true],
    [{ fixedProvider: 'anthropic', configurable: false }, {}, true],
    [undefined, { provider: 'kimi' }, false],
  ])(
    'forwards a remote model and effort only when that daemon advertises the adapter identity (%o)',
    async (identity, provider, forwards) => {
      const forwarded: { name: string; input: unknown }[] = [];
      const remote: Invoke = async (_daemon, name, input) => {
        forwarded.push({ name, input });
        return name === 'work.adapters'
          ? {
              ok: true,
              value: [
                { id: 'hyperneo', capabilities: ['start'], ...(identity ? { identity } : {}) },
              ],
            }
          : {
              ok: true,
              value: { ...summary('hyperneo', 'remote'), model: 'kimi-for-coding', effort: 'high' },
            };
      };
      const result = await call(
        'work.start',
        {
          adapter: 'hyperneo',
          place: { ...place, daemon: 'laptop' },
          title: 't',
          message: 'm',
          ...provider,
          model: 'kimi-for-coding',
          effort: 'high',
        },
        remote,
        { source: 'rpc' },
        []
      );
      if (forwards) {
        expect(result).toMatchObject({
          ok: true,
          value: { model: 'kimi-for-coding', effort: 'high', ref: { daemon: 'laptop' } },
        });
        expect(forwarded[1]).toMatchObject({
          name: 'work.start',
          input: { model: 'kimi-for-coding', effort: 'high' },
        });
      } else {
        expect(result).toMatchObject({ ok: false, reason: 'unsupported_model' });
        expect(forwarded.map(({ name }) => name)).toEqual(['work.adapters']);
      }
    }
  );

  test.each(
    [
      { source: 'internal', role: 'neo' } as const,
      { source: 'rpc' } as const,
      { source: 'internal', role: 'neo', checkPlan: true } as const,
    ].flatMap((caller) =>
      (
        [
          [{}, false],
          [{ model: 'kimi-for-coding', effort: 'high' }, false],
          [{ provider: 'kimi', model: 'kimi-for-coding', effort: 'high' }, true],
        ] as [Record<string, string>, boolean][]
      ).map(([identity, forwards]) => [caller, identity, forwards] as const)
    )
  )('requires the full identity on a remote start by %o (%o)', async (from, identity, forwards) => {
    const { checkPlan, ...caller } = { checkPlan: false, ...from };
    const names: string[] = [];
    const remote: Invoke = async (_daemon, name) => {
      names.push(name);
      return name === 'work.adapters'
        ? {
            ok: true,
            value: [{ id: 'hyperneo', capabilities: ['start'], identity: { configurable: true } }],
          }
        : { ok: true, value: summary('hyperneo', 'remote') };
    };
    const result = await call(
      'work.start',
      {
        adapter: 'hyperneo',
        place: { ...place, daemon: 'laptop' },
        title: 't',
        message: 'm',
        ...identity,
        ...(checkPlan ? { role: 'check', todoId: 'plan' } : {}),
      },
      remote,
      caller,
      [],
      checkPlan ? { preparePlanCheck: async (input) => ({ value: input }) } : undefined
    );
    if (forwards) {
      expect(result).toMatchObject({ ok: true, value: { ref: { daemon: 'laptop' } } });
      expect(names).toEqual(['work.adapters', 'work.start']);
    } else {
      expect(result).toMatchObject({ ok: false, reason: 'identity_required' });
      expect(names).toEqual(['work.adapters']);
    }
  });

  test('validates effort input before invoking the driver', async () => {
    let starts = 0;
    const capable: WorkAdapter = {
      ...hyperneo,
      start: async () => {
        starts++;
        return { ok: true, value: summary('hyperneo', 's1') };
      },
    };
    for (const effort of [' ', 'x'.repeat(101), true]) {
      await expect(
        call(
          'work.start',
          {
            adapter: capable.id,
            place,
            title: 't',
            message: 'm',
            effort,
          },
          undefined,
          undefined,
          [capable]
        )
      ).rejects.toThrow();
    }
    expect(starts).toBe(0);
  });

  test('normalizes numeric effort before invoking the driver', async () => {
    const capable: WorkAdapter = {
      ...hyperneo,
      start: async (request) => ({
        ok: true,
        value: { ...summary('hyperneo', 's1'), effort: request.effort },
      }),
    };
    expect(
      await call(
        'work.start',
        { adapter: capable.id, place, title: 't', message: 'm', effort: 42 },
        undefined,
        undefined,
        [capable]
      )
    ).toMatchObject({ ok: true, value: { effort: '42' } });
  });

  test('tells the adapter who is sending', async () => {
    origin = 'session:neo%3Aroot';
    expect(
      await call(
        'work.send',
        { ref: { adapter: 'hyperneo', id: 's1' }, message: 'hi', todoId: 'open-todo' },
        undefined,
        { source: 'mcp', sessionId: 'neo:root' }
      )
    ).toEqual({ ok: true, value: { delivered: true } });
    origin = 'chat';
  });

  test('carries the sender to another daemon and honors it only from the RPC door', async () => {
    const forwarded: unknown[] = [];
    await call(
      'work.send',
      {
        ref: { adapter: 'hyperneo', daemon: 'laptop', id: 's9' },
        message: 'hi',
        todoId: 'open-todo',
      },
      async (_daemonId, _name, input) => {
        forwarded.push(input);
        return { ok: true, value: { delivered: true } };
      },
      { source: 'mcp', sessionId: 'neo:root', role: 'neo' }
    );
    expect(forwarded).toEqual([
      {
        ref: { adapter: 'hyperneo', id: 's9' },
        message: 'hi',
        from: 'daemon:imac::session:neo%3Aroot',
      },
    ]);
    origin = 'session:neo%3Aroot';
    const relayed = { ref: { adapter: 'hyperneo', id: 's1' }, message: 'hi', from: origin };
    expect(await call('work.send', relayed)).toEqual({ ok: true, value: { delivered: true } });
    origin = 'chat';
    expect(await call('work.send', { ...relayed, from: 'not an address' })).toEqual({
      ok: true,
      value: { delivered: true },
    });
    expect(
      await call('work.send', { ...relayed, from: 'chat', todoId: 'open-todo' }, undefined, {
        source: 'mcp',
        sessionId: 'agent-1',
      })
    ).toMatchObject({ ok: false, reason: 'not_open' });
  });

  test('passes the adapter rejection through', async () => {
    expect(
      await call('work.send', { ref: { adapter: 'hyperneo', id: 'gone' }, message: 'hi' })
    ).toEqual({ ok: false, reason: 'not_open', detail: 'archived' });
  });

  test('lists each adapter with its verbs, here or on the named daemon', async () => {
    const asked: unknown[] = [];
    const laptop: Invoke = async (daemonId, name, input) => {
      asked.push([daemonId, name, input]);
      return { ok: true, value: [{ id: 'codex-desktop', capabilities: ['find', 'start'] }] };
    };

    expect(await call('work.adapters', {})).toEqual({
      ok: true,
      value: [
        { id: 'hyperneo', capabilities: ['find', 'start', 'send', 'status', 'stop'] },
        { id: 'claude-desktop', capabilities: ['find', 'send'] },
      ],
    });
    expect(await call('work.adapters', { daemon: 'laptop' }, laptop)).toEqual({
      ok: true,
      value: [{ id: 'codex-desktop', capabilities: ['find', 'start'] }],
    });
    expect(asked).toEqual([['laptop', 'work.adapters', {}]]);
  });

  test('unknown adapter detail lists the registered adapter ids', async () => {
    expect(
      await call(
        'work.start',
        { adapter: 'codex', place, title: 'Task', message: 'Start task' },
        undefined,
        { source: 'rpc' },
        [desktop, { ...desktop, id: 'codex-desktop' }, hyperneo]
      )
    ).toEqual({
      ok: false,
      reason: 'unknown_adapter',
      detail:
        'No adapter named codex here. Adapters here: claude-desktop, codex-desktop, hyperneo.',
    });
  });

  test('rejects an adapter that is not registered or does not declare the verb', async () => {
    expect(await call('work.status', { ref: { adapter: 'oap', id: 'x' } })).toMatchObject({
      ok: false,
      reason: 'unknown_adapter',
    });
    expect(await call('work.stop', { ref: { adapter: 'claude-desktop', id: 'x' } })).toMatchObject({
      ok: false,
      reason: 'unsupported',
    });
  });

  test.each(['unavailable', 'pending', 'observed'] as const)(
    'preserves receipt-scoped %s evidence locally and remotely',
    async (state) => {
      const receipt = { executionId: 'node-session', inputId: 'accepted-input' };
      const inputEvidence: NonNullable<WorkDetail['inputEvidence']> =
        state === 'observed'
          ? {
              receipt,
              state,
              exchange: [
                { at: 10, role: 'user', text: 'Own input' },
                { at: 11, role: 'agent', text: 'Own reply' },
              ],
              exchangeCut: false,
            }
          : { receipt, state };
      const ref = { adapter: 'hyperneo', id: 's1' };
      const result = {
        ok: true as const,
        value: {
          ...summary(ref.adapter, ref.id),
          lastReply: 'Unrelated latest reply',
          inputEvidence,
        },
      };
      const received: unknown[] = [];
      const adapter: WorkAdapter = {
        ...hyperneo,
        status: async (...args) => {
          received.push(args);
          return result;
        },
      };
      expect(
        await call('work.status', { ref, since: 5, receipt }, undefined, undefined, [adapter])
      ).toMatchObject(result);
      expect(received).toEqual([[ref, 5, receipt]]);
      const forwarded: unknown[] = [];
      expect(
        await call(
          'work.status',
          { ref: { ...ref, daemon: 'laptop' }, receipt },
          async (daemon, name, input) => {
            forwarded.push({ daemon, name, input });
            return result;
          }
        )
      ).toMatchObject({
        ok: true,
        value: {
          ref: { ...ref, daemon: 'laptop' },
          inputEvidence,
          lastReply: 'Unrelated latest reply',
        },
      });
      expect(forwarded).toEqual([
        { daemon: 'laptop', name: 'work.status', input: { ref, receipt } },
      ]);
    }
  );

  test('receipt queries keep legacy status replies explicitly without input evidence', async () => {
    const receipt = { executionId: 'execution', inputId: 'input' };
    for (const ref of [
      { adapter: 'hyperneo', id: 's1' },
      { adapter: 'hyperneo', id: 's1', daemon: 'laptop' },
    ]) {
      const result = await call('work.status', { ref, receipt }, async () => ({
        ok: true,
        value: summary('hyperneo', 's1'),
      }));
      expect(result).toMatchObject({ ok: true, value: { ref } });
      expect((result as { value: WorkDetail }).value.inputEvidence).toBeUndefined();
    }
  });

  test('rejects malformed receipt queries before calling a driver', async () => {
    const ref = { adapter: 'hyperneo', id: 's1' };
    for (const receipt of [null, {}, { executionId: 's1', inputId: '' }]) {
      expect(WorkStatusInputSchema.safeParse({ ref, receipt }).success).toBe(false);
      let calls = 0;
      await expect(
        call('work.status', { ref, receipt }, undefined, undefined, [
          {
            ...hyperneo,
            status: async () => {
              calls++;
              return { ok: true, value: summary('hyperneo', 's1') };
            },
          },
        ])
      ).rejects.toThrow();
      expect(calls).toBe(0);
    }
  });

  test('rejects invalid remote evidence instead of promoting latest reply', async () => {
    const receipt = { executionId: 'execution', inputId: 'input' };
    const entry = { at: 10, role: 'user', text: 'Own input' };
    for (const inputEvidence of [
      { receipt, state: 'observed', exchange: [] },
      { receipt, state: 'pending', exchange: [entry] },
      { receipt: { ...receipt, inputId: '' }, state: 'unavailable' },
      { receipt, state: 'observed', exchange: Array(41).fill(entry), exchangeCut: true },
    ]) {
      const result = { ok: true, value: { ...summary('hyperneo', 's1'), inputEvidence } };
      expect(WorkStatusResultSchema.safeParse(result).success).toBe(false);
      expect(
        await call(
          'work.status',
          {
            ref: { adapter: 'hyperneo', id: 's1', daemon: 'laptop' },
            receipt,
          },
          async () => result
        )
      ).toMatchObject({ ok: false });
    }
  });

  test('passes since to the adapter or the daemon that owns the work', async () => {
    expect(
      await call('work.status', { ref: { adapter: 'hyperneo', id: 's1' }, since: 5 })
    ).toMatchObject({ ok: true, value: { lastReply: 'done since 5' } });
    const calls: unknown[] = [];
    await call(
      'work.status',
      { ref: { adapter: 'codex-desktop', daemon: 'laptop', id: 't1' }, since: 5 },
      async (daemonId, name, input) => {
        calls.push(input);
        return { ok: true, value: summary('codex-desktop', 't1') };
      }
    );
    expect(calls).toEqual([{ ref: { adapter: 'codex-desktop', id: 't1' }, since: 5 }]);
  });

  test('forwards a ref with a daemon to that daemon and stamps what comes back', async () => {
    const calls: unknown[] = [];
    const result = await call(
      'work.status',
      { ref: { adapter: 'codex-desktop', daemon: 'laptop', id: 't1' } },
      async (daemonId, name, input) => {
        calls.push({ daemonId, name, input });
        return { ok: true, value: summary('codex-desktop', 't1') };
      }
    );
    expect(calls).toEqual([
      {
        daemonId: 'laptop',
        name: 'work.status',
        input: { ref: { adapter: 'codex-desktop', id: 't1' } },
      },
    ]);
    expect(result).toMatchObject({
      ok: true,
      value: { ref: { daemon: 'laptop' }, place: { daemon: 'laptop' } },
    });
  });

  test('starts work on the daemon that owns the place', async () => {
    const calls: unknown[] = [];
    const identity = { model: 'gpt-6.1-sol', effort: 'high' };
    await call(
      'work.start',
      {
        adapter: 'codex-desktop',
        place: { ...place, daemon: 'laptop' },
        title: 't',
        message: 'm',
        ...identity,
      },
      async (daemonId, name, input) => {
        calls.push({ daemonId, name, input });
        return name === 'work.adapters'
          ? { ok: true, value: [codexCatalogEntry] }
          : { ok: true, value: summary('codex-desktop', 't2') };
      }
    );
    expect(calls.at(-1)).toEqual({
      daemonId: 'laptop',
      name: 'work.start',
      input: {
        adapter: 'codex-desktop',
        place,
        title: 't',
        message: 'm',
        ...identity,
        from: 'chat',
      },
    });
  });

  test('gives a remote start time to create its session and warns it may have started', async () => {
    const timeouts: unknown[] = [];
    const result = await call(
      'work.start',
      {
        adapter: 'codex-desktop',
        place: { ...place, daemon: 'laptop' },
        title: 't',
        message: 'm',
        model: 'gpt-6.1-sol',
        effort: 'high',
      },
      async (_daemonId, name, _input, options) => {
        if (name === 'work.adapters') return { ok: true, value: [codexCatalogEntry] };
        timeouts.push(options);
        throw new Error('Request timeout');
      }
    );
    expect(timeouts).toEqual([{ timeoutMs: 360_000 }]);
    expect(result).toMatchObject({ ok: false, reason: 'unreachable' });
    expect((result as { detail: string }).detail).toContain(
      'check work.find before starting it again'
    );
  });

  test('gives a remote send time to relay and warns it may have been delivered', async () => {
    const timeouts: unknown[] = [];
    const result = await call(
      'work.send',
      { ref: { adapter: 'claude-desktop', id: 's1', daemon: 'laptop' }, message: 'm' },
      async (_daemonId, _name, _input, options) => {
        timeouts.push(options);
        throw new Error('Request timeout');
      }
    );
    expect(timeouts).toEqual([{ timeoutMs: 180_000 }]);
    expect(result).toMatchObject({ ok: false, reason: 'unreachable' });
    expect((result as { detail: string }).detail).toContain(
      'check work.status before sending it again'
    );
  });

  test('lets only Neo or the user change work on another daemon', async () => {
    let forwarded = 0;
    const invoke = async () => {
      forwarded++;
      return { ok: true, value: { stopped: true } };
    };
    const ref = { adapter: 'space', daemon: 'laptop', id: 't1' };
    expect(
      await call('work.stop', { ref }, invoke, {
        source: 'mcp',
        sessionId: 'w1',
        role: 'workflow_worker',
      })
    ).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(
      await call('work.stop', { ref }, invoke, {
        source: 'mcp',
        sessionId: 'neo:root',
        role: 'neo',
      })
    ).toEqual({ ok: true, value: { stopped: true } });
    expect(await call('work.stop', { ref }, invoke)).toEqual({
      ok: true,
      value: { stopped: true },
    });
    expect(forwarded).toBe(2);
  });

  test('reports a daemon that fails or answers with something unusable as unreachable', async () => {
    const ref = { adapter: 'codex-desktop', daemon: 'laptop', id: 't1' };
    expect(
      await call('work.stop', { ref }, async () => {
        throw new Error('No attached daemon: laptop');
      })
    ).toEqual({ ok: false, reason: 'unreachable', detail: 'No attached daemon: laptop' });
    expect(await call('work.send', { ref, message: 'hi' }, async () => ({ nope: 1 }))).toEqual({
      ok: false,
      reason: 'unreachable',
      detail:
        'laptop sent an unusable reply. The message may still have been delivered; check work.status before sending it again.',
    });
  });
});

describe('annotateUnreachable', () => {
  test('adds the hint only to an unreachable rejection', () => {
    expect(
      annotateUnreachable(
        { ok: false, reason: 'unreachable', detail: 'timed out.' },
        'Check first.'
      )
    ).toEqual({ ok: false, reason: 'unreachable', detail: 'timed out. Check first.' });
    const notFound = { ok: false as const, reason: 'not_found' as const, detail: 'gone' };
    expect(annotateUnreachable(notFound, 'Check first.')).toBe(notFound);
  });
});
