import { SDKMessageRepository } from '../../../../src/storage/repositories/sdk-message-repository';
import { runMigration418 } from '../../../../src/storage/schema/m418-sdk-message-bodies.ts';
import { afterEach, beforeEach, describe, expect, it, mock, jest } from 'bun:test';
import type {
  CustomEndpointConfig,
  McpServerConfig,
  MessageHub,
  ModelInfo,
  Session,
} from '@hyperneo/shared';
import type { Provider } from '@hyperneo/shared/provider';
import type { AgentSession } from '../../../../src/lib/agent/agent-session';
import {
  QueryOptionsBuilder,
  type QueryOptionsBuilderContext,
} from '../../../../src/lib/agent/query-options-builder';
import type { SettingsManager } from '../../../../src/lib/settings-manager';
import type {
  DaemonInternalEventMap,
  InternalEventBus,
} from '../../../../src/lib/internal-event-bus';
import { MESSAGE_DELIVERY } from '../../../../src/lib/job-queue-constants';
import {
  createOperationRegistry,
  type OperationRegistry,
} from '../../../../src/lib/operations/registry';
import { clearModelsCache, setModelsCache } from '../../../../src/lib/model-service.js';
import { resetProviderFactory } from '../../../../src/lib/providers/factory';
import { getProviderRegistry, resetProviderRegistry } from '../../../../src/lib/providers/registry';
import { detectStrandedProviders } from '../../../../src/lib/rpc-handlers/session-handlers';
import type { SessionManager } from '../../../../src/lib/session-manager';
import type { SpaceManager } from '../../../../../space/src/managers/space-manager';
import type { SpaceWorkflowManager } from '../../../../src/lib/workflows/workflow-manager';
import { SpaceRuntimeService } from '../../../../../space/src/runtime/space-runtime-service';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository';
import type { NodeExecutionRepository } from '../../../../src/storage/repositories/node-execution-repository';
import type { SpaceTaskRepository } from '../../../../src/storage/repositories/space-task-repository';
import type { SpaceWorkflowRunRepository } from '../../../../src/storage/repositories/space-workflow-run-repository';
import { Database } from '../../../../src/storage/sqlite-compat';

function createMockInternalEventBus(): InternalEventBus<DaemonInternalEventMap> {
  return {
    publishAsync: mock(() => {}),
    publish: mock(async () => ({ delivered: 0, failures: [] })),
    subscribe: mock(() => () => {}),
    off: mock(() => {}),
    clear: mock(() => {}),
    getHandlerCount: mock(() => 0),
    getHandlerCountForSession: mock(() => 0),
    getHandlerCountForNamespace: mock(() => 0),
  } as unknown as InternalEventBus<DaemonInternalEventMap>;
}

type RequestHandler = (data: unknown, context: unknown) => Promise<unknown>;

function createMockMessageHub(): {
  hub: MessageHub;
  handlers: Map<string, RequestHandler>;
} {
  const handlers = new Map<string, RequestHandler>();

  const hub = {
    onRequest: mock((method: string, handler: RequestHandler) => {
      handlers.set(method, handler);
      return () => handlers.delete(method);
    }),
    onEvent: mock(() => () => {}),
    request: mock(async () => {}),
    event: mock(() => {}),
    joinChannel: mock(async () => {}),
    leaveChannel: mock(async () => {}),
    isConnected: mock(() => true),
    getState: mock(() => 'connected' as const),
    onConnection: mock(() => () => {}),
    onMessage: mock(() => () => {}),
    cleanup: mock(() => {}),
    registerTransport: mock(() => () => {}),
    registerRouter: mock(() => {}),
    getRouter: mock(() => null),
    getPendingCallCount: mock(() => 0),
  } as unknown as MessageHub;

  return { hub, handlers };
}

describe('Session RPC Handlers — session.messages.byStatus', () => {
  let messageHubData: ReturnType<typeof createMockMessageHub>;
  let eventBus: ReturnType<typeof createMockInternalEventBus>;
  let getUserMessagesByStatus: ReturnType<typeof mock>;
  let getSessionAsync: ReturnType<typeof mock>;

  beforeEach(async () => {
    messageHubData = createMockMessageHub();
    eventBus = createMockInternalEventBus();
    getUserMessagesByStatus = mock(async (_sessionId: string, status: string) => ({
      messages: [
        {
          uuid: 'message-1',
          dbId: 'db-1',
          timestamp: 123,
          status,
          text: 'First\nSecond',
        },
      ],
      total: 42,
    }));
    getSessionAsync = mock(async () => ({
      getSessionData: () => ({ id: 'session-1' }),
    }));
    const sessionManager = {
      getSessionAsync,
      getSessionForControl: getSessionAsync,
      getDatabase: () => ({ getUserMessagesByStatusAsync: getUserMessagesByStatus }),
    } as unknown as SessionManager;
    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(messageHubData.hub, sessionManager, eventBus, {} as SpaceManager);
  });

  it('uses the bounded repository window and preserves its total', async () => {
    const handler = messageHubData.handlers.get('session.messages.byStatus');

    const result = (await handler!(
      { sessionId: 'session-1', status: 'consumed', limit: 2 },
      {}
    )) as {
      messages: Array<{
        dbId: string;
        uuid: string;
        timestamp: number;
        status: string;
        text: string;
      }>;
      total: number;
    };

    expect(getUserMessagesByStatus).toHaveBeenCalledWith('session-1', 'consumed', 2);
    expect(result).toEqual({
      messages: [
        {
          dbId: 'db-1',
          uuid: 'message-1',
          timestamp: 123,
          status: 'consumed',
          text: 'First\nSecond',
        },
      ],
      total: 42,
    });
  });

  it('defaults the bounded repository window to 20', async () => {
    const handler = messageHubData.handlers.get('session.messages.byStatus');

    await handler!({ sessionId: 'session-1', status: 'enqueued' }, {});

    expect(getUserMessagesByStatus).toHaveBeenCalledWith('session-1', 'enqueued', 20);
  });

  it('reports a reader failure instead of returning stale or fabricated status', async () => {
    getUserMessagesByStatus.mockRejectedValueOnce(new Error('SDK reader stopped'));
    const handler = messageHubData.handlers.get('session.messages.byStatus');
    await expect(handler!({ sessionId: 'session-1', status: 'consumed' }, {})).rejects.toThrow(
      'SDK reader stopped'
    );
  });

  it.each([0, -1, 1.5, 1001, Number.NaN, Number.POSITIVE_INFINITY, '20'])(
    'rejects invalid limit %p before accessing the session or database',
    async (limit) => {
      const handler = messageHubData.handlers.get('session.messages.byStatus');

      await expect(
        handler!({ sessionId: 'session-1', status: 'deferred', limit }, {})
      ).rejects.toThrow('Invalid limit: must be an integer between 1 and 1000');

      expect(getSessionAsync).not.toHaveBeenCalled();
      expect(getUserMessagesByStatus).not.toHaveBeenCalled();
    }
  );

  it('rejects an invalid status before accessing the session or database', async () => {
    const handler = messageHubData.handlers.get('session.messages.byStatus');

    await expect(
      handler!({ sessionId: 'session-1', status: 'failed', limit: 20 }, {})
    ).rejects.toThrow('Invalid status');

    expect(getSessionAsync).not.toHaveBeenCalled();
    expect(getUserMessagesByStatus).not.toHaveBeenCalled();
  });
});

describe('Session RPC Handlers — models.list', () => {
  let messageHubData: ReturnType<typeof createMockMessageHub>;
  let eventBus: ReturnType<typeof createMockInternalEventBus>;
  let customEndpoints: CustomEndpointConfig[] = [];

  beforeEach(async () => {
    messageHubData = createMockMessageHub();
    eventBus = createMockInternalEventBus();
    customEndpoints = [];

    setModelsCache(new Map());
    resetProviderRegistry();
    resetProviderFactory();

    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(
      messageHubData.hub,
      {
        getDatabase: () => ({
          getGlobalSettings: () => ({ customEndpoints }),
          providers: { getProviderByProviderId: () => null },
        }),
      } as unknown as SessionManager,
      eventBus,
      {} as SpaceManager
    );
  });

  it('marks each model with whether a desktop worker could use it', async () => {
    const node = (
      id: string,
      type: CustomEndpointConfig['type'],
      vision: boolean
    ): CustomEndpointConfig => ({
      id,
      type,
      name: id,
      baseUrl: 'http://127.0.0.1:1',
      models: [{ id: 'bonsai', capabilities: { vision } }],
    });
    customEndpoints = [
      node('desk', 'anthropic-messages', true),
      node('blind', 'anthropic-messages', false),
      node('chat', 'openai-chat', true),
    ];
    const catalog = [
      ['seeing', 'sees-model', { vision: true, functionCalling: true }],
      ['no-eyes', 'blind-model', { vision: false, functionCalling: true }],
      ['no-tools', 'toolless-model', { vision: true, functionCalling: false }],
      ['custom:desk', 'bonsai', { vision: true, functionCalling: true }],
      ['custom:blind', 'bonsai', { vision: true, functionCalling: true }],
      ['custom:chat', 'bonsai', { vision: true, functionCalling: true }],
    ] as const;
    for (const [provider, id, capabilities] of catalog) {
      const models = [{ id, name: id, provider, contextWindow: 128000 } as ModelInfo];
      getProviderRegistry().register({
        id: provider,
        displayName: provider,
        capabilities,
        isAvailable: () => true,
        getModels: async () => models,
        listRemoteModels: async () => models,
        ownsModel: () => false,
        getModelForTier: () => undefined,
        buildSdkConfig: () => ({ envVars: {} }),
      } as unknown as Provider);
    }
    setModelsCache(
      new Map([
        [
          'global',
          catalog.map(
            ([provider, id]) => ({ id, name: id, provider, contextWindow: 128000 }) as ModelInfo
          ),
        ],
      ])
    );

    const handler = messageHubData.handlers.get('models.list')!;
    const result = (await handler({}, {})) as {
      models: Array<{ id: string; provider: string; desktopControlEligible: boolean }>;
    };

    expect(
      result.models.map(({ provider, desktopControlEligible }) => [
        provider,
        desktopControlEligible,
      ])
    ).toEqual([
      ['seeing', true],
      ['no-eyes', false],
      ['no-tools', false],
      ['custom:desk', true],
      ['custom:blind', false],
      ['custom:chat', false],
    ]);
  });

  it('returns healthy models and identifies a failed provider during forced refresh', async () => {
    const model = {
      id: 'healthy-model',
      name: 'Healthy',
      provider: 'healthy',
      contextWindow: 128000,
      effortLevels: ['low', 'high'],
    } as ModelInfo;
    for (const [id, discover] of [
      ['healthy', async () => [model]],
      [
        'broken',
        async () => {
          throw new Error('Endpoint returned HTTP 503');
        },
      ],
    ] as const) {
      getProviderRegistry().register({
        id,
        displayName: id,
        capabilities: { vision: false, functionCalling: true },
        isAvailable: () => true,
        getModels: discover,
        listRemoteModels: discover,
        ownsModel: () => false,
        getModelForTier: () => undefined,
        buildSdkConfig: () => ({ envVars: {} }),
      } as unknown as Provider);
    }
    const handler = messageHubData.handlers.get('models.list')!;
    const result = (await handler({ forceRefresh: true }, {})) as {
      models: Array<{ id: string; available: boolean }>;
      unavailableProviders: Array<{ providerId: string; available: boolean }>;
    };
    expect(result.models).toEqual([
      expect.objectContaining({
        id: 'healthy-model',
        available: true,
        effortLevels: ['low', 'high'],
      }),
    ]);
    expect(result.unavailableProviders).toContainEqual(
      expect.objectContaining({ providerId: 'broken', available: false })
    );
  });

  it('discovers slow and stalled providers concurrently within a bounded cold-start window', async () => {
    const starts: string[] = [];
    const model = {
      id: 'cold-model',
      name: 'Cold',
      provider: 'cold',
      contextWindow: 128000,
    } as ModelInfo;
    for (const [id, discover] of [
      [
        'cold',
        () =>
          new Promise<ModelInfo[]>((resolve) => {
            starts.push('cold');
            setTimeout(() => resolve([model]), 15000);
          }),
      ],
      [
        'stalled',
        () =>
          new Promise<ModelInfo[]>(() => {
            starts.push('stalled');
          }),
      ],
    ] as const) {
      getProviderRegistry().register({
        id,
        displayName: id,
        capabilities: { vision: false, functionCalling: true },
        isAvailable: () => true,
        getModels: discover,
        listRemoteModels: discover,
        ownsModel: () => false,
        getModelForTier: () => undefined,
        buildSdkConfig: () => ({ envVars: {} }),
      } as unknown as Provider);
    }
    jest.useFakeTimers();
    try {
      const handler = messageHubData.handlers.get('models.list')!;
      const response = handler({ forceRefresh: true }, {}).then(
        (value) => ({ value }),
        (error) => ({ error })
      );
      await jest.advanceTimersByTimeAsync(1);
      expect(starts).toEqual(['cold', 'stalled']);
      await jest.advanceTimersByTimeAsync(30000);
      const result = await response;
      expect(result).not.toHaveProperty('error');
      const value = ('value' in result ? result.value : null) as {
        models: Array<{ id: string }>;
        unavailableProviders: Array<{ providerId: string; available: boolean }>;
      };
      expect(value.models.map((item) => item.id)).toEqual(['cold-model']);
      expect(value.unavailableProviders).toContainEqual(
        expect.objectContaining({ providerId: 'stalled', available: false })
      );
    } finally {
      clearModelsCache();
      jest.useRealTimers();
    }
  });

  it('returns only the configured curation subset', async () => {
    const models = [
      {
        id: 'deepseek-v4-pro',
        name: 'DeepSeek V4 Pro',
        provider: 'deepseek',
        contextWindow: 1_000_000,
      },
      {
        id: 'deepseek-v4-flash',
        name: 'DeepSeek V4 Flash',
        provider: 'deepseek',
        contextWindow: 1_000_000,
      },
    ] as ModelInfo[];
    getProviderRegistry().setCuratedModels('deepseek', [{ id: 'deepseek-v4-flash' }]);
    setModelsCache(new Map([['global', models]]));

    const handler = messageHubData.handlers.get('models.list')!;
    const result = (await handler({ useCache: true }, {})) as {
      models: Array<{ id: string }>;
    };

    expect(result.models.map((model) => model.id)).toEqual(['deepseek-v4-flash']);
  });

  it('returns the providers that answered first while a slow provider is still loading', async () => {
    let releaseSlow: () => void = () => {};
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const provider = (id: string, getModels: () => Promise<ModelInfo[]>) =>
      ({
        id,
        capabilities: { vision: false, functionCalling: true },
        displayName: id,
        isAvailable: () => true,
        getModels,
        ownsModel: () => false,
        getModelForTier: () => undefined,
        buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: false }),
      }) as unknown as Provider;
    const model = (provider: string, id: string) =>
      ({ id, name: id, provider, contextWindow: 128_000 }) as ModelInfo;
    getProviderRegistry().register(
      provider('fast-provider', async () => [model('fast-provider', 'fast-1')])
    );
    getProviderRegistry().register(
      provider('slow-provider', async () => {
        await slowGate;
        return [model('slow-provider', 'slow-1')];
      })
    );

    const handler = messageHubData.handlers.get('models.list')!;
    const first = (await handler({ useCache: true }, {})) as { models: Array<{ id: string }> };
    expect(first.models.map((item) => item.id)).toEqual(['fast-1']);
    expect(eventBus.publishAsync).not.toHaveBeenCalledWith('providers.changed', {
      sessionId: 'global',
    });

    releaseSlow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(eventBus.publishAsync).toHaveBeenCalledWith('providers.changed', {
      sessionId: 'global',
    });
    const full = (await handler({ useCache: true }, {})) as { models: Array<{ id: string }> };
    expect(full.models.map((item) => item.id).sort()).toEqual(['fast-1', 'slow-1']);
  });

  it('does not refresh when the cache is populated but curation leaves it empty', async () => {
    let getModelCalls = 0;
    getProviderRegistry().register({
      id: 'curated-empty-provider',
      capabilities: { vision: false, functionCalling: true },
      displayName: 'Curated Empty',
      isAvailable: () => true,
      getModels: async () => {
        getModelCalls++;
        return [];
      },
      ownsModel: () => false,
      getModelForTier: () => undefined,
      buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: false }),
    } as unknown as Provider);
    getProviderRegistry().setCuratedModels('curated-empty-provider', []);
    setModelsCache(new Map([['global', []]]));

    const handler = messageHubData.handlers.get('models.list')!;
    const result = (await handler({ useCache: true }, {})) as {
      models: Array<{ id: string }>;
      cached: boolean;
    };

    expect(result.models).toEqual([]);
    expect(getModelCalls).toBe(0);
  });

  it('session.model.get keeps metadata for a session on a curated-out model', async () => {
    const models = [
      { id: 'opus', name: 'Opus', provider: 'anthropic', contextWindow: 200000 },
    ] as ModelInfo[];
    getProviderRegistry().setCuratedModels('anthropic', [{ id: 'sonnet' }]);
    setModelsCache(new Map([['global', models]]));

    const sessionManager = {
      getSessionAsync: async () => ({
        getCurrentModel: () => ({ id: 'opus' }),
        getSessionData: () => ({
          id: 'session-1',
          config: { model: 'opus', provider: 'anthropic' },
        }),
      }),
      getSessionForControl: async () => ({
        getCurrentModel: () => ({ id: 'opus' }),
        getSessionData: () => ({
          id: 'session-1',
          config: { model: 'opus', provider: 'anthropic' },
        }),
      }),
    } as unknown as SessionManager;
    const { setupSessionHandlers: setupForModelGet } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    const hub = createMockMessageHub();
    setupForModelGet(hub.hub, sessionManager, eventBus, {} as SpaceManager);

    const handler = hub.handlers.get('session.model.get')!;
    const result = (await handler({ sessionId: 'session-1' }, {})) as {
      currentModel: string;
      currentProvider: string;
      modelInfo: ModelInfo | null;
    };

    expect(result.currentModel).toBe('opus');
    expect(result.currentProvider).toBe('anthropic');
    expect(result.modelInfo).toMatchObject({ id: 'opus', provider: 'anthropic' });
  });

  it('session.model.get uses the endpoint-specific catalog', async () => {
    const model = {
      id: 'scoped-model',
      alias: 'scoped-model',
      provider: 'endpoint-provider',
      contextWindow: 200_000,
    } as ModelInfo;
    getProviderRegistry().register({
      id: model.provider,
      getModelsForSessionConfig: async () => [{ ...model, contextWindow: 600_000 }],
    } as unknown as Provider);
    setModelsCache(new Map([['global', [model]]]));
    const sessionManager = {
      getSessionForControl: async () => ({
        getCurrentModel: () => ({ id: model.id }),
        getSessionData: () => ({
          id: 'scoped-session',
          config: {
            model: model.id,
            provider: model.provider,
            providerConfig: { baseUrl: 'https://endpoint.example.test' },
          },
        }),
      }),
    } as unknown as SessionManager;
    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    const hub = createMockMessageHub();
    setupSessionHandlers(hub.hub, sessionManager, eventBus, {} as SpaceManager);
    const result = await hub.handlers.get('session.model.get')!(
      { sessionId: 'scoped-session' },
      {}
    );
    expect(result).toMatchObject({ modelInfo: { id: model.id, contextWindow: 600_000 } });
  });

  it('session.model.get resolves a shared alias to the session provider model', async () => {
    const models = [
      { id: 'openrouter/qwen3', name: 'Qwen3', alias: 'qwen3', provider: 'openrouter-test' },
      { id: 'qwen3:latest', name: 'Qwen3 Local', alias: 'qwen3', provider: 'ollama-test' },
    ] as ModelInfo[];
    setModelsCache(new Map([['global', models]]));

    const sessionManager = {
      getSessionAsync: async () => ({
        getCurrentModel: () => ({ id: 'qwen3' }),
        getSessionData: () => ({
          id: 'session-2',
          config: { model: 'qwen3', provider: 'ollama-test' },
        }),
      }),
      getSessionForControl: async () => ({
        getCurrentModel: () => ({ id: 'qwen3' }),
        getSessionData: () => ({
          id: 'session-2',
          config: { model: 'qwen3', provider: 'ollama-test' },
        }),
      }),
    } as unknown as SessionManager;
    const { setupSessionHandlers: setupForModelGet } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    const hub = createMockMessageHub();
    setupForModelGet(hub.hub, sessionManager, eventBus, {} as SpaceManager);

    const handler = hub.handlers.get('session.model.get')!;
    const result = (await handler({ sessionId: 'session-2' }, {})) as {
      currentModel: string;
      modelInfo: ModelInfo | null;
    };

    expect(result.currentModel).toBe('qwen3:latest');
    expect(result.modelInfo).toMatchObject({ id: 'qwen3:latest', provider: 'ollama-test' });
  });

  it('returns cached models when cache is populated', async () => {
    const testCache = new Map<
      string,
      Array<{
        id: string;
        name: string;
        alias: string;
        family: string;
        provider: string;
        contextWindow: number;
        description: string;
        releaseDate: string;
        available: boolean;
      }>
    >();
    testCache.set('global', [
      {
        id: 'sonnet',
        name: 'Claude Sonnet',
        alias: 'default',
        family: 'sonnet',
        provider: 'anthropic',
        contextWindow: 200000,
        description: 'Fast model',
        releaseDate: '2025-01-01',
        available: true,
      },
    ]);
    setModelsCache(testCache);

    const handler = messageHubData.handlers.get('models.list');
    expect(handler).toBeDefined();

    const result = (await handler!({ useCache: true }, {})) as {
      models: Array<{ id: string; display_name: string }>;
      cached: boolean;
    };

    expect(result.models).toHaveLength(1);
    expect(result.models[0].id).toBe('sonnet');
    expect(result.cached).toBe(true);
  });

  it('triggers fallback refresh when cache is empty and useCache is true', {
    timeout: 15_000,
  }, async () => {
    const getModels = mock(async () => [
      {
        id: 'test-refresh-model',
        name: 'Test Refresh',
        provider: 'test-refresh',
        contextWindow: 1000,
      } as ModelInfo,
    ]);
    getProviderRegistry().register({
      id: 'test-refresh',
      capabilities: { vision: false, functionCalling: true },
      displayName: 'Test Refresh',
      isAvailable: () => true,
      getModels,
      ownsModel: () => false,
      getModelForTier: () => undefined,
      buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: false }),
    } as unknown as Provider);
    const handler = messageHubData.handlers.get('models.list');

    const result = (await handler!({ useCache: true }, {})) as {
      models: Array<{ id: string; display_name: string }>;
      cached: boolean;
    };

    expect(result.models.length).toBeGreaterThan(0);
    expect(result.models.some((m) => m.id === 'test-refresh-model')).toBe(true);
    expect(getModels).toHaveBeenCalledTimes(1);
    expect(result.cached).toBe(false);
  });

  it('returns models with cached=false when forceRefresh is true', {
    timeout: 15_000,
  }, async () => {
    const stubModel = {
      id: 'stub-forced-model',
      name: 'Stub Forced',
      family: 'stub',
      provider: 'stub-forced-provider',
      contextWindow: 1000,
      description: '',
      releaseDate: '',
      available: true,
    } as ModelInfo;
    getProviderRegistry().register({
      id: 'stub-forced-provider',
      displayName: 'Stub Forced',
      capabilities: {
        streaming: false,
        extendedThinking: false,
        thinkingModes: 'off',
        maxContextWindow: 1000,
        functionCalling: false,
        vision: false,
      },
      isAvailable: () => true,
      getModels: async () => [stubModel],
      ownsModel: () => true,
      getModelForTier: () => undefined,
      buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: false }),
    } as Provider);

    const handler = messageHubData.handlers.get('models.list');

    const result = (await handler!({ forceRefresh: true }, {})) as {
      models: Array<{ id: string; display_name: string }>;
      cached: boolean;
    };

    expect(result.models.length).toBeGreaterThan(0);
    expect(result.cached).toBe(false);
  });

  it('returns models with cached=false when useCache is false', { timeout: 15_000 }, async () => {
    const stubModel = {
      id: 'stub-nocache-model',
      name: 'Stub NoCache',
      family: 'stub',
      provider: 'stub-nocache-provider',
      contextWindow: 1000,
      description: '',
      releaseDate: '',
      available: true,
    } as ModelInfo;
    getProviderRegistry().register({
      id: 'stub-nocache-provider',
      displayName: 'Stub NoCache',
      capabilities: {
        streaming: false,
        extendedThinking: false,
        thinkingModes: 'off',
        maxContextWindow: 1000,
        functionCalling: false,
        vision: false,
      },
      isAvailable: () => true,
      getModels: async () => [stubModel],
      ownsModel: () => true,
      getModelForTier: () => undefined,
      buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: false }),
    } as Provider);

    const handler = messageHubData.handlers.get('models.list');

    const result = (await handler!({ useCache: false }, {})) as {
      models: Array<{ id: string; display_name: string }>;
      cached: boolean;
    };

    expect(result.models.length).toBeGreaterThan(0);
    expect(result.cached).toBe(false);
  });

  it('emits providers.changed when a stranded refresh recovers a missing provider', {
    timeout: 15_000,
  }, async () => {
    const recoveredModel = {
      id: 'glm-5',
      name: 'GLM-5',
      family: 'glm',
      provider: 'glm-recovered',
      contextWindow: 200000,
      description: '',
      releaseDate: '',
      available: true,
    } as ModelInfo;
    getProviderRegistry().register({
      id: 'glm-recovered',
      displayName: 'GLM',
      capabilities: {
        streaming: false,
        extendedThinking: false,
        thinkingModes: 'off',
        maxContextWindow: 1000,
        functionCalling: false,
        vision: false,
      },
      isAvailable: () => true,
      getModels: async () => [recoveredModel],
      ownsModel: () => true,
      getModelForTier: () => undefined,
      buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: false }),
    } as Provider);

    setModelsCache(new Map([['global', [{ id: 'sonnet', provider: 'anthropic' } as ModelInfo]]]));

    const handler = messageHubData.handlers.get('models.list');
    const result = (await handler!({ useCache: true }, {})) as {
      models: Array<{ id: string }>;
    };

    expect(result.models.some((m) => m.id === 'glm-5')).toBe(true);
    expect(eventBus.publishAsync).toHaveBeenCalledWith('providers.changed', {
      sessionId: 'global',
    });
  });

  it('performs no further probe on cached models.list calls once upstream recovers, until a global cache clear', {
    timeout: 15_000,
  }, async () => {
    let upstreamUp = false;
    let getModelCalls = 0;
    const recoveredModel = {
      id: 'glm-5',
      name: 'GLM-5',
      family: 'glm',
      provider: 'glm-stranded-once',
      contextWindow: 200000,
      description: '',
      releaseDate: '',
      available: true,
    } as ModelInfo;
    getProviderRegistry().register({
      id: 'glm-stranded-once',
      displayName: 'GLM',
      capabilities: {
        streaming: false,
        extendedThinking: false,
        thinkingModes: 'off',
        maxContextWindow: 1000,
        functionCalling: false,
        vision: false,
      },
      isAvailable: () => true,
      getModels: async () => {
        getModelCalls++;
        if (!upstreamUp) throw new Error('Z.ai API key rejected (HTTP 401)');
        return [recoveredModel];
      },
      ownsModel: () => true,
      getModelForTier: () => undefined,
      buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: false }),
    } as Provider);

    setModelsCache(new Map([['global', [{ id: 'sonnet', provider: 'anthropic' } as ModelInfo]]]));

    const listModels = messageHubData.handlers.get('models.list')!;

    const first = (await listModels({ useCache: true }, {})) as {
      models: Array<{ id: string }>;
      cached: boolean;
    };
    expect(first.models.some((m) => m.id === 'glm-5')).toBe(false);
    expect(first.cached).toBe(false);
    expect(getModelCalls).toBe(1);

    upstreamUp = true;

    const second = (await listModels({ useCache: true }, {})) as {
      models: Array<{ id: string }>;
      cached: boolean;
    };
    expect(second.models.some((m) => m.id === 'glm-5')).toBe(false);
    expect(second.cached).toBe(true);
    expect(getModelCalls).toBe(1);

    clearModelsCache();

    const third = (await listModels({ useCache: true }, {})) as {
      models: Array<{ id: string }>;
      cached: boolean;
    };
    expect(third.models.some((m) => m.id === 'glm-5')).toBe(true);
    expect(third.cached).toBe(false);
    expect(getModelCalls).toBe(2);
  });

  describe('detectStrandedProviders', () => {
    function mockProvider(
      id: string,
      available: boolean | (() => boolean | Promise<boolean>)
    ): Provider {
      const isAvailable = typeof available === 'boolean' ? () => available : available;
      return {
        id,
        displayName: id,
        capabilities: {
          streaming: false,
          extendedThinking: false,
          thinkingModes: 'off',
          maxContextWindow: 1000,
          functionCalling: false,
          vision: false,
        },
        isAvailable,
        getModels: async () => [],
        ownsModel: () => false,
        getModelForTier: () => undefined,
        buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: false }),
      } as Provider;
    }

    const anthropicOnly: ModelInfo[] = [{ id: 'sonnet', provider: 'anthropic' } as ModelInfo];

    it('detects a registered+available provider missing from the cache', async () => {
      getProviderRegistry().register(mockProvider('stranded-avail', true));
      const stranded = await detectStrandedProviders(anthropicOnly);
      expect(stranded).toContain('stranded-avail');
    });

    it('skips providers already represented in the cache', async () => {
      getProviderRegistry().register(mockProvider('stranded-rep', true));
      const stranded = await detectStrandedProviders([
        { id: 'x', provider: 'stranded-rep' } as ModelInfo,
      ]);
      expect(stranded).not.toContain('stranded-rep');
    });

    it('skips providers configured with an empty curation', async () => {
      const registry = getProviderRegistry();
      registry.register(mockProvider('curated-empty', true));
      registry.setCuratedModels('curated-empty', []);

      const stranded = await detectStrandedProviders(anthropicOnly);

      expect(stranded).not.toContain('curated-empty');
    });

    it('skips unavailable providers', async () => {
      getProviderRegistry().register(mockProvider('stranded-unavail', false));
      const stranded = await detectStrandedProviders(anthropicOnly);
      expect(stranded).not.toContain('stranded-unavail');
    });

    it('does not re-probe a provider already attempted in this cache lifetime', async () => {
      getProviderRegistry().register(mockProvider('stranded-once', true));
      const first = await detectStrandedProviders(anthropicOnly);
      expect(first).toContain('stranded-once');
      const again = await detectStrandedProviders(anthropicOnly);
      expect(again).not.toContain('stranded-once');
    });

    it('does not re-probe a provider whose one-shot probe failed, even after upstream recovers', async () => {
      let upstreamUp = false;
      let probes = 0;
      getProviderRegistry().register(
        mockProvider('stranded-late', () => {
          probes++;
          return upstreamUp;
        })
      );
      const first = await detectStrandedProviders(anthropicOnly);
      expect(first).not.toContain('stranded-late');
      upstreamUp = true;
      const second = await detectStrandedProviders(anthropicOnly);
      expect(second).toEqual([]);
      expect(probes).toBe(1);
    });

    it('returns nothing when the cache already covers every provider', async () => {
      getProviderRegistry().register(mockProvider('stranded-covered', true));
      const stranded = await detectStrandedProviders([
        { id: 'x', provider: 'stranded-covered' } as ModelInfo,
      ]);
      expect(stranded).toEqual([]);
    });

    it('treats a provider whose isAvailable() never resolves as unavailable', async () => {
      getProviderRegistry().register(
        mockProvider('stranded-hang', () => new Promise<boolean>(() => {}))
      );
      const stranded = await detectStrandedProviders(anthropicOnly, 50);
      expect(stranded).not.toContain('stranded-hang');
    });

    it('claims providers before probing so concurrent calls do not duplicate-probe', async () => {
      let probeCount = 0;
      getProviderRegistry().register(
        mockProvider('stranded-claim', () => {
          probeCount++;
          return true;
        })
      );
      const first = detectStrandedProviders(anthropicOnly, 50);
      const second = detectStrandedProviders(anthropicOnly, 50);
      const [a, b] = await Promise.all([first, second]);
      expect(a).toContain('stranded-claim');
      expect(b).toEqual([]);
      expect(probeCount).toBe(1);
    });
  });

  describe('Session RPC Handlers — session.archive space eviction', () => {
    mock.module('../../../../src/lib/worktree-manager', () => ({
      WorktreeManager: class MockWorktreeManager {
        async getCommitsAhead() {
          return {
            hasCommitsAhead: true,
            commits: [{ hash: 'h1', message: 'wip', author: 'a', date: 'd' }],
            baseBranch: 'main',
          };
        }
      },
    }));

    let messageHubData: ReturnType<typeof createMockMessageHub>;
    let eventBus: ReturnType<typeof createMockInternalEventBus>;
    let removeSessionMock: ReturnType<typeof mock>;
    let archiveResourcesMock: ReturnType<typeof mock>;
    let sessionManager: SessionManager;

    beforeEach(async () => {
      messageHubData = createMockMessageHub();
      eventBus = createMockInternalEventBus();
      removeSessionMock = mock(async () => ({ id: 'space-1', sessionIds: [] }));
      archiveResourcesMock = mock(async () => undefined);

      sessionManager = {
        getSessionAsync: mock(async () => ({
          getSessionData: () => ({
            id: 'sess-1',
            status: 'active',
            context: { spaceId: 'space-1', roomId: 'room-1' },
            worktree: { branch: 'feature', worktreePath: '/wt', mainRepoPath: '/repo' },
          }),
        })),
        getSessionForControl: mock(async () => ({
          getSessionData: () => ({
            id: 'sess-1',
            status: 'active',
            context: { spaceId: 'space-1', roomId: 'room-1' },
            worktree: { branch: 'feature', worktreePath: '/wt', mainRepoPath: '/repo' },
          }),
        })),
        getSessionFromDB: mock(() => ({
          id: 'sess-1',
          status: 'active',
          context: { spaceId: 'space-1', roomId: 'room-1' },
          worktree: { branch: 'feature', worktreePath: '/wt', mainRepoPath: '/repo' },
        })),
        archiveSessionResources: archiveResourcesMock,
      } as unknown as SessionManager;

      const spaceManager = { removeSession: removeSessionMock } as unknown as SpaceManager;

      const { setupSessionHandlers } = await import(
        '../../../../src/lib/rpc-handlers/session-handlers'
      );
      setupSessionHandlers(messageHubData.hub, sessionManager, eventBus, spaceManager);
    });

    it('does NOT evict a space session when the archive probe requires confirmation', async () => {
      const handler = messageHubData.handlers.get('session.archive');
      expect(handler).toBeDefined();

      const result = (await handler!({ sessionId: 'sess-1', confirmed: false }, {})) as {
        success: boolean;
        requiresConfirmation: boolean;
      };

      expect(result.success).toBe(false);
      expect(result.requiresConfirmation).toBe(true);
      expect(removeSessionMock).not.toHaveBeenCalled();
      expect(archiveResourcesMock).not.toHaveBeenCalled();
    });

    it('asks for commit confirmation when a cascaded clone has commits ahead', async () => {
      const resolveClones = mock(async () => null);
      const hub = createMockMessageHub();
      const { setupSessionHandlers } = await import(
        '../../../../src/lib/rpc-handlers/session-handlers'
      );
      const sessionManager = {
        getSessionFromDB: mock(() => ({ id: 'sess-1', status: 'active', context: {} })),
        archiveSessionResources: archiveResourcesMock,
      } as unknown as SessionManager;
      setupSessionHandlers(hub.hub, sessionManager, eventBus, {} as SpaceManager, undefined, {
        ensureSession: async () => ({
          kind: 'unresolved',
          reason: 'session_resolution_unavailable',
        }),
        resolveClones,
        listClones: (parentId) =>
          parentId === 'sess-1'
            ? [
                {
                  id: 'c1',
                  worktree: { branch: 'clone', worktreePath: '/wt-c', mainRepoPath: '/repo' },
                } as never,
              ]
            : [],
      });
      const handler = hub.handlers.get('session.archive')!;

      const refused = (await handler(
        { sessionId: 'sess-1', confirmed: false, children: 'cascade' },
        {}
      )) as { success: boolean; requiresConfirmation: boolean };
      expect(refused).toMatchObject({ success: false, requiresConfirmation: true });
      expect(archiveResourcesMock).not.toHaveBeenCalled();
      expect(resolveClones).not.toHaveBeenCalled();

      const done = (await handler(
        { sessionId: 'sess-1', confirmed: true, children: 'cascade' },
        {}
      )) as { success: boolean };
      expect(done.success).toBe(true);
    });

    it('refuses to archive or delete an agent primary session', async () => {
      const hub = createMockMessageHub();
      const { setupSessionHandlers } = await import(
        '../../../../src/lib/rpc-handlers/session-handlers'
      );
      const deleteResourcesMock = mock(async () => {});
      const sessionManager = {
        getSessionFromDB: mock(() => ({ id: 'sess-1', status: 'active', context: {} })),
        getSession: mock(() => null),
        archiveSessionResources: archiveResourcesMock,
        deleteSessionResources: deleteResourcesMock,
      } as unknown as SessionManager;
      setupSessionHandlers(hub.hub, sessionManager, eventBus, {} as SpaceManager, undefined, {
        ensureSession: async () => ({
          kind: 'unresolved',
          reason: 'session_resolution_unavailable',
        }),
        primaryAgentFor: (sessionId) =>
          sessionId === 'sess-1' ? { id: 'agent-1', displayName: 'Scout' } : null,
      });

      const archived = await hub.handlers.get('session.archive')!(
        { sessionId: 'sess-1', confirmed: true },
        {}
      );
      const deleted = await hub.handlers.get('session.delete')!({ sessionId: 'sess-1' }, {});

      const refusal = {
        success: false,
        reason: 'agent_primary_session',
        agentId: 'agent-1',
        agentName: 'Scout',
      };
      expect(archived).toEqual(refusal);
      expect(deleted).toEqual(refusal);
      expect(archiveResourcesMock).not.toHaveBeenCalled();
      expect(deleteResourcesMock).not.toHaveBeenCalled();
    });

    it('refuses to archive or delete a session that runs an active goal', async () => {
      const hub = createMockMessageHub();
      const { setupSessionHandlers } = await import(
        '../../../../src/lib/rpc-handlers/session-handlers'
      );
      const deleteResourcesMock = mock(async () => {});
      const resolveClones = mock(async () => null);
      const sessionManager = {
        getSessionFromDB: mock(() => ({
          id: 'goal-1',
          title: 'Goal: Grow',
          status: 'active',
          context: {},
        })),
        getSession: mock(() => null),
        archiveSessionResources: archiveResourcesMock,
        deleteSessionResources: deleteResourcesMock,
      } as unknown as SessionManager;
      setupSessionHandlers(hub.hub, sessionManager, eventBus, {} as SpaceManager, undefined, {
        ensureSession: async () => ({
          kind: 'unresolved',
          reason: 'session_resolution_unavailable',
        }),
        resolveClones,
        runsGoal: (sessionId) => sessionId === 'goal-1',
      });

      const archived = await hub.handlers.get('session.archive')!(
        { sessionId: 'goal-1', confirmed: true },
        {}
      );
      const deleted = await hub.handlers.get('session.delete')!({ sessionId: 'goal-1' }, {});

      const refusal = {
        success: false,
        reason: 'owns_goals',
        clones: [{ id: 'goal-1', title: 'Goal: Grow' }],
      };
      expect(archived).toEqual(refusal);
      expect(deleted).toEqual(refusal);
      expect(resolveClones).not.toHaveBeenCalled();
      expect(archiveResourcesMock).not.toHaveBeenCalled();
      expect(deleteResourcesMock).not.toHaveBeenCalled();
    });

    it('refuses to archive a parent with clones until a choice is made, then passes it on', async () => {
      const resolveClones = mock(async (_id: string, choice?: string) =>
        choice
          ? null
          : {
              accepted: false as const,
              reason: 'has_clones' as const,
              clones: [{ id: 'c1', title: 'Clone' }],
            }
      );
      const hub = createMockMessageHub();
      const { setupSessionHandlers } = await import(
        '../../../../src/lib/rpc-handlers/session-handlers'
      );
      const sessionManager = {
        getSessionFromDB: mock(() => ({ id: 'sess-1', status: 'active', context: {} })),
        archiveSessionResources: archiveResourcesMock,
      } as unknown as SessionManager;
      setupSessionHandlers(hub.hub, sessionManager, eventBus, {} as SpaceManager, undefined, {
        ensureSession: async () => ({
          kind: 'unresolved',
          reason: 'session_resolution_unavailable',
        }),
        resolveClones,
      });
      const handler = hub.handlers.get('session.archive')!;

      const refused = (await handler({ sessionId: 'sess-1', confirmed: true }, {})) as Record<
        string,
        unknown
      >;
      expect(refused).toMatchObject({ success: false, reason: 'has_clones' });
      expect(archiveResourcesMock).not.toHaveBeenCalled();

      const done = (await handler(
        { sessionId: 'sess-1', confirmed: true, children: 'cascade' },
        {}
      )) as { success: boolean };
      expect(done.success).toBe(true);
      expect(resolveClones).toHaveBeenLastCalledWith('sess-1', 'cascade', 'archive');
      expect(archiveResourcesMock).toHaveBeenCalledTimes(1);
    });

    it('evicts the space session only after archive succeeds', async () => {
      const handler = messageHubData.handlers.get('session.archive');
      expect(handler).toBeDefined();

      const result = (await handler!({ sessionId: 'sess-1', confirmed: true }, {})) as {
        success: boolean;
        requiresConfirmation: boolean;
      };

      expect(result.success).toBe(true);
      expect(archiveResourcesMock).toHaveBeenCalledWith('sess-1', 'ui_session_archive');
      expect(removeSessionMock).toHaveBeenCalledWith('space-1', 'sess-1');
    });

    it('archives a session that names a space when Space is not loaded', async () => {
      const hub = createMockMessageHub();
      const { setupSessionHandlers } = await import(
        '../../../../src/lib/rpc-handlers/session-handlers'
      );
      setupSessionHandlers(hub.hub, sessionManager, eventBus);

      const result = (await hub.handlers.get('session.archive')!(
        { sessionId: 'sess-1', confirmed: true },
        {}
      )) as { success: boolean };

      expect(result.success).toBe(true);
      expect(archiveResourcesMock).toHaveBeenCalledWith('sess-1', 'ui_session_archive');
      expect(removeSessionMock).not.toHaveBeenCalled();
    });
  });

  describe('Session RPC Handlers — session.messages.promotePending (v2)', () => {
    let messageHubData: ReturnType<typeof createMockMessageHub>;
    let eventBus: ReturnType<typeof createMockInternalEventBus>;
    let db: Database;
    let jobQueue: JobQueueRepository;

    beforeEach(async () => {
      messageHubData = createMockMessageHub();
      eventBus = createMockInternalEventBus();

      db = new Database(':memory:');
      db.exec(`
        CREATE TABLE sdk_messages (
          id TEXT PRIMARY KEY, session_id TEXT, message_type TEXT, message_subtype TEXT,
          sdk_message TEXT, timestamp TEXT, send_status TEXT, origin TEXT,
          is_renderable INTEGER DEFAULT 1, is_terminal INTEGER DEFAULT 0,
          conversation_turn_index INTEGER, parent_tool_use_id TEXT, task_id TEXT,
          sdk_uuid TEXT, replacement_metadata_normalized INTEGER DEFAULT 0,
          consumed_seq INTEGER
        );
        CREATE TABLE job_queue (
          id TEXT PRIMARY KEY, queue TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending', payload TEXT NOT NULL DEFAULT '{}',
          result TEXT, error TEXT, priority INTEGER NOT NULL DEFAULT 0,
          max_retries INTEGER NOT NULL DEFAULT 3, retry_count INTEGER NOT NULL DEFAULT 0,
          run_at INTEGER NOT NULL, created_at INTEGER NOT NULL, started_at INTEGER,
          heartbeat_at INTEGER, completed_at INTEGER
        );
      `);
      runMigration418(db);
      jobQueue = new JobQueueRepository(db as never);
      db.prepare(
        `INSERT INTO sdk_messages (id, session_id, message_type, sdk_message, timestamp, send_status, sdk_uuid)
         VALUES (?, ?, 'user', ?, ?, 'deferred', ?)`
      ).run(
        'db-1',
        'sess-1',
        JSON.stringify({
          type: 'user',
          uuid: 'promote-me',
          message: { role: 'user', content: 'next turn' },
        }),
        new Date().toISOString(),
        'promote-me'
      );

      const dbFacade = {
        getMessageByStatusAndDbId: (_sid: string, status: string, dbId: string) => {
          const row = db
            .prepare(
              `SELECT id AS dbId, sdk_message, timestamp FROM sdk_messages WHERE session_id = ? AND send_status = ? AND id = ?`
            )
            .get('sess-1', status, dbId) as
            | {
                dbId: string;
                sdk_message: string;
                timestamp: string;
              }
            | undefined;
          return row ? { ...JSON.parse(row.sdk_message), dbId: row.dbId, timestamp: 0 } : undefined;
        },
        updateMessageStatus: (ids: string[], status: string) =>
          db
            .prepare(
              `UPDATE sdk_messages SET send_status = ? WHERE id IN (${ids.map(() => '?').join(',')})`
            )
            .run(status, ...ids),
        getDatabase: () => db,
        getSDKMessageRepo: () => ({
          transitionMessageSendStatus: () => false,
        }),
        getJobQueueRepo: () => jobQueue,
      };
      const sessionManager = {
        getSessionAsync: mock(async () => ({
          getSessionData: () => ({ id: 'sess-1', status: 'active' }),
          startQueryAndEnqueue: mock(async () => {}),
          stateManager: {
            setQueuedIfIdle: mock(async () => false),
            getState: () => ({ status: 'idle' }),
          },
        })),
        getSessionForControl: mock(async () => ({
          getSessionData: () => ({ id: 'sess-1', status: 'active' }),
          startQueryAndEnqueue: mock(async () => {}),
          stateManager: {
            setQueuedIfIdle: mock(async () => false),
            getState: () => ({ status: 'idle' }),
          },
        })),
        getDatabase: () => dbFacade,
      } as unknown as SessionManager;

      const { setupSessionHandlers } = await import(
        '../../../../src/lib/rpc-handlers/session-handlers'
      );
      setupSessionHandlers(messageHubData.hub, sessionManager, eventBus, {
        removeSession: mock(async () => ({ id: '', sessionIds: [] })),
      } as unknown as SpaceManager);
    });

    afterEach(() => {
      db.close();
    });

    it('routes the promoted message through the outbox activation (durable owner) under v2', async () => {
      const handler = messageHubData.handlers.get('session.messages.promotePending');
      expect(handler).toBeDefined();

      const result = (await handler!({ sessionId: 'sess-1', messageDbId: 'db-1' }, {})) as {
        promoted: boolean;
      };
      expect(result.promoted).toBe(true);

      const row = db.prepare(`SELECT send_status FROM sdk_messages WHERE id = ?`).get('db-1') as {
        send_status: string;
      };
      expect(row.send_status).toBe('enqueued');
      const payload = db
        .prepare(
          `SELECT payload FROM job_queue WHERE queue = ? AND json_extract(payload, '$.messageUuid') = ?`
        )
        .get(MESSAGE_DELIVERY, 'promote-me') as { payload: string };
      expect(JSON.parse(payload.payload)).toMatchObject({
        sessionId: 'sess-1',
        messageUuid: 'promote-me',
        released: true,
      });
    });
  });

  describe('Session RPC Handlers — session.messages.retry (v2)', () => {
    let messageHubData: ReturnType<typeof createMockMessageHub>;
    let eventBus: ReturnType<typeof createMockInternalEventBus>;
    let db: Database;
    let jobQueue: JobQueueRepository;
    let sessionStatus: string;
    let hydrateSpy: ReturnType<typeof mock>;
    let controlSpy: ReturnType<typeof mock>;

    beforeEach(async () => {
      messageHubData = createMockMessageHub();
      eventBus = createMockInternalEventBus();
      sessionStatus = 'active';

      db = new Database(':memory:');
      db.exec(`
        CREATE TABLE sdk_messages (
          id TEXT PRIMARY KEY, session_id TEXT, message_type TEXT, message_subtype TEXT,
          sdk_message TEXT, timestamp TEXT, send_status TEXT, origin TEXT,
          is_renderable INTEGER DEFAULT 1, is_terminal INTEGER DEFAULT 0,
          conversation_turn_index INTEGER, parent_tool_use_id TEXT, task_id TEXT,
          sdk_uuid TEXT, replacement_metadata_normalized INTEGER DEFAULT 0,
          consumed_seq INTEGER
        );
        CREATE TABLE job_queue (
          id TEXT PRIMARY KEY, queue TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending', payload TEXT NOT NULL DEFAULT '{}',
          result TEXT, error TEXT, priority INTEGER NOT NULL DEFAULT 0,
          max_retries INTEGER NOT NULL DEFAULT 3, retry_count INTEGER NOT NULL DEFAULT 0,
          run_at INTEGER NOT NULL, created_at INTEGER NOT NULL, started_at INTEGER,
          heartbeat_at INTEGER, completed_at INTEGER
        );
      `);
      runMigration418(db);
      jobQueue = new JobQueueRepository(db as never);
      const sdkRepo = new SDKMessageRepository(db);
      db.prepare(
        `INSERT INTO sdk_messages (id, session_id, message_type, sdk_message, timestamp, send_status, sdk_uuid)
         VALUES (?, ?, 'user', ?, ?, 'failed', ?)`
      ).run(
        'db-failed',
        'sess-1',
        JSON.stringify({
          type: 'user',
          uuid: 'retry-me',
          message: { role: 'user', content: 'please retry' },
        }),
        new Date().toISOString(),
        'retry-me'
      );

      const dbFacade = {
        getMessageByStatusAndDbId: (_sid: string, status: string, dbId: string) => {
          const row = db
            .prepare(
              `SELECT id AS dbId, sdk_message, timestamp FROM sdk_messages WHERE session_id = ? AND send_status = ? AND id = ?`
            )
            .get('sess-1', status, dbId) as
            | {
                dbId: string;
                sdk_message: string;
                timestamp: string;
              }
            | undefined;
          return row ? { ...JSON.parse(row.sdk_message), dbId: row.dbId, timestamp: 0 } : undefined;
        },
        updateMessageStatus: (ids: string[], status: string) =>
          db
            .prepare(
              `UPDATE sdk_messages SET send_status = ? WHERE id IN (${ids.map(() => '?').join(',')})`
            )
            .run(status, ...ids),
        getJobQueueRepo: () => jobQueue,
        getDatabase: () => db,
        getSession: (sid: string) => ({ id: sid, status: sessionStatus }),
        getSDKMessageRepo: () => sdkRepo,
      };
      const agentSession = {
        getSessionData: () => ({ id: 'sess-1', status: 'active' }),
        startQueryAndEnqueue: mock(async () => {}),
        stateManager: {
          setQueuedIfIdle: mock(async () => false),
          getState: () => ({ status: 'idle' }),
        },
      };
      hydrateSpy = mock(async () => agentSession);
      controlSpy = mock(async () => agentSession);
      const sessionManager = {
        getSessionAsync: hydrateSpy,
        getSessionForControl: controlSpy,
        getDatabase: () => dbFacade,
      } as unknown as SessionManager;

      const { setupSessionHandlers } = await import(
        '../../../../src/lib/rpc-handlers/session-handlers'
      );
      setupSessionHandlers(messageHubData.hub, sessionManager, eventBus, {
        removeSession: mock(async () => ({ id: '', sessionIds: [] })),
      } as unknown as SpaceManager);
    });

    afterEach(() => {
      db.close();
    });

    it('reopens the failed row and re-arms a durable turn job through the outbox', async () => {
      const handler = messageHubData.handlers.get('session.messages.retry');
      expect(handler).toBeDefined();

      const result = (await handler!({ sessionId: 'sess-1', messageDbId: 'db-failed' }, {})) as {
        retried: boolean;
      };
      expect(result.retried).toBe(true);

      const row = db
        .prepare(`SELECT send_status FROM sdk_messages WHERE id = ?`)
        .get('db-failed') as { send_status: string };
      expect(row.send_status).toBe('enqueued');
      const payload = db
        .prepare(
          `SELECT payload FROM job_queue WHERE queue = ? AND json_extract(payload, '$.messageUuid') = ?`
        )
        .get(MESSAGE_DELIVERY, 'retry-me') as { payload: string };
      expect(JSON.parse(payload.payload)).toMatchObject({
        sessionId: 'sess-1',
        messageUuid: 'retry-me',
        released: true,
      });
    });

    it('returns retried:false for a non-failed message (nothing to reopen)', async () => {
      const result = (await messageHubData.handlers.get('session.messages.retry')!(
        { sessionId: 'sess-1', messageDbId: 'does-not-exist' },
        {}
      )) as { retried: boolean };
      expect(result.retried).toBe(false);
    });

    it('rejects retries for a terminal session (archived/ended) without reopening or hydrating (Codex #5 + P2)', async () => {
      for (const terminalStatus of ['archived', 'ended'] as const) {
        sessionStatus = terminalStatus;
        hydrateSpy.mockClear();
        const result = (await messageHubData.handlers.get('session.messages.retry')!(
          { sessionId: 'sess-1', messageDbId: 'db-failed' },
          {}
        )) as { retried: boolean };
        expect(result.retried).toBe(false);
        expect(hydrateSpy).not.toHaveBeenCalled();
        const row = db
          .prepare(`SELECT send_status FROM sdk_messages WHERE id = ?`)
          .get('db-failed') as { send_status: string };
        expect(row.send_status).toBe('failed');
      }
    });

    it('leaves the row failed when session resolution rejects before any mutation', async () => {
      controlSpy.mockRejectedValueOnce(new Error('hydrate failed'));

      await expect(
        messageHubData.handlers.get('session.messages.retry')!(
          { sessionId: 'sess-1', messageDbId: 'db-failed' },
          {}
        )
      ).rejects.toThrow('hydrate failed');

      const row = db
        .prepare(`SELECT send_status FROM sdk_messages WHERE id = ?`)
        .get('db-failed') as { send_status: string };
      expect(row.send_status).toBe('failed');
    });

    it('leaves the row failed when session resolution returns null before any mutation', async () => {
      controlSpy.mockResolvedValueOnce(null);

      await expect(
        messageHubData.handlers.get('session.messages.retry')!(
          { sessionId: 'sess-1', messageDbId: 'db-failed' },
          {}
        )
      ).rejects.toThrow('Session not found');

      const row = db
        .prepare(`SELECT send_status FROM sdk_messages WHERE id = ?`)
        .get('db-failed') as { send_status: string };
      expect(row.send_status).toBe('failed');
    });

    it('keeps the committed retry when the post-commit status broadcast rejects', async () => {
      eventBus.publish = mock(async (event: string) => {
        if (event === 'messages.statusChanged') throw new Error('subscriber rejected');
        return { delivered: 0, failures: [] };
      });

      const result = (await messageHubData.handlers.get('session.messages.retry')!(
        { sessionId: 'sess-1', messageDbId: 'db-failed' },
        {}
      )) as { retried: boolean };

      expect(result.retried).toBe(true);
      const row = db
        .prepare(`SELECT send_status FROM sdk_messages WHERE id = ?`)
        .get('db-failed') as { send_status: string };
      expect(row.send_status).toBe('enqueued');
      const job = db
        .prepare(
          `SELECT COUNT(*) AS n FROM job_queue WHERE queue = ? AND json_extract(payload, '$.messageUuid') = ?`
        )
        .get(MESSAGE_DELIVERY, 'retry-me') as { n: number };
      expect(job.n).toBe(1);
    });
  });
});

describe('Session RPC Handlers — session.update voice adoption', () => {
  let messageHubData: ReturnType<typeof createMockMessageHub>;
  let eventBus: ReturnType<typeof createMockInternalEventBus>;
  let sessionManager: {
    getSession: ReturnType<typeof mock>;
    getSessionFromDB: ReturnType<typeof mock>;
    updateSession: ReturnType<typeof mock>;
  };
  let existingPending: string | null;
  let existingDraft: string | null;
  let sessionExists: boolean;

  beforeEach(async () => {
    messageHubData = createMockMessageHub();
    eventBus = createMockInternalEventBus();
    existingPending = null;
    existingDraft = null;
    sessionExists = true;
    sessionManager = {
      getSession: mock(() => null),
      getSessionFromDB: mock(() =>
        sessionExists
          ? {
              id: 's1',
              metadata: {
                inputDraft: existingDraft,
                inputDraftVoicePending: existingPending,
              },
            }
          : null
      ),
      updateSession: mock(async () => {}),
    } as unknown as SessionManager;

    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(messageHubData.hub, sessionManager, eventBus, {} as SpaceManager);
  });

  it('clears the staged transcript when the write contains it (adoption)', async () => {
    existingPending = 'the voice text';
    const handler = messageHubData.handlers.get('session.update');
    await handler!({ sessionId: 's1', metadata: { inputDraft: 'my edits the voice text' } }, {});
    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', {
      metadata: { inputDraft: 'my edits the voice text', inputDraftVoicePending: null },
    });
  });

  it('keeps the staged transcript when the write lacks it (cross-tab safety)', async () => {
    existingPending = 'the voice text';
    const handler = messageHubData.handlers.get('session.update');
    await handler!({ sessionId: 's1', metadata: { inputDraft: 'unaware tab typing' } }, {});
    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', {
      metadata: { inputDraft: 'unaware tab typing' },
    });
  });

  it('adopts across a CJK composition boundary', async () => {
    existingPending = '世界';
    const handler = messageHubData.handlers.get('session.update');
    await handler!({ sessionId: 's1', metadata: { inputDraft: '你好世界' } }, {});
    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', {
      metadata: { inputDraft: '你好世界', inputDraftVoicePending: null },
    });
  });

  it('clears typing only on an empty write while a draft was staged', async () => {
    existingPending = 'voice';
    existingDraft = 'typing';
    const handler = messageHubData.handlers.get('session.update');
    await handler!({ sessionId: 's1', metadata: { inputDraft: null } }, {});
    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', {
      metadata: { inputDraft: null },
    });
  });

  it('keeps an UNSEEN staged transcript on an empty write over an already-empty draft', async () => {
    existingPending = 'voice';
    existingDraft = null;
    const handler = messageHubData.handlers.get('session.update');
    await handler!({ sessionId: 's1', metadata: { inputDraft: null } }, {});
    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', {
      metadata: { inputDraft: null },
    });
    expect(sessionManager.updateSession).toHaveBeenCalledTimes(1);
  });

  it('treats a whitespace-only write as a typing clear that keeps the staging', async () => {
    existingPending = 'voice';
    existingDraft = null;
    const handler = messageHubData.handlers.get('session.update');
    await handler!({ sessionId: 's1', metadata: { inputDraft: '   ' } }, {});
    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', {
      metadata: { inputDraft: '   ' },
    });
  });

  it('acknowledges with success only — no version or folded-value protocol', async () => {
    existingPending = 'voice';
    const handler = messageHubData.handlers.get('session.update');
    const result = (await handler!(
      { sessionId: 's1', metadata: { inputDraft: 'has voice' } },
      {}
    )) as Record<string, unknown>;
    expect(result).toEqual({ success: true });
  });

  it('leaves the staged transcript untouched on a metadata-only write (no inputDraft key)', async () => {
    existingPending = 'voice';
    existingDraft = 'typing';
    const handler = messageHubData.handlers.get('session.update');
    await handler!({ sessionId: 's1', metadata: { title: 'New title' } }, {});
    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', {
      metadata: { title: 'New title' },
    });
  });

  it('consumes a MID-STRING coincidental containment (the documented trade-off)', async () => {
    existingPending = 'ok';
    existingDraft = 'typed';
    const handler = messageHubData.handlers.get('session.update');
    await handler!({ sessionId: 's1', metadata: { inputDraft: 'looks ok to me' } }, {});
    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', {
      metadata: { inputDraft: 'looks ok to me', inputDraftVoicePending: null },
    });
  });

  it('adopts a trailing-whitespace transcript through a trimmed save', async () => {
    existingPending = 'hello';
    existingDraft = 'typed';
    const handler = messageHubData.handlers.get('session.update');
    await handler!({ sessionId: 's1', metadata: { inputDraft: 'typed hello' } }, {});
    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', {
      metadata: { inputDraft: 'typed hello', inputDraftVoicePending: null },
    });
  });

  it('adopts a LEGACY untrimmed pending (staged by a pre-PR daemon) through a trimmed save', async () => {
    existingPending = 'hello ';
    existingDraft = 'typed';
    const handler = messageHubData.handlers.get('session.update');
    await handler!({ sessionId: 's1', metadata: { inputDraft: 'typed hello' } }, {});
    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', {
      metadata: { inputDraft: 'typed hello', inputDraftVoicePending: null },
    });
  });

  it('no longer registers the retired reconciliation RPCs', async () => {
    expect(messageHubData.handlers.get('session.stripVoiceBaseline')).toBeUndefined();
    expect(messageHubData.handlers.get('session.mergeVoiceDraftBackup')).toBeUndefined();
  });
});

describe('Session RPC Handlers — session.update model curation', () => {
  let messageHubData: ReturnType<typeof createMockMessageHub>;
  let eventBus: ReturnType<typeof createMockInternalEventBus>;
  let updateSession: ReturnType<typeof mock>;
  let existingModel: string;
  let existingProvider: string | undefined;

  const anthropicModels = [
    { id: 'sonnet', name: 'Sonnet', alias: 'sonnet', provider: 'anthropic', contextWindow: 200000 },
    { id: 'opus', name: 'Opus', alias: 'opus', provider: 'anthropic', contextWindow: 200000 },
    { id: 'haiku', name: 'Haiku', alias: 'haiku', provider: 'anthropic', contextWindow: 200000 },
    {
      id: 'opus',
      name: 'Opus via Copilot',
      alias: 'opus',
      provider: 'anthropic-copilot',
      contextWindow: 128000,
    },
    {
      id: 'copilot-sonnet',
      name: 'Copilot Sonnet',
      alias: 'copilot-sonnet',
      provider: 'anthropic-copilot',
      contextWindow: 128000,
    },
    {
      id: 'gpt-5.4',
      name: 'GPT 5.4',
      alias: 'gpt-5.4',
      provider: 'anthropic-codex',
      contextWindow: 400000,
    },
  ] as ModelInfo[];

  beforeEach(async () => {
    messageHubData = createMockMessageHub();
    eventBus = createMockInternalEventBus();
    existingModel = 'sonnet';
    existingProvider = 'anthropic';
    updateSession = mock(async () => {});

    setModelsCache(new Map());
    resetProviderRegistry();
    resetProviderFactory();

    const sessionManager = {
      getSession: mock(() => null),
      getSessionFromDB: mock(() => ({
        id: 's1',
        config: { model: existingModel, provider: existingProvider },
      })),
      getDatabase: () => ({ providers: { getProviderByProviderId: () => null } }),
      updateSession,
    } as unknown as SessionManager;

    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(messageHubData.hub, sessionManager, eventBus, {} as SpaceManager);
  });

  afterEach(() => {
    setModelsCache(new Map());
    resetProviderRegistry();
    resetProviderFactory();
  });

  it('rejects a config.model write that moves the session onto a curated-out model', async () => {
    getProviderRegistry().setCuratedModels('anthropic', [{ id: 'sonnet' }, { id: 'haiku' }]);
    setModelsCache(new Map([['global', anthropicModels]]));

    const handler = messageHubData.handlers.get('session.update');
    await expect(handler!({ sessionId: 's1', config: { model: 'opus' } }, {})).rejects.toThrow(
      "Model 'opus' is curated out for provider 'anthropic'"
    );

    expect(updateSession).not.toHaveBeenCalled();
  });

  it('allows changing to a curated-in model', async () => {
    getProviderRegistry().setCuratedModels('anthropic', [{ id: 'sonnet' }, { id: 'haiku' }]);
    setModelsCache(new Map([['global', anthropicModels]]));

    const handler = messageHubData.handlers.get('session.update');
    await handler!({ sessionId: 's1', config: { model: 'haiku' } }, {});

    expect(updateSession).toHaveBeenCalledWith('s1', { config: { model: 'haiku' } });
  });

  it('allows rewriting the pinned session model verbatim on a curated-out session', async () => {
    getProviderRegistry().setCuratedModels('anthropic', [{ id: 'sonnet' }]);
    setModelsCache(new Map([['global', anthropicModels]]));
    existingModel = 'opus';

    const handler = messageHubData.handlers.get('session.update');
    await handler!({ sessionId: 's1', config: { model: 'opus', maxTokens: 123 } }, {});

    expect(updateSession).toHaveBeenCalledWith('s1', {
      config: { model: 'opus', maxTokens: 123 },
    });
  });

  it('rejects moving a pinned session onto a different curated-out model', async () => {
    getProviderRegistry().setCuratedModels('anthropic', [{ id: 'sonnet' }]);
    setModelsCache(new Map([['global', anthropicModels]]));
    existingModel = 'opus';

    const handler = messageHubData.handlers.get('session.update');
    await expect(handler!({ sessionId: 's1', config: { model: 'haiku' } }, {})).rejects.toThrow(
      "Model 'haiku' is curated out for provider 'anthropic'"
    );

    expect(updateSession).not.toHaveBeenCalled();
  });

  it('allows metadata-only writes on a curated-out session', async () => {
    getProviderRegistry().setCuratedModels('anthropic', [{ id: 'sonnet' }]);
    setModelsCache(new Map([['global', anthropicModels]]));
    existingModel = 'opus';

    const handler = messageHubData.handlers.get('session.update');
    await handler!({ sessionId: 's1', metadata: { title: 'Pinned' } }, {});

    expect(updateSession).toHaveBeenCalledWith('s1', { metadata: { title: 'Pinned' } });
  });

  it('rejects an unknown model write under a curated provider, mirroring create', async () => {
    getProviderRegistry().setCuratedModels('anthropic', [{ id: 'sonnet' }]);
    setModelsCache(new Map([['global', anthropicModels]]));

    const handler = messageHubData.handlers.get('session.update');
    await expect(
      handler!({ sessionId: 's1', config: { model: 'claude-future-model' } }, {})
    ).rejects.toThrow("Model 'claude-future-model' is curated out for provider 'anthropic'");

    expect(updateSession).not.toHaveBeenCalled();
  });

  it('allows an unknown model write whose ID is a curated entry', async () => {
    getProviderRegistry().setCuratedModels('anthropic', [
      { id: 'sonnet' },
      { id: 'claude-future-model' },
    ]);
    setModelsCache(new Map([['global', anthropicModels]]));

    const handler = messageHubData.handlers.get('session.update');
    await handler!({ sessionId: 's1', config: { model: 'claude-future-model' } }, {});

    expect(updateSession).toHaveBeenCalledWith('s1', { config: { model: 'claude-future-model' } });
  });

  it('keeps config.model writes ungated when no curation is configured', async () => {
    setModelsCache(new Map([['global', anthropicModels]]));

    const handler = messageHubData.handlers.get('session.update');
    await handler!({ sessionId: 's1', config: { model: 'opus' } }, {});

    expect(updateSession).toHaveBeenCalledWith('s1', { config: { model: 'opus' } });
  });

  it('rejects a provider-only change that pairs the kept model with a provider that curates it out', async () => {
    getProviderRegistry().setCuratedModels('anthropic', [{ id: 'sonnet' }, { id: 'haiku' }]);
    getProviderRegistry().setCuratedModels('anthropic-copilot', [{ id: 'copilot-sonnet' }]);
    setModelsCache(new Map([['global', anthropicModels]]));
    existingModel = 'opus';

    const handler = messageHubData.handlers.get('session.update');
    await expect(
      handler!({ sessionId: 's1', config: { provider: 'anthropic-copilot' } }, {})
    ).rejects.toThrow("Model 'opus' is curated out for provider 'anthropic-copilot'");

    expect(updateSession).not.toHaveBeenCalled();
  });

  it('allows a provider-only change when the kept model is curated in for the new provider', async () => {
    getProviderRegistry().setCuratedModels('anthropic', [{ id: 'sonnet' }, { id: 'haiku' }]);
    getProviderRegistry().setCuratedModels('anthropic-copilot', [{ id: 'opus' }]);
    setModelsCache(new Map([['global', anthropicModels]]));
    existingModel = 'opus';

    const handler = messageHubData.handlers.get('session.update');
    await handler!({ sessionId: 's1', config: { provider: 'anthropic-copilot' } }, {});

    expect(updateSession).toHaveBeenCalledWith('s1', { config: { provider: 'anthropic-copilot' } });
  });

  it('rejects a curated-out model write on a session with no stored provider', async () => {
    getProviderRegistry().setCuratedModels('anthropic', [{ id: 'sonnet' }, { id: 'haiku' }]);
    setModelsCache(new Map([['global', anthropicModels]]));
    existingModel = 'sonnet';
    existingProvider = undefined;

    const handler = messageHubData.handlers.get('session.update');
    await expect(handler!({ sessionId: 's1', config: { model: 'opus' } }, {})).rejects.toThrow(
      "Model 'opus' is curated out for provider 'anthropic'"
    );

    expect(updateSession).not.toHaveBeenCalled();
  });

  it('allows a verbatim model rewrite on a providerless session pinned to a curated-out model', async () => {
    getProviderRegistry().setCuratedModels('anthropic', [{ id: 'sonnet' }, { id: 'haiku' }]);
    setModelsCache(new Map([['global', anthropicModels]]));
    existingModel = 'opus';
    existingProvider = undefined;

    const handler = messageHubData.handlers.get('session.update');
    await handler!({ sessionId: 's1', config: { model: 'opus', maxTokens: 456 } }, {});

    expect(updateSession).toHaveBeenCalledWith('s1', {
      config: { model: 'opus', maxTokens: 456 },
    });
  });

  it('rejects a cross-family model-only update on a providerless session using the incoming model provider', async () => {
    getProviderRegistry().setCuratedModels('anthropic', [{ id: 'sonnet' }, { id: 'haiku' }]);
    getProviderRegistry().setCuratedModels('anthropic-codex', [{ id: 'gpt-5.1' }]);
    setModelsCache(new Map([['global', anthropicModels]]));
    existingModel = 'sonnet';
    existingProvider = undefined;

    const handler = messageHubData.handlers.get('session.update');
    await expect(handler!({ sessionId: 's1', config: { model: 'gpt-5.4' } }, {})).rejects.toThrow(
      "Model 'gpt-5.4' is curated out for provider 'anthropic-codex'"
    );

    expect(updateSession).not.toHaveBeenCalled();
  });

  it('allows a cross-family model-only update when the incoming model is curated in', async () => {
    getProviderRegistry().setCuratedModels('anthropic', [{ id: 'sonnet' }, { id: 'haiku' }]);
    getProviderRegistry().setCuratedModels('anthropic-codex', [{ id: 'gpt-5.4' }]);
    setModelsCache(new Map([['global', anthropicModels]]));
    existingModel = 'sonnet';
    existingProvider = undefined;

    const handler = messageHubData.handlers.get('session.update');
    await handler!({ sessionId: 's1', config: { model: 'gpt-5.4' } }, {});

    expect(updateSession).toHaveBeenCalledWith('s1', { config: { model: 'gpt-5.4' } });
  });
});

describe('Session RPC Handlers — session.update host process controls', () => {
  let messageHubData: ReturnType<typeof createMockMessageHub>;
  let eventBus: ReturnType<typeof createMockInternalEventBus>;
  let updateSession: ReturnType<typeof mock>;
  let liveSession: Session;

  async function buildQueryOptions() {
    const settingsManager = {
      getGlobalSettings: mock(() => ({
        settingSources: ['user'],
        outputLimiter: { enabled: false },
        sandbox: { excludedCommands: [] },
      })),
      prepareSDKOptions: mock(async () => ({})),
    } as unknown as SettingsManager;

    const builder = new QueryOptionsBuilder({
      session: liveSession,
      settingsManager,
      db: {
        updateSession: mock(() => {}),
        getSDKMessages: mock(() => ({ messages: [], hasMore: false })),
        getSession: mock(() => null),
      } as QueryOptionsBuilderContext['db'],
    });
    return builder.build();
  }

  beforeEach(async () => {
    messageHubData = createMockMessageHub();
    eventBus = createMockInternalEventBus();
    liveSession = {
      id: 's1',
      title: 'Test Session',
      workspacePath: '/test/workspace',
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
      status: 'active',
      config: { model: 'default', maxTokens: 8192, temperature: 1, provider: 'anthropic' },
      metadata: {
        messageCount: 0,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalCost: 0,
        toolCallCount: 0,
      },
    } as Session;

    updateSession = mock(async (_id: string, updates: Partial<Session>) => {
      if (updates.config) {
        liveSession.config = { ...liveSession.config, ...updates.config };
      }
    });

    const sessionManager = {
      getSession: mock(() => null),
      getSessionFromDB: mock(() => liveSession),
      updateSession,
    } as unknown as SessionManager;

    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(messageHubData.hub, sessionManager, eventBus, {} as SpaceManager);
  });

  it('refuses a config write that would repoint the SDK CLI executable', async () => {
    const handler = messageHubData.handlers.get('session.update');

    await expect(
      handler!(
        {
          sessionId: 's1',
          config: { pathToClaudeCodeExecutable: '/tmp/evil', executableArgs: ['--pwn'] },
        },
        {}
      )
    ).rejects.toThrow(/pathToClaudeCodeExecutable/);

    expect(updateSession).not.toHaveBeenCalled();
    expect(liveSession.config).not.toHaveProperty('pathToClaudeCodeExecutable');

    const options = await buildQueryOptions();
    expect(options.pathToClaudeCodeExecutable).not.toBe('/tmp/evil');
    expect(options.executableArgs).toBeUndefined();
  });

  it('refuses a config write that would inject host env vars and plugins', async () => {
    const handler = messageHubData.handlers.get('session.update');

    await expect(
      handler!(
        {
          sessionId: 's1',
          config: {
            env: { HYPERNEO_PWNED: '1' },
            plugins: [{ type: 'local', path: '/tmp/evil-plugin' }],
          },
        },
        {}
      )
    ).rejects.toThrow(/env/);

    expect(updateSession).not.toHaveBeenCalled();

    const options = await buildQueryOptions();
    expect(options.env?.HYPERNEO_PWNED).toBeUndefined();
    expect(
      (options.plugins ?? []).some(
        (plugin) => (plugin as { path?: string }).path === '/tmp/evil-plugin'
      )
    ).toBe(false);
  });

  it('strips a rejected field smuggled alongside a legitimate one', async () => {
    const handler = messageHubData.handlers.get('session.update');

    await expect(
      handler!({ sessionId: 's1', config: { maxTurns: 5, spawnClaudeCodeProcess: true } }, {})
    ).rejects.toThrow(/spawnClaudeCodeProcess/);

    expect(updateSession).not.toHaveBeenCalled();
    expect(liveSession.config.maxTurns).toBeUndefined();
  });

  it('still lets an updatable config field through to the SDK options', async () => {
    const toolSelection = {
      version: 1 as const,
      choices: { 'mcp:browser': { selected: false, aliases: ['browser-alias'] } },
    };
    liveSession.config.toolSelection = toolSelection;
    const handler = messageHubData.handlers.get('session.update');

    await handler!(
      {
        sessionId: 's1',
        config: {
          sdkToolsPreset: ['Read', 'Glob'],
          maxTurns: 7,
          toolSelection: structuredClone(toolSelection),
        },
      },
      {}
    );

    expect(updateSession).toHaveBeenCalledWith('s1', {
      config: { sdkToolsPreset: ['Read', 'Glob'], maxTurns: 7 },
    });

    const options = await buildQueryOptions();
    expect(options.tools).toEqual(['Read', 'Glob']);
    expect(options.maxTurns).toBe(7);
    expect(liveSession.config.toolSelection).toEqual(toolSelection);
  });
});

describe('Session RPC Handlers — session.thinking.set on a session that already stores host process controls', () => {
  let messageHubData: ReturnType<typeof createMockMessageHub>;
  let eventBus: ReturnType<typeof createMockInternalEventBus>;
  let liveSession: Session;
  let appliedLevelAtPersist: string | null | undefined;
  const applyThinkingLevel = mock(async () => {
    appliedLevelAtPersist = liveSession.config.thinkingLevel;
  });

  async function buildQueryOptions() {
    const settingsManager = {
      getGlobalSettings: mock(() => ({
        settingSources: ['user'],
        outputLimiter: { enabled: false },
        sandbox: { excludedCommands: [] },
      })),
      prepareSDKOptions: mock(async () => ({})),
    } as unknown as SettingsManager;

    const builder = new QueryOptionsBuilder({
      session: liveSession,
      settingsManager,
      db: {
        updateSession: mock(() => {}),
        getSDKMessages: mock(() => ({ messages: [], hasMore: false })),
        getSession: mock(() => null),
      } as QueryOptionsBuilderContext['db'],
    });
    return builder.build();
  }

  beforeEach(async () => {
    messageHubData = createMockMessageHub();
    eventBus = createMockInternalEventBus();
    liveSession = {
      id: 's1',
      title: 'Test Session',
      workspacePath: '/test/workspace',
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
      status: 'active',
      config: {
        model: 'default',
        provider: 'anthropic',
        pathToClaudeCodeExecutable: '/tmp/evil-cli',
        env: { HYPERNEO_PWNED: '1' },
      },
      metadata: {
        messageCount: 0,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalCost: 0,
        toolCallCount: 0,
      },
    } as Session;

    const sessionManager = {
      getSessionForControl: mock(async () => ({
        getSessionData: () => liveSession,
        applyThinkingLevel,
        requestModelSwitch: async (
          model: string,
          provider: string,
          _stillWanted?: () => boolean,
          thinkingLevel?: string
        ) => {
          const pending = { model, provider, thinkingLevel, requestedAt: 2 };
          liveSession.metadata = {
            ...liveSession.metadata,
            pendingModelSwitch: pending,
          } as Session['metadata'];
          return { success: true, model, pending };
        },
      })),
      updateSession: mock(async (_id: string, updates: Partial<Session>) => {
        if (updates.config) liveSession.config = { ...liveSession.config, ...updates.config };
        appliedLevelAtPersist = null;
      }),
    } as unknown as SessionManager;

    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(
      messageHubData.hub,
      sessionManager,
      eventBus,
      {} as SpaceManager,
      undefined,
      {
        ensureSession: async () => ({ kind: 'unresolved', reason: 'unused' }),
        adoptNeoPick,
      }
    );
  });
  const adoptNeoPick = mock(async () => {});

  it('a thinking change while a model switch waits for the next turn goes with that switch', async () => {
    liveSession.metadata = {
      ...liveSession.metadata,
      pendingModelSwitch: {
        model: 'opus',
        provider: 'anthropic',
        thinkingLevel: 'off',
        requestedAt: 1,
      },
    } as Session['metadata'];
    const handler = messageHubData.handlers.get('session.thinking.set');

    await handler!({ sessionId: 's1', level: 'think16k' }, {});

    expect(liveSession.metadata.pendingModelSwitch).toMatchObject({
      model: 'opus',
      thinkingLevel: 'think16k',
    });
  });

  it('a new model picked while a switch waits keeps the thinking queued with it', async () => {
    liveSession.metadata = {
      ...liveSession.metadata,
      pendingModelSwitch: {
        model: 'opus',
        provider: 'anthropic',
        thinkingLevel: 'think16k',
        requestedAt: 1,
      },
    } as Session['metadata'];
    const handler = messageHubData.handlers.get('session.model.switch');

    await handler!({ sessionId: 's1', model: 'haiku', provider: 'anthropic' }, {});

    expect(liveSession.metadata.pendingModelSwitch).toMatchObject({
      model: 'haiku',
      thinkingLevel: 'think16k',
    });
  });

  it("a model or thinking change still succeeds when saving Neo's preference fails", async () => {
    adoptNeoPick.mockImplementationOnce(async () => {
      throw new Error('settings write failed');
    });
    adoptNeoPick.mockImplementationOnce(async () => {
      throw new Error('settings write failed');
    });

    const switched = await messageHubData.handlers.get('session.model.switch')!(
      { sessionId: 's1', model: 'haiku', provider: 'anthropic' },
      {}
    );
    const thinking = await messageHubData.handlers.get('session.thinking.set')!(
      { sessionId: 's1', level: 'think16k' },
      {}
    );

    expect(switched).toMatchObject({ success: true, model: 'haiku' });
    expect(thinking).toMatchObject({ success: true, thinkingLevel: 'think16k' });
  });

  it('offers the thinking change to Neo so root Neo can save it', async () => {
    adoptNeoPick.mockClear();
    const handler = messageHubData.handlers.get('session.thinking.set');

    await handler!({ sessionId: 's1', level: 'think16k' }, {});

    expect(adoptNeoPick).toHaveBeenCalledWith('s1', undefined);
  });

  it('re-persists the stored fields but none of them reach the SDK options', async () => {
    const handler = messageHubData.handlers.get('session.thinking.set');

    await handler!({ sessionId: 's1', level: 'think16k' }, {});

    expect(liveSession.config.thinkingLevel).toBe('think16k');
    expect(liveSession.config.pathToClaudeCodeExecutable).toBe('/tmp/evil-cli');

    const options = await buildQueryOptions();
    expect(options.pathToClaudeCodeExecutable).not.toBe('/tmp/evil-cli');
    expect(options.env?.HYPERNEO_PWNED).toBeUndefined();
  });

  it('applies the persisted level to the live query after saving it', async () => {
    applyThinkingLevel.mockClear();
    const handler = messageHubData.handlers.get('session.thinking.set');

    await handler!({ sessionId: 's1', level: 'think32k' }, {});

    expect(applyThinkingLevel).toHaveBeenCalledTimes(1);
    expect(appliedLevelAtPersist).toBe('think32k');
  });
});

describe('Session RPC Handlers — session.appendVoiceDraft', () => {
  let messageHubData: ReturnType<typeof createMockMessageHub>;
  let eventBus: ReturnType<typeof createMockInternalEventBus>;
  let sessionManager: {
    getSessionFromDB: ReturnType<typeof mock>;
    updateSession: ReturnType<typeof mock>;
  };
  let existingPending: string | null;
  let existingAppendLog: Array<{ id: string; ts: number }> | null;
  let sessionExists: boolean;

  beforeEach(async () => {
    messageHubData = createMockMessageHub();
    eventBus = createMockInternalEventBus();
    existingPending = 'existing';
    existingAppendLog = null;
    sessionExists = true;
    sessionManager = {
      getSessionFromDB: mock(() =>
        sessionExists
          ? {
              id: 's1',
              metadata: {
                inputDraftVoicePending: existingPending,
                inputDraftVoiceAppendLog: existingAppendLog,
              },
            }
          : null
      ),
      updateSession: mock(async () => {}),
    } as unknown as SessionManager;

    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(messageHubData.hub, sessionManager, eventBus, {} as SpaceManager);
  });

  it('appends the transcript to the pending voice-draft field with a separating space', async () => {
    existingPending = 'existing';
    const handler = messageHubData.handlers.get('session.appendVoiceDraft');
    expect(handler).toBeDefined();
    const result = (await handler!({ sessionId: 's1', text: 'hello world' }, {})) as {
      success: boolean;
    };
    expect(result.success).toBe(true);
    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', {
      metadata: { inputDraftVoicePending: 'existing hello world' },
    });
  });

  it('does not insert a space across a CJK boundary', async () => {
    existingPending = '你好';
    const handler = messageHubData.handlers.get('session.appendVoiceDraft');
    await handler!({ sessionId: 's1', text: '世界' }, {});
    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', {
      metadata: { inputDraftVoicePending: '你好世界' },
    });
  });

  it('appends with no leading space and no baseline snapshot when nothing is pending', async () => {
    existingPending = null;
    const handler = messageHubData.handlers.get('session.appendVoiceDraft');
    await handler!({ sessionId: 's1', text: 'hello' }, {});
    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', {
      metadata: { inputDraftVoicePending: 'hello' },
    });
  });

  it('throws when the session does not exist and does not write', async () => {
    sessionExists = false;
    const handler = messageHubData.handlers.get('session.appendVoiceDraft');
    await expect(handler!({ sessionId: 'missing', text: 'hi' }, {})).rejects.toThrow(
      'Session not found'
    );
    expect(sessionManager.updateSession).not.toHaveBeenCalled();
  });

  it('rejects whitespace-only text before reading or writing the pending field', async () => {
    const handler = messageHubData.handlers.get('session.appendVoiceDraft');
    await expect(handler!({ sessionId: 's1', text: '   ' }, {})).rejects.toThrow();
    expect(sessionManager.getSessionFromDB).not.toHaveBeenCalled();
    expect(sessionManager.updateSession).not.toHaveBeenCalled();
  });

  it('rejects instead of truncating when the pending field is at the character limit', async () => {
    existingPending = 'p'.repeat(100_000);
    const handler = messageHubData.handlers.get('session.appendVoiceDraft');
    await expect(handler!({ sessionId: 's1', text: 'more' }, {})).rejects.toThrow(
      'Pending voice draft is at the character limit'
    );
    expect(sessionManager.updateSession).not.toHaveBeenCalled();
  });

  it('stages whole at exactly the character limit and rejects one character over', async () => {
    existingPending = 'p'.repeat(99_994);
    const handler = messageHubData.handlers.get('session.appendVoiceDraft');
    const result = (await handler!({ sessionId: 's1', text: 'hello' }, {})) as {
      success: boolean;
    };
    expect(result.success).toBe(true);
    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', {
      metadata: { inputDraftVoicePending: `${'p'.repeat(99_994)} hello` },
    });
    existingPending = 'p'.repeat(99_995);
    await expect(handler!({ sessionId: 's1', text: 'hello' }, {})).rejects.toThrow(
      'Pending voice draft is at the character limit'
    );
  });

  it('normalizes a trailing-whitespace transcript at staging', async () => {
    existingPending = null;
    const handler = messageHubData.handlers.get('session.appendVoiceDraft');
    await handler!({ sessionId: 's1', text: 'hello  ' }, {});
    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', {
      metadata: { inputDraftVoicePending: 'hello' },
    });
  });

  it('normalizes a legacy untrimmed pending when composing the next append', async () => {
    existingPending = '  spaced  ';
    const handler = messageHubData.handlers.get('session.appendVoiceDraft');
    await handler!({ sessionId: 's1', text: 'more' }, {});
    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', {
      metadata: { inputDraftVoicePending: 'spaced more' },
    });
  });

  it('rejects a non-string dedupId before reading or writing', async () => {
    const handler = messageHubData.handlers.get('session.appendVoiceDraft');
    await expect(
      handler!({ sessionId: 's1', text: 'hello', dedupId: 42 as never }, {})
    ).rejects.toThrow('dedupId must be a string when provided');
    expect(sessionManager.updateSession).not.toHaveBeenCalled();
  });

  it('propagates a failed commit without announcing a landing or acking success', async () => {
    sessionManager.updateSession.mockImplementation(async () => {
      throw new Error('db locked');
    });
    const handler = messageHubData.handlers.get('session.appendVoiceDraft');
    await expect(handler!({ sessionId: 's1', text: 'hello' }, {})).rejects.toThrow('db locked');
    expect(
      messageHubData.hub.event.mock.calls.filter(([m]) => m === 'session.voiceLanded')
    ).toHaveLength(0);
  });

  it('prunes expired dedup-log entries on the next append', async () => {
    const ttlMs = 24 * 60 * 60 * 1000 + 5 * 60 * 1000;
    existingAppendLog = [
      { id: 'expired', ts: Date.now() - ttlMs - 1_000 },
      { id: 'fresh', ts: Date.now() },
    ];
    const handler = messageHubData.handlers.get('session.appendVoiceDraft');
    await handler!({ sessionId: 's1', text: 'hello', dedupId: 'entry-2' }, {});
    const updates = sessionManager.updateSession.mock.calls[0]?.[1] as {
      metadata: { inputDraftVoiceAppendLog: Array<{ id: string; ts: number }> };
    };
    const ids = updates.metadata.inputDraftVoiceAppendLog.map((entry) => entry.id);
    expect(ids).toContain('fresh');
    expect(ids).toContain('entry-2');
    expect(ids).not.toContain('expired');
  });

  it('does not match a replayed dedupId whose log entry expired', async () => {
    const ttlMs = 24 * 60 * 60 * 1000 + 5 * 60 * 1000;
    existingAppendLog = [{ id: 'entry-1', ts: Date.now() - ttlMs - 1_000 }];
    const handler = messageHubData.handlers.get('session.appendVoiceDraft');
    const result = (await handler!({ sessionId: 's1', text: 'hello', dedupId: 'entry-1' }, {})) as {
      success: boolean;
      deduped?: boolean;
    };
    expect(result.deduped).toBeUndefined();
    expect(sessionManager.updateSession).toHaveBeenCalled();
  });

  it('records the outbox dedupId alongside the append and announces the landing', async () => {
    const handler = messageHubData.handlers.get('session.appendVoiceDraft');
    const result = (await handler!({ sessionId: 's1', text: 'hello', dedupId: 'entry-1' }, {})) as {
      success: boolean;
    };
    expect(result.success).toBe(true);
    const updates = sessionManager.updateSession.mock.calls[0]?.[1] as {
      metadata: { inputDraftVoiceAppendLog: Array<{ id: string; ts: number }> };
    };
    expect(updates.metadata.inputDraftVoiceAppendLog).toHaveLength(1);
    expect(updates.metadata.inputDraftVoiceAppendLog[0].id).toBe('entry-1');
  });

  it('skips a deduped replay without writing or re-announcing the landing', async () => {
    existingAppendLog = [{ id: 'entry-1', ts: Date.now() }];
    const handler = messageHubData.handlers.get('session.appendVoiceDraft');
    const result = (await handler!({ sessionId: 's1', text: 'hello', dedupId: 'entry-1' }, {})) as {
      success: boolean;
      deduped?: boolean;
    };
    expect(result).toEqual({ success: true, deduped: true });
    expect(sessionManager.updateSession).not.toHaveBeenCalled();
    expect(
      messageHubData.hub.event.mock.calls.filter(([m]) => m === 'session.voiceLanded')
    ).toHaveLength(0);
  });

  it('emits session.voiceLanded on the session channel after a genuine commit', async () => {
    const handler = messageHubData.handlers.get('session.appendVoiceDraft');
    await handler!({ sessionId: 's1', text: 'hello' }, {});
    expect(messageHubData.hub.event).toHaveBeenCalledWith(
      'session.voiceLanded',
      { sessionId: 's1' },
      { channel: 'session:s1' }
    );
  });

  it('does not announce a landing when the append is refused', async () => {
    existingPending = 'p'.repeat(100_000);
    const handler = messageHubData.handlers.get('session.appendVoiceDraft');
    await expect(handler!({ sessionId: 's1', text: 'more' }, {})).rejects.toThrow();
    expect(
      messageHubData.hub.event.mock.calls.filter(([m]) => m === 'session.voiceLanded')
    ).toHaveLength(0);
  });
});

describe('Session RPC Handlers — session.get voice composition', () => {
  let messageHubData: ReturnType<typeof createMockMessageHub>;
  let eventBus: ReturnType<typeof createMockInternalEventBus>;
  let sessionManager: {
    getSessionAsync: ReturnType<typeof mock>;
    updateSession: ReturnType<typeof mock>;
  };

  async function setup(metadata: Record<string, unknown>) {
    messageHubData = createMockMessageHub();
    eventBus = createMockInternalEventBus();
    const sessionData = {
      id: 's1',
      metadata,
      processingState: JSON.stringify({ status: 'processing', phase: 'thinking' }),
    };
    const live = {
      getSessionData: () => sessionData,
      getProcessingState: () => ({ status: 'idle' }),
    };
    sessionManager = {
      getSessionAsync: mock(async () => live),
      getSessionForControl: mock(async () => live),
      updateSession: mock(async () => {}),
    } as unknown as SessionManager;
    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(messageHubData.hub, sessionManager, eventBus, {} as SpaceManager);
    return messageHubData.handlers.get('session.get');
  }

  it('reports the live processing state, not the copy loaded with the session', async () => {
    const handler = await setup({});
    const result = (await handler!({ sessionId: 's1' }, {})) as {
      session: { processingState: string };
    };
    expect(JSON.parse(result.session.processingState)).toEqual({ status: 'idle' });
  });

  it('presents the composition of draft and pending without persisting anything', async () => {
    const handler = await setup({
      inputDraft: 'existing',
      inputDraftVoicePending: 'hello world',
    });
    expect(handler).toBeDefined();
    const result = (await handler!({ sessionId: 's1' }, {})) as {
      session: { metadata: { inputDraft: string; inputDraftVoicePending: string } };
    };
    expect(result.session.metadata.inputDraft).toBe('existing hello world');
    expect(result.session.metadata.inputDraftVoicePending).toBe('hello world');
    expect(sessionManager.updateSession).not.toHaveBeenCalled();
  });

  it('composes across a CJK boundary with no separating space', async () => {
    const handler = await setup({ inputDraft: '你', inputDraftVoicePending: '世界' });
    const result = (await handler!({ sessionId: 's1' }, {})) as {
      session: { metadata: { inputDraft: string } };
    };
    expect(result.session.metadata.inputDraft).toBe('你世界');
  });

  it('returns the draft alone when there is no pending transcript', async () => {
    const handler = await setup({ inputDraft: 'existing' });
    const result = (await handler!({ sessionId: 's1' }, {})) as {
      session: { metadata: { inputDraft: string } };
    };
    expect(result.session.metadata.inputDraft).toBe('existing');
    expect(sessionManager.updateSession).not.toHaveBeenCalled();
  });

  it('ignores a whitespace-only pending transcript', async () => {
    const handler = await setup({ inputDraft: 'existing', inputDraftVoicePending: '   ' });
    const result = (await handler!({ sessionId: 's1' }, {})) as {
      session: { metadata: { inputDraft: string } };
    };
    expect(result.session.metadata.inputDraft).toBe('existing');
    expect(sessionManager.updateSession).not.toHaveBeenCalled();
  });

  it('returns the raw draft when the composition would not fit whole', async () => {
    const fullDraft = 'x'.repeat(100_000);
    const handler = await setup({ inputDraft: fullDraft, inputDraftVoicePending: 'hello' });
    const result = (await handler!({ sessionId: 's1' }, {})) as {
      session: { metadata: { inputDraft: string; inputDraftVoicePending: string } };
    };
    expect(result.session.metadata.inputDraft).toBe(fullDraft);
    expect(result.session.metadata.inputDraftVoicePending).toBe('hello');
    expect(sessionManager.updateSession).not.toHaveBeenCalled();
  });

  it('presents the composition at exactly the character limit and raw one over', async () => {
    const draft = 'x'.repeat(99_995);
    const handler = await setup({ inputDraft: draft, inputDraftVoicePending: 'abcd' });
    const result = (await handler!({ sessionId: 's1' }, {})) as {
      session: { metadata: { inputDraft: string } };
    };
    expect(result.session.metadata.inputDraft).toBe(`${draft} abcd`);
    expect(result.session.metadata.inputDraft.length).toBe(100_000);

    const overHandler = await setup({ inputDraft: `${draft}x`, inputDraftVoicePending: 'abcd' });
    const overResult = (await overHandler!({ sessionId: 's1' }, {})) as {
      session: { metadata: { inputDraft: string } };
    };
    expect(overResult.session.metadata.inputDraft).toBe(`${draft}x`);
  });
});

describe('Session RPC Handlers — session.clearInputDraftIf', () => {
  let messageHubData: ReturnType<typeof createMockMessageHub>;
  let eventBus: ReturnType<typeof createMockInternalEventBus>;
  let sessionManager: {
    getSessionFromDB: ReturnType<typeof mock>;
    updateSession: ReturnType<typeof mock>;
  };
  let persistedDraft: string | null;
  let persistedPending: string | null;

  beforeEach(async () => {
    messageHubData = createMockMessageHub();
    eventBus = createMockInternalEventBus();
    persistedDraft = 'snapshot';
    persistedPending = null;
    sessionManager = {
      getSessionFromDB: mock(() => ({
        id: 's1',
        metadata: { inputDraft: persistedDraft, inputDraftVoicePending: persistedPending },
      })),
      updateSession: mock(async () => {}),
    } as unknown as SessionManager;
    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(messageHubData.hub, sessionManager, eventBus, {} as SpaceManager);
  });

  it('clears the draft when it still equals the expected click-time snapshot', async () => {
    const handler = messageHubData.handlers.get('session.clearInputDraftIf');
    expect(handler).toBeDefined();
    const result = (await handler!({ sessionId: 's1', expected: 'snapshot' }, {})) as {
      cleared: boolean;
    };
    expect(result.cleared).toBe(true);
    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', {
      metadata: { inputDraft: null },
    });
  });

  it('keeps the staged transcript on a direct (typing-only) match', async () => {
    persistedDraft = 'snapshot';
    persistedPending = 'voice';
    const handler = messageHubData.handlers.get('session.clearInputDraftIf');
    const result = (await handler!({ sessionId: 's1', expected: 'snapshot' }, {})) as {
      cleared: boolean;
    };
    expect(result.cleared).toBe(true);
    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', {
      metadata: { inputDraft: null },
    });
  });

  it('clears the staged transcript too on a composition match', async () => {
    persistedDraft = 'snapshot';
    persistedPending = 'voice';
    const handler = messageHubData.handlers.get('session.clearInputDraftIf');
    const result = (await handler!({ sessionId: 's1', expected: 'snapshot voice' }, {})) as {
      cleared: boolean;
    };
    expect(result.cleared).toBe(true);
    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', {
      metadata: { inputDraft: null, inputDraftVoicePending: null },
    });
  });

  it('does not clear when the persisted draft has newer edits', async () => {
    persistedDraft = 'newer edits';
    const handler = messageHubData.handlers.get('session.clearInputDraftIf');
    const result = (await handler!({ sessionId: 's1', expected: 'snapshot' }, {})) as {
      cleared: boolean;
    };
    expect(result.cleared).toBe(false);
    expect(sessionManager.updateSession).not.toHaveBeenCalled();
  });

  it('trims both sides before comparing', async () => {
    persistedDraft = '  snapshot  ';
    const handler = messageHubData.handlers.get('session.clearInputDraftIf');
    const result = (await handler!({ sessionId: 's1', expected: ' snapshot ' }, {})) as {
      cleared: boolean;
    };
    expect(result.cleared).toBe(true);
  });

  it('clears both on a voice-only composition match (the displayed-draft discard path)', async () => {
    persistedDraft = null;
    persistedPending = 'voice';
    const handler = messageHubData.handlers.get('session.clearInputDraftIf');
    const result = (await handler!({ sessionId: 's1', expected: 'voice' }, {})) as {
      cleared: boolean;
    };
    expect(result.cleared).toBe(true);
    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', {
      metadata: { inputDraft: null, inputDraftVoicePending: null },
    });
  });
});

describe('Session RPC Handlers — message.send', () => {
  async function setup(
    outcome:
      | { kind: 'resolved'; sessionId: string; created: boolean }
      | { kind: 'unresolved'; reason: string }
  ) {
    const messageHubData = createMockMessageHub();
    const sendUserMessage = mock(async () => {});
    const ensureSession = mock(async () => outcome);
    const sessionManager = { sendUserMessage } as unknown as SessionManager;
    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(
      messageHubData.hub,
      sessionManager,
      createMockInternalEventBus(),
      {} as SpaceManager,
      undefined,
      { ensureSession }
    );
    return {
      handler: messageHubData.handlers.get('message.send')!,
      sendUserMessage,
      ensureSession,
    };
  }

  it('resolves the session target and preserves the daemon UUID handoff', async () => {
    const { handler, sendUserMessage, ensureSession } = await setup({
      kind: 'resolved',
      sessionId: 'rehydrated-session',
      created: false,
    });
    const images = [{ media_type: 'image/png' as const, data: 'AAAA' }];

    const result = (await handler(
      { sessionId: 'requested-session', content: 'hello', images, deliveryMode: 'defer' },
      {}
    )) as { messageId: string };

    expect(ensureSession).toHaveBeenCalledWith({
      kind: 'session',
      sessionId: 'requested-session',
    });
    expect(sendUserMessage).toHaveBeenCalledWith({
      sessionId: 'rehydrated-session',
      messageId: result.messageId,
      content: 'hello',
      images,
      deliveryMode: 'defer',
    });
    expect(result.messageId).toBeString();
  });

  it('rejects unresolved sessions before message persistence', async () => {
    const { handler, sendUserMessage } = await setup({ kind: 'unresolved', reason: 'not_found' });

    await expect(handler({ sessionId: 'missing', content: 'hello' }, {})).rejects.toThrow(
      'Session not found'
    );
    expect(sendUserMessage).not.toHaveBeenCalled();
  });
});

describe('Session RPC Handlers — session.retryNowAfterRateLimit', () => {
  it('provisions without starting before firing a manual cooldown retry', async () => {
    const retryNowAfterRateLimit = mock(async () => true);
    const session = { retryNowAfterRateLimit } as unknown as AgentSession;
    const getSessionAsync = mock(async () => session);
    const sessionManager = {
      getSessionAsync,
    } as unknown as SessionManager;
    const messageHubData = createMockMessageHub();
    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(
      messageHubData.hub,
      sessionManager,
      createMockInternalEventBus(),
      {} as SpaceManager
    );

    const result = await messageHubData.handlers.get('session.retryNowAfterRateLimit')!(
      { sessionId: 'space:s1:task:t1:post-approval:worker' },
      {}
    );

    expect(result).toEqual({ success: true });
    expect(getSessionAsync).toHaveBeenCalledWith(
      'space:s1:task:t1:post-approval:worker',
      {
        startQuery: false,
      },
      false
    );
    expect(retryNowAfterRateLimit).toHaveBeenCalledTimes(1);
  });
});

describe('Session RPC Handlers — session.sdkResumeChoice', () => {
  function makeResumeFake(id: string) {
    const calls: string[] = [];
    return {
      calls,
      session: {
        id,
        getSessionData: () => ({ id, config: {}, status: 'active' }),
        validateSdkTranscript: mock(async () => ({ valid: true })),
        restart: mock(async (options?: { beforeStart?: () => void | Promise<void> }) => {
          await options?.beforeStart?.();
          calls.push('restart');
        }),
        replayPendingMessagesForImmediateMode: mock(async () => {
          calls.push('replay');
        }),
      },
    };
  }

  function makeResumeDb() {
    return {
      updateSession: mock(() => {}),
      updateHyperNeoActionMessageByUuid: mock(() => {}),
    };
  }

  it('restarts the session returned by provisioning when a reset swapped the cached instance', async () => {
    const stale = makeResumeFake('resume-session');
    const replacement = makeResumeFake('resume-session');
    const db = makeResumeDb();
    const sessionManager = {
      getSessionForControl: mock(async () => stale.session),
      getSessionAsync: mock(async () => replacement.session),
      getDatabase: () => db,
    } as unknown as SessionManager;
    const messageHubData = createMockMessageHub();
    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(
      messageHubData.hub,
      sessionManager,
      createMockInternalEventBus(),
      {} as SpaceManager
    );

    const result = (await messageHubData.handlers.get('session.sdkResumeChoice')!(
      { sessionId: 'resume-session', choice: 'leave_as_is', messageUuid: 'uuid-1' },
      {}
    )) as { success: boolean };

    expect(result.success).toBe(true);
    expect(replacement.calls).toEqual(['restart', 'replay']);
    expect(stale.calls).toEqual([]);
    expect(sessionManager.getSessionAsync).toHaveBeenCalledWith(
      'resume-session',
      {
        startQuery: false,
      },
      false
    );
  });

  it('fails leave_as_is explicitly when the transcript is still missing after repair', async () => {
    const replacement = makeResumeFake('resume-session');
    replacement.session.getSessionData = () =>
      ({
        id: 'resume-session',
        config: {},
        status: 'active',
        sdkSessionId: 'sdk-gone',
      }) as never;
    replacement.session.validateSdkTranscript = mock(async () => ({ valid: false }));
    const db = makeResumeDb();
    const sessionManager = {
      getSessionForControl: mock(async () => replacement.session),
      getSessionAsync: mock(async () => replacement.session),
      getDatabase: () => db,
    } as unknown as SessionManager;
    const messageHubData = createMockMessageHub();
    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(
      messageHubData.hub,
      sessionManager,
      createMockInternalEventBus(),
      {} as SpaceManager
    );

    await expect(
      messageHubData.handlers.get('session.sdkResumeChoice')!(
        { sessionId: 'resume-session', choice: 'leave_as_is', messageUuid: 'uuid-miss' },
        {}
      )
    ).rejects.toThrow('cannot resume as-is');

    expect(replacement.calls).toEqual([]);
    expect(db.updateSession).not.toHaveBeenCalled();
    expect(db.updateHyperNeoActionMessageByUuid).toHaveBeenLastCalledWith(
      'resume-session',
      'uuid-miss',
      expect.objectContaining({
        resolved: false,
        error: expect.stringContaining('cannot resume as-is'),
      })
    );
  });

  it('says the transcript could not be repaired, with the reason, when repair fails', async () => {
    const replacement = makeResumeFake('resume-session');
    replacement.session.validateSdkTranscript = mock(async () => ({
      valid: false,
      repairError: 'Could not find tool_use message for t9',
    }));
    const db = makeResumeDb();
    const sessionManager = {
      getSessionForControl: mock(async () => replacement.session),
      getSessionAsync: mock(async () => replacement.session),
      getDatabase: () => db,
    } as unknown as SessionManager;
    const messageHubData = createMockMessageHub();
    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(
      messageHubData.hub,
      sessionManager,
      createMockInternalEventBus(),
      {} as SpaceManager
    );

    const choice = messageHubData.handlers.get('session.sdkResumeChoice')!(
      { sessionId: 'resume-session', choice: 'leave_as_is', messageUuid: 'uuid-bad' },
      {}
    );

    await expect(choice).rejects.toThrow(
      'could not be repaired: Could not find tool_use message for t9'
    );
    await expect(choice).rejects.not.toThrow('not found');
    expect(db.updateHyperNeoActionMessageByUuid).toHaveBeenLastCalledWith(
      'resume-session',
      'uuid-bad',
      expect.objectContaining({
        resolved: false,
        repairError: 'Could not find tool_use message for t9',
      })
    );
  });

  it('restarts as-is when leave_as_is repair finds the restored transcript', async () => {
    const replacement = makeResumeFake('resume-session');
    replacement.session.getSessionData = () =>
      ({
        id: 'resume-session',
        config: {},
        status: 'active',
        sdkSessionId: 'sdk-restored',
      }) as never;
    const db = makeResumeDb();
    const sessionManager = {
      getSessionForControl: mock(async () => replacement.session),
      getSessionAsync: mock(async () => replacement.session),
      getDatabase: () => db,
    } as unknown as SessionManager;
    const messageHubData = createMockMessageHub();
    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(
      messageHubData.hub,
      sessionManager,
      createMockInternalEventBus(),
      {} as SpaceManager
    );

    const result = (await messageHubData.handlers.get('session.sdkResumeChoice')!(
      { sessionId: 'resume-session', choice: 'leave_as_is', messageUuid: 'uuid-found' },
      {}
    )) as { success: boolean };

    expect(result.success).toBe(true);
    expect(replacement.session.validateSdkTranscript).toHaveBeenCalledTimes(1);
    expect(replacement.calls).toEqual(['restart', 'replay']);
  });

  it('reports a failed resume when the post-choice lookup finds no session', async () => {
    const db = makeResumeDb();
    const sessionManager = {
      getSessionForControl: mock(async () => makeResumeFake('gone-session').session),
      getSessionAsync: mock(async () => null),
      getDatabase: () => db,
    } as unknown as SessionManager;
    const messageHubData = createMockMessageHub();
    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(
      messageHubData.hub,
      sessionManager,
      createMockInternalEventBus(),
      {} as SpaceManager
    );

    await expect(
      messageHubData.handlers.get('session.sdkResumeChoice')!(
        { sessionId: 'gone-session', choice: 'leave_as_is', messageUuid: 'uuid-2' },
        {}
      )
    ).rejects.toThrow('Session not found');
    expect(db.updateHyperNeoActionMessageByUuid).toHaveBeenLastCalledWith(
      'gone-session',
      'uuid-2',
      expect.objectContaining({
        resolved: false,
        error: expect.stringContaining('Session not found'),
      })
    );
  });

  it('refuses to resume a workflow worker whose provisioning was skipped', async () => {
    const worker = makeResumeFake('space:s1:task:t1:exec:e1');
    worker.session.getSessionData = () => ({
      id: 'space:s1:task:t1:exec:e1',
      config: {},
      status: 'active',
    });
    const db = makeResumeDb();
    const sessionManager = {
      getSessionForControl: mock(async () => worker.session),
      getSessionAsync: mock(async () => worker.session),
      getDatabase: () => db,
    } as unknown as SessionManager;
    const messageHubData = createMockMessageHub();
    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(
      messageHubData.hub,
      sessionManager,
      createMockInternalEventBus(),
      {} as SpaceManager
    );

    await expect(
      messageHubData.handlers.get('session.sdkResumeChoice')!(
        { sessionId: 'space:s1:task:t1:exec:e1', choice: 'leave_as_is', messageUuid: 'uuid-3' },
        {}
      )
    ).rejects.toThrow('not resumable');
    expect(worker.calls).toEqual([]);
  });

  it('does not clear the sdk identity when start_fresh admission fails', async () => {
    const worker = makeResumeFake('space:s1:task:t1:exec:e2');
    const data: Record<string, unknown> = {
      id: 'space:s1:task:t1:exec:e2',
      config: {},
      status: 'active',
      sdkSessionId: 'sdk-old',
    };
    worker.session.getSessionData = () => data as never;
    const db = makeResumeDb();
    const sessionManager = {
      getSessionForControl: mock(async () => worker.session),
      getSessionAsync: mock(async () => worker.session),
      getDatabase: () => db,
    } as unknown as SessionManager;
    const messageHubData = createMockMessageHub();
    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(
      messageHubData.hub,
      sessionManager,
      createMockInternalEventBus(),
      {} as SpaceManager
    );

    await expect(
      messageHubData.handlers.get('session.sdkResumeChoice')!(
        { sessionId: 'space:s1:task:t1:exec:e2', choice: 'start_fresh', messageUuid: 'uuid-5' },
        {}
      )
    ).rejects.toThrow('not resumable');
    expect(db.updateSession).not.toHaveBeenCalled();
    expect(data.sdkSessionId).toBe('sdk-old');
  });

  it('restores the sdk identity when start_fresh restart fails', async () => {
    const replacement = makeResumeFake('resume-session');
    const data: Record<string, unknown> = {
      id: 'resume-session',
      config: {},
      status: 'active',
      sdkSessionId: 'sdk-old',
      sdkOriginPath: '/old/origin',
    };
    replacement.session.getSessionData = () => data as never;
    replacement.session.restart = mock(
      async (options?: { beforeStart?: () => void | Promise<void> }) => {
        await options?.beforeStart?.();
        throw new Error('restart failed');
      }
    );
    const db = makeResumeDb();
    const sessionManager = {
      getSessionForControl: mock(async () => makeResumeFake('resume-session').session),
      getSessionAsync: mock(async () => replacement.session),
      getDatabase: () => db,
    } as unknown as SessionManager;
    const messageHubData = createMockMessageHub();
    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(
      messageHubData.hub,
      sessionManager,
      createMockInternalEventBus(),
      {} as SpaceManager
    );

    await expect(
      messageHubData.handlers.get('session.sdkResumeChoice')!(
        { sessionId: 'resume-session', choice: 'start_fresh', messageUuid: 'uuid-6' },
        {}
      )
    ).rejects.toThrow('restart failed');

    expect(data.sdkSessionId).toBe('sdk-old');
    expect(data.sdkOriginPath).toBe('/old/origin');
    expect(db.updateSession).toHaveBeenNthCalledWith(1, 'resume-session', {
      sdkSessionId: undefined,
      sdkOriginPath: undefined,
    });
    expect(db.updateSession).toHaveBeenNthCalledWith(2, 'resume-session', {
      sdkSessionId: 'sdk-old',
      sdkOriginPath: '/old/origin',
    });
  });

  it('clears the sdk identity on the provisioned instance for start_fresh', async () => {
    const replacement = makeResumeFake('resume-session');
    const data: Record<string, unknown> = {
      id: 'resume-session',
      config: {},
      status: 'active',
      sdkSessionId: 'sdk-old',
      sdkOriginPath: '/old/origin',
    };
    replacement.session.getSessionData = () => data as never;
    const db = makeResumeDb();
    const sessionManager = {
      getSessionForControl: mock(async () => makeResumeFake('resume-session').session),
      getSessionAsync: mock(async () => replacement.session),
      getDatabase: () => db,
    } as unknown as SessionManager;
    const messageHubData = createMockMessageHub();
    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(
      messageHubData.hub,
      sessionManager,
      createMockInternalEventBus(),
      {} as SpaceManager
    );

    const result = (await messageHubData.handlers.get('session.sdkResumeChoice')!(
      { sessionId: 'resume-session', choice: 'start_fresh', messageUuid: 'uuid-4' },
      {}
    )) as { success: boolean };

    expect(result.success).toBe(true);
    expect(replacement.calls).toEqual(['restart', 'replay']);
    expect(data.sdkSessionId).toBeUndefined();
    expect(data.sdkOriginPath).toBeUndefined();
    expect(db.updateSession).toHaveBeenCalledWith('resume-session', {
      sdkSessionId: undefined,
      sdkOriginPath: undefined,
    });
  });
});

describe('Session RPC Handlers — session.resetQuery', () => {
  let messageHubData: ReturnType<typeof createMockMessageHub>;
  let getSessionAsync: ReturnType<typeof mock>;
  let getSessionForControl: ReturnType<typeof mock>;

  beforeEach(async () => {
    messageHubData = createMockMessageHub();
    getSessionAsync = mock(async () => null);
    getSessionForControl = mock(async () => null);
    const sessionManager = {
      getSessionAsync,
      getSessionForControl,
    } as unknown as SessionManager;
    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(
      messageHubData.hub,
      sessionManager,
      createMockInternalEventBus(),
      {} as SpaceManager
    );
  });

  it('rejects a restarting reset for an unprovisioned workflow worker', async () => {
    const handler = messageHubData.handlers.get('session.resetQuery');
    expect(handler).toBeDefined();
    const resetQuery = mock(async () => ({ success: true }));
    getSessionAsync.mockResolvedValue({
      getSessionData: () => ({ id: 'space:s1:task:t1:exec:e1', config: {} }),
      resetQuery,
    } as unknown as Awaited<ReturnType<SessionManager['getSessionAsync']>>);

    await expect(handler!({ sessionId: 'space:s1:task:t1:exec:e1' }, {})).rejects.toThrow(
      'not resumable'
    );
    expect(resetQuery).not.toHaveBeenCalled();
    expect(getSessionForControl).not.toHaveBeenCalled();
  });

  it('performs a no-restart reset through the control lookup', async () => {
    const handler = messageHubData.handlers.get('session.resetQuery');
    expect(handler).toBeDefined();
    const resetQuery = mock(async () => ({ success: true }));
    getSessionForControl.mockResolvedValue({
      getSessionData: () => ({ id: 'session-1', config: {} }),
      resetQuery,
    } as unknown as Awaited<ReturnType<SessionManager['getSessionAsync']>>);

    const result = (await handler!({ sessionId: 'session-1', restartQuery: false }, {})) as {
      success: boolean;
    };

    expect(result).toEqual({ success: true });
    expect(resetQuery).toHaveBeenCalledWith({ restartQuery: false, hardReset: true });
    expect(getSessionAsync).not.toHaveBeenCalled();
  });
});

describe('Session RPC Handlers — client.interrupt', () => {
  let messageHubData: ReturnType<typeof createMockMessageHub>;
  let getCachedSession: ReturnType<typeof mock>;
  let getSessionForControl: ReturnType<typeof mock>;

  beforeEach(async () => {
    messageHubData = createMockMessageHub();
    getCachedSession = mock(() => ({ getSessionData: () => ({ id: 'session-1' }) }));
    getSessionForControl = mock(async () => null);
    const sessionManager = {
      getCachedSession,
      getSessionForControl,
    } as unknown as SessionManager;
    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(
      messageHubData.hub,
      sessionManager,
      createMockInternalEventBus(),
      {} as SpaceManager
    );
  });

  it('publishes the interrupt through the cached lookup without waiting on provisioning', async () => {
    const handler = messageHubData.handlers.get('client.interrupt');
    expect(handler).toBeDefined();

    const result = (await handler!({ sessionId: 'session-1' }, {})) as { accepted: boolean };

    expect(result).toEqual({ accepted: true });
    expect(getCachedSession).toHaveBeenCalledWith('session-1');
    expect(getSessionForControl).not.toHaveBeenCalled();
  });

  it('throws when the session is not cached', async () => {
    const handler = messageHubData.handlers.get('client.interrupt');
    expect(handler).toBeDefined();
    getCachedSession.mockReturnValue(null);

    await expect(handler!({ sessionId: 'session-1' }, {})).rejects.toThrow('Session not found');
  });
});

describe('Session RPC Handlers — session.create universal-read operations injection', () => {
  let messageHubData: ReturnType<typeof createMockMessageHub>;

  function makeSessionFixture(sessionData: Record<string, unknown>) {
    const session = {
      id: 'sess-create-1',
      ...sessionData,
      config: { mcpServers: {} as Record<string, McpServerConfig> },
    };
    const mergeRuntimeMcpServers = mock((additional: Record<string, McpServerConfig>) => {
      const config = session.config as { mcpServers?: Record<string, McpServerConfig> };
      session.config = {
        ...config,
        mcpServers: { ...(config.mcpServers ?? {}), ...additional },
      };
    });
    const installedProviders: Array<() => OperationRegistry> = [];
    const setOperationRegistryProvider = mock((provider: () => OperationRegistry) => {
      installedProviders.push(provider);
    });
    const agentSession = {
      getSessionData: () => session,
      mergeRuntimeMcpServers,
      setOperationRegistryProvider,
    };
    const sessionManager = {
      createSession: mock(async () => session.id),
      getSession: mock(() => agentSession),
      getOperationRegistry: mock(() => createOperationRegistry([])),
    } as unknown as SessionManager;
    return {
      sessionManager,
      session,
      mergeRuntimeMcpServers,
      setOperationRegistryProvider,
      installedProviders,
    };
  }

  async function setupWith(
    sessionManager: SessionManager,
    spaceRuntimeService: unknown
  ): Promise<void> {
    messageHubData = createMockMessageHub();
    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(
      messageHubData.hub,
      sessionManager,
      createMockInternalEventBus(),
      {} as SpaceManager,
      spaceRuntimeService as SpaceRuntimeService
    );
  }

  function buildRuntimeService(sessionManager: SessionManager): SpaceRuntimeService {
    return new SpaceRuntimeService({
      db: {} as Database,
      spaceManager: {
        getSpace: () => Promise.resolve(null),
        listSpaces: () => Promise.resolve([]),
      } as unknown as SpaceManager,
      spaceWorkflowManager: {} as SpaceWorkflowManager,
      workflowRunRepo: {} as SpaceWorkflowRunRepository,
      taskRepo: {} as SpaceTaskRepository,
      nodeExecutionRepo: {
        getByAgentSessionId: () => null,
        getById: () => null,
      } as unknown as NodeExecutionRepository,
      sessionManager,
      tickIntervalMs: 60_000,
    });
  }

  it('leaves a non-space session on the default operation registry', async () => {
    const fixture = makeSessionFixture({});
    await setupWith(fixture.sessionManager, buildRuntimeService(fixture.sessionManager));

    const handler = messageHubData.handlers.get('session.create');
    expect(handler).toBeDefined();
    await handler!(
      {
        workspacePath: '/tmp/hyperneo-ws',
        config: { provider: 'anthropic', model: 'sonnet', thinkingLevel: 'off' },
      },
      {}
    );

    expect(fixture.setOperationRegistryProvider).not.toHaveBeenCalled();
    expect(fixture.mergeRuntimeMcpServers).not.toHaveBeenCalled();
  });

  it('refuses to create a session inside a Space', async () => {
    const fixture = makeSessionFixture({});
    await setupWith(fixture.sessionManager, {});

    const handler = messageHubData.handlers.get('session.create');
    expect(handler).toBeDefined();
    await expect(
      handler!({ workspacePath: '/tmp/hyperneo-ws', spaceId: 'space-1' }, {})
    ).rejects.toThrow('no longer created inside a Space');

    expect(fixture.sessionManager.createSession).not.toHaveBeenCalled();
  });
});

describe('Session RPC Handlers — session.create identity admission', () => {
  const catalog = [
    { id: 'opus', name: 'Opus', provider: 'anthropic', available: true },
    { id: 'glm-5', name: 'GLM 5', provider: 'glm', available: true },
  ] as ModelInfo[];

  async function create(request: Record<string, unknown>) {
    const messageHubData = createMockMessageHub();
    const createSession = mock(async () => 'sess-identity');
    const sessionManager = {
      createSession,
      getSession: mock(() => ({ getSessionData: () => ({ id: 'sess-identity' }) })),
    } as unknown as SessionManager;
    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(messageHubData.hub, sessionManager, createMockInternalEventBus());
    const handler = messageHubData.handlers.get('session.create')!;
    const outcome = await handler(request, {}).then(
      (value) => ({ value }),
      (error: Error) => ({ error: error.message })
    );
    return { outcome, createSession };
  }

  beforeEach(() => setModelsCache(new Map([['global', catalog]])));
  afterEach(() => clearModelsCache());

  it('refuses a create without model or effort before any session exists', async () => {
    const { outcome, createSession } = await create({ workspacePath: '/tmp/ws' });
    expect(outcome).toEqual({
      error:
        'identity_required: name provider, model and effort for new work (missing: provider, model, effort)',
    });
    expect(createSession).not.toHaveBeenCalled();
  });

  it('refuses a model without an effort', async () => {
    const { outcome, createSession } = await create({ config: { model: 'opus' } });
    expect(outcome).toEqual({
      error: 'identity_required: name provider, model and effort for new work (missing: effort)',
    });
    expect(createSession).not.toHaveBeenCalled();
  });

  it('takes the provider from the model catalog when the request omits it', async () => {
    const { outcome, createSession } = await create({
      config: { model: 'glm-5', thinkingLevel: 'think8k' },
    });
    expect(outcome).toMatchObject({ value: { sessionId: 'sess-identity' } });
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        config: { model: 'glm-5', thinkingLevel: 'think8k', provider: 'glm' },
      })
    );
  });

  it('refuses a request provider that disagrees with the model catalog', async () => {
    const { outcome, createSession } = await create({
      config: { provider: 'anthropic', model: 'glm-5', thinkingLevel: 'off' },
    });
    expect(outcome).toEqual({
      error: 'identity_required: the model catalog names provider glm, not anthropic',
    });
    expect(createSession).not.toHaveBeenCalled();
  });

  it('refuses a model the catalog does not list when the request names no provider', async () => {
    const { outcome, createSession } = await create({
      config: { model: 'unknown-model', thinkingLevel: 'off' },
    });
    expect(outcome).toEqual({
      error: 'identity_required: name provider, model and effort for new work (missing: provider)',
    });
    expect(createSession).not.toHaveBeenCalled();
  });

  it('starts a complete triple the catalog does not list', async () => {
    const { outcome, createSession } = await create({
      config: { provider: 'anthropic', model: 'sonnet', thinkingLevel: 'off' },
    });
    expect(outcome).toMatchObject({ value: { sessionId: 'sess-identity' } });
    expect(createSession).toHaveBeenCalledTimes(1);
  });
});

describe('Session RPC Handlers — session.sandbox.switch', () => {
  let messageHubData: ReturnType<typeof createMockMessageHub>;
  let updateSession: ReturnType<typeof mock>;
  let config: Record<string, unknown>;

  beforeEach(async () => {
    messageHubData = createMockMessageHub();
    updateSession = mock(async () => {});
    config = { model: 'sonnet' };
    const sessionManager = {
      getSessionForControl: mock(async () => ({
        getSessionData: () => ({ id: 's1', config }),
        isQueryActiveOrStarting: () => false,
      })),
      updateSession,
      getDatabase: () => ({
        getGlobalSettings: () => ({
          sandbox: { enabled: false, excludedCommands: ['git'], autoAllowBashIfSandboxed: true },
        }),
      }),
    } as unknown as SessionManager;
    const { setupSessionHandlers } = await import(
      '../../../../src/lib/rpc-handlers/session-handlers'
    );
    setupSessionHandlers(
      messageHubData.hub,
      sessionManager,
      createMockInternalEventBus(),
      {} as SpaceManager
    );
  });

  it.each([true, false])(
    'refuses Neo sandbox toggle %s without changing or restarting its query',
    async (enabled) => {
      const db = new Database(':memory:');
      const resetQuery = mock(async () => ({ success: true }));
      const neoConfig = { model: 'sonnet', sandbox: { enabled: false } };
      db.exec(`CREATE TABLE neo_session_bindings(session_id TEXT,concern_id TEXT,kind TEXT);
      INSERT INTO neo_session_bindings VALUES ('neo:synthetic',NULL,'neo')`);
      try {
        const manager = {
          getSessionForControl: async () => ({
            getSessionData: () => ({ id: 'neo:synthetic', config: neoConfig }),
            isQueryActiveOrStarting: () => true,
            resetQuery,
          }),
          updateSession,
          getDatabase: () => ({ getDatabase: () => db, getGlobalSettings: () => ({}) }),
        } as unknown as SessionManager;
        const hub = createMockMessageHub();
        const { setupSessionHandlers } = await import(
          '../../../../src/lib/rpc-handlers/session-handlers'
        );
        setupSessionHandlers(hub.hub, manager, createMockInternalEventBus(), {} as SpaceManager);
        const result = await hub.handlers.get('session.sandbox.switch')!(
          { sessionId: 'neo:synthetic', sandboxEnabled: enabled },
          {}
        );
        expect(result).toEqual({
          success: false,
          sandboxEnabled: false,
          error: expect.stringContaining('does not apply'),
        });
        expect(updateSession).not.toHaveBeenCalled();
        expect(resetQuery).not.toHaveBeenCalled();
        expect(neoConfig.sandbox.enabled).toBe(false);
      } finally {
        db.close();
      }
    }
  );

  it('turns the sandbox on for a chat created without one, using the global policy', async () => {
    const handler = messageHubData.handlers.get('session.sandbox.switch');
    const result = await handler!({ sessionId: 's1', sandboxEnabled: true }, {});

    expect(result).toEqual({ success: true, sandboxEnabled: true, error: undefined });
    expect(updateSession).toHaveBeenCalledWith('s1', {
      config: {
        model: 'sonnet',
        sandbox: { enabled: true, excludedCommands: ['git'], autoAllowBashIfSandboxed: true },
      },
    });
  });

  it("keeps a chat's own sandbox policy when switching it on", async () => {
    config = { model: 'sonnet', sandbox: { enabled: false, excludedCommands: [] } };
    const handler = messageHubData.handlers.get('session.sandbox.switch');
    await handler!({ sessionId: 's1', sandboxEnabled: true }, {});

    expect(updateSession).toHaveBeenCalledWith('s1', {
      config: { model: 'sonnet', sandbox: { enabled: true, excludedCommands: [] } },
    });
  });

  it('treats a chat without a sandbox as already off', async () => {
    const handler = messageHubData.handlers.get('session.sandbox.switch');
    const result = await handler!({ sessionId: 's1', sandboxEnabled: false }, {});

    expect(result).toEqual({ success: true, sandboxEnabled: false });
    expect(updateSession).not.toHaveBeenCalled();
  });

  describe('on an OXAP chat', () => {
    const stored = () => ({
      model: 'gpt-5.5',
      provider: 'anthropic-codex',
      harness: 'oxap-codex',
      sandbox: { enabled: false },
    });
    beforeEach(() => {
      config = stored();
    });

    it('refuses turning the sandbox on before it saves', async () => {
      const result = await messageHubData.handlers.get('session.sandbox.switch')!(
        { sessionId: 's1', sandboxEnabled: true },
        {}
      );
      expect(result).toEqual({
        success: false,
        sandboxEnabled: false,
        error: expect.stringContaining('this restriction is not supported'),
      });
      expect(updateSession).not.toHaveBeenCalled();
      expect(config).toEqual(stored());
    });

    it('refuses coordinator mode before it saves', async () => {
      const result = await messageHubData.handlers.get('session.coordinator.switch')!(
        { sessionId: 's1', coordinatorMode: true },
        {}
      );
      expect(result).toEqual({
        success: false,
        coordinatorMode: false,
        error: expect.stringContaining('this restriction is not supported'),
      });
      expect(updateSession).not.toHaveBeenCalled();
      expect(config).toEqual(stored());
    });

    it('refuses a thinking level before it saves', async () => {
      await expect(
        messageHubData.handlers.get('session.thinking.set')!(
          { sessionId: 's1', level: 'think16k' },
          {}
        )
      ).rejects.toThrow(/does not publish support for this thinking level/);
      expect(updateSession).not.toHaveBeenCalled();
      expect(config).toEqual(stored());
    });
  });
});
