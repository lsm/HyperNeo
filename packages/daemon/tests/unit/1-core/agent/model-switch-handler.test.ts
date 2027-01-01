import { describe, expect, it, beforeEach, afterEach, mock } from 'bun:test';
import {
  canSwitchModelLive,
  ModelSwitchHandler,
  wireModelForLiveSwitch,
  modelSwitchTiming,
  type ModelSwitchHandlerContext,
} from '../../../../src/lib/agent/model-switch-handler';
import type { Session, ModelInfo } from '@hyperneo/shared';
import type { MessageHub } from '@hyperneo/shared';
import type { DaemonHub } from '../../../helpers/daemon-hub';
import type { InternalEventBus } from '../../../../src/lib/internal-event-bus';
import type { Database } from '../../../../src/storage/database';
import type { ContextTracker } from '../../../../src/lib/agent/context-tracker';
import type { ProcessingStateManager } from '../../../../src/lib/agent/processing-state-manager';
import type { QueryLifecycleManager } from '../../../../src/lib/agent/query-lifecycle-manager';
import type { MessageQueue } from '../../../../src/lib/agent/message-queue';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import type { ErrorManager } from '../../../../src/lib/error-manager';
import type { Logger } from '../../../../src/lib/logger';
import { generateUUID } from '@hyperneo/shared';
import {
  resetProviderFactory,
  initializeProviders,
  waitForOptionalProviderRegistration,
  getProviderRegistry,
} from '../../../../src/lib/providers/factory';
import { resetProviderRegistry } from '../../../../src/lib/providers/registry';
import { setModelsCache, clearModelsCache } from '../../../../src/lib/model-service';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Database as SQLite } from '../../../../src/storage/sqlite-compat';
import { createNeoTables } from '../../../../src/storage/schema/neo';
import { getSDKSessionFilePath } from '../../../../src/lib/sdk-session-file-manager';
import { queryCompactionSettings } from '../../../../src/lib/agent/query-like';

const TEST_MODELS: ModelInfo[] = [
  {
    id: 'default',
    name: 'Claude Sonnet 4.5',
    alias: 'sonnet',
    family: 'sonnet',
    provider: 'anthropic',
    contextWindow: 200000,
    description: 'Default Sonnet model',
    releaseDate: '2025-01-01',
    available: true,
  },
  {
    id: 'opus',
    name: 'Claude Opus 4.5',
    alias: 'opus',
    family: 'opus',
    provider: 'anthropic',
    contextWindow: 200000,
    description: 'Opus model',
    releaseDate: '2025-01-01',
    available: true,
  },
  {
    id: 'haiku',
    name: 'Claude Haiku 4.5',
    alias: 'haiku',
    family: 'haiku',
    provider: 'anthropic',
    contextWindow: 200000,
    description: 'Haiku model',
    releaseDate: '2025-01-01',
    available: true,
  },
  {
    id: 'glm-5',
    name: 'GLM-5',
    alias: 'glm',
    family: 'glm',
    provider: 'glm',
    contextWindow: 200000,
    description: 'GLM model',
    releaseDate: '2026-01-01',
    available: true,
  },
  {
    id: 'kimi-k3[1m]',
    name: 'Kimi K3',
    alias: 'k3',
    family: 'kimi',
    provider: 'kimi',
    contextWindow: 1_048_576,
    description: 'Kimi K3 1M context',
    releaseDate: '2026-01-01',
    available: true,
    providerAliases: ['k3', 'kimi-k3', 'k3[1m]', 'kimi-k3[1m]'],
    providerAliasPrefixes: ['moonshot-k3'],
  },
  {
    id: 'k3-256k',
    name: 'Kimi K3 (256K)',
    alias: 'k3-256k',
    family: 'kimi',
    provider: 'kimi',
    contextWindow: 262_144,
    description: 'Kimi K3 256K context',
    releaseDate: '2026-01-01',
    available: true,
    providerAliases: ['kimi-k3-256k'],
  },
  {
    id: 'claude-opus-4.6',
    name: 'Claude Opus 4.6 (Copilot)',
    alias: 'copilot-anthropic-opus',
    family: 'opus',
    provider: 'anthropic-copilot',
    contextWindow: 200000,
    description: 'Claude Opus via GitHub Copilot',
    releaseDate: '2025-11-01',
    available: true,
  },
  {
    id: 'claude-sonnet-4.6',
    name: 'Claude Sonnet 4.6 (Copilot)',
    alias: 'copilot-anthropic-sonnet',
    family: 'sonnet',
    provider: 'anthropic-copilot',
    contextWindow: 200000,
    description: 'Claude Sonnet 4.6 via Copilot',
    releaseDate: '2025-11-01',
    available: true,
  },
];

describe('ModelSwitchHandler', () => {
  let handler: ModelSwitchHandler;
  let mockSession: Session;
  let mockDb: Database;
  let mockMessageHub: MessageHub;
  let mockDaemonHub: DaemonHub;
  let mockInternalEventBus: InternalEventBus<any>;
  let mockContextTracker: ContextTracker;
  let mockStateManager: ProcessingStateManager;
  let mockErrorManager: ErrorManager;
  let mockLogger: Logger;
  let mockLifecycleManager: QueryLifecycleManager;

  let publishSpy: ReturnType<typeof mock>;
  let emitSpy: ReturnType<typeof mock>;
  let updateSessionSpy: ReturnType<typeof mock>;
  let setModelSpy: ReturnType<typeof mock>;
  let handleErrorSpy: ReturnType<typeof mock>;
  let setModelTrackerSpy: ReturnType<typeof mock>;
  let restartSpy: ReturnType<typeof mock>;

  beforeEach(async () => {
    resetProviderRegistry();
    resetProviderFactory();
    clearModelsCache();
    const registry = initializeProviders();
    await waitForOptionalProviderRegistration(registry);

    const cache = new Map<string, ModelInfo[]>();
    cache.set('global', TEST_MODELS);
    setModelsCache(cache);

    const sessionId = generateUUID();

    mockSession = {
      id: sessionId,
      title: 'Test Session',
      workspacePath: '/test/workspace',
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
      status: 'active',
      config: {
        model: 'default',
        provider: 'anthropic',
        maxTokens: 8192,
        temperature: 1.0,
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

    publishSpy = mock(async () => {});
    emitSpy = mock(async () => {});
    mockInternalEventBus = {
      publish: emitSpy,
      publishAsync: emitSpy,
      subscribe: mock((_: string, __: Function, ___: { subscriberName: string }) => () => {}),
    } as unknown as InternalEventBus<any>;
    updateSessionSpy = mock(() => {});
    setModelSpy = mock(async () => {});
    handleErrorSpy = mock(async () => {});
    setModelTrackerSpy = mock(() => {});
    restartSpy = mock(async () => {});

    mockDb = {
      updateSession: updateSessionSpy,
      providers: { getProviderByProviderId: () => null },
    } as unknown as Database;

    mockMessageHub = {
      event: publishSpy,
      onRequest: mock((_method: string, _handler: Function) => () => {}),
      query: mock(async () => ({})),
      command: mock(async () => {}),
    } as unknown as MessageHub;

    mockDaemonHub = {
      emit: emitSpy,
    } as unknown as DaemonHub;

    mockContextTracker = {
      setModel: setModelTrackerSpy,
    } as unknown as ContextTracker;

    mockStateManager = {
      getState: mock(() => ({ status: 'idle' })),
    } as unknown as ProcessingStateManager;

    mockErrorManager = {
      handleError: handleErrorSpy,
    } as unknown as ErrorManager;

    mockLogger = {
      log: mock(() => {}),
      info: mock(() => {}),
      error: mock(() => {}),
      warn: mock(() => {}),
      debug: mock(() => {}),
    } as unknown as Logger;

    mockLifecycleManager = {
      restart: restartSpy,
    } as unknown as QueryLifecycleManager;
  });

  function createContext(
    overrides: Partial<ModelSwitchHandlerContext> = {}
  ): ModelSwitchHandlerContext {
    return {
      session: mockSession,
      db: mockDb,
      messageHub: mockMessageHub,
      daemonHub: mockDaemonHub,
      internalEventBus: mockInternalEventBus,
      contextTracker: mockContextTracker,
      stateManager: mockStateManager,
      errorManager: mockErrorManager,
      logger: mockLogger,
      lifecycleManager: mockLifecycleManager,
      queryObject: {} as unknown as Query,
      queryPromise: null,
      messageQueue: { isRunning: mock(() => false) } as unknown as MessageQueue,
      firstMessageReceived: true,
      ...overrides,
    };
  }

  function createHandler(overrides: Partial<ModelSwitchHandlerContext> = {}): ModelSwitchHandler {
    return new ModelSwitchHandler(createContext(overrides));
  }

  afterEach(() => {
    resetProviderRegistry();
    resetProviderFactory();
    clearModelsCache();
  });

  describe('getCurrentModel', () => {
    it('should return current model info', () => {
      handler = createHandler();
      const modelInfo = handler.getCurrentModel();
      expect(modelInfo.id).toBe('default');
      expect(modelInfo.info).toBeNull();
    });

    it('should reflect session config model', () => {
      mockSession.config.model = 'opus';
      handler = createHandler();
      const modelInfo = handler.getCurrentModel();
      expect(modelInfo.id).toBe('opus');
    });

    it('should return info as null (fetched asynchronously)', () => {
      handler = createHandler();
      const modelInfo = handler.getCurrentModel();
      expect(modelInfo).toEqual({
        id: 'default',
        info: null,
      });
    });

    it('should track model changes in session config', () => {
      handler = createHandler();
      expect(handler.getCurrentModel().id).toBe('default');

      mockSession.config.model = 'haiku';
      expect(handler.getCurrentModel().id).toBe('haiku');

      mockSession.config.model = 'opus';
      expect(handler.getCurrentModel().id).toBe('opus');
    });
  });

  describe('constructor', () => {
    it('should accept all required dependencies', () => {
      const newHandler = createHandler();
      expect(newHandler).toBeDefined();
      expect(newHandler.getCurrentModel).toBeDefined();
      expect(newHandler.switchModel).toBeDefined();
    });
  });

  describe('context usage', () => {
    it('should use session from context', () => {
      handler = createHandler();
      const modelInfo = handler.getCurrentModel();
      expect(modelInfo.id).toBe(mockSession.config.model);
    });
  });

  describe('switchModel', () => {
    const VALID_MODEL = 'opus';

    describe('transcript cleanup on provider switches', () => {
      let sdkDir: string;
      let previousSdkDir: string | undefined;
      let sqlite: SQLite;

      beforeEach(() => {
        previousSdkDir = process.env.TEST_SDK_SESSION_DIR;
        sdkDir = mkdtempSync(join(tmpdir(), 'hyperneo-model-switch-'));
        process.env.TEST_SDK_SESSION_DIR = sdkDir;
        sqlite = new SQLite(':memory:');
        createNeoTables(sqlite);
        mockDb = { ...mockDb, getDatabase: () => sqlite } as unknown as Database;
        mockSession.sdkSessionId = generateUUID();
        mockSession.config.model = 'glm-5';
        mockSession.config.provider = 'glm';
      });

      afterEach(() => {
        sqlite.close();
        if (previousSdkDir === undefined) delete process.env.TEST_SDK_SESSION_DIR;
        else process.env.TEST_SDK_SESSION_DIR = previousSdkDir;
        rmSync(sdkDir, { recursive: true, force: true });
      });

      const cases = [
        { name: 'Neo', binding: 'neo', path: 'workspace' },
        { name: 'delegated worker', binding: 'worker', path: 'workspace' },
        { name: 'ordinary workspace', binding: null, path: 'workspace' },
        { name: 'ordinary worktree', binding: null, path: 'worktree' },
        { name: 'unbound Neo-prefixed session', binding: null, path: 'cwd', neoPrefix: true },
        { name: 'ordinary workspace-free session', binding: null, path: 'cwd' },
      ] as const;

      for (const scenario of cases) {
        for (const active of [false, true]) {
          it(`strips only the ${scenario.name} transcript with an ${active ? 'active' : 'idle'} query`, async () => {
            if (scenario.binding || ('neoPrefix' in scenario && scenario.neoPrefix)) {
              mockSession.id = `neo:${mockSession.id}`;
            }
            mockSession.workspacePath =
              scenario.path === 'workspace' || scenario.path === 'worktree'
                ? '/test/workspace'
                : null;
            if (scenario.path === 'worktree') {
              mockSession.worktree = {
                isWorktree: true,
                worktreePath: '/test/worktree',
                branch: 'session/test',
                mainRepoPath: '/test/workspace',
              };
            }
            if (scenario.binding) {
              const projectId = null;
              sqlite
                .prepare('INSERT INTO neo_session_bindings VALUES (?, ?, ?)')
                .run(mockSession.id, projectId, scenario.binding);
            }

            const coordinatorPath = '/test/previous-sdk-origin';
            const workspacePath =
              scenario.path === 'worktree'
                ? '/test/worktree'
                : (mockSession.workspacePath ?? process.cwd());
            const decoyPath =
              scenario.path === 'worktree' ? mockSession.workspacePath! : coordinatorPath;
            const sdkId = mockSession.sdkSessionId!;
            const transcript = await getSDKSessionFilePath(workspacePath, sdkId);
            const decoy = await getSDKSessionFilePath(decoyPath, sdkId);
            const content = `${JSON.stringify({
              type: 'assistant',
              message: {
                role: 'assistant',
                content: [
                  { type: 'thinking', thinking: 'Private reasoning', signature: 'old-provider' },
                  { type: 'text', text: 'Answer stays' },
                  { type: 'tool_use', id: 'tool', name: 'test', input: {} },
                ],
              },
            })}\n`;
            for (const path of [transcript, decoy]) {
              mkdirSync(dirname(path), { recursive: true });
              writeFileSync(path, content);
            }

            let atStop: string | undefined;
            restartSpy.mockImplementation(
              async (options?: { beforeStart?: () => Promise<void> }) => {
                atStop = readFileSync(transcript, 'utf8');
                await options?.beforeStart?.();
              }
            );
            handler = createHandler({ queryObject: active ? createContext().queryObject : null });
            const result = await handler.switchModel(VALID_MODEL, 'anthropic');

            expect(result.success).toBe(true);
            expect(mockSession.sdkSessionId).toBe(sdkId);
            expect(JSON.parse(readFileSync(transcript, 'utf8')).message.content).toEqual([
              { type: 'text', text: 'Answer stays' },
              { type: 'tool_use', id: 'tool', name: 'test', input: {} },
            ]);
            expect(readFileSync(decoy, 'utf8')).toBe(content);
            expect(atStop).toBe(active ? content : undefined);
            expect(restartSpy).toHaveBeenCalledTimes(active ? 1 : 0);
          });
        }
      }
      const orderings = [
        {
          name: 'idle switch rewrites history before the budget check and announcement',
          active: false,
          defer: false,
          expected: ['budget stripped', 'announced stripped'],
        },
        {
          name: 'restart stops and rewrites history before the budget check and announcement',
          active: true,
          defer: false,
          expected: ['stopped original', 'budget stripped', 'announced stripped'],
        },
        {
          name: 'deferred start stops and rewrites history before announcing',
          active: true,
          defer: true,
          expected: ['stopped original', 'announced stripped'],
        },
      ];

      for (const ordering of orderings) {
        it(ordering.name, async () => {
          mockSession.workspacePath = '/test/workspace';
          const transcript = await getSDKSessionFilePath(
            '/test/workspace',
            mockSession.sdkSessionId!
          );
          mkdirSync(dirname(transcript), { recursive: true });
          writeFileSync(
            transcript,
            `${JSON.stringify({
              type: 'assistant',
              message: {
                role: 'assistant',
                content: [
                  { type: 'thinking', thinking: 'Private reasoning', signature: 'old-provider' },
                ],
              },
            })}\n`
          );
          const events: string[] = [];
          const note = (step: string) => {
            const history = readFileSync(transcript, 'utf8').includes('Private reasoning')
              ? 'original'
              : 'stripped';
            events.push(`${step} ${history}`);
          };
          emitSpy.mockImplementation(async () => note('announced'));
          restartSpy.mockImplementation(async (options?: { beforeStart?: () => Promise<void> }) => {
            note('stopped');
            await options?.beforeStart?.();
          });
          handler = createHandler({
            queryObject: ordering.active ? createContext().queryObject : null,
            lifecycleManager: {
              restart: restartSpy,
              stop: async () => note('stopped'),
            } as unknown as QueryLifecycleManager,
            reevaluateContextBudgetAfterModelSwitch: async () => note('budget'),
          });

          const result = await handler.switchModel(
            VALID_MODEL,
            'anthropic',
            false,
            undefined,
            ordering.defer
          );

          expect(result.success).toBe(true);
          expect(events).toEqual(ordering.expected);
          expect(readFileSync(transcript, 'utf8')).not.toContain('Private reasoning');
        });
      }
    });

    describe('when query not started', () => {
      it('should update config without starting an empty query when query not started', async () => {
        handler = createHandler({ queryObject: null });
        const result = await handler.switchModel(VALID_MODEL, 'anthropic');

        expect(result.success).toBe(true);
        expect(updateSessionSpy).toHaveBeenCalledWith(
          mockSession.id,
          expect.objectContaining({
            config: expect.objectContaining({ model: 'opus', provider: expect.any(String) }),
          })
        );
        expect(setModelTrackerSpy).toHaveBeenCalled();
        expect(restartSpy).not.toHaveBeenCalled();
      });

      it('should pass only serializable config fields (no closures or cyclic refs)', async () => {
        const mockCallback = () => {};
        const liveObj = { handler: mockCallback };
        (mockSession.config as Record<string, unknown>)['mcpServers'] = { 'room-tools': liveObj };

        handler = createHandler({ queryObject: null });
        const result = await handler.switchModel(VALID_MODEL, 'anthropic');

        expect(result.success).toBe(true);
        const callArg = updateSessionSpy.mock.calls[0][1] as { config: Record<string, unknown> };
        expect(callArg.config).toHaveProperty('model', 'opus');
        expect(callArg.config).not.toHaveProperty('mcpServers');
      });

      it('should emit session.updated event', async () => {
        handler = createHandler({ queryObject: null });
        await handler.switchModel(VALID_MODEL, 'anthropic');

        expect(emitSpy).toHaveBeenCalledWith(
          'session.updated',
          expect.objectContaining({
            sessionId: mockSession.id,
            source: 'model-switch',
          })
        );
      });

      it('should align provider with model for pre-query cross-provider switches', async () => {
        mockSession.config.model = 'glm-5';
        mockSession.config.provider = 'glm';

        handler = createHandler({ queryObject: null });
        const result = await handler.switchModel(VALID_MODEL, 'anthropic');

        expect(result.success).toBe(true);
        expect(mockSession.config.provider).toBe('anthropic');
      });
    });

    describe('when transport not ready', () => {
      it('should restart query when queryObject exists even if transport not ready', async () => {
        handler = createHandler({ firstMessageReceived: false });
        const result = await handler.switchModel(VALID_MODEL, 'anthropic');

        expect(result.success).toBe(true);
        expect(updateSessionSpy).toHaveBeenCalled();
        expect(restartSpy).toHaveBeenCalled();
      });

      it('should not restart when queryObject does not exist (query not started)', async () => {
        handler = createHandler({ queryObject: null, firstMessageReceived: false });
        const result = await handler.switchModel(VALID_MODEL, 'anthropic');

        expect(result.success).toBe(true);
        expect(updateSessionSpy).toHaveBeenCalled();
        expect(restartSpy).not.toHaveBeenCalled();
      });

      it('should restart when query startup is in flight before queryObject exists', async () => {
        handler = createHandler({
          queryObject: null,
          queryPromise: new Promise(() => {}),
          firstMessageReceived: false,
        });

        const result = await handler.switchModel(VALID_MODEL, 'anthropic');

        expect(result.success).toBe(true);
        expect(updateSessionSpy).toHaveBeenCalled();
        expect(restartSpy).toHaveBeenCalled();
      });
    });

    describe('when the live query can switch models itself', () => {
      it('switches a running Anthropic query to the 1M CLI model', async () => {
        const id = 'claude-opus-5-5';
        mockSession.config.model = 'claude-sonnet-5-5';
        setModelsCache(
          new Map([
            [
              'global',
              [
                ...TEST_MODELS,
                {
                  ...TEST_MODELS[0],
                  id: 'claude-sonnet-5-5',
                  alias: 'claude-sonnet-5-5',
                  contextWindow: 1_000_000,
                },
                { ...TEST_MODELS[0], id, alias: id, contextWindow: 1_000_000 },
              ],
            ],
          ])
        );
        handler = createHandler({ queryObject: { setModel: setModelSpy } as unknown as Query });
        const result = await handler.switchModel(id, 'anthropic');
        expect(result.success).toBe(true);
        expect(setModelSpy).toHaveBeenCalledWith(`${id}[1m]`);
        expect(mockSession.config.model).toBe(id);
      });

      it('switches the running anthropic query in place instead of restarting', async () => {
        const reevaluateSpy = mock(async () => {});
        handler = createHandler({
          queryObject: { setModel: setModelSpy } as unknown as Query,
          reevaluateContextBudgetAfterModelSwitch: reevaluateSpy,
        });
        const result = await handler.switchModel(VALID_MODEL, 'anthropic');

        expect(result.success).toBe(true);
        expect(setModelSpy).toHaveBeenCalledWith(mockSession.config.model);
        expect(restartSpy).not.toHaveBeenCalled();
        expect(reevaluateSpy).toHaveBeenCalledTimes(1);
      });

      it('keeps Neo live only when the window and hard limit stay the same', async () => {
        const sqlite = new SQLite(':memory:');
        try {
          createNeoTables(sqlite);
          mockSession.id = `neo:${generateUUID()}`;
          sqlite
            .prepare('INSERT INTO neo_session_bindings VALUES (?, NULL, ?)')
            .run(mockSession.id, 'neo');
          mockSession.config.model = 'fixture-a';
          mockSession.config.autoCompactPercent = 10;
          const fixture = (id: string, contextWindow: number) => ({
            ...TEST_MODELS[0],
            id,
            alias: `${id}-alias`,
            contextWindow,
          });
          setModelsCache(
            new Map([
              [
                'global',
                [
                  fixture('fixture-a', 1_000_000),
                  fixture('fixture-b', 1_000_000),
                  fixture('fixture-c', 200_000),
                  fixture('fixture-d', 1_000_000),
                ],
              ],
            ])
          );
          const queryObject = { setModel: setModelSpy } as unknown as Query;
          queryCompactionSettings.set(queryObject, {
            autoCompactPercent: undefined,
            hardLimitTokens: 250_000,
          });
          handler = createHandler({
            queryObject,
            db: {
              ...mockDb,
              getDatabase: () => sqlite,
              getGlobalSettings: () => ({
                neo: {
                  preferences: {
                    model: 'fixture-a',
                    provider: 'anthropic',
                    autoCompactPercent: 10,
                    fallbacks: [
                      { model: 'fixture-b', provider: 'anthropic', autoCompactPercent: 60 },
                      {
                        model: 'fixture-d',
                        provider: 'anthropic',
                        compaction: { hardLimitTokens: 500_000 },
                      },
                    ],
                  },
                },
              }),
            } as unknown as Database,
          });
          expect(await handler.canSwitchLive('fixture-b', 'anthropic')).toBe(true);
          expect(await handler.canSwitchLive('fixture-c', 'anthropic')).toBe(false);
          expect(await handler.canSwitchLive('fixture-d', 'anthropic')).toBe(false);
          expect(await handler.canSwitchLive('fixture-d-alias', 'anthropic')).toBe(false);
        } finally {
          sqlite.close();
        }
      });
    });

    describe('when a third-party query switches models in place', () => {
      it('switches live and refreshes the pinned model env once the session is idle', async () => {
        const restartQuerySpy = mock(async () => {});
        const glmModels = [
          { id: 'glm-5.3', name: 'GLM 5.3', provider: 'glm', contextWindow: 200_000 },
          { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', provider: 'glm', contextWindow: 200_000 },
        ] as ModelInfo[];
        setModelsCache(new Map([['global', [...TEST_MODELS, ...glmModels]]]));
        mockSession.config = { ...mockSession.config, model: 'glm-5.3', provider: 'glm' };
        handler = createHandler({
          queryObject: { setModel: setModelSpy } as unknown as Query,
          lifecycleManager: {
            restart: restartSpy,
            restartWhenIdle: restartQuerySpy,
          } as unknown as QueryLifecycleManager,
        });

        const result = await handler.switchModel('glm-5.3-flash', 'glm');

        expect(result.success).toBe(true);
        expect(setModelSpy).toHaveBeenCalledTimes(1);
        expect(restartSpy).not.toHaveBeenCalled();
        expect(restartQuerySpy).toHaveBeenCalledTimes(1);
      });
    });

    describe('when query is running', () => {
      it('should restart query when running', async () => {
        handler = createHandler();
        const result = await handler.switchModel(VALID_MODEL, 'anthropic');

        expect(result.success).toBe(true);
        expect(restartSpy).toHaveBeenCalled();
      });

      it('should update session config before restart', async () => {
        handler = createHandler();
        await handler.switchModel(VALID_MODEL, 'anthropic');

        expect(updateSessionSpy).toHaveBeenCalledWith(
          mockSession.id,
          expect.objectContaining({
            config: expect.objectContaining({ model: 'opus', provider: expect.any(String) }),
          })
        );
      });
    });

    describe('context budget re-evaluation', () => {
      it('re-evaluates the context budget after an idle switch', async () => {
        const reevaluateSpy = mock(async () => {});
        handler = createHandler({
          queryObject: null,
          reevaluateContextBudgetAfterModelSwitch: reevaluateSpy,
        });

        const result = await handler.switchModel(VALID_MODEL, 'anthropic');

        expect(result.success).toBe(true);
        expect(reevaluateSpy).toHaveBeenCalledTimes(1);
        expect(restartSpy).not.toHaveBeenCalled();
      });

      it('re-evaluates the context budget from the restart beforeStart hook', async () => {
        const reevaluateSpy = mock(async () => {});
        handler = createHandler({ reevaluateContextBudgetAfterModelSwitch: reevaluateSpy });

        const result = await handler.switchModel(VALID_MODEL, 'anthropic');

        expect(result.success).toBe(true);
        expect(restartSpy).toHaveBeenCalledTimes(1);
        const options = restartSpy.mock.calls[0][0] as { beforeStart?: () => Promise<void> };
        expect(typeof options?.beforeStart).toBe('function');
        expect(reevaluateSpy).not.toHaveBeenCalled();

        await options.beforeStart?.();

        expect(reevaluateSpy).toHaveBeenCalledTimes(1);
      });

      it('re-evaluates the restored model when a restart fails after the switch', async () => {
        const reevaluateSpy = mock(async () => {});
        restartSpy.mockImplementation(async (options?: { beforeStart?: () => Promise<void> }) => {
          await options?.beforeStart?.();
          throw new Error('startStreamingQuery failed');
        });
        handler = createHandler({ reevaluateContextBudgetAfterModelSwitch: reevaluateSpy });

        const result = await handler.switchModel(VALID_MODEL, 'anthropic');

        expect(result.success).toBe(false);
        expect(mockSession.config.model).toBe('default');
        expect(reevaluateSpy).toHaveBeenCalledTimes(2);
      });
    });

    describe('validation', () => {
      it('should reject invalid model', async () => {
        handler = createHandler();
        const result = await handler.switchModel('invalid-model-12345', 'anthropic');

        expect(result.success).toBe(false);
        expect(result.error).toContain('Invalid model');
        expect(result.model).toBe('default');
      });

      it('rejects a curated-out model before mutating the session', async () => {
        getProviderRegistry().setCuratedModels('anthropic', [{ id: 'haiku' }]);
        handler = createHandler();

        const result = await handler.switchModel('opus', 'anthropic');

        expect(result).toMatchObject({ success: false, model: 'default' });
        expect(result.error).toContain('Invalid model');
        expect(mockSession.config).toMatchObject({ model: 'default', provider: 'anthropic' });
        expect(updateSessionSpy).not.toHaveBeenCalled();
        expect(setModelTrackerSpy).not.toHaveBeenCalled();
        expect(restartSpy).not.toHaveBeenCalled();
        expect(publishSpy).not.toHaveBeenCalled();
        expect(emitSpy).not.toHaveBeenCalled();
      });

      it('should return success with message when already using model', async () => {
        handler = createHandler({ queryObject: null });
        await handler.switchModel('haiku', 'anthropic');
        const result = await handler.switchModel('haiku', 'anthropic');

        expect(result.success).toBe(true);
        expect(result.error).toContain('Already using');
      });
    });

    describe('error handling', () => {
      it('should handle errors and call error manager', async () => {
        restartSpy.mockRejectedValue(new Error('Restart failed'));
        handler = createHandler();

        const result = await handler.switchModel(VALID_MODEL, 'anthropic');

        expect(result.success).toBe(false);
        expect(result.error).toContain('Restart failed');
        expect(handleErrorSpy).toHaveBeenCalled();
      });

      it('rollback restores the literal stored provider, not the guard inference (P1)', async () => {
        mockSession.config.model = 'gemini-3.1-pro-preview';
        (mockSession.config as Record<string, unknown>).provider = undefined;
        restartSpy.mockRejectedValue(new Error('Restart failed'));
        handler = createHandler();

        const result = await handler.switchModel(VALID_MODEL, 'anthropic');

        expect(result.success).toBe(false);
        expect(mockSession.config.model).toBe('gemini-3.1-pro-preview');
        expect(mockSession.config.provider).toBeUndefined();
        const rollbackCall = updateSessionSpy.mock.calls.at(-1);
        expect(rollbackCall?.[1]).toEqual(
          expect.objectContaining({
            config: expect.objectContaining({
              model: 'gemini-3.1-pro-preview',
              provider: undefined,
            }),
          })
        );
      });

      it('should return error when session has no provider and no model to infer from', async () => {
        (mockSession.config as Record<string, unknown>).provider = undefined;
        (mockSession.config as Record<string, unknown>).model = undefined;
        handler = createHandler({ queryObject: null });

        const result = await handler.switchModel(VALID_MODEL, 'anthropic');

        expect(result.success).toBe(false);
        expect(result.error).toContain('Session has no provider configured');
      });

      it('infers provider from the stored model when provider is empty (Task #768)', async () => {
        mockSession.config.model = 'glm-5';
        (mockSession.config as Record<string, unknown>).provider = undefined;
        handler = createHandler({ queryObject: null });

        const result = await handler.switchModel(VALID_MODEL, 'anthropic');

        expect(result.success).toBe(true);
        expect(mockSession.config.provider).toBe('anthropic');
      });

      it('switches a kimi session whose provider was never stored, even to the same model (Task #768 regression)', async () => {
        mockSession.config.model = 'kimi-k3[1m]';
        (mockSession.config as Record<string, unknown>).provider = undefined;
        handler = createHandler({ queryObject: null });

        const result = await handler.switchModel('k3[1m]', 'kimi');

        expect(result.success).toBe(true);
        expect(mockSession.config.model).toBe('kimi-k3[1m]');
        expect(mockSession.config.provider).toBe('kimi');
      });
    });

    describe('context tracker update', () => {
      it('should update context tracker model', async () => {
        handler = createHandler({ queryObject: null });
        await handler.switchModel('haiku', 'anthropic');

        expect(setModelTrackerSpy).toHaveBeenCalled();
      });
    });
  });

  describe('provider routing', () => {
    describe('same-provider switch (copilot opus to copilot sonnet)', () => {
      beforeEach(() => {
        mockSession.config.model = 'claude-opus-4.6';
        mockSession.config.provider = 'anthropic-copilot';
      });

      it('switches copilot opus to copilot sonnet with explicit provider', async () => {
        handler = createHandler({ queryObject: null });
        const result = await handler.switchModel('claude-sonnet-4.6', 'anthropic-copilot');

        expect(result.success).toBe(true);
        expect(result.model).toBe('claude-sonnet-4.6');
        expect(mockSession.config.provider).toBe('anthropic-copilot');
      });

      it('stores anthropic-copilot in persisted config', async () => {
        handler = createHandler({ queryObject: null });
        await handler.switchModel('claude-sonnet-4.6', 'anthropic-copilot');

        expect(updateSessionSpy).toHaveBeenCalledWith(
          mockSession.id,
          expect.objectContaining({
            config: expect.objectContaining({ provider: 'anthropic-copilot' }),
          })
        );
      });

      it('already on copilot-opus via alias; no-op expected', async () => {
        handler = createHandler({ queryObject: null });
        const result = await handler.switchModel('copilot-anthropic-opus', 'anthropic-copilot');

        expect(result.success).toBe(true);
        expect(result.error).toContain('Already using');
        expect(updateSessionSpy).not.toHaveBeenCalled();
      });
    });

    describe('cross-provider switch (anthropic to copilot, explicit provider)', () => {
      beforeEach(() => {
        mockSession.config.model = 'default';
        mockSession.config.provider = 'anthropic';
      });

      it('switches to anthropic-copilot when explicitly requested', async () => {
        handler = createHandler({ queryObject: null });
        const result = await handler.switchModel('claude-sonnet-4.6', 'anthropic-copilot');

        expect(result.success).toBe(true);
        expect(result.model).toBe('claude-sonnet-4.6');
        expect(mockSession.config.provider).toBe('anthropic-copilot');
      });

      it('persists the new provider in the database', async () => {
        handler = createHandler({ queryObject: null });
        await handler.switchModel('claude-sonnet-4.6', 'anthropic-copilot');

        expect(updateSessionSpy).toHaveBeenCalledWith(
          mockSession.id,
          expect.objectContaining({
            config: expect.objectContaining({
              model: 'claude-sonnet-4.6',
              provider: 'anthropic-copilot',
            }),
          })
        );
      });
    });

    describe('cross-provider switch (glm to anthropic, explicit provider)', () => {
      it('switches from glm to anthropic when explicit provider given', async () => {
        mockSession.config.model = 'glm-5';
        mockSession.config.provider = 'glm';

        handler = createHandler({ queryObject: null });
        const result = await handler.switchModel('opus', 'anthropic');

        expect(result.success).toBe(true);
        expect(mockSession.config.provider).toBe('anthropic');
        expect(updateSessionSpy).toHaveBeenCalledWith(
          mockSession.id,
          expect.objectContaining({
            config: expect.objectContaining({
              model: 'opus',
              provider: 'anthropic',
            }),
          })
        );
      });
    });
    describe('Kimi K3 [1m] suffix preservation', () => {
      it('persists the [1m] suffix when switching to the k3 alias', async () => {
        handler = createHandler({ queryObject: null });
        const result = await handler.switchModel('k3[1m]', 'kimi');

        expect(result.success).toBe(true);
        expect(result.model).toBe('kimi-k3[1m]');
        expect(mockSession.config.model).toBe('kimi-k3[1m]');
        expect(mockSession.config.provider).toBe('kimi');
      });

      it('treats k3[1m] as already in use when the session is on K3 1M', async () => {
        mockSession.config.model = 'kimi-k3[1m]';
        mockSession.config.provider = 'kimi';

        handler = createHandler({ queryObject: null });
        const result = await handler.switchModel('k3[1m]', 'kimi');

        expect(result.success).toBe(true);
        expect(result.error).toContain('Already using');
      });

      it('does not append the [1m] suffix when switching to k3-256k', async () => {
        handler = createHandler({ queryObject: null });
        const result = await handler.switchModel('k3-256k', 'kimi');

        expect(result.success).toBe(true);
        expect(result.model).toBe('k3-256k');
        expect(mockSession.config.model).toBe('k3-256k');
      });
    });
  });
});

describe('model switch timing', () => {
  it('switches now while busy only when the live query can take the model', () => {
    expect(modelSwitchTiming('processing', false)).toBe('next_turn');
    expect(modelSwitchTiming('processing', true)).toBe('now');
    expect(modelSwitchTiming('idle')).toBe('now');
  });

  const side = (provider: string, contextWindow = 200_000, effortLevels = ['low', 'high']) => ({
    provider,
    contextWindow,
    effortLevels,
  });

  it('allows a live switch within one provider that runs through the SDK directly', () => {
    expect(canSwitchModelLive(side('anthropic'), side('anthropic'))).toBe(true);
    expect(canSwitchModelLive(side('glm'), side('glm'))).toBe(true);
    expect(canSwitchModelLive(side('deepseek'), side('deepseek'))).toBe(true);
    expect(canSwitchModelLive(side('kimi'), side('kimi'))).toBe(true);
    expect(canSwitchModelLive(side('anthropic'), side('glm'))).toBe(false);
    expect(canSwitchModelLive(side('opencode'), side('opencode'))).toBe(false);
  });

  it('gives the CLI the id the provider actually routes to', () => {
    expect(wireModelForLiveSwitch('glm-5.3-flash[1m]', 'default', 'glm-5.3-flash')).toBe(
      'glm-5.3-flash'
    );
    expect(wireModelForLiveSwitch('deepseek-v4-flash', 'claude-sonnet-4-6[1m]', 'x')).toBe(
      'claude-sonnet-4-6[1m]'
    );
    expect(wireModelForLiveSwitch('kimi-k3', 'kimi-k3', undefined)).toBe('kimi-k3');
  });

  it('keeps the restart when the context window changes, so the compact window is rebuilt', () => {
    expect(canSwitchModelLive(side('anthropic'), side('anthropic', 1_000_000))).toBe(false);
  });

  it('keeps the restart when the models derive different thinking effort', () => {
    expect(
      canSwitchModelLive(side('anthropic'), side('anthropic', 200_000, ['low', 'medium', 'high']))
    ).toBe(false);
  });
});
