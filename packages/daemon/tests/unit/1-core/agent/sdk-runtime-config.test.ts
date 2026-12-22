import { clearModelsCache, getModelInfo, setModelsCache } from '../../../../src/lib/model-service';
import type { ModelInfo } from '@hyperneo/shared';
import { describe, expect, it, beforeEach, mock } from 'bun:test';
import {
  SDKRuntimeConfig,
  type SDKRuntimeConfigContext,
} from '../../../../src/lib/agent/sdk-runtime-config';
import type { Session } from '@hyperneo/shared';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import type { DaemonHub } from '../../../helpers/daemon-hub';
import type { InternalEventBus } from '../../../../src/lib/internal-event-bus';
import type { Database } from '../../../../src/storage/database';
import type { SettingsManager } from '../../../../src/lib/settings-manager';
import type { ContextTracker } from '../../../../src/lib/agent/context-tracker';
import type { Logger } from '../../../../src/lib/logger';

describe('SDKRuntimeConfig', () => {
  let config: SDKRuntimeConfig;
  let mockSession: Session;
  let mockDb: Database;
  let mockDaemonHub: DaemonHub;
  let mockInternalEventBus: InternalEventBus<any>;
  let mockSettingsManager: SettingsManager;
  let mockContextTracker: ContextTracker;
  let mockLogger: Logger;
  let mockQueryObject: Query | null;
  let firstMessageReceived: boolean;

  let updateSessionSpy: ReturnType<typeof mock>;
  let emitSpy: ReturnType<typeof mock>;
  let updateWithDetailedBreakdownSpy: ReturnType<typeof mock>;
  let getContextUsageSpy: ReturnType<typeof mock>;
  let restartQuerySpy: ReturnType<typeof mock>;

  let setMaxThinkingTokensSpy: ReturnType<typeof mock>;
  let setPermissionModeSpy: ReturnType<typeof mock>;
  let mcpServerStatusSpy: ReturnType<typeof mock>;

  beforeEach(() => {
    mockSession = {
      id: 'test-session-id',
      title: 'Test Session',
      workspacePath: '/test/path',
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
      status: 'active',
      config: {
        model: 'default',
        maxTokens: 8192,
        temperature: 1.0,
        maxThinkingTokens: null,
        permissionMode: 'default',
      },
      metadata: {
        messageCount: 0,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalCost: 0,
        toolCallCount: 0,
      },
    };

    updateSessionSpy = mock(async () => {});
    mockDb = {
      updateSession: updateSessionSpy,
    } as unknown as Database;

    emitSpy = mock(async () => {});
    mockInternalEventBus = {
      publish: emitSpy,
      publishAsync: emitSpy,
      subscribe: mock((_: string, __: Function, ___: { subscriberName: string }) => () => {}),
    } as unknown as InternalEventBus<any>;
    mockDaemonHub = {
      emit: emitSpy,
    } as unknown as DaemonHub;

    mockSettingsManager = {} as unknown as SettingsManager;

    updateWithDetailedBreakdownSpy = mock(() => {});
    mockContextTracker = {
      updateWithDetailedBreakdown: updateWithDetailedBreakdownSpy,
      getContextInfo: mock(() => null),
      restoreFromMetadata: mock(() => {}),
      setModel: mock(() => {}),
    } as unknown as ContextTracker;

    mockLogger = {
      log: mock(() => {}),
      warn: mock(() => {}),
      error: mock(() => {}),
      debug: mock(() => {}),
      info: mock(() => {}),
    } as unknown as Logger;

    setMaxThinkingTokensSpy = mock(async () => {});
    setPermissionModeSpy = mock(async () => {});
    mcpServerStatusSpy = mock(async () => []);
    getContextUsageSpy = mock(async () => ({
      categories: [{ name: 'System prompt', tokens: 3600, color: 'gray' }],
      totalTokens: 3600,
      maxTokens: 200000,
      rawMaxTokens: 200000,
      percentage: 1.8,
      gridRows: [],
      model: 'claude-sonnet-4-6',
      memoryFiles: [],
      mcpTools: [],
      agents: [],
      isAutoCompactEnabled: false,
      apiUsage: null,
    }));

    mockQueryObject = {
      setMaxThinkingTokens: setMaxThinkingTokensSpy,
      setPermissionMode: setPermissionModeSpy,
      mcpServerStatus: mcpServerStatusSpy,
      getContextUsage: getContextUsageSpy,
    } as unknown as Query;

    restartQuerySpy = mock(async () => {});
    firstMessageReceived = true;
  });

  function createContext(
    overrides: Partial<SDKRuntimeConfigContext> = {}
  ): SDKRuntimeConfigContext {
    return {
      session: mockSession,
      db: mockDb,
      daemonHub: mockDaemonHub,
      internalEventBus: mockInternalEventBus,
      settingsManager: mockSettingsManager,
      contextTracker: mockContextTracker,
      logger: mockLogger,
      queryObject: mockQueryObject,
      firstMessageReceived,
      restartQuery: restartQuerySpy,
      ...overrides,
    };
  }

  function createConfig(overrides: Partial<SDKRuntimeConfigContext> = {}): SDKRuntimeConfig {
    return new SDKRuntimeConfig(createContext(overrides));
  }

  describe('constructor', () => {
    it('should create config with dependencies', () => {
      config = createConfig();
      expect(config).toBeDefined();
    });
  });

  describe('applyThinking', () => {
    it('sends the budget and effort to the live query', async () => {
      const applyFlagSettings = mock(async () => {});
      Object.assign(mockQueryObject as object, { applyFlagSettings });
      config = createConfig();

      await config.applyThinking({ maxThinkingTokens: 0, effortLevel: 'low' });

      expect(setMaxThinkingTokensSpy).toHaveBeenCalledWith(0);
      expect(applyFlagSettings).toHaveBeenCalledWith({ effortLevel: 'low' });
    });

    it('turns thinking off through the CLI env and back on with 0', async () => {
      const applyFlagSettings = mock(async () => {});
      Object.assign(mockQueryObject as object, { applyFlagSettings });
      config = createConfig();

      await config.applyThinking({ disableThinking: true });
      await config.applyThinking({ disableThinking: false, effortLevel: 'high' });

      expect(applyFlagSettings.mock.calls).toEqual([
        [{ env: { CLAUDE_CODE_DISABLE_THINKING: '1' } }],
        [{ effortLevel: 'high', env: { CLAUDE_CODE_DISABLE_THINKING: '0' } }],
      ]);
    });

    it('leaves the query untouched when nothing resolves', async () => {
      config = createConfig();
      await config.applyThinking({});

      expect(setMaxThinkingTokensSpy).not.toHaveBeenCalled();
    });
  });

  describe('setMaxThinkingTokens', () => {
    it('should set tokens when query not active', async () => {
      config = createConfig({ queryObject: null });

      const result = await config.setMaxThinkingTokens(10000);

      expect(result).toEqual({ success: true });
      expect(mockSession.config.maxThinkingTokens).toBe(10000);
      expect(updateSessionSpy).toHaveBeenCalledWith('test-session-id', {
        config: mockSession.config,
      });
    });

    it('should set tokens when transport not ready', async () => {
      config = createConfig({ firstMessageReceived: false });

      const result = await config.setMaxThinkingTokens(5000);

      expect(result).toEqual({ success: true });
      expect(mockSession.config.maxThinkingTokens).toBe(5000);
      expect(setMaxThinkingTokensSpy).not.toHaveBeenCalled();
    });

    it('should call SDK setMaxThinkingTokens when query active', async () => {
      config = createConfig();

      const result = await config.setMaxThinkingTokens(20000);

      expect(result).toEqual({ success: true });
      expect(setMaxThinkingTokensSpy).toHaveBeenCalledWith(20000);
      expect(mockSession.config.maxThinkingTokens).toBe(20000);
      expect(updateSessionSpy).toHaveBeenCalled();
    });

    it('should emit session.updated event', async () => {
      config = createConfig();

      await config.setMaxThinkingTokens(15000);

      expect(emitSpy).toHaveBeenCalledWith('session.updated', {
        sessionId: 'test-session-id',
        source: 'thinking-tokens',
        session: { config: mockSession.config },
      });
    });

    it('should handle null tokens (disable thinking)', async () => {
      mockSession.config.maxThinkingTokens = 10000;
      config = createConfig();

      const result = await config.setMaxThinkingTokens(null);

      expect(result).toEqual({ success: true });
      expect(mockSession.config.maxThinkingTokens).toBeNull();
      expect(setMaxThinkingTokensSpy).toHaveBeenCalledWith(null);
    });

    it('should return error on failure', async () => {
      setMaxThinkingTokensSpy.mockRejectedValue(new Error('SDK error'));
      config = createConfig();

      const result = await config.setMaxThinkingTokens(10000);

      expect(result).toEqual({ success: false, error: 'SDK error' });
      expect(mockLogger.error).toHaveBeenCalledWith(
        'Failed to set max thinking tokens:',
        expect.any(Error)
      );
    });

    it('should handle non-Error throws', async () => {
      setMaxThinkingTokensSpy.mockRejectedValue('string error');
      config = createConfig();

      const result = await config.setMaxThinkingTokens(10000);

      expect(result).toEqual({ success: false, error: 'string error' });
    });

    it('should handle query without setMaxThinkingTokens method', async () => {
      config = createConfig({ queryObject: {} as Query });

      const result = await config.setMaxThinkingTokens(10000);

      expect(result).toEqual({ success: true });
      expect(mockSession.config.maxThinkingTokens).toBe(10000);
    });
  });

  describe('setPermissionMode', () => {
    it('should set mode when query not active', async () => {
      config = createConfig({ queryObject: null });

      const result = await config.setPermissionMode('acceptEdits');

      expect(result).toEqual({ success: true });
      expect(mockSession.config.permissionMode).toBe('acceptEdits');
      expect(updateSessionSpy).toHaveBeenCalledWith('test-session-id', {
        config: mockSession.config,
      });
    });

    it('should set mode when transport not ready', async () => {
      config = createConfig({ firstMessageReceived: false });

      const result = await config.setPermissionMode('bypassPermissions');

      expect(result).toEqual({ success: true });
      expect(mockSession.config.permissionMode).toBe('bypassPermissions');
      expect(setPermissionModeSpy).not.toHaveBeenCalled();
    });

    it('should call SDK setPermissionMode when query active', async () => {
      config = createConfig();

      const result = await config.setPermissionMode('prompt');

      expect(result).toEqual({ success: true });
      expect(setPermissionModeSpy).toHaveBeenCalledWith('prompt');
      expect(mockSession.config.permissionMode).toBe('prompt');
    });

    it('persists config + db BEFORE the CLI write (deferred-switch staleness guard)', async () => {
      let resolveCli: () => void = () => {};
      setPermissionModeSpy.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolveCli = resolve;
          })
      );
      config = createConfig();

      const pending = config.setPermissionMode('acceptEdits');
      expect(mockSession.config.permissionMode).toBe('acceptEdits');
      expect(updateSessionSpy).toHaveBeenCalledWith('test-session-id', {
        config: mockSession.config,
      });
      expect(setPermissionModeSpy).not.toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(setPermissionModeSpy).toHaveBeenCalledWith('acceptEdits');

      resolveCli();
      await expect(pending).resolves.toEqual({ success: true });
    });

    it('should emit session.updated event', async () => {
      config = createConfig();

      await config.setPermissionMode('acceptEdits');

      expect(emitSpy).toHaveBeenCalledWith('session.updated', {
        sessionId: 'test-session-id',
        source: 'permission-mode',
        session: { config: mockSession.config },
      });
    });

    it('should return error on failure', async () => {
      setPermissionModeSpy.mockRejectedValue(new Error('Permission error'));
      config = createConfig();

      const result = await config.setPermissionMode('invalid');

      expect(result).toEqual({ success: false, error: 'Permission error' });
      expect(mockLogger.error).toHaveBeenCalledWith(
        'Failed to set permission mode:',
        expect.any(Error)
      );
    });

    it('should handle non-Error throws', async () => {
      setPermissionModeSpy.mockRejectedValue('string error');
      config = createConfig();

      const result = await config.setPermissionMode('invalid');

      expect(result).toEqual({ success: false, error: 'string error' });
    });

    it('should handle query without setPermissionMode method', async () => {
      config = createConfig({ queryObject: {} as Query });

      const result = await config.setPermissionMode('acceptEdits');

      expect(result).toEqual({ success: true });
      expect(mockSession.config.permissionMode).toBe('acceptEdits');
    });
  });

  describe('on an OXAP chat', () => {
    beforeEach(() => {
      mockSession.config = {
        ...mockSession.config,
        provider: 'anthropic-codex',
        harness: 'oxap-codex',
      };
    });

    for (const live of [true, false]) {
      it(`refuses a plan permission mode before it saves (${live ? 'live' : 'cold'})`, async () => {
        firstMessageReceived = live;
        const before = structuredClone(mockSession.config);
        const result = await new SDKRuntimeConfig(createContext()).setPermissionMode('plan');
        expect(result).toEqual({
          success: false,
          error: expect.stringContaining('this restriction is not supported'),
        });
        expect(updateSessionSpy).not.toHaveBeenCalled();
        expect(setPermissionModeSpy).not.toHaveBeenCalled();
        expect(mockSession.config).toEqual(before);
      });

      it(`refuses max thinking tokens before it saves (${live ? 'live' : 'cold'})`, async () => {
        firstMessageReceived = live;
        const before = structuredClone(mockSession.config);
        const result = await new SDKRuntimeConfig(createContext()).setMaxThinkingTokens(2048);
        expect(result).toEqual({
          success: false,
          error: expect.stringContaining('this restriction is not supported'),
        });
        expect(updateSessionSpy).not.toHaveBeenCalled();
        expect(setMaxThinkingTokensSpy).not.toHaveBeenCalled();
        expect(mockSession.config).toEqual(before);
      });
    }

    it('still accepts the default permission mode', async () => {
      const result = await new SDKRuntimeConfig(createContext()).setPermissionMode('default');
      expect(result).toEqual({ success: true });
    });
  });

  describe('refreshContextUsage', () => {
    it('refreshes context via SDK getContextUsage()', async () => {
      config = createConfig();

      await config.refreshContextUsage();

      expect(getContextUsageSpy).toHaveBeenCalledTimes(1);
      expect(updateWithDetailedBreakdownSpy).toHaveBeenCalled();
      expect(emitSpy).toHaveBeenCalledWith(
        'context.updated',
        expect.objectContaining({
          sessionId: 'test-session-id',
          contextInfo: expect.any(Object),
        })
      );
    });

    it('keeps capacity observations in the endpoint session scope', async () => {
      clearModelsCache();
      const model = {
        id: 'claude-sonnet-4-6',
        alias: 'claude-sonnet-4-6',
        provider: 'anthropic',
        contextWindow: 200_000,
      } as ModelInfo;
      setModelsCache(new Map([['global', [model]]]));
      mockSession.config = {
        ...mockSession.config,
        model: model.id,
        provider: model.provider,
        providerConfig: { baseUrl: 'https://endpoint.example.test' },
      };
      const response = await getContextUsageSpy();
      getContextUsageSpy.mockImplementation(async () => ({
        ...response,
        model: model.id,
        maxTokens: 600_000,
        rawMaxTokens: 600_000,
      }));
      config = createConfig();
      try {
        await config.refreshContextUsage();
        expect((await getModelInfo(model.id, 'global', model.provider))?.contextWindow).toBe(
          200_000
        );
        expect((await getModelInfo(model.id, mockSession.id, model.provider))?.contextWindow).toBe(
          600_000
        );
      } finally {
        clearModelsCache();
      }
    });

    it('skips context refresh when no live query handle', async () => {
      config = createConfig({ queryObject: null });

      await config.refreshContextUsage();

      expect(getContextUsageSpy).not.toHaveBeenCalled();
      expect(updateWithDetailedBreakdownSpy).not.toHaveBeenCalled();
    });

    it('never injects /context into any message queue', async () => {
      const enqueueSpy = mock(async () => {});
      const mqStub = {
        enqueue: enqueueSpy,
        isRunning: () => true,
      };
      config = createConfig({
        ...({ messageQueue: mqStub } as unknown as Partial<SDKRuntimeConfigContext>),
      });

      await config.refreshContextUsage();

      expect(enqueueSpy).not.toHaveBeenCalled();
    });

    it('swallows getContextUsage failures', async () => {
      getContextUsageSpy.mockRejectedValue(new Error('SDK error'));
      config = createConfig();

      await config.refreshContextUsage();

      expect(updateWithDetailedBreakdownSpy).not.toHaveBeenCalled();
    });
  });
});
