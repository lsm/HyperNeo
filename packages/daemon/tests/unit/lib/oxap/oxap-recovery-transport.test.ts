import { describe, expect, mock, test } from 'bun:test';
import type { Session } from '@hyperneo/shared';
import type { SDKUserMessage } from '@hyperneo/shared/sdk';
import { createDaemonInternalEventBus } from '../../../../src/lib/internal-event-bus.ts';
import type { OxapEngine, OxapEngineOptions } from '../../../../src/lib/oxap/oxap-engine.ts';
import {
  OxapHubRequestError,
  type OxapHubClient,
} from '../../../../src/lib/oxap/oxap-hub-client.ts';
import { OxapQuery, type OxapQueryHub } from '../../../../src/lib/oxap/oxap-query.ts';
import type { OxapReopenEvents, OxapReopenStore } from '../../../../src/lib/oxap/oxap-reopen.ts';
import { bindCodexRuntime as createOxapRuntime } from '../../../helpers/oxap-codex-runtime.ts';
import { planMailboxAdmission } from '../../../../src/lib/mailbox/admission-plan.ts';
import { DEFAULT_MAILBOX_ENTRY_POLICY } from '../../../../src/lib/mailbox/entry.ts';
import { createTestDb, createTestSession } from '../../../helpers/database.ts';
import { RetryPromptIdentity } from '../../../../src/lib/agent/retry-prompt-identity.ts';

type Recovery = { previous: string | null; text: string; pendingOpen: boolean; claim?: string };
type TestSession = Session & { metadata: Session['metadata'] & { oapRecovery?: Recovery } };

const options: OxapEngineOptions = {
  binaryPath: '/synthetic/oxap',
  identity: { version: 'synthetic', sha256: 'a'.repeat(64) },
  stateDirectory: '/synthetic/state',
  hub: { adapters: {}, environment: {} },
};

const recovery = (): Recovery => ({
  previous: 'old-thread',
  text: 'saved excerpt',
  pendingOpen: false,
});
const prompt = (uuid: string): SDKUserMessage =>
  ({
    type: 'user',
    uuid,
    session_id: 'session-a',
    parent_tool_use_id: null,
    message: { role: 'user', content: 'explicit request' },
  }) as SDKUserMessage;

function fixture(initial?: Recovery) {
  const current = {
    id: 'session-a',
    workspacePath: '/synthetic/workspace',
    sdkSessionId: 'native-thread-a',
    config: { harness: 'oxap-codex', provider: 'anthropic-codex' },
    metadata: { messageCount: 2, ...(initial ? { oapRecovery: initial } : {}) },
  } as TestSession;
  let stored = structuredClone(current);
  let held = true;
  let nativeId = 'native-thread-a';
  const operations: string[] = [];
  const client = {
    request: mock(async (op: string) => {
      operations.push(op);
      if (op === 'work.status')
        return held
          ? {
              ref: { adapter: 'anthropic-codex', session_id: 'session-a' },
              directory: current.workspacePath,
              link: `codex://threads/${nativeId}`,
              status: 'done',
            }
          : {
              ref: { adapter: 'anthropic-codex', session_id: 'session-a' },
              directory: current.workspacePath,
              held: false,
            };
      if (op === 'close') {
        held = false;
        return {};
      }
      if (op === 'open') {
        held = true;
        nativeId = 'native-thread-b';
        return { type: 'session.open.response', payload: { session_id: 'session-a' } };
      }
      throw new Error(`unexpected operation ${op}`);
    }),
  } as unknown as OxapHubClient;
  const submit = mock(async (_sessionId: string, _message: SDKUserMessage, _owner?: symbol) => ({
    runId: 'synthetic-run',
  }));
  const release = mock((_owner?: symbol) => {});
  const transport = { submit, release } as unknown as OxapQueryHub;
  const engine = {
    getHub: mock(async () => client),
    isCurrentHub: mock(() => true),
    createQueryHub: mock(() => transport),
  } as unknown as OxapEngine;
  const getDeliveryContent = mock((_id: string, _uuid: string): { inputKind?: string } | null => ({
    inputKind: 'human',
  }));
  const persist = async (_id: string, update: Partial<Session>) => {
    stored = { ...stored, ...structuredClone(update) } as TestSession;
    return 'written';
  };
  const db = {
    updateSession: mock(persist),
    getSDKMessages: mock(() => ({ messages: [], hasMore: false })),
    getUserMessagesByStatus: mock(() => ({ messages: [], total: 0 })),
    saveSDKMessage: mock(async () => true),
    getSDKMessageRepo: mock(() => ({ getDeliveryContent })),
  };
  const events = createDaemonInternalEventBus();
  const messageHub = { event: mock(() => {}) };
  const bind = createOxapRuntime(
    engine,
    options,
    events,
    db as unknown as OxapReopenStore,
    messageHub as OxapReopenEvents
  );
  const restart = () =>
    createOxapRuntime(
      engine,
      options,
      events,
      db as unknown as OxapReopenStore,
      messageHub as OxapReopenEvents
    )(structuredClone(stored));
  return {
    current,
    engine,
    messageHub,
    db,
    persist,
    getStored: () => structuredClone(stored),
    bind,
    restart,
    getDeliveryContent,
    submit,
    release,
    operations,
  };
}

describe('OAP recovery claim transport', () => {
  test('shows the unknown-outcome notice when admission refuses before transport submit', async () => {
    const host = fixture({ ...recovery(), claim: 'original-message' });
    const hub = await host.bind(host.current).hub;
    const query = new OxapQuery({
      sessionId: 'session-a',
      prompt: (async function* () {
        yield prompt('original-message');
      })(),
      hub,
      translator: { translate: () => [] },
      onSubmitted: async () => {
        throw new Error('Codex prompt was already submitted or cannot be submitted safely');
      },
    });
    await expect(
      (async () => {
        for await (const item of query) void item;
      })()
    ).rejects.toThrow(/already submitted/i);
    expect(host.db.saveSDKMessage).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(host.db.saveSDKMessage.mock.calls[0])).toMatch(
      /already submitted.*unknown/i
    );
    expect(host.messageHub.event).toHaveBeenCalledTimes(1);
    expect(host.submit).not.toHaveBeenCalled();
  });
  test('drops the unknown-outcome notice if its attempt is closed while saving', async () => {
    const host = fixture({ ...recovery(), claim: 'original-message' });
    const hub = await host.bind(host.current).hub;
    let start!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    host.db.saveSDKMessage.mockImplementation(async () => {
      start();
      await gate;
      return true;
    });
    const owner = Symbol('attempt');
    const pending = hub
      .submit('session-a', prompt('original-message'), owner)
      .catch((error: Error) => error);
    await Promise.race([
      started,
      pending.then(() => {
        throw new Error('notice was not saved');
      }),
    ]);
    hub.release?.(owner);
    finish();
    await pending;
    expect(host.messageHub.event).not.toHaveBeenCalled();
    expect(host.submit).not.toHaveBeenCalled();
  });
  test('a repeated ambiguous submission saves and emits a visible outcome-unknown notice', async () => {
    const host = fixture({ ...recovery(), claim: 'original-message' });
    const hub = await host.bind(host.current).hub;
    await expect(hub.submit('session-a', prompt('original-message'))).rejects.toThrow(/unknown/i);
    expect(host.db.saveSDKMessage).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(host.db.saveSDKMessage.mock.calls[0])).toMatch(
      /already submitted.*unknown/i
    );
    expect(host.messageHub.event).toHaveBeenCalledTimes(1);
    expect(host.submit).not.toHaveBeenCalled();
  });
  test('does not leak a recovery excerpt to a rewritten synthetic delivery', async () => {
    const host = fixture(recovery());
    const wire = new RetryPromptIdentity().outgoing(prompt('agent-message'), true);
    host.getDeliveryContent.mockReturnValueOnce({ inputKind: 'system' });
    const hub = await host.bind(host.current).hub;
    await hub.submit('session-a', wire);
    expect(host.getDeliveryContent).toHaveBeenCalledWith('session-a', 'agent-message');
    expect(JSON.stringify(host.submit.mock.calls[0])).not.toContain('saved excerpt');
    expect(host.getStored().metadata.oapRecovery?.claim).toBeUndefined();
  });

  test('does not resend a claimed input after its wire identity is rewritten', async () => {
    const host = fixture({ ...recovery(), claim: 'original-message' });
    const wire = new RetryPromptIdentity().outgoing(prompt('original-message'), true);
    const hub = await host.bind(host.current).hub;
    await expect(hub.submit('session-a', wire)).rejects.toThrow(/already|unknown/i);
    expect(host.submit).not.toHaveBeenCalled();
  });

  test.each(['neo-bound', 'rate-limit retry'])(
    'uses the durable delivery identity for a rewritten %s prompt',
    async (mode) => {
      const host = fixture(recovery());
      const ids = new RetryPromptIdentity();
      const message = prompt('original-message');
      if (mode === 'rate-limit retry') ids.retry('original-message');
      const wire = ids.outgoing(message, mode === 'neo-bound');
      expect(wire.uuid).not.toBe(message.uuid);
      host.getDeliveryContent.mockImplementation((_id, uuid) =>
        uuid === message.uuid ? { inputKind: 'human' } : null
      );
      host.submit.mockImplementation(async (_id, received) => {
        expect(received.uuid).toBe(wire.uuid);
        expect(host.getStored().metadata.oapRecovery?.claim).toBe(message.uuid);
        return { runId: 'synthetic-run' };
      });
      const hub = await host.bind(host.current).hub;
      await hub.submit('session-a', wire);
      expect(host.getDeliveryContent).toHaveBeenCalledWith('session-a', message.uuid);
      expect(JSON.stringify(host.submit.mock.calls[0])).toContain('saved excerpt');
    }
  );

  test('reports a definite refusal if restoring a cancelled claim fails', async () => {
    const host = fixture(recovery());
    const hub = await host.bind(host.current).hub;
    let finish!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const writing = new Promise<void>((resolve) => {
      started = resolve;
    });
    host.db.updateSession.mockImplementation(async (id, update) => {
      if ((update.metadata as TestSession['metadata'] | undefined)?.oapRecovery?.claim) {
        started();
        await gate;
        return host.persist(id, update);
      }
      throw new Error('synthetic restore failure');
    });
    const owner = Symbol('attempt');
    const pending = hub
      .submit('session-a', prompt('message-1'), owner)
      .catch((error: Error) => error);
    await Promise.race([
      writing,
      pending.then(() => {
        throw new Error('claim was not persisted');
      }),
    ]);
    hub.release?.(owner);
    finish();
    const failure = await pending;
    expect(failure).toBeInstanceOf(OxapHubRequestError);
    expect((failure as Error).message).toMatch(/closed.*restore|restore.*closed/i);
    expect(host.submit).not.toHaveBeenCalled();
    expect(host.getStored().metadata.oapRecovery?.claim).toBe('message-1');
  });
  test('persists the claim before submit and attaches the excerpt only once', async () => {
    const host = fixture(recovery());
    const hub = await host.bind(host.current).hub;
    host.submit.mockImplementation(async () => {
      expect(host.getStored().metadata.oapRecovery?.claim).toBe('message-1');
      return { runId: 'synthetic-run' };
    });
    await hub.submit('session-a', prompt('message-1'));
    expect(JSON.stringify(host.submit.mock.calls[0])).toContain('saved excerpt');
    expect(JSON.stringify(host.submit.mock.calls[0])).toContain('explicit request');
    expect(host.getStored().metadata.oapRecovery).toBeUndefined();
    host.submit.mockImplementation(async () => ({ runId: 'synthetic-run' }));
    await hub.submit('session-a', prompt('message-2'));
    expect(JSON.stringify(host.submit.mock.calls[1])).not.toContain('saved excerpt');
  });

  test('does not reattach an accepted excerpt after restart when marker cleanup failed', async () => {
    const host = fixture(recovery());
    host.db.updateSession.mockImplementation(async (id, update) => {
      if (update.metadata && !('oapRecovery' in update.metadata && update.metadata.oapRecovery))
        throw new Error('synthetic marker cleanup failure');
      return host.persist(id, update);
    });
    const first = await host.bind(host.current).hub;
    host.submit.mockImplementation(async () => {
      expect(host.getStored().metadata.oapRecovery?.claim).toBe('message-1');
      return { runId: 'synthetic-run' };
    });
    await first.submit('session-a', prompt('message-1'));
    expect(JSON.stringify(host.submit.mock.calls[0])).toContain('saved excerpt');
    expect(host.getStored().metadata.oapRecovery?.claim).toBe('message-1');
    host.submit.mockImplementation(async () => ({ runId: 'synthetic-run' }));
    const restarted = await host.restart().hub;
    expect(host.submit).toHaveBeenCalledTimes(1);
    await restarted.submit('session-a', prompt('message-2'));
    expect(JSON.stringify(host.submit.mock.calls[1])).not.toContain('saved excerpt');
  });

  test.each(['invalid_request', 'busy', 'unknown_session', 'unsupported_feature'])(
    'restores the durable claim after an explicit %s refusal',
    async (code) => {
      const host = fixture(recovery());
      const hub = await host.bind(host.current).hub;
      host.submit.mockRejectedValueOnce(new OxapHubRequestError(code, 'synthetic refusal'));
      await expect(hub.submit('session-a', prompt('message-1'))).rejects.toThrow(
        'synthetic refusal'
      );
      expect(host.submit).toHaveBeenCalledTimes(1);
      expect(host.getStored().metadata.oapRecovery?.claim).toBeUndefined();
      const restarted = await host.restart().hub;
      await restarted.submit('session-a', prompt('message-2'));
      expect(JSON.stringify(host.submit.mock.calls[1])).toContain('saved excerpt');
    }
  );

  test('preserves the refusal and prevents replay when restoring the claim fails', async () => {
    const host = fixture(recovery());
    const hub = await host.bind(host.current).hub;
    const refusal = new OxapHubRequestError('unsupported_feature', 'refused', 'run.tool_selection');
    host.submit.mockImplementationOnce(async () => {
      expect(host.getStored().metadata.oapRecovery?.claim).toBe('message-1');
      host.db.updateSession.mockRejectedValueOnce(new Error('synthetic restore failure'));
      throw refusal;
    });

    await expect(hub.submit('session-a', prompt('message-1'))).rejects.toMatchObject({
      code: refusal.code,
      feature: refusal.feature,
      message: 'refused; could not restore recovery context',
    });
    expect(host.db.updateSession).toHaveBeenCalledTimes(2);
    expect(host.db.updateSession).toHaveBeenLastCalledWith('session-a', {
      metadata: { messageCount: 2, oapRecovery: recovery() },
    });
    expect(host.getStored().metadata.oapRecovery?.claim).toBe('message-1');
    expect(host.messageHub.event).not.toHaveBeenCalled();

    const restarted = await host.restart().hub;
    await expect(restarted.submit('session-a', prompt('message-1'))).rejects.toMatchObject({
      code: 'outcome_unknown',
    });
    expect(host.submit).toHaveBeenCalledTimes(1);
    expect(host.db.saveSDKMessage).toHaveBeenCalledTimes(1);
    expect(host.messageHub.event).toHaveBeenCalledTimes(1);
  });

  test('keeps an ambiguous submission claimed and does not repeat it', async () => {
    const host = fixture(recovery());
    const hub = await host.bind(host.current).hub;
    host.submit.mockRejectedValueOnce(new OxapHubRequestError('timeout', 'synthetic timeout'));
    await expect(hub.submit('session-a', prompt('message-1'))).rejects.toThrow('synthetic timeout');
    expect(host.getStored().metadata.oapRecovery?.claim).toBe('message-1');
    const restarted = await host.restart().hub;
    expect(host.submit).toHaveBeenCalledTimes(1);
    await expect(restarted.submit('session-a', prompt('message-1'))).rejects.toThrow(
      /already|unknown/i
    );
    expect(host.submit).toHaveBeenCalledTimes(1);
    await restarted.submit('session-a', prompt('message-2'));
    expect(JSON.stringify(host.submit.mock.calls[1])).not.toContain('saved excerpt');
  });

  test('an interrupted query cannot submit while the claim write is pending', async () => {
    const host = fixture(recovery());
    const hub = await host.bind(host.current).hub;
    let signalStarted!: () => void;
    let finishWrite!: () => void;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    host.db.updateSession.mockImplementation(async (id, update) => {
      if ((update.metadata as TestSession['metadata'] | undefined)?.oapRecovery?.claim) {
        signalStarted();
        await gate;
      }
      return host.persist(id, update);
    });
    const query = new OxapQuery({
      sessionId: 'session-a',
      prompt: (async function* () {
        yield prompt('message-1');
      })(),
      hub,
      translator: { translate: () => [] },
    });
    const running = (async () => {
      for await (const item of query) void item;
    })().catch((error: Error) => error);
    try {
      await Promise.race([
        started,
        running.then(() => {
          throw new Error('submitted before the claim was saved');
        }),
      ]);
      const interrupted = query.interrupt().catch((error: Error) => error);
      finishWrite();
      await Promise.all([running, interrupted]);
    } finally {
      finishWrite();
      query.close();
    }
    expect(host.submit).not.toHaveBeenCalled();
    expect(host.getStored().metadata.oapRecovery?.claim).toBeUndefined();
  });

  test('does not consume the claim when local input is not text', async () => {
    const host = fixture(recovery());
    const hub = await host.bind(host.current).hub;
    const message = {
      ...prompt('message-1'),
      message: { role: 'user', content: [{ type: 'image' }] },
    } as SDKUserMessage;
    await expect(hub.submit('session-a', message)).rejects.toThrow(/text/i);
    expect(host.submit).not.toHaveBeenCalled();
    expect(host.getStored().metadata.oapRecovery?.claim).toBeUndefined();
  });

  test('does not submit when saving the claim fails', async () => {
    const host = fixture(recovery());
    const hub = await host.bind(host.current).hub;
    host.db.updateSession.mockRejectedValueOnce(new Error('synthetic claim write failure'));
    await expect(hub.submit('session-a', prompt('message-1'))).rejects.toThrow(
      /claim|save|persist/i
    );
    expect(host.submit).not.toHaveBeenCalled();
    expect(host.getStored().metadata.oapRecovery?.claim).toBeUndefined();
  });

  test('closing an attempt during claim persistence prevents submission and restores the claim', async () => {
    const host = fixture(recovery());
    const hub = await host.bind(host.current).hub;
    let signalStarted!: () => void;
    let finishWrite!: () => void;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    host.db.updateSession.mockImplementation(async (id, update) => {
      if ((update.metadata as TestSession['metadata'] | undefined)?.oapRecovery?.claim) {
        signalStarted();
        await gate;
      }
      return host.persist(id, update);
    });
    const owner = Symbol('attempt');
    const pending = hub.submit('session-a', prompt('message-1'), owner).then(
      () => null,
      (error: Error) => error
    );
    try {
      await Promise.race([
        started,
        pending.then(() => {
          throw new Error('submitted before the claim was saved');
        }),
      ]);
      hub.release?.(owner);
    } finally {
      finishWrite();
    }
    expect(await pending).toBeInstanceOf(Error);
    expect(host.submit).not.toHaveBeenCalled();
    expect(host.getStored().metadata.oapRecovery?.claim).toBeUndefined();
  });

  test('does not send a second prompt while the first claim write is pending', async () => {
    const host = fixture(recovery());
    const hub = await host.bind(host.current).hub;
    let signalStarted!: () => void;
    let finishWrite!: () => void;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    host.db.updateSession.mockImplementation(async (id, update) => {
      if ((update.metadata as TestSession['metadata'] | undefined)?.oapRecovery?.claim) {
        signalStarted();
        await gate;
      }
      return host.persist(id, update);
    });
    const owner = Symbol('attempt');
    const pending = hub.submit('session-a', prompt('message-1'), owner).then(
      () => null,
      (error: Error) => error
    );
    try {
      await Promise.race([
        started,
        pending.then(() => {
          throw new Error('submitted before the claim was saved');
        }),
      ]);
      await expect(hub.submit('session-a', prompt('message-2'))).rejects.toThrow(
        /available|pending|busy/i
      );
      hub.release?.(owner);
    } finally {
      finishWrite();
    }
    await pending;
    expect(host.submit).not.toHaveBeenCalled();
  });

  test('without a recovery marker the transport passes messages and release unchanged', async () => {
    const host = fixture();
    const hub = await host.bind(host.current).hub;
    const owner = Symbol('attempt');
    const message = prompt('message-1');
    await hub.submit('session-a', message, owner, () => false);
    hub.release?.(owner);
    expect(host.submit).toHaveBeenCalledWith('session-a', message, owner);
    expect(host.release).toHaveBeenCalledWith(owner);
    expect(host.db.updateSession).not.toHaveBeenCalled();
  });

  test.each(['system', 'task'])(
    'does not attach or claim the excerpt for a %s input',
    async (inputKind) => {
      const host = fixture(recovery());
      host.getDeliveryContent.mockReturnValueOnce({ inputKind });
      const hub = await host.bind(host.current).hub;
      await hub.submit('session-a', prompt('message-1'));
      expect(JSON.stringify(host.submit.mock.calls[0])).not.toContain('saved excerpt');
      expect(host.getStored().metadata.oapRecovery?.claim).toBeUndefined();
    }
  );

  test('refuses to submit if the recovery input cannot be identified', async () => {
    const host = fixture(recovery());
    host.getDeliveryContent.mockReturnValueOnce(null);
    const hub = await host.bind(host.current).hub;
    await expect(hub.submit('session-a', prompt('message-1'))).rejects.toThrow(/identif|recovery/i);
    expect(host.submit).not.toHaveBeenCalled();
    expect(host.getStored().metadata.oapRecovery?.claim).toBeUndefined();
  });

  test('forwards a submitted agent admission and reserves the excerpt for a legacy human message', async () => {
    const host = fixture(recovery());
    const db = await createTestDb();
    try {
      const base = createTestSession('session-a');
      const session: Session = {
        ...base,
        workspacePath: '/synthetic/workspace',
        sdkSessionId: 'native-thread-a',
        config: { ...base.config, harness: 'oxap-codex', provider: 'anthropic-codex' },
        metadata: { ...base.metadata, oapRecovery: recovery() },
      };
      await db.createSession(session);
      const agent = planMailboxAdmission({
        id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
        to: { kind: 'session', sessionId: session.id },
        origin: 'space_agent',
        messageUuid: 'agent-message',
        message: {
          type: 'user',
          message: { role: 'user', content: 'agent note' },
          parent_tool_use_id: null,
        },
        status: 'enqueued',
        policy: DEFAULT_MAILBOX_ENTRY_POLICY,
        deliveryMode: 'immediate',
      });
      expect(agent.message).toMatchObject({ isSynthetic: true });
      expect(agent.message).not.toHaveProperty('inputKind');
      const repo = db.getSDKMessageRepo();
      repo.saveUserMessage(session.id, agent.message, 'submitted', agent.origin);
      expect(db.getSDKMessages(session.id).messages).toHaveLength(0);
      const hub = await createOxapRuntime(host.engine, options, undefined, db, {
        event: mock(() => {}),
      } as unknown as OxapReopenEvents)(session).hub;
      await hub.submit(session.id, agent.message);
      expect(JSON.stringify(host.submit.mock.calls[0])).not.toContain('saved excerpt');
      expect(db.getSession(session.id)?.metadata.oapRecovery).toEqual(recovery());

      const human = prompt('legacy-human');
      repo.saveUserMessage(session.id, human, 'submitted', 'human');
      expect(db.getSDKMessages(session.id).messages).toHaveLength(0);
      await hub.submit(session.id, human);
      expect(JSON.stringify(host.submit.mock.calls[1])).toContain('saved excerpt');
      expect(db.getSession(session.id)?.metadata.oapRecovery).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('finishes a pending recovered thread before accepting an explicit submission', async () => {
    const host = fixture({ ...recovery(), pendingOpen: true });
    const hub = await host.bind(host.current).hub;
    expect(host.submit).not.toHaveBeenCalled();
    expect(host.current.metadata.oapRecovery?.pendingOpen).toBe(false);
    await hub.submit('session-a', prompt('message-1'));
    expect(JSON.stringify(host.submit.mock.calls[0])).toContain('saved excerpt');
  });

  test('a deliberate fresh clear discards a pending excerpt', async () => {
    const host = fixture(recovery());
    const runtime = host.bind(host.current);
    await runtime.hub;
    await runtime.clear!();
    expect(host.current.sdkSessionId).toBe('native-thread-b');
    expect(host.current.metadata.oapRecovery).toBeUndefined();
    expect(host.getStored().metadata.oapRecovery).toBeUndefined();
    expect(host.submit).not.toHaveBeenCalled();
  });

  test('a reloaded session consumes its pending excerpt on the cached transport', async () => {
    const host = fixture(recovery());
    const first = await host.bind(host.current).hub;
    const restored = structuredClone(host.current);
    const cached = await host.bind(restored).hub;
    expect(cached).toBe(first);
    await cached.submit('session-a', prompt('message-1'));
    expect(JSON.stringify(host.submit.mock.calls[0])).toContain('saved excerpt');
    expect(restored.metadata.oapRecovery).toBeUndefined();
  });
});
