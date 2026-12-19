import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import type { AppMcpServer, AppSkill, Session } from '@hyperneo/shared';
import { generateUUID } from '@hyperneo/shared';
import type { Provider } from '@hyperneo/shared/provider';
import { homedir, tmpdir } from 'os';
import { vi } from 'vitest';
import {
  buildProviderSettings,
  ensureAgentTools,
  liveThinkingUpdate,
  QueryOptionsBuilder,
  type QueryOptionsBuilderContext,
} from '../../../../src/lib/agent/query-options-builder';
import {
  SDK_TRANSCRIPT_RETENTION_DAYS,
  withSdkTranscriptRetention,
} from '../../../../src/lib/agent/sdk-transcript-retention';
import { installClaudeNativeWrites } from '../../../../src/lib/drivers/claude-native-writes';
import {
  releaseWorkerSandbox,
  workerSandboxPaths,
} from '../../../../src/lib/drivers/worker-sandbox';
import { handoffDraftDirectory } from '../../../../src/lib/handoffs/outbox';
import {
  bumpProviderCatalogEpoch,
  clearModelsCache,
  setModelsCache,
} from '../../../../src/lib/model-service';
import { neoPrompt } from '../../../../src/lib/neo/prompt';
import { neoSecretReadRules } from '../../../../src/lib/neo/secret-read-rules';
import {
  CustomEndpointProvider,
  customProviderIdFor,
} from '../../../../src/lib/providers/custom-endpoint-provider';
import { KimiProvider } from '../../../../src/lib/providers/kimi-provider';
import { getProviderRegistry, resetProviderRegistry } from '../../../../src/lib/providers/registry';
import type { SettingsManager } from '../../../../src/lib/settings-manager';
import type { SkillsManager } from '../../../../src/lib/skills-manager';
import type { AppMcpServerRepository } from '../../../../src/storage/repositories/app-mcp-server-repository';
import { SkillRepository } from '../../../../src/storage/repositories/skill-repository';
import { createTables } from '../../../../src/storage/schema';
import { createNeoTables } from '../../../../src/storage/schema/neo';
import { Database as BunDatabase } from '../../../../src/storage/sqlite-compat';
import { noOpReactiveDb } from '../../../helpers/reactive-database';

let handoffDataDir: string;
let previousDataDir: string | undefined;
let workersRootDir: string;
let previousWorkerRoot: string | undefined;
const workersRoot = () => workersRootDir;
beforeEach(() => {
  previousDataDir = process.env.HYPERNEO_DATA_DIR;
  handoffDataDir = join(
    realpathSync(mkdtempSync(join(tmpdir(), 'query-options-handoff-'))),
    '.hyperneo'
  );
  mkdirSync(handoffDataDir);
  process.env.HYPERNEO_DATA_DIR = handoffDataDir;
  previousWorkerRoot = process.env.HYPERNEO_WORKER_ROOT;
  workersRootDir = realpathSync(mkdtempSync(join(tmpdir(), 'query-options-workers-')));
  process.env.HYPERNEO_WORKER_ROOT = workersRootDir;
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dirname(handoffDataDir), { recursive: true, force: true });
  if (previousDataDir === undefined) delete process.env.HYPERNEO_DATA_DIR;
  else process.env.HYPERNEO_DATA_DIR = previousDataDir;
  rmSync(workersRootDir, { recursive: true, force: true });
  if (previousWorkerRoot === undefined) delete process.env.HYPERNEO_WORKER_ROOT;
  else process.env.HYPERNEO_WORKER_ROOT = previousWorkerRoot;
});

describe('QueryOptionsBuilder', () => {
  let builder: QueryOptionsBuilder;
  let mockSession: Session;
  let mockSettingsManager: SettingsManager;
  let mockContext: QueryOptionsBuilderContext;
  let updateSessionSpy: ReturnType<typeof mock>;
  let getSDKMessagesSpy: ReturnType<typeof mock>;

  beforeEach(() => {
    mockSession = {
      id: generateUUID(),
      title: 'Test Session',
      workspacePath: '/test/workspace',
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
      status: 'active',
      config: {
        model: 'default',
        maxTokens: 8192,
        temperature: 1.0,
        provider: 'anthropic',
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

    mockSettingsManager = {
      getGlobalSettings: mock(() => ({
        settingSources: ['user', 'project', 'local'],
        outputLimiter: { enabled: false },
        sandbox: { excludedCommands: ['git'] },
      })),
      prepareSDKOptions: mock(async () => ({})),
    } as unknown as SettingsManager;

    updateSessionSpy = mock(() => {});
    getSDKMessagesSpy = mock(() => ({ messages: [], hasMore: false }));
    const getSessionSpy = mock(() => null);

    mockContext = {
      session: mockSession,
      settingsManager: mockSettingsManager,
      db: {
        updateSession: updateSessionSpy,
        getSDKMessages: getSDKMessagesSpy,
        getSession: getSessionSpy,
        getGlobalSettings: () => ({ settingSources: [] }),
      } as QueryOptionsBuilderContext['db'],
    };

    builder = new QueryOptionsBuilder(mockContext);
  });

  afterEach(() => {});

  describe('build', () => {
    it.each([
      ['root', 'neo', null, true],
      ['focused', 'project', 'synthetic-project', false],
      ['worker', 'worker', null, false],
      ['unbound', null, null, false],
    ] as const)('limits Bash only for the %s session', async (_name, kind, projectId, capped) => {
      const sqlite = new BunDatabase(':memory:');
      try {
        createNeoTables(sqlite);
        mockSession.id = `neo:${generateUUID()}`;
        mockSettingsManager.getGlobalSettings = mock(() => ({
          settingSources: [],
          outputLimiter: { enabled: false },
          env: { BASH_DEFAULT_TIMEOUT_MS: '600000', BASH_MAX_TIMEOUT_MS: '600000' },
        }));
        if (projectId)
          sqlite
            .prepare(
              'INSERT INTO neo_concerns (id,title,summary,context,revision,created_at,updated_at) VALUES (?,?,?,?,?,?,?)'
            )
            .run(projectId, 'Synthetic', '', '', 1, 1, 1);
        if (kind)
          sqlite
            .prepare('INSERT INTO neo_session_bindings (session_id,concern_id,kind) VALUES (?,?,?)')
            .run(mockSession.id, projectId, kind);
        const options = await new QueryOptionsBuilder({
          ...mockContext,
          db: { ...mockContext.db!, getDatabase: () => sqlite },
        }).build();
        expect(options.hooks?.SessionStart?.length ?? 0).toBe(capped ? 1 : 0);
        expect(options.hooks?.UserPromptSubmit?.length ?? 0).toBe(capped ? 1 : 0);
        expect(options.env?.BASH_DEFAULT_TIMEOUT_MS).toBe(capped ? '120000' : '600000');
        expect(options.env?.BASH_MAX_TIMEOUT_MS).toBe(capped ? '120000' : '600000');
        expect(options.env?.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe(capped ? '1' : undefined);
        const post =
          options.hooks?.PostToolUse?.filter((entry) => entry.matcher === 'Bash').flatMap(
            (entry) => entry.hooks
          ) ?? [];
        const failure =
          options.hooks?.PostToolUseFailure?.filter((entry) => entry.matcher === 'Bash').flatMap(
            (entry) => entry.hooks
          ) ?? [];
        expect(post.length).toBe(capped ? 1 : 0);
        expect(failure.length).toBe(capped ? 1 : 0);
        for (const hook of failure) {
          const base = {
            hook_event_name: 'PostToolUseFailure' as const,
            session_id: mockSession.id,
            transcript_path: '',
            cwd: '/synthetic',
            tool_name: 'Bash',
            tool_input: { command: 'sleep 130', timeout: 600000 },
            tool_use_id: 'synthetic',
            is_interrupt: false,
          };
          expect(
            await hook(
              { ...base, error: 'Exit code 143\nCommand timed out after 2m 0s' },
              'synthetic',
              { signal: new AbortController().signal }
            )
          ).toMatchObject({
            hookSpecificOutput: {
              hookEventName: 'PostToolUseFailure',
              additionalContext: expect.stringContaining(
                'hand it to a worker with work.start/work.send'
              ),
            },
          });
          const routed = await hook(
            { ...base, error: 'Exit code 143\nCommand timed out after 2m 0s' },
            'synthetic',
            { signal: new AbortController().signal }
          );
          expect(routed).toMatchObject({
            hookSpecificOutput: {
              additionalContext: expect.stringContaining('neo.todo.add, or neo.todo.continue'),
            },
          });
          expect(routed).toMatchObject({
            hookSpecificOutput: {
              additionalContext: expect.stringContaining(
                'Do not call work.start/work.send directly.'
              ),
            },
          });
          for (const error of [
            'Exit code 137\nCommand timed out after 2m 0s',
            'Exit code 143\nCommand timed out after 2m 0s\n\nCAP=120000 MAX=120000',
          ]) {
            expect(
              await hook({ ...base, error }, 'synthetic', { signal: new AbortController().signal })
            ).toMatchObject({
              hookSpecificOutput: {
                additionalContext: expect.stringContaining('its outcome is unknown'),
              },
            });
          }
          for (const input of [
            { ...base, error: 'Exit code 1\nBuild failed' },
            { ...base, error: 'Exit code 124\nCommand timed out after 2m 0s' },
            { ...base, error: 'Exit code 143\nCommand timed out after 2m 0s', is_interrupt: true },
            { ...base, error: 'Exit code 143\nCommand timed out after 2m 0s', tool_name: 'Read' },
          ])
            expect(
              await hook(input, 'synthetic', { signal: new AbortController().signal })
            ).toEqual({});
        }
        for (const hook of post) {
          const base = {
            hook_event_name: 'PostToolUse' as const,
            session_id: mockSession.id,
            transcript_path: '',
            cwd: '/synthetic',
            tool_name: 'Bash',
            tool_input: { command: 'sleep 130', timeout: 600000 },
            tool_use_id: 'synthetic',
          };
          expect(
            await hook(
              {
                ...base,
                tool_response: {
                  stdout: '',
                  stderr: '',
                  interrupted: false,
                  backgroundTaskId: 'still-running',
                  timedOutAfterMs: 120000,
                },
              },
              'synthetic',
              { signal: new AbortController().signal }
            )
          ).toEqual({});
          const timeout = await hook(
            {
              ...base,
              tool_response: {
                stdout: '',
                stderr: '',
                interrupted: false,
                timedOutAfterMs: 120000,
              },
            },
            'synthetic',
            { signal: new AbortController().signal }
          );
          expect(timeout).toMatchObject({
            hookSpecificOutput: {
              hookEventName: 'PostToolUse',
              additionalContext: expect.stringContaining(
                'This command hit the 2-minute limit and was stopped; its outcome is unknown.'
              ),
            },
          });
          expect(
            await hook(
              {
                ...base,
                tool_response: {
                  stdout: 'Command timed out after 2m',
                  stderr: '',
                  interrupted: false,
                },
              },
              'synthetic',
              { signal: new AbortController().signal }
            )
          ).toEqual({});
        }
      } finally {
        sqlite.close();
      }
    });

    it('prepared SDK workers honor a persisted local binding opt-out', async () => {
      const root = join(handoffDataDir, 'local-binding-opt-out');
      mkdirSync(join(root, '.git/info'), { recursive: true });
      await installClaudeNativeWrites(root, [join(handoffDataDir, 'source')]);
      const path = join(root, '.claude/settings.local.json');
      const settings = JSON.parse(readFileSync(path, 'utf8'));
      settings.sandbox.network.allowLocalBinding = false;
      writeFileSync(path, JSON.stringify(settings));
      mockSession.workspacePath = root;
      try {
        const options = await builder.build();
        expect(options.sandbox?.network?.allowLocalBinding).toBe(false);
        expect(JSON.parse(readFileSync(path, 'utf8')).sandbox.network.allowLocalBinding).toBe(
          false
        );
      } finally {
        await releaseWorkerSandbox(root);
      }
    });

    it('prepared workers retain sandbox enforcement and recreate purged temp roots', async () => {
      const root = join(handoffDataDir, 'prepared');
      mkdirSync(join(root, '.git/info'), { recursive: true });
      await installClaudeNativeWrites(root, [join(handoffDataDir, 'source')]);
      mockSession.workspacePath = root;
      mockSession.config.sandbox = { enabled: false };
      await releaseWorkerSandbox(root);
      const options = await builder.build();
      expect(options.sandbox).toMatchObject({
        enabled: true,
        allowUnsandboxedCommands: false,
        excludedCommands: [],
      });
      const draft = handoffDraftDirectory(workersRoot(), mockSession.id);
      expect(options.env?.HYPERNEO_HANDOFF_DIR).toBe(draft);
      expect(options.sandbox?.filesystem?.allowWrite).toContain(draft);
      expect(options.env?.TMPDIR).toBe(workerSandboxPaths(root).TMPDIR);
      expect(statSync(options.env!.TMPDIR!).isDirectory()).toBe(true);
      await releaseWorkerSandbox(root);
    });

    it('starts with sparse disabled settings without forwarding obsolete temp paths', async () => {
      const root = join(handoffDataDir, 'disabled-sparse');
      mkdirSync(join(root, '.git/info'), { recursive: true });
      mkdirSync(join(root, '.claude'));
      writeFileSync(
        join(root, '.git/hyperneo-native-writes.json'),
        JSON.stringify({ roots: [join(handoffDataDir, 'source')] })
      );
      writeFileSync(
        join(root, '.claude/settings.local.json'),
        JSON.stringify({
          sandbox: { enabled: false },
          env: {
            TMPDIR: '/synthetic/obsolete-temp',
            XDG_CACHE_HOME: '/synthetic/obsolete-cache',
            CUSTOM_WORKER_VALUE: 'retain',
          },
        })
      );
      mockSession.workspacePath = root;
      const options = await builder.build();
      expect(options.sandbox?.enabled).toBe(false);
      expect(options.env?.TMPDIR).not.toBe('/synthetic/obsolete-temp');
      expect(options.env?.XDG_CACHE_HOME).not.toBe('/synthetic/obsolete-cache');
      expect(options.env?.CUSTOM_WORKER_VALUE).toBe('retain');
      expect(options.sandbox?.filesystem?.allowWrite).toContain(root);
    });

    it('gives workers location hints without enabling a sandbox or changing temp', async () => {
      const options = await builder.build();
      expect(options.env?.HYPERNEO_WORKTREES).toBe(join(workersRoot(), 'worktrees'));
      expect(options.env?.HYPERNEO_EVIDENCE).toBeUndefined();
      expect(options.env?.HYPERNEO_BUILDS).toContain(join(workersRoot(), 'work/builds'));
      expect(options.sandbox?.enabled).not.toBe(true);
      expect(JSON.stringify(options.systemPrompt)).toContain('HYPERNEO_WORKTREES');
      expect(JSON.stringify(options.systemPrompt)).not.toContain('(sandbox TMPDIR)');
    });

    it('should build basic query options', async () => {
      const options = await builder.build();

      expect(options.model).toBe('default');
      expect(options.maxTurns).toBe(Infinity);
      expect(options.cwd).toBe('/test/workspace');
    });

    it('should include maxBudgetUsd when configured', async () => {
      mockSession.config.maxBudgetUsd = 10;
      const options = await builder.build();
      expect(options.maxBudgetUsd).toBe(10);
    });

    it('should set permissionMode from session config', async () => {
      mockSession.config.permissionMode = 'acceptEdits';
      const options = await builder.build();
      expect(options.permissionMode).toBe('acceptEdits');
    });

    it('should set allowDangerouslySkipPermissions when bypassPermissions', async () => {
      mockSession.config.permissionMode = 'bypassPermissions';
      const options = await builder.build();
      expect(options.permissionMode).toBe('bypassPermissions');
      expect(options.allowDangerouslySkipPermissions).toBe(true);
    });

    it('should include fallbackModel and opt into refusal fallback dialogs when configured', async () => {
      mockSession.config.fallbackModel = 'haiku';
      const options = await builder.build();
      expect(options.fallbackModel).toBe('haiku');
      expect(options.supportedDialogKinds).toEqual(['refusal_fallback_prompt']);
      expect(
        await options.onUserDialog?.(
          { dialogKind: 'refusal_fallback_prompt', payload: {} },
          { signal: new AbortController().signal }
        )
      ).toEqual({ behavior: 'completed', result: { continue: true } });
      expect(
        await options.onUserDialog?.(
          { dialogKind: 'unknown', payload: {} },
          { signal: new AbortController().signal }
        )
      ).toEqual({ behavior: 'cancelled' });
    });

    describe('refusal fallback model curation', () => {
      afterEach(() => {
        getProviderRegistry().setCuratedModels('anthropic', undefined);
      });

      it('drops a curated-out fallback model and the refusal dialog opt-in at build time', async () => {
        getProviderRegistry().setCuratedModels('anthropic', [{ id: 'sonnet' }]);
        mockSession.config.fallbackModel = 'haiku';
        const options = await builder.build();
        expect(options.fallbackModel).toBeUndefined();
        expect(options.supportedDialogKinds).toBeUndefined();
      });

      it('drops a fallback that stays curated-listed but is missing from the model catalog', async () => {
        getProviderRegistry().setCuratedModels('anthropic', [{ id: 'ghost-fallback' }]);
        try {
          mockSession.config.fallbackModel = 'ghost-fallback';
          const options = await builder.build();
          expect(options.fallbackModel).toBeUndefined();
          expect(options.supportedDialogKinds).toBeUndefined();
        } finally {
          getProviderRegistry().setCuratedModels('anthropic', undefined);
        }
      });

      it('keeps a fallback model that survives curation', async () => {
        getProviderRegistry().setCuratedModels('anthropic', [{ id: 'haiku' }]);
        mockSession.config.fallbackModel = 'haiku';
        const options = await builder.build();
        expect(options.fallbackModel).toBe('haiku');
        expect(options.supportedDialogKinds).toEqual(['refusal_fallback_prompt']);
      });

      it('declines the refusal dialog when the fallback becomes curated out after build', async () => {
        try {
          mockSession.config.fallbackModel = 'haiku';
          const options = await builder.build();
          getProviderRegistry().setCuratedModels('anthropic', []);

          const response = await options.onUserDialog?.(
            { dialogKind: 'refusal_fallback_prompt', payload: {} },
            { signal: new AbortController().signal, requestId: 'test' }
          );

          expect(response).toEqual({ behavior: 'cancelled' });
        } finally {
          getProviderRegistry().setCuratedModels('anthropic', undefined);
        }
      });

      it('approves the refusal dialog while the fallback remains visible', async () => {
        getProviderRegistry().setCuratedModels('anthropic', [{ id: 'haiku' }]);
        try {
          mockSession.config.fallbackModel = 'haiku';
          const options = await builder.build();

          const response = await options.onUserDialog?.(
            { dialogKind: 'refusal_fallback_prompt', payload: {} },
            { signal: new AbortController().signal, requestId: 'test' }
          );

          expect(response).toEqual({ behavior: 'completed', result: { continue: true } });
        } finally {
          getProviderRegistry().setCuratedModels('anthropic', undefined);
        }
      });

      it('declines the refusal dialog when the session fallback changes during a turn', async () => {
        mockSession.config.fallbackModel = 'haiku';
        const options = await builder.build();
        mockSession.config.fallbackModel = 'opus';

        const response = await options.onUserDialog?.(
          { dialogKind: 'refusal_fallback_prompt', payload: {} },
          { signal: new AbortController().signal, requestId: 'test' }
        );

        expect(response).toEqual({ behavior: 'cancelled' });
      });

      it('declines the refusal dialog when the primary model changes after build', async () => {
        mockSession.config.fallbackModel = 'haiku';
        const options = await builder.build();
        mockSession.config.model = 'sonnet';

        const response = await options.onUserDialog?.(
          { dialogKind: 'refusal_fallback_prompt', payload: {} },
          { signal: new AbortController().signal, requestId: 'test' }
        );

        expect(response).toEqual({ behavior: 'cancelled' });
      });

      it('declines the refusal dialog when session-scoped provider settings change after build', async () => {
        mockSession.config.fallbackModel = 'haiku';
        const options = await builder.build();
        mockSession.config = { ...mockSession.config, providerConfig: { baseUrl: 'http://new' } };

        const response = await options.onUserDialog?.(
          { dialogKind: 'refusal_fallback_prompt', payload: {} },
          { signal: new AbortController().signal, requestId: 'test' }
        );

        expect(response).toEqual({ behavior: 'cancelled' });
      });

      it('validates a session-scoped provider fallback against the curated set only', async () => {
        getProviderRegistry().setCuratedModels('anthropic', [{ id: 'ghost-fallback' }]);
        try {
          mockSession.config.fallbackModel = 'ghost-fallback';
          mockSession.config.providerConfig = { apiKey: 'sk-session-scoped' };
          const options = await builder.build();
          expect(options.fallbackModel).toBeDefined();
          expect(options.supportedDialogKinds).toEqual(['refusal_fallback_prompt']);
        } finally {
          getProviderRegistry().setCuratedModels('anthropic', undefined);
          mockSession.config.providerConfig = undefined;
        }
      });

      it('keeps an exact capacity-tagged curated fallback in a scoped session', async () => {
        getProviderRegistry().setCuratedModels('kimi', [{ id: 'moonshot-k3-128k' }]);
        try {
          mockSession.config.provider = 'kimi';
          mockSession.config.model = 'kimi-k3';
          mockSession.config.fallbackModel = 'moonshot-k3-128k';
          mockSession.config.providerConfig = { apiKey: 'sk-session-scoped' };

          const options = await builder.build();

          expect(options.fallbackModel).toBeDefined();
          expect(options.supportedDialogKinds).toEqual(['refusal_fallback_prompt']);
        } finally {
          getProviderRegistry().setCuratedModels('kimi', undefined);
          mockSession.config.providerConfig = undefined;
        }
      });

      it('treats a region-scoped provider as session-scoped', async () => {
        getProviderRegistry().setCuratedModels('anthropic', [{ id: 'ghost-fallback' }]);
        try {
          mockSession.config.fallbackModel = 'ghost-fallback';
          mockSession.config.providerConfig = { region: 'global' };
          const options = await builder.build();
          expect(options.fallbackModel).toBeDefined();
        } finally {
          getProviderRegistry().setCuratedModels('anthropic', undefined);
          mockSession.config.providerConfig = undefined;
        }
      });

      it('declines the refusal dialog when the session region changes after build', async () => {
        mockSession.config.fallbackModel = 'haiku';
        mockSession.config.providerConfig = { region: 'china' };
        const options = await builder.build();
        mockSession.config = { ...mockSession.config, providerConfig: { region: 'global' } };

        const response = await options.onUserDialog?.(
          { dialogKind: 'refusal_fallback_prompt', payload: {} },
          { signal: new AbortController().signal, requestId: 'test' }
        );

        expect(response).toEqual({ behavior: 'cancelled' });
      });

      it('declines the refusal dialog when the fallback changes during the async curation check', async () => {
        getProviderRegistry().setCuratedModels('anthropic', [{ id: 'haiku' }]);
        try {
          mockSession.config.fallbackModel = 'haiku';
          const options = await builder.build();

          const pending = options.onUserDialog?.(
            { dialogKind: 'refusal_fallback_prompt', payload: {} },
            { signal: new AbortController().signal, requestId: 'test' }
          );
          mockSession.config = { ...mockSession.config, fallbackModel: 'opus' };

          await expect(pending).resolves.toEqual({ behavior: 'cancelled' });
        } finally {
          getProviderRegistry().setCuratedModels('anthropic', undefined);
        }
      });

      it('keeps a scoped fallback mapped by the session-scoped catalog', async () => {
        getProviderRegistry().register({
          id: 'scoped-catalog-test',
          displayName: 'Scoped Catalog Test',
          capabilities: {
            streaming: true,
            extendedThinking: false,
            maxContextWindow: 128000,
            functionCalling: true,
            vision: false,
          },
          isAvailable: async () => true,
          getModels: async () => [],
          getModelsForSessionConfig: async () => [
            {
              id: 'qwen3:14b',
              name: 'Qwen 3 14B',
              alias: 'qwen3',
              family: 'qwen',
              provider: 'scoped-catalog-test',
              contextWindow: 128000,
              description: 'Qwen 3 14B',
              releaseDate: '',
              available: true,
            },
          ],
          ownsModel: () => false,
          getModelForTier: () => undefined,
          buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: false }),
        } as unknown as Provider);
        getProviderRegistry().setCuratedModels('scoped-catalog-test', [{ id: 'qwen3' }]);
        try {
          mockSession.config.provider = 'scoped-catalog-test';
          mockSession.config.model = 'qwen3:14b';
          mockSession.config.fallbackModel = 'qwen3:14b';
          mockSession.config.providerConfig = { baseUrl: 'http://127.0.0.1:11434' };
          setModelsCache(
            new Map([
              [
                'global',
                [
                  {
                    id: 'qwen3:8b',
                    name: 'Qwen 3 8B',
                    alias: 'qwen3',
                    family: 'qwen',
                    provider: 'scoped-catalog-test',
                    contextWindow: 128000,
                    description: 'Qwen 3 8B',
                    releaseDate: '',
                    available: true,
                  },
                ],
              ],
            ])
          );

          const options = await builder.build();

          expect(options.fallbackModel).toBe('qwen3:14b');
          expect(options.settings).toMatchObject({ autoCompactWindow: 128000 });
        } finally {
          getProviderRegistry().unregister('scoped-catalog-test');
          getProviderRegistry().setCuratedModels('scoped-catalog-test', undefined);
          mockSession.config.provider = 'anthropic';
          mockSession.config.providerConfig = undefined;
          setModelsCache(new Map());
        }
      });

      it('declines the refusal dialog when the active provider catalog revision changed after build', async () => {
        mockSession.config.fallbackModel = 'haiku';
        const options = await builder.build();
        bumpProviderCatalogEpoch('kimi');

        const unaffected = await options.onUserDialog?.(
          { dialogKind: 'refusal_fallback_prompt', payload: {} },
          { signal: new AbortController().signal, requestId: 'test' }
        );
        expect(unaffected).toEqual({ behavior: 'completed', result: { continue: true } });

        bumpProviderCatalogEpoch('anthropic');
        const response = await options.onUserDialog?.(
          { dialogKind: 'refusal_fallback_prompt', payload: {} },
          { signal: new AbortController().signal, requestId: 'test' }
        );

        expect(response).toEqual({ behavior: 'cancelled' });
      });

      it('declines the refusal dialog after an auth-driven cache clear bumps the provider revision', async () => {
        mockSession.config.fallbackModel = 'haiku';
        const options = await builder.build();
        clearModelsCache(undefined, 'anthropic');

        const response = await options.onUserDialog?.(
          { dialogKind: 'refusal_fallback_prompt', payload: {} },
          { signal: new AbortController().signal, requestId: 'test' }
        );

        expect(response).toEqual({ behavior: 'cancelled' });
      });

      it('declines the refusal dialog when the dialog signal is already aborted', async () => {
        mockSession.config.fallbackModel = 'haiku';
        const options = await builder.build();
        const aborted = new AbortController();
        aborted.abort();

        const response = await options.onUserDialog?.(
          { dialogKind: 'refusal_fallback_prompt', payload: {} },
          { signal: aborted.signal, requestId: 'test' }
        );

        expect(response).toEqual({ behavior: 'cancelled' });
      });

      it('declines the refusal dialog when the signal aborts during scoped discovery', async () => {
        let scopedFetchCount = 0;
        let releaseFetch: (() => void) | undefined;
        getProviderRegistry().register({
          id: 'scoped-abort-test',
          displayName: 'Scoped Abort Test',
          capabilities: {
            streaming: true,
            extendedThinking: false,
            maxContextWindow: 128000,
            functionCalling: true,
            vision: false,
          },
          isAvailable: async () => true,
          getModels: async () => [],
          getModelsForSessionConfig: async () => {
            scopedFetchCount += 1;
            if (scopedFetchCount > 1) {
              await new Promise<void>((resolve) => {
                releaseFetch = resolve;
              });
            }
            return [
              {
                id: 'qwen3:14b',
                name: 'Qwen 3 14B',
                alias: 'qwen3',
                family: 'qwen',
                provider: 'scoped-abort-test',
                contextWindow: 128000,
                description: 'Qwen 3 14B',
                releaseDate: '',
                available: true,
              },
            ];
          },
          ownsModel: () => false,
          getModelForTier: () => undefined,
          buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: false }),
        } as unknown as Provider);
        getProviderRegistry().setCuratedModels('scoped-abort-test', [{ id: 'qwen3' }]);
        try {
          mockSession.config.provider = 'scoped-abort-test';
          mockSession.config.model = 'qwen3:14b';
          mockSession.config.fallbackModel = 'qwen3:14b';
          mockSession.config.providerConfig = { baseUrl: 'http://127.0.0.1:11434' };

          const options = await builder.build();
          expect(scopedFetchCount).toBe(1);

          clearModelsCache(mockSession.id);
          const controller = new AbortController();
          const pending = options.onUserDialog?.(
            { dialogKind: 'refusal_fallback_prompt', payload: {} },
            { signal: controller.signal, requestId: 'test' }
          );
          await new Promise((resolve) => setTimeout(resolve, 5));
          controller.abort();
          releaseFetch?.();
          const response = await pending;

          expect(response).toEqual({ behavior: 'cancelled' });
          expect(scopedFetchCount).toBe(2);
        } finally {
          getProviderRegistry().unregister('scoped-abort-test');
          getProviderRegistry().setCuratedModels('scoped-abort-test', undefined);
          mockSession.config.provider = 'anthropic';
          mockSession.config.providerConfig = undefined;
        }
      });

      it('drops a fallback rejected by provider-native model validation at build time', async () => {
        getProviderRegistry().register({
          id: 'allowlist-test',
          displayName: 'Allowlist Test',
          capabilities: {
            streaming: true,
            extendedThinking: false,
            maxContextWindow: 128000,
            functionCalling: true,
            vision: false,
          },
          isAvailable: async () => true,
          getModels: async () => [],
          ownsModel: () => true,
          getModelForTier: () => undefined,
          buildSdkConfig: (modelId: string) => {
            if (modelId === 'blocked-fallback') {
              throw new Error("model 'blocked-fallback' is not in the configured allowlist");
            }
            return { envVars: {}, isAnthropicCompatible: false };
          },
        } as unknown as Provider);
        try {
          mockSession.config.provider = 'allowlist-test';
          mockSession.config.model = 'allowed-model';
          mockSession.config.fallbackModel = 'blocked-fallback';

          const options = await builder.build();

          expect(options.fallbackModel).toBeUndefined();
          expect(options.supportedDialogKinds).toBeUndefined();

          mockSession.config.fallbackModel = 'allowed-model';
          const keptOptions = await builder.build();
          expect(keptOptions.fallbackModel).toBe('allowed-model');
        } finally {
          getProviderRegistry().unregister('allowlist-test');
          mockSession.config.provider = 'anthropic';
          mockSession.config.model = 'default';
          mockSession.config.fallbackModel = undefined;
        }
      });

      it('reuses primary-model scoped discovery when fallback curation is enabled', async () => {
        let scopedFetchCount = 0;
        getProviderRegistry().register({
          id: 'scoped-skip-test',
          displayName: 'Scoped Skip Test',
          capabilities: {
            streaming: true,
            extendedThinking: false,
            maxContextWindow: 128000,
            functionCalling: true,
            vision: false,
          },
          isAvailable: async () => true,
          getModels: async () => [],
          getModelsForSessionConfig: async () => {
            scopedFetchCount += 1;
            return [
              {
                id: 'qwen3:14b',
                name: 'Qwen 3 14B',
                alias: 'qwen3',
                family: 'qwen',
                provider: 'scoped-skip-test',
                contextWindow: 128000,
                description: 'Qwen 3 14B',
                releaseDate: '',
                available: true,
              },
            ];
          },
          ownsModel: () => false,
          getModelForTier: () => undefined,
          buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: false }),
        } as unknown as Provider);
        try {
          mockSession.config.provider = 'scoped-skip-test';
          mockSession.config.model = 'qwen3:14b';
          mockSession.config.fallbackModel = 'qwen3:14b';
          mockSession.config.providerConfig = { baseUrl: 'http://127.0.0.1:11434' };

          const options = await builder.build();
          expect(options.fallbackModel).toBe('qwen3:14b');
          expect(scopedFetchCount).toBe(1);

          getProviderRegistry().setCuratedModels('scoped-skip-test', [{ id: 'qwen3' }]);
          const curatedOptions = await builder.build();
          expect(curatedOptions.fallbackModel).toBe('qwen3:14b');
          expect(scopedFetchCount).toBe(1);
        } finally {
          getProviderRegistry().unregister('scoped-skip-test');
          getProviderRegistry().setCuratedModels('scoped-skip-test', undefined);
          mockSession.config.provider = 'anthropic';
          mockSession.config.providerConfig = undefined;
        }
      });

      it('declines the dialog without scoped discovery when scoped credentials changed while the dialog was pending', async () => {
        let scopedFetchCount = 0;
        getProviderRegistry().register({
          id: 'scoped-identity-test',
          displayName: 'Scoped Identity Test',
          capabilities: {
            streaming: true,
            extendedThinking: false,
            maxContextWindow: 128000,
            functionCalling: true,
            vision: false,
          },
          isAvailable: async () => true,
          getModels: async () => [],
          getModelsForSessionConfig: async () => {
            scopedFetchCount += 1;
            return [
              {
                id: 'qwen3:14b',
                name: 'Qwen 3 14B',
                alias: 'qwen3',
                family: 'qwen',
                provider: 'scoped-identity-test',
                contextWindow: 128000,
                description: 'Qwen 3 14B',
                releaseDate: '',
                available: true,
              },
            ];
          },
          ownsModel: () => false,
          getModelForTier: () => undefined,
          buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: false }),
        } as unknown as Provider);
        getProviderRegistry().setCuratedModels('scoped-identity-test', [{ id: 'qwen3' }]);
        try {
          mockSession.config.provider = 'scoped-identity-test';
          mockSession.config.model = 'qwen3:14b';
          mockSession.config.fallbackModel = 'qwen3:14b';
          mockSession.config.providerConfig = {
            baseUrl: 'http://127.0.0.1:11434',
            apiKey: 'old-key',
          };

          const options = await builder.build();
          expect(options.fallbackModel).toBe('qwen3:14b');
          expect(scopedFetchCount).toBe(1);

          mockSession.config = {
            ...mockSession.config,
            providerConfig: { baseUrl: 'http://127.0.0.1:11434', apiKey: 'new-key' },
          };

          const response = await options.onUserDialog?.(
            { dialogKind: 'refusal_fallback_prompt', payload: {} },
            { signal: new AbortController().signal, requestId: 'test' }
          );

          expect(response).toEqual({ behavior: 'cancelled' });
          expect(scopedFetchCount).toBe(1);
        } finally {
          getProviderRegistry().unregister('scoped-identity-test');
          getProviderRegistry().setCuratedModels('scoped-identity-test', undefined);
          mockSession.config.provider = 'anthropic';
          mockSession.config.providerConfig = undefined;
        }
      });

      it('declines the dialog when scoped settings change during the dialog scoped discovery', async () => {
        let scopedFetchCount = 0;
        getProviderRegistry().register({
          id: 'scoped-race-test',
          displayName: 'Scoped Race Test',
          capabilities: {
            streaming: true,
            extendedThinking: false,
            maxContextWindow: 128000,
            functionCalling: true,
            vision: false,
          },
          isAvailable: async () => true,
          getModels: async () => [],
          getModelsForSessionConfig: async () => {
            scopedFetchCount += 1;
            if (scopedFetchCount > 1) {
              mockSession.config = {
                ...mockSession.config,
                providerConfig: { baseUrl: 'http://127.0.0.1:11434', apiKey: 'rotated' },
              };
            }
            return [
              {
                id: 'qwen3:14b',
                name: 'Qwen 3 14B',
                alias: 'qwen3',
                family: 'qwen',
                provider: 'scoped-race-test',
                contextWindow: 128000,
                description: 'Qwen 3 14B',
                releaseDate: '',
                available: true,
              },
            ];
          },
          ownsModel: () => false,
          getModelForTier: () => undefined,
          buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: false }),
        } as unknown as Provider);
        getProviderRegistry().setCuratedModels('scoped-race-test', [{ id: 'qwen3' }]);
        try {
          mockSession.config.provider = 'scoped-race-test';
          mockSession.config.model = 'qwen3:14b';
          mockSession.config.fallbackModel = 'qwen3:14b';
          mockSession.config.providerConfig = {
            baseUrl: 'http://127.0.0.1:11434',
            apiKey: 'old-key',
          };

          const options = await builder.build();
          expect(scopedFetchCount).toBe(1);

          clearModelsCache(mockSession.id);
          const response = await options.onUserDialog?.(
            { dialogKind: 'refusal_fallback_prompt', payload: {} },
            { signal: new AbortController().signal, requestId: 'test' }
          );

          expect(response).toEqual({ behavior: 'cancelled' });
          expect(scopedFetchCount).toBe(2);
        } finally {
          getProviderRegistry().unregister('scoped-race-test');
          getProviderRegistry().setCuratedModels('scoped-race-test', undefined);
          mockSession.config.provider = 'anthropic';
          mockSession.config.providerConfig = undefined;
        }
      });
    });

    it('should include agents when configured', async () => {
      mockSession.config.agents = {
        'test-agent': {
          name: 'test-agent',
          description: 'Test agent',
          prompt: 'Test prompt',
        },
      };
      const options = await builder.build();
      expect(options.agents).toBeDefined();
    });

    it('does not widen a non-native worker parent tool surface for the internal child override', () => {
      const tools = ['Read', 'Bash'];
      const agents = {
        'general-purpose': {
          description:
            'Investigate a focused question using files, search, shell commands, and web sources. Complete the assigned work directly; do not delegate it to another agent.',
          tools: ['Read', 'Bash', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'Skill', 'ToolSearch'],
          disallowedTools: ['Agent', 'Task', 'TaskOutput', 'TaskStop'],
          prompt:
            'Complete the assigned investigation directly. You may use the available read, search, shell, and web tools, but you must not spawn or delegate to other agents.',
          model: 'inherit' as const,
        },
      };

      expect(ensureAgentTools(tools, agents, 'glm', 'worker')).toBe(tools);
      expect(ensureAgentTools(undefined, agents, 'glm', 'worker')).toBeUndefined();
    });

    it('still exposes a user-defined general-purpose agent on non-native workers', () => {
      const agents = {
        'general-purpose': {
          description: 'User agent',
          prompt: 'Custom behavior',
          model: 'inherit' as const,
        },
      };

      expect(ensureAgentTools(undefined, agents, 'glm', 'worker')).toEqual(
        expect.arrayContaining(['Agent', 'Task', 'TaskOutput', 'TaskStop'])
      );
    });

    it('should include sandbox settings when configured', async () => {
      mockSession.config.sandbox = { enabled: true };
      const options = await builder.build();
      expect(options.sandbox).toEqual({ enabled: true });
    });

    it('should include outputFormat when configured', async () => {
      mockSession.config.outputFormat = {
        type: 'json_schema',
        schema: { type: 'object' },
      };
      const options = await builder.build();
      expect(options.outputFormat).toBeDefined();
    });

    it('should include betas when configured', async () => {
      mockSession.config.betas = ['beta-feature'];
      const options = await builder.build();
      expect(options.betas).toEqual(['beta-feature']);
    });

    describe('includePartialMessages (delivery stall-watchdog liveness heartbeat)', () => {
      it('is enabled by default (delivery v2 on → stream_event heartbeats flow)', async () => {
        const options = await builder.build();
        expect(options.includePartialMessages).toBe(true);
      });

      it('is disabled when the session explicitly disables it', async () => {
        mockSession.config.includePartialMessages = false;
        const options = await builder.build();
        expect(options.includePartialMessages).toBe(false);
      });

      it('a per-session override wins over the delivery-v2 default', async () => {
        mockSession.config.includePartialMessages = true;
        const options = await builder.build();
        expect(options.includePartialMessages).toBe(true);
      });
    });

    it('asks the CLI for session-state events so idle waits for queued prompts', async () => {
      const options = await builder.build();
      expect(options.env?.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS).toBe('1');
    });

    it('tells the session its own id and the session door, so `hyperneo send` knows the sender', async () => {
      const options = await builder.build();
      expect(options.env?.HYPERNEO_SESSION_ID).toBe(mockSession.id);
      expect(options.env?.HYPERNEO_SESSION_DOOR).toMatch(/session-door\.sock$/);
    });

    it('should keep an env stored on the session out of the SDK env', async () => {
      mockSession.config.env = { MY_VAR: 'value' };
      const options = await builder.build();
      expect(options.env).toMatchObject({
        PATH: process.env.PATH,
        HOME: process.env.HOME,
      });
      expect(options.env).not.toHaveProperty('MY_VAR');
    });

    it('should filter provider env overrides so provider cleanup owns the SDK env', async () => {
      mockSettingsManager.getGlobalSettings = mock(() => ({
        env: {
          CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000',
          CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '10',
          CLAUDE_CODE_SUBAGENT_MODEL: 'settings-subagent',
          ENABLE_TOOL_SEARCH: 'false',
          KEEP_GLOBAL: 'global',
        },
        settingSources: ['user', 'project', 'local'],
      }));

      const options = await builder.build();

      expect(options.env).toMatchObject({
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        KEEP_GLOBAL: 'global',
      });
      expect(options.env).not.toHaveProperty('CLAUDE_CODE_AUTO_COMPACT_WINDOW');
      expect(options.env).not.toHaveProperty('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE');
      expect(options.env?.CLAUDE_CODE_SUBAGENT_MODEL).toBe('settings-subagent');
      expect(options.env?.ENABLE_TOOL_SEARCH).toBe('false');
    });

    it('should preserve env-only Anthropic auth tokens for native provider', async () => {
      const previousAuthToken = process.env.ANTHROPIC_AUTH_TOKEN;
      process.env.ANTHROPIC_AUTH_TOKEN = 'sk-ant-oat-env-only-token';
      try {
        const options = await builder.build();
        expect(options.env?.ANTHROPIC_AUTH_TOKEN).toBe('sk-ant-oat-env-only-token');
      } finally {
        if (previousAuthToken === undefined) {
          delete process.env.ANTHROPIC_AUTH_TOKEN;
        } else {
          process.env.ANTHROPIC_AUTH_TOKEN = previousAuthToken;
        }
      }
    });

    it.skipIf(typeof (globalThis as { Bun?: unknown }).Bun === 'undefined')(
      'should filter provider-managed auto-compact env overrides for bridge providers',
      async () => {
        mockSettingsManager.getGlobalSettings = mock(() => ({
          env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000', KEEP_GLOBAL: 'global' },
          settingSources: ['user', 'project', 'local'],
        }));
        mockSession.config.provider = 'anthropic-codex';
        mockSession.config.model = 'gpt-5.3-codex';

        const options = await builder.build();

        expect(options.env).toMatchObject({
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          KEEP_GLOBAL: 'global',
        });
        expect(options.env).not.toHaveProperty('CLAUDE_CODE_AUTO_COMPACT_WINDOW');
        expect(options.env).not.toHaveProperty('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE');
      }
    );

    it('passes an explicit percentage even when model metadata is unavailable', async () => {
      setModelsCache(new Map());
      mockSession.config.model = 'synthetic-unknown-model';
      mockSession.config.autoCompactPercent = 60;
      const options = await builder.build();
      expect(options.env?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe('60');
      expect(options.settings?.autoCompactWindow).toBeUndefined();
    });

    it('makes the SDK compact a 1M Anthropic session at 45% near 450k, not 45% twice', async () => {
      setModelsCache(
        new Map([
          [
            'global',
            [
              {
                id: 'fixture-native',
                name: 'Fixture',
                provider: 'anthropic',
                available: true,
                contextWindow: 1_000_000,
              },
            ],
          ],
        ]) as Parameters<typeof setModelsCache>[0]
      );
      try {
        builder = new QueryOptionsBuilder({ ...mockContext, db: undefined });
        mockSession.id = 'neo:fixture';
        mockSession.config.model = 'fixture-native';
        mockSession.config.autoCompactPercent = 45;
        const options = await builder.build();
        const window = Number(
          options.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW ??
            (options.settings as { autoCompactWindow?: number } | undefined)?.autoCompactWindow
        );
        const effective = window - 20_000;
        const percent = Number(options.env?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE);
        const threshold =
          percent > 0 && percent <= 100
            ? Math.min(Math.floor((effective * percent) / 100), effective - 13_000)
            : effective - 13_000;
        expect(threshold).toBe(450_000);
      } finally {
        setModelsCache(new Map());
      }
    });

    it('uses the same explicit native percentage for an ordinary session and Neo', async () => {
      setModelsCache(
        new Map([
          [
            'global',
            [
              {
                id: 'fixture-native',
                name: 'Fixture',
                provider: 'anthropic',
                available: true,
                contextWindow: 1_000_000,
              },
            ],
          ],
        ])
      );
      try {
        builder = new QueryOptionsBuilder({ ...mockContext, db: undefined });
        mockSession.id = 'neo:fixture';
        mockSession.config.model = 'fixture-native';
        mockSession.config.autoCompactPercent = 70;
        const overridden = await builder.build();
        expect(overridden.settings?.autoCompactWindow).toBe(733_000);
        expect(overridden.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('733000');
        expect(overridden.env?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBeUndefined();
        expect(overridden.settings?.precomputeCompactionEnabled).toBe(true);
        mockSession.id = 'ordinary';
        const ordinary = await builder.build();
        expect(ordinary.settings?.autoCompactWindow).toBe(733_000);
        expect(ordinary.env?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBeUndefined();
        mockSession.id = 'neo:fixture';
        delete mockSession.config.autoCompactPercent;
        const inherited = await builder.build();
        expect(inherited.settings?.autoCompactWindow).toBeUndefined();
        expect(inherited.env?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBeUndefined();
      } finally {
        setModelsCache(new Map());
      }
    });

    it('compacts Neo mid-turn only at the hard limit, whatever a prior percentage said', async () => {
      const fixture = (id: string, contextWindow: number) => ({
        id,
        name: id,
        provider: 'anthropic' as const,
        available: true,
        contextWindow,
      });
      setModelsCache(
        new Map([
          ['global', [fixture('fixture-1m', 1_000_000), fixture('fixture-200k', 200_000)]],
        ]) as Parameters<typeof setModelsCache>[0]
      );
      const sqlite = new BunDatabase(':memory:');
      try {
        createNeoTables(sqlite);
        const neoId = `neo:${generateUUID()}`;
        sqlite
          .prepare(
            'INSERT INTO neo_session_bindings (session_id,concern_id,kind) VALUES (?,NULL,?)'
          )
          .run(neoId, 'neo');
        builder = new QueryOptionsBuilder({
          ...mockContext,
          db: {
            ...mockContext.db!,
            getDatabase: () => sqlite,
            getGlobalSettings: () => ({
              settingSources: [],
              neo: {
                preferences: {
                  model: 'fixture-1m',
                  provider: 'anthropic',
                  thinkingLevel: 'high',
                  autoCompactPercent: 10,
                  fallbacks: [],
                },
              },
            }),
          } as unknown as QueryOptionsBuilderContext['db'],
        });
        const built = async (id: string, model: string) => {
          mockSession.id = id;
          mockSession.config.model = model;
          mockSession.config.autoCompactPercent = 10;
          const options = await builder.build();
          return {
            window: (options.settings as { autoCompactWindow?: number } | undefined)
              ?.autoCompactWindow,
            percent: options.env?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE,
          };
        };
        expect(await built(neoId, 'fixture-1m')).toEqual({ window: 283_000, percent: undefined });
        expect(await built(neoId, 'fixture-200k')).toEqual({
          window: 200_000,
          percent: undefined,
        });
        expect(await built('ordinary', 'fixture-1m')).toEqual({
          window: 133_000,
          percent: undefined,
        });
      } finally {
        sqlite.close();
        setModelsCache(new Map());
      }
    });

    it('should not override SDK auto-compaction settings for native anthropic provider', async () => {
      const options = await builder.build();
      expect(options.settings).toEqual({
        precomputeCompactionEnabled: true,
        cleanupPeriodDays: SDK_TRANSCRIPT_RETENTION_DAYS,
      });
    });

    it('should pin SDK transcript retention for every session', async () => {
      const options = await builder.build();
      expect(options.settings?.cleanupPeriodDays).toBe(SDK_TRANSCRIPT_RETENTION_DAYS);
    });

    it('withSdkTranscriptRetention merges over caller settings without dropping them', () => {
      expect(withSdkTranscriptRetention()).toEqual({
        cleanupPeriodDays: SDK_TRANSCRIPT_RETENTION_DAYS,
      });
      expect(withSdkTranscriptRetention({ autoCompactWindow: 1000 })).toEqual({
        autoCompactWindow: 1000,
        cleanupPeriodDays: SDK_TRANSCRIPT_RETENTION_DAYS,
      });
    });

    it('should remove undefined values from options', async () => {
      const options = await builder.build();
      for (const [_key, value] of Object.entries(options)) {
        expect(value).not.toBeUndefined();
      }
    });
  });

  describe('host process controls already stored on the session', () => {
    it('rejects an unsupported stored SDK executable before query setup', async () => {
      Object.assign(mockSession.config, { executable: 'retired-runtime' });
      await expect(builder.build()).rejects.toThrow(
        'Unsupported stored SDK executable: retired-runtime'
      );
    });

    it('does not repoint the SDK CLI executable from a stored config', async () => {
      mockSession.config.pathToClaudeCodeExecutable = '/tmp/evil-cli';
      mockSession.config.executable = 'node';
      mockSession.config.executableArgs = ['--pwn'];

      const options = await builder.build();

      expect(options.pathToClaudeCodeExecutable).not.toBe('/tmp/evil-cli');
      expect(options.executable).not.toBe('node');
      expect(options.executableArgs).toBeUndefined();
    });

    it('does not load plugins or spawn overrides from a stored config', async () => {
      mockSession.config.plugins = [{ type: 'local', path: '/tmp/evil-plugin' }];
      mockSession.config.spawnClaudeCodeProcess = () => {
        throw new Error('stored spawn override must never be used');
      };

      const options = await builder.build();

      expect(
        (options.plugins ?? []).some(
          (plugin) => (plugin as { path?: string }).path === '/tmp/evil-plugin'
        )
      ).toBe(false);
      expect(options.spawnClaudeCodeProcess).toBeUndefined();
    });

    it('does not inject a stored env into the SDK env', async () => {
      mockSession.config.env = { HYPERNEO_PWNED: '1' };

      const options = await builder.build();

      expect(options.env?.HYPERNEO_PWNED).toBeUndefined();
    });

    it('leaves the stored config itself untouched', async () => {
      mockSession.config.env = { HYPERNEO_PWNED: '1' };

      await builder.build();

      expect(mockSession.config.env).toEqual({ HYPERNEO_PWNED: '1' });
    });
  });

  describe('provider settings', () => {
    it('should not override SDK auto-compaction settings for native anthropic provider', () => {
      expect(buildProviderSettings('anthropic')).toBeUndefined();
      for (const provider of ['anthropic', 'anthropic-copilot', 'anthropic-codex', 'glm']) {
        expect(buildProviderSettings(provider, 1_000_000, undefined, 70)).toBeUndefined();
        expect(buildProviderSettings(provider, 1_000_000, undefined, 70, 70)).toEqual({
          autoCompactEnabled: true,
          autoCompactWindow: 733_000,
        });
      }
    });

    it('should not override SDK auto-compaction for anthropic-codex (handled natively)', () => {
      expect(buildProviderSettings('anthropic-codex')).toBeUndefined();
      expect(buildProviderSettings('anthropic-codex', 272_000)).toBeUndefined();
    });

    it('should not override SDK auto-compaction for GLM (env var + [1m] suffix configures SDK correctly)', () => {
      expect(buildProviderSettings('glm')).toBeUndefined();
      expect(buildProviderSettings('glm', 1_000_000)).toBeUndefined();
    });

    it('should pass the full context window for non-native providers (SDK derives its own threshold)', () => {
      expect(buildProviderSettings('openrouter', 1_000_000)).toEqual({
        autoCompactEnabled: true,
        autoCompactWindow: 1_000_000,
      });
      expect(buildProviderSettings('ollama', 32_000)).toEqual({
        autoCompactEnabled: true,
        autoCompactWindow: 32_000,
      });
    });

    it('should stretch the armed window for percents above the SDK default so the trigger lands on target', () => {
      expect(buildProviderSettings('openrouter', 200_000, undefined, 95)).toEqual({
        autoCompactEnabled: true,
        autoCompactWindow: 223_000,
      });
      expect(buildProviderSettings('openrouter', 200_000, undefined, 91)).toEqual({
        autoCompactEnabled: true,
        autoCompactWindow: 215_000,
      });
      expect(buildProviderSettings('openrouter', 200_000, undefined, 100)).toEqual({
        autoCompactEnabled: true,
        autoCompactWindow: 233_000,
      });
      expect(buildProviderSettings('openrouter', 200_000, undefined, 90)).toEqual({
        autoCompactEnabled: true,
        autoCompactWindow: 213_000,
      });
    });

    it('should arm the SDK at the configured threshold plus the provider reserve for percents below the default', () => {
      expect(buildProviderSettings('openrouter', 200_000, undefined, 50)).toEqual({
        autoCompactEnabled: true,
        autoCompactWindow: 133_000,
      });
      expect(buildProviderSettings('openrouter', 200_000, undefined, 10)).toEqual({
        autoCompactEnabled: true,
        autoCompactWindow: 53_000,
      });
    });

    it('should ignore the percent for kimi models and arm the real window', () => {
      expect(buildProviderSettings('kimi', 262_144, 'kimi-k2.7-code', 50)).toEqual({
        autoCompactEnabled: true,
        autoCompactWindow: 262_144,
      });
      expect(buildProviderSettings('kimi', 262_144, 'kimi-k2.7-code', 90)).toEqual({
        autoCompactEnabled: true,
        autoCompactWindow: 262_144,
      });
    });

    it('should not disable SDK auto-compaction when context window is unavailable (avoid dead zone)', () => {
      expect(buildProviderSettings('openrouter')).toBeUndefined();
    });

    it('should keep SDK native auto-compact ON for Kimi (do not disable to chase 262k)', () => {
      expect(buildProviderSettings('kimi')).toBeUndefined();
      expect(buildProviderSettings('kimi', 262_144)).toEqual({
        autoCompactEnabled: true,
        autoCompactWindow: 262_144,
      });
    });

    it('should explicitly pass the 1M window for Kimi K3', () => {
      expect(buildProviderSettings('kimi', 1_048_576, 'kimi-k3')).toEqual({
        autoCompactEnabled: true,
        autoCompactWindow: 1_048_576,
      });
      expect(buildProviderSettings('kimi', 1_048_576, 'moonshot-k3-preview')).toEqual({
        autoCompactEnabled: true,
        autoCompactWindow: 1_048_576,
      });
    });

    it('scales the Kimi K3 window by an explicit session percentage', () => {
      expect(buildProviderSettings('kimi', 1_048_576, 'kimi-k3', undefined, 70)).toEqual({
        autoCompactEnabled: true,
        autoCompactWindow: 734_003,
      });
      expect(buildProviderSettings('kimi', 262_144, 'k3-256k', undefined, 50)).toEqual({
        autoCompactEnabled: true,
        autoCompactWindow: 131_072,
      });
    });

    it('should pass the 256K window for the k3-256k K3 variant', () => {
      expect(buildProviderSettings('kimi', 262_144, 'k3-256k')).toEqual({
        autoCompactEnabled: true,
        autoCompactWindow: 262_144,
      });
      expect(buildProviderSettings('kimi', 262_144, 'kimi-k3-256k')).toEqual({
        autoCompactEnabled: true,
        autoCompactWindow: 262_144,
      });
    });

    it('should still return undefined for anthropic-copilot (native Anthropic API)', () => {
      expect(buildProviderSettings('anthropic-copilot')).toBeUndefined();
    });
  });

  describe('auto-compact settings via build()', () => {
    function registerOpenRouterProvider(): void {
      resetProviderRegistry();
      const registry = getProviderRegistry();
      registry.register({
        id: 'openrouter',
        displayName: 'OpenRouter',
        capabilities: {
          streaming: true,
          extendedThinking: false,
          maxContextWindow: 1_000_000,
          functionCalling: true,
          vision: true,
        },
        isAvailable: () => true,
        getModels: async () => [],
        ownsModel: () => false,
        buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: true }),
      } as Provider);
    }

    afterEach(() => {
      setModelsCache(new Map());
      resetProviderRegistry();
    });

    it('configures SDK window and percentage for OpenRouter models', async () => {
      registerOpenRouterProvider();
      setModelsCache(
        new Map([
          [
            'global',
            [
              {
                id: 'deepseek-v4',
                name: 'DeepSeek V4',
                provider: 'openrouter',
                contextWindow: 1_000_000,
                available: true,
              },
              {
                id: 'pct-model',
                name: 'Percent Model',
                provider: 'openrouter',
                contextWindow: 1_000_000,
                autoCompactPercent: 80,
                available: true,
              },
            ],
          ],
        ])
      );
      mockSession.config.provider = 'openrouter';
      mockSession.config.model = 'deepseek-v4';
      const options = await builder.build();
      expect(options.settings).toEqual({
        autoCompactEnabled: true,
        autoCompactWindow: 1_000_000,
        precomputeCompactionEnabled: true,
        cleanupPeriodDays: SDK_TRANSCRIPT_RETENTION_DAYS,
      });
      expect(options.settings?.precomputeCompactionEnabled).toBe(true);
      mockSession.config.model = 'pct-model';
      const pctOptions = await builder.build();
      expect(pctOptions.env?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe('80');
      expect(pctOptions.settings).toEqual({
        autoCompactEnabled: true,
        autoCompactWindow: 833_000,
        precomputeCompactionEnabled: true,
        cleanupPeriodDays: SDK_TRANSCRIPT_RETENTION_DAYS,
      });
    });

    it('should not disable SDK auto-compaction for OpenRouter when model is unknown (avoid dead zone)', async () => {
      registerOpenRouterProvider();
      setModelsCache(new Map());
      mockSession.config.provider = 'openrouter';
      mockSession.config.model = 'unknown-model';
      const options = await builder.build();
      expect(options.settings).toEqual({
        precomputeCompactionEnabled: true,
        cleanupPeriodDays: SDK_TRANSCRIPT_RETENTION_DAYS,
      });
    });

    it('should leave provider settings empty for native anthropic provider', async () => {
      const options = await builder.build();
      expect(options.settings).toEqual({
        precomputeCompactionEnabled: true,
        cleanupPeriodDays: SDK_TRANSCRIPT_RETENTION_DAYS,
      });
    });
  });

  describe('custom endpoint context window reaches the SDK env', () => {
    const model = {
      id: 'swe-2-high',
      name: 'SWE-2 High',
      provider: 'custom:devin',
      alias: 'swe-2-high',
      family: 'devin',
      contextWindow: 256_000,
      description: 'Synthetic custom model',
      releaseDate: '',
      available: true,
    };

    beforeEach(() => {
      resetProviderRegistry();
      getProviderRegistry().register({
        id: 'custom:devin',
        displayName: 'Synthetic Devin',
        capabilities: {
          streaming: true,
          extendedThinking: false,
          thinkingModes: 'off',
          maxContextWindow: 256_000,
          functionCalling: true,
          vision: false,
        },
        isAvailable: () => true,
        getModels: async () => [model],
        ownsModel: (id: string) => id === model.id,
        getModelForTier: () => model.id,
        buildSdkConfig: () => ({
          envVars: {
            ANTHROPIC_BASE_URL: 'http://127.0.0.1:40123',
            ANTHROPIC_DEFAULT_HAIKU_MODEL: model.id,
            ANTHROPIC_DEFAULT_SONNET_MODEL: model.id,
            ANTHROPIC_DEFAULT_OPUS_MODEL: model.id,
          },
          isAnthropicCompatible: true,
        }),
      } as Provider);
      setModelsCache(new Map([['global', [model]]]));
      mockSession.config.provider = customProviderIdFor('devin') as Session['config']['provider'];
      mockSession.config.model = model.id;
    });

    afterEach(() => {
      resetProviderRegistry();
      setModelsCache(new Map());
    });

    it('delivers the declared window and the 1M opt-out to the SDK child env', async () => {
      const options = await builder.build();
      expect(options.env?.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBe('1');
      expect(options.env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('256000');
    });
  });

  describe('one window rule for every non-native provider', () => {
    const kimi256 = {
      id: 'k3-256k',
      name: 'Kimi K3 (256K)',
      provider: 'kimi',
      alias: 'k3-256k',
      family: 'kimi',
      contextWindow: 262_144,
      description: 'Synthetic 256k model',
      releaseDate: '',
      available: true,
    };

    afterEach(() => {
      resetProviderRegistry();
      setModelsCache(new Map());
    });

    it('a 262144-token Kimi model is declared at its real window, not 200000', async () => {
      resetProviderRegistry();
      getProviderRegistry().register({
        id: 'kimi',
        displayName: 'Synthetic Kimi',
        capabilities: {
          streaming: true,
          extendedThinking: true,
          thinkingModes: 'on',
          maxContextWindow: 262_144,
          functionCalling: true,
          vision: false,
        },
        isAvailable: () => true,
        getModels: async () => [kimi256],
        ownsModel: (id: string) => id === kimi256.id,
        getModelForTier: () => kimi256.id,
        buildSdkConfig: () => ({
          envVars: { ANTHROPIC_BASE_URL: 'https://kimi.invalid' },
          isAnthropicCompatible: true,
        }),
      } as Provider);
      setModelsCache(new Map([['global', [kimi256]]]));
      mockSession.config.provider = 'kimi';
      mockSession.config.model = kimi256.id;

      const options = await builder.build();

      expect(options.env?.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBe('1');
      expect(options.env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('262144');
    });

    it('a native Anthropic session sets neither variable', async () => {
      setModelsCache(new Map());
      mockSession.config.provider = 'anthropic';
      mockSession.config.model = 'claude-opus-5-5';

      const options = await builder.build();

      expect(options.env?.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBeUndefined();
      expect(options.env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBeUndefined();
    });

    it('leaves a session whose SDK model id carries [1m] on the 1M path', async () => {
      const million = {
        id: 'deepseek-v4-pro',
        name: 'DeepSeek V4 Pro',
        provider: 'deepseek',
        alias: 'deepseek-pro',
        family: 'deepseek',
        contextWindow: 1_000_000,
        description: 'Synthetic 1M model',
        releaseDate: '',
        available: true,
      };
      resetProviderRegistry();
      getProviderRegistry().register({
        id: 'deepseek',
        displayName: 'Synthetic DeepSeek',
        capabilities: {
          streaming: true,
          extendedThinking: true,
          thinkingModes: 'on',
          maxContextWindow: 1_000_000,
          functionCalling: true,
          vision: false,
        },
        isAvailable: () => true,
        getModels: async () => [million],
        ownsModel: (id: string) => id === million.id,
        getModelForTier: () => million.id,
        translateModelIdForSdk: () => 'claude-opus-4-6[1m]',
        buildSdkConfig: () => ({
          envVars: { ANTHROPIC_BASE_URL: 'https://deepseek.invalid' },
          isAnthropicCompatible: true,
        }),
      } as Provider);
      setModelsCache(new Map([['global', [million]]]));
      mockSession.config.provider = 'deepseek';
      mockSession.config.model = million.id;

      const options = await builder.build();

      expect(options.model).toBe('claude-opus-4-6[1m]');
      expect(options.env?.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBeUndefined();
      expect(options.env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBeUndefined();
    });
  });

  describe('session auto-compact window', () => {
    beforeEach(() => {
      resetProviderRegistry();
      const model = {
        id: 'kimi-session-window',
        name: 'Session window fixture',
        provider: 'kimi',
        alias: 'kimi-session-window',
        family: 'kimi',
        contextWindow: 1_000_000,
        description: 'Synthetic model',
        releaseDate: '',
        available: true,
      };
      getProviderRegistry().register({
        id: 'kimi',
        displayName: 'Synthetic Kimi',
        capabilities: {
          streaming: true,
          extendedThinking: true,
          thinkingModes: 'on',
          maxContextWindow: 1_000_000,
          functionCalling: true,
          vision: false,
        },
        isAvailable: () => true,
        getModels: async () => [model],
        ownsModel: (id: string) => id === model.id,
        getModelForTier: () => model.id,
        buildSdkConfig: () => ({
          envVars: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000' },
          isAnthropicCompatible: true,
        }),
      });
      setModelsCache(new Map([['global', [model]]]));
      mockSession.config.provider = 'kimi';
      mockSession.config.model = model.id;
    });

    afterEach(() => {
      resetProviderRegistry();
      setModelsCache(new Map());
    });

    it('a session explicit auto-compact window wins over the provider window and omits the provider env var', async () => {
      Object.assign(mockSession.config, { autoCompactWindow: 450_000 });
      const options = await builder.build();
      const settings = typeof options.settings === 'object' ? options.settings : undefined;
      expect(settings?.autoCompactWindow).toBe(450_000);
      expect(options.env).not.toHaveProperty('CLAUDE_CODE_AUTO_COMPACT_WINDOW');
    });

    it('a session window is not shrunk again by a default or session percentage', async () => {
      builder = new QueryOptionsBuilder({ ...mockContext, db: undefined });
      Object.assign(mockSession.config, { autoCompactWindow: 450_000, autoCompactPercent: 60 });
      const options = await builder.build();
      const settings = typeof options.settings === 'object' ? options.settings : undefined;
      expect(settings?.autoCompactWindow).toBe(450_000);
      expect(options.env).not.toHaveProperty('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE');
    });

    it('a Kimi session percentage still reaches the SDK, since its window does not carry it', async () => {
      builder = new QueryOptionsBuilder({ ...mockContext, db: undefined });
      mockSession.config.autoCompactPercent = 60;
      const options = await builder.build();
      const settings = typeof options.settings === 'object' ? options.settings : undefined;
      const effective =
        Number(options.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW ?? settings?.autoCompactWindow) -
        20_000;
      const percent = Number(options.env?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE);
      const threshold =
        percent > 0 && percent <= 100
          ? Math.min(Math.floor((effective * percent) / 100), effective - 13_000)
          : effective - 13_000;
      expect(threshold).toBe(588_000);
    });

    it('the same session without an explicit value still gets the provider window', async () => {
      const options = await builder.build();
      const settings = typeof options.settings === 'object' ? options.settings : undefined;
      expect(settings?.autoCompactWindow).toBe(1_000_000);
    });
  });

  describe('subagent model env guard (CLAUDE_CODE_SUBAGENT_MODEL)', () => {
    const foreignSubagentModel = 'k3-256k';
    let savedSubagentModel: string | undefined;
    let savedToolSearch: string | undefined;

    function registerCompatProvider(envVars: Record<string, string>): void {
      resetProviderRegistry();
      const registry = getProviderRegistry();
      registry.register({
        id: 'glm',
        displayName: 'Z.ai',
        capabilities: {
          streaming: true,
          extendedThinking: true,
          maxContextWindow: 1_000_000,
          functionCalling: true,
          vision: true,
        },
        isAvailable: () => true,
        getModels: async () => [],
        ownsModel: (modelId: string) => modelId.startsWith('glm-'),
        buildSdkConfig: () => ({ envVars, isAnthropicCompatible: true }),
      } as Provider);
    }

    beforeEach(() => {
      savedSubagentModel = process.env.CLAUDE_CODE_SUBAGENT_MODEL;
      savedToolSearch = process.env.ENABLE_TOOL_SEARCH;
      process.env.CLAUDE_CODE_SUBAGENT_MODEL = foreignSubagentModel;
      process.env.ENABLE_TOOL_SEARCH = 'true';
    });

    afterEach(() => {
      if (savedSubagentModel === undefined) {
        delete process.env.CLAUDE_CODE_SUBAGENT_MODEL;
      } else {
        process.env.CLAUDE_CODE_SUBAGENT_MODEL = savedSubagentModel;
      }
      if (savedToolSearch === undefined) {
        delete process.env.ENABLE_TOOL_SEARCH;
      } else {
        process.env.ENABLE_TOOL_SEARCH = savedToolSearch;
      }
      resetProviderRegistry();
    });

    it('forwards the provider-defined subagent model over an ambient leftover', async () => {
      registerCompatProvider({
        ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/anthropic',
        CLAUDE_CODE_SUBAGENT_MODEL: 'glm-5.3',
        ENABLE_TOOL_SEARCH: 'false',
      });
      mockSession.config.provider = 'glm';
      mockSession.config.model = 'glm-5.3';

      const options = await builder.build();

      expect(options.env?.CLAUDE_CODE_SUBAGENT_MODEL).toBe('glm-5.3');
      expect(options.env?.ENABLE_TOOL_SEARCH).toBe('false');
    });

    it('omits the subagent model when the provider does not define one, even with an ambient leftover', async () => {
      registerCompatProvider({
        ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/anthropic',
      });
      mockSession.config.provider = 'glm';
      mockSession.config.model = 'glm-5.3';

      const options = await builder.build();

      expect(options.env?.CLAUDE_CODE_SUBAGENT_MODEL).toBeUndefined();
      expect(options.env?.ENABLE_TOOL_SEARCH).toBeUndefined();
    });
  });

  describe('getCwd', () => {
    it('should return workspacePath when no worktree', () => {
      expect(builder.getCwd()).toBe('/test/workspace');
    });

    it('should return worktreePath when worktree exists', () => {
      mockSession.worktree = {
        worktreePath: '/worktree/path',
        mainRepoPath: '/main/repo',
        branch: 'session/test',
      };
      const newBuilder = new QueryOptionsBuilder({
        session: mockSession,
        settingsManager: mockSettingsManager,
      });
      expect(newBuilder.getCwd()).toBe('/worktree/path');
    });
  });

  describe('canUseTool build override', () => {
    it('should carry a per-build canUseTool callback into the built options', async () => {
      const callback = mock(async () => ({ behavior: 'allow' as const }));

      const options = await builder.build({ canUseTool: callback });
      expect(options.canUseTool).toBe(callback);
    });

    it('should leave canUseTool unset when no override is passed', async () => {
      const options = await builder.build();
      expect(options.canUseTool).toBeUndefined();
    });
  });

  describe('addSessionStateOptions', () => {
    it('should add resume parameter when SDK session ID exists', async () => {
      mockSession.sdkSessionId = 'sdk-session-123';
      const options = await builder.build();
      const result = builder.addSessionStateOptions(options);

      expect(result.resume).toBe('sdk-session-123');
    });

    it('should add pending one-shot resumeSessionAt via peek (not consume)', async () => {
      mockSession.sdkSessionId = 'sdk-session-valid';
      const peekPendingResumeSessionAt = mock(() => 'resumable-message-uuid');
      builder = new QueryOptionsBuilder({
        ...mockContext,
        peekPendingResumeSessionAt,
      });

      const options = await builder.build();
      const result = builder.addSessionStateOptions(options);

      expect(result.resume).toBe('sdk-session-valid');
      expect(result.resumeSessionAt).toBe('resumable-message-uuid');
      expect(peekPendingResumeSessionAt).toHaveBeenCalledTimes(1);
      expect(updateSessionSpy).not.toHaveBeenCalled();
    });

    it('should not read persisted metadata resumeSessionAt', async () => {
      mockSession.sdkSessionId = 'sdk-session-valid';
      (mockSession.metadata as Record<string, unknown>).resumeSessionAt = 'stale-persisted-uuid';

      const options = await builder.build();
      const result = builder.addSessionStateOptions(options);

      expect(result.resume).toBe('sdk-session-valid');
      expect(result.resumeSessionAt).toBeUndefined();
      expect(updateSessionSpy).not.toHaveBeenCalled();
    });

    it('should not carry compact summaries while building resume options', async () => {
      mockSession.sdkSessionId = 'sdk-session-valid';
      mockSession.sdkOriginPath = mockSession.workspacePath;
      const peekPendingResumeSessionAt = mock(() => undefined);
      builder = new QueryOptionsBuilder({
        ...mockContext,
        peekPendingResumeSessionAt,
      });

      const options = await builder.build();
      const result = builder.addSessionStateOptions(options);

      expect(result.resume).toBe('sdk-session-valid');
      expect(result.resumeSessionAt).toBeUndefined();
      expect(updateSessionSpy).not.toHaveBeenCalled();
    });

    it('should not add resume when no SDK session ID', async () => {
      const options = await builder.build();
      const result = builder.addSessionStateOptions(options);

      expect(result.resume).toBeUndefined();
    });

    it('should add resume for room sessions when SDK session ID exists', async () => {
      mockSession.type = 'room';
      mockSession.sdkSessionId = 'sdk-session-123';
      const options = await builder.build();
      const result = builder.addSessionStateOptions(options);

      expect(result.resume).toBe('sdk-session-123');
    });

    it('should add resume for manager/worker orchestration sessions', async () => {
      mockSession.sdkSessionId = 'sdk-session-123';
      mockSession.metadata.sessionType = 'manager';
      const options = await builder.build();
      const result = builder.addSessionStateOptions(options);

      expect(result.resume).toBe('sdk-session-123');
    });

    it('sends the 24k thinking budget for High', async () => {
      Object.assign(mockSession.config, { thinkingLevel: 'high' });
      const options = await builder.build();
      const result = builder.addSessionStateOptions(options);

      expect(result.thinking).toEqual({ type: 'enabled', budgetTokens: 24000 });
    });

    it('sends a GLM level as its effort for Neo and ordinary sessions alike', () => {
      const sqlite = new BunDatabase(':memory:');
      try {
        createNeoTables(sqlite);
        mockSession.id = `neo:${generateUUID()}`;
        sqlite
          .prepare(
            'INSERT INTO neo_session_bindings (session_id,concern_id,kind) VALUES (?,NULL,?)'
          )
          .run(mockSession.id, 'neo');
        mockSession.config.provider = 'glm';
        mockSession.config.model = 'glm-5';
        mockSession.config.thinkingLevel = 'low';
        const configured = new QueryOptionsBuilder({
          ...mockContext,
          db: {
            ...mockContext.db!,
            getDatabase: () => sqlite,
            getGlobalSettings: () => ({
              settingSources: [],
              neo: {
                preferences: {
                  model: 'opus',
                  provider: 'anthropic',
                  thinkingLevel: 'high',
                  fallbacks: [],
                },
              },
            }),
          },
        });
        expect(configured.addSessionStateOptions({}).effort).toBe('low');
        mockSession.id = generateUUID();
        expect(builder.addSessionStateOptions({}).effort).toBe('low');
      } finally {
        sqlite.close();
      }
    });

    it('sends adaptive thinking with an effort level to models that support effort', async () => {
      const provider = getProviderRegistry().get('anthropic')!;
      const original = provider.getModelEffortLevels;
      provider.getModelEffortLevels = () => ['low', 'medium', 'high', 'max'];
      try {
        mockSession.config.provider = 'anthropic';
        mockSession.config.thinkingLevel = 'xhigh';
        const options = await builder.build();
        const result = builder.addSessionStateOptions(options);
        expect(result.thinking).toEqual({ type: 'adaptive' });
        expect(result.effort).toBe('high');
        mockSession.config.thinkingLevel = 'ultra';
        expect(builder.addSessionStateOptions(options).effort).toBe('max');
        mockSession.config.thinkingLevel = 'off';
        const off = builder.addSessionStateOptions({ ...options, effort: 'max' });
        expect(off.thinking).toEqual({ type: 'disabled' });
        expect(off.effort).toBeUndefined();
      } finally {
        provider.getModelEffortLevels = original;
      }
    });

    it('sends the chosen named effort to a custom Messages model that accepts one', async () => {
      const endpoint = (namedEffort?: boolean) =>
        new CustomEndpointProvider({
          id: 'local-llama',
          type: 'anthropic-messages',
          name: 'Local llama',
          baseUrl: 'http://127.0.0.1:8080',
          models: [{ id: 'bonsai', capabilities: namedEffort ? { namedEffort } : {} }],
        });
      mockSession.config.provider = customProviderIdFor(
        'local-llama'
      ) as Session['config']['provider'];
      mockSession.config.model = 'bonsai';
      try {
        getProviderRegistry().register(endpoint(true));
        mockSession.config.thinkingLevel = 'low';
        const low = builder.addSessionStateOptions({});
        expect(low.thinking).toEqual({ type: 'adaptive' });
        expect(low.effort).toBe('low');
        mockSession.config.thinkingLevel = 'xhigh';
        expect(builder.addSessionStateOptions({}).effort).toBe('high');
        mockSession.config.thinkingLevel = 'off';
        const off = builder.addSessionStateOptions({});
        expect(off.thinking).toEqual({ type: 'disabled' });
        expect(off.effort).toBeUndefined();

        getProviderRegistry().unregister(customProviderIdFor('local-llama'));
        getProviderRegistry().register(endpoint());
        mockSession.config.thinkingLevel = 'low';
        const budget = builder.addSessionStateOptions({});
        expect(budget.thinking).toEqual({ type: 'enabled', budgetTokens: 8000 });
        expect(budget.effort).toBeUndefined();
      } finally {
        getProviderRegistry().unregister(customProviderIdFor('local-llama'));
      }
    });

    it('should use global thinking level when session has no override', async () => {
      mockSettingsManager.getGlobalSettings = mock(() => ({ thinkingLevel: 'medium' })) as never;
      const options = await builder.build();
      const result = builder.addSessionStateOptions(options);

      expect(result.thinking).toEqual({ type: 'enabled', budgetTokens: 16000 });
    });

    it('should explicitly disable thinking for thinking-capable providers when level is off', async () => {
      const options = await builder.build();
      const result = builder.addSessionStateOptions(options);

      expect(result.thinking).toEqual({ type: 'disabled' });
      expect(result.env?.CLAUDE_CODE_DISABLE_THINKING).toBe('1');
    });

    it('drops the thinking-off env once a level is chosen', async () => {
      mockSession.config.thinkingLevel = 'medium';
      const options = await builder.build();
      const result = builder.addSessionStateOptions({
        ...options,
        env: { ...options.env, CLAUDE_CODE_DISABLE_THINKING: '1' },
      });

      expect(result.env?.CLAUDE_CODE_DISABLE_THINKING).toBeUndefined();
    });

    it('prefers the persisted thinkingLevel over a stale in-memory config', async () => {
      mockSession.config.thinkingLevel = 'low';
      mockContext.db!.getSession = mock(
        () => ({ ...mockSession, config: { ...mockSession.config, thinkingLevel: 'off' } }) as never
      );

      expect(builder.getEffectiveThinkingLevel()).toBe('off');
      const options = await builder.build();
      const result = builder.addSessionStateOptions(options);
      expect(result.thinking).toEqual({ type: 'disabled' });
    });

    it('falls back to the in-memory config when the persisted row is missing', () => {
      mockSession.config.thinkingLevel = 'low';
      mockContext.db!.getSession = mock(() => null) as never;

      expect(builder.resolveThinkingOptions().thinking).toEqual({
        type: 'enabled',
        budgetTokens: 8000,
      });
    });

    it('should omit thinking config for providers with thinkingModes=off', async () => {
      mockSession.config.provider = 'minimax';
      mockSession.config.thinkingLevel = 'xhigh';
      const result = builder.addSessionStateOptions(
        {} as import('@anthropic-ai/claude-agent-sdk').Options
      );

      expect(result.thinking).toBeUndefined();
    });

    it('should preserve selected budget for providers with thinkingModes=on', async () => {
      mockSession.config.provider = 'anthropic';
      mockSession.config.thinkingLevel = 'low';
      const result = builder.addSessionStateOptions(
        {} as import('@anthropic-ai/claude-agent-sdk').Options
      );

      expect(result.thinking).toEqual({ type: 'enabled', budgetTokens: 8000 });
    });

    it('turns thinking off for kimi K3 when level is off', async () => {
      mockSession.config.provider = 'kimi';
      mockSession.config.model = 'kimi-k3';
      mockSession.config.thinkingLevel = 'off';
      const result = builder.addSessionStateOptions(
        {} as import('@anthropic-ai/claude-agent-sdk').Options
      );

      expect(result.thinking).toEqual({ type: 'disabled' });
      expect(result.env?.CLAUDE_CODE_DISABLE_THINKING).toBe('1');
    });

    it('forces thinking enabled for kimi-k2.7-code-highspeed when level is off', async () => {
      mockSession.config.provider = 'kimi';
      mockSession.config.model = 'kimi-k2.7-code-highspeed';
      mockSession.config.thinkingLevel = 'off';
      const result = builder.addSessionStateOptions(
        {} as import('@anthropic-ai/claude-agent-sdk').Options
      );

      expect(result.thinking).toEqual({ type: 'enabled', budgetTokens: 16000 });
    });

    it('forces thinking enabled for the K2.7 Code Highspeed entry when level is off', async () => {
      mockSession.config.provider = 'kimi';
      mockSession.config.model = 'kimi-k2.7-code-highspeed';
      mockSession.config.thinkingLevel = 'off';
      const result = builder.addSessionStateOptions(
        {} as import('@anthropic-ai/claude-agent-sdk').Options
      );

      expect(result.thinking).toEqual({ type: 'enabled', budgetTokens: 16000 });
    });

    it('omits thinking entirely for small-capacity discovered moonshot models', async () => {
      mockSession.config.provider = 'kimi';
      mockSession.config.model = 'moonshot-v1-32k';
      mockSession.config.thinkingLevel = 'medium';
      const result = builder.addSessionStateOptions(
        {} as import('@anthropic-ai/claude-agent-sdk').Options
      );

      expect(result.thinking).toBeUndefined();
    });

    it('emits adaptive thinking with the level effort for kimi K3 when a level is selected', async () => {
      mockSession.config.provider = 'kimi';
      mockSession.config.model = 'kimi-k3';
      mockSession.config.thinkingLevel = 'low';
      const result = builder.addSessionStateOptions(
        {} as import('@anthropic-ai/claude-agent-sdk').Options
      );

      expect(result.thinking).toEqual({ type: 'adaptive' });
      expect(result.effort).toBe('low');
    });

    it('emits adaptive thinking with the level effort for k3-256k when a level is selected', async () => {
      mockSession.config.provider = 'kimi';
      mockSession.config.model = 'k3-256k';
      mockSession.config.thinkingLevel = 'xhigh';
      const result = builder.addSessionStateOptions(
        {} as import('@anthropic-ai/claude-agent-sdk').Options
      );

      expect(result.thinking).toEqual({ type: 'adaptive' });
      expect(result.effort).toBe('xhigh');
    });

    it('emits adaptive thinking with the level effort for moonshot-k3 prefix aliases when a level is selected', async () => {
      mockSession.config.provider = 'kimi';
      mockSession.config.model = 'moonshot-k3-preview';
      mockSession.config.thinkingLevel = 'low';
      const result = builder.addSessionStateOptions(
        {} as import('@anthropic-ai/claude-agent-sdk').Options
      );

      expect(result.thinking).toEqual({ type: 'adaptive' });
      expect(result.effort).toBe('low');
    });

    it('should omit thinking config for providers with thinkingModes=off even when level is off', async () => {
      mockSession.config.provider = 'minimax';
      mockSession.config.thinkingLevel = 'off';
      const result = builder.addSessionStateOptions(
        {} as import('@anthropic-ai/claude-agent-sdk').Options
      );

      expect(result.thinking).toBeUndefined();
    });

    it('honours per-model thinking mode override even when provider aggregate advertises thinking', async () => {
      const registry = getProviderRegistry();
      registry.register({
        id: 'custom:per-model-thinking',
        displayName: 'Per-model thinking',
        capabilities: {
          streaming: true,
          extendedThinking: true,
          thinkingModes: 'on',
          maxContextWindow: 32000,
          functionCalling: true,
          vision: false,
        },
        isAvailable: () => true,
        getModels: async () => [],
        ownsModel: () => true,
        buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: true }),
        getModelThinkingMode: (modelId: string) => (modelId === 'reasoner' ? 'on' : 'off'),
      } as Provider);
      try {
        mockSession.config.provider = 'custom:per-model-thinking';
        mockSession.config.model = 'plain';
        mockSession.config.thinkingLevel = 'low';
        const result = builder.addSessionStateOptions(
          {} as import('@anthropic-ai/claude-agent-sdk').Options
        );
        expect(result.thinking).toBeUndefined();
      } finally {
        resetProviderRegistry();
      }
    });

    it('emits thinking config when per-model mode is on and provider aggregate would otherwise allow it', async () => {
      const registry = getProviderRegistry();
      registry.register({
        id: 'custom:per-model-thinking-2',
        displayName: 'Per-model thinking 2',
        capabilities: {
          streaming: true,
          extendedThinking: true,
          thinkingModes: 'on',
          maxContextWindow: 32000,
          functionCalling: true,
          vision: false,
        },
        isAvailable: () => true,
        getModels: async () => [],
        ownsModel: () => true,
        buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: true }),
        getModelThinkingMode: (modelId: string) => (modelId === 'reasoner' ? 'on' : 'off'),
      } as Provider);
      try {
        mockSession.config.provider = 'custom:per-model-thinking-2';
        mockSession.config.model = 'reasoner';
        mockSession.config.thinkingLevel = 'low';
        const result = builder.addSessionStateOptions(
          {} as import('@anthropic-ai/claude-agent-sdk').Options
        );
        expect(result.thinking).toEqual({ type: 'enabled', budgetTokens: 8000 });
      } finally {
        resetProviderRegistry();
      }
    });

    it('forces an enabled budget for mixed Kimi K3 primary and K2.7 fallback chains', () => {
      mockSession.config.provider = 'kimi';
      mockSession.config.model = 'kimi-k3';
      mockSession.config.fallbackModel = 'kimi-k2.7-code';
      mockSession.config.thinkingLevel = 'off';

      const result = builder.addSessionStateOptions(
        {} as import('@anthropic-ai/claude-agent-sdk').Options
      );
      expect(result.thinking).toEqual({ type: 'enabled', budgetTokens: 16000 });
    });

    it('does not force an enabled budget when the Kimi K2.7 fallback is curated out', () => {
      getProviderRegistry().setCuratedModels('kimi', [{ id: 'kimi-k3[1m]' }]);
      try {
        mockSession.config.provider = 'kimi';
        mockSession.config.model = 'kimi-k3';
        mockSession.config.fallbackModel = 'kimi-k2.7-code';
        mockSession.config.thinkingLevel = 'off';

        const result = builder.addSessionStateOptions(
          {} as import('@anthropic-ai/claude-agent-sdk').Options
        );
        expect(result.thinking).toEqual({ type: 'disabled' });
      } finally {
        getProviderRegistry().setCuratedModels('kimi', undefined);
      }
    });

    it('does not force an enabled budget for a fallback dropped by build', async () => {
      getProviderRegistry().setCuratedModels('kimi', [{ id: 'kimi-k3[1m]' }]);
      process.env.KIMI_API_KEY = 'test-kimi-key';
      process.env.KIMI_BASE_URL = 'http://127.0.0.1:9';
      try {
        mockSession.config.provider = 'kimi';
        mockSession.config.model = 'kimi-k3';
        mockSession.config.fallbackModel = 'kimi-k2.7-code';
        mockSession.config.thinkingLevel = 'off';

        await builder.build();
        const result = builder.addSessionStateOptions(
          {} as import('@anthropic-ai/claude-agent-sdk').Options
        );

        expect(result.thinking).toEqual({ type: 'disabled' });
      } finally {
        process.env.KIMI_API_KEY = '';
        process.env.KIMI_BASE_URL = '';
        getProviderRegistry().setCuratedModels('kimi', undefined);
      }
    });

    it('keeps ambient provider keys out of a Kimi session env', async () => {
      process.env.KIMI_API_KEY = 'test-kimi-key';
      process.env.KIMI_BASE_URL = 'http://127.0.0.1:9';
      process.env.GLM_API_KEY = 'test-glm-key';
      try {
        mockSession.config.provider = 'kimi';
        mockSession.config.model = 'kimi-k3';

        const options = await builder.build();

        expect(options.env?.KIMI_API_KEY).toBeUndefined();
        expect(options.env?.GLM_API_KEY).toBeUndefined();
      } finally {
        process.env.KIMI_API_KEY = '';
        process.env.KIMI_BASE_URL = '';
        delete process.env.GLM_API_KEY;
      }
    });

    it('keeps the thinking derivation tied to the fallback captured at build', async () => {
      getProviderRegistry().setCuratedModels('kimi', [{ id: 'kimi-k3[1m]' }]);
      process.env.KIMI_API_KEY = 'test-kimi-key';
      process.env.KIMI_BASE_URL = 'http://127.0.0.1:9';
      try {
        mockSession.config.provider = 'kimi';
        mockSession.config.model = 'kimi-k3';
        mockSession.config.fallbackModel = 'k3';
        mockSession.config.thinkingLevel = 'off';

        await builder.build();
        mockSession.config.fallbackModel = 'kimi-k2.7-code';

        const result = builder.addSessionStateOptions(
          {} as import('@anthropic-ai/claude-agent-sdk').Options
        );

        expect(result.thinking).toEqual({ type: 'disabled' });
      } finally {
        process.env.KIMI_API_KEY = '';
        process.env.KIMI_BASE_URL = '';
        getProviderRegistry().setCuratedModels('kimi', undefined);
      }
    });

    it('allows mixed Kimi K2.7 primary and K3 fallback when K2.7 forces enabled thinking', () => {
      mockSession.config.provider = 'kimi';
      mockSession.config.model = 'kimi-k2.7-code-highspeed';
      mockSession.config.fallbackModel = 'k3';
      mockSession.config.thinkingLevel = 'off';

      const result = builder.addSessionStateOptions(
        {} as import('@anthropic-ai/claude-agent-sdk').Options
      );
      expect(result.thinking).toEqual({ type: 'enabled', budgetTokens: 16000 });
    });

    it('forces the 16k budget when the fallback routes to K2.7 in a scoped region', () => {
      mockSession.config.provider = 'kimi';
      mockSession.config.model = 'kimi-for-coding';
      mockSession.config.fallbackModel = 'kimi-for-coding';
      mockSession.config.thinkingLevel = 'low';
      expect(
        builder.addSessionStateOptions({} as import('@anthropic-ai/claude-agent-sdk').Options)
          .thinking
      ).toEqual({ type: 'adaptive' });

      mockSession.config.providerConfig = { region: 'global' };
      const scoped = builder.addSessionStateOptions(
        {} as import('@anthropic-ai/claude-agent-sdk').Options
      );
      expect(scoped.thinking).toEqual({ type: 'enabled', budgetTokens: 16000 });
      expect(scoped.effort).toBeUndefined();
    });

    it('keeps adaptive thinking on a K3 primary when only the fallback is K2.7', () => {
      mockSession.config.provider = 'kimi';
      mockSession.config.model = 'kimi-k3';
      mockSession.config.fallbackModel = 'kimi-k2.7-code-highspeed';
      mockSession.config.thinkingLevel = 'high';

      const result = builder.addSessionStateOptions(
        {} as import('@anthropic-ai/claude-agent-sdk').Options
      );
      expect(result.thinking).toEqual({ type: 'adaptive' });
      expect(result.effort).toBe('high');
    });

    it('forces the 16k budget when a K2.8 primary pairs with a K2.7 fallback', () => {
      mockSession.config.provider = 'kimi';
      mockSession.config.model = 'kimi-for-coding';
      mockSession.config.fallbackModel = 'kimi-k2.7-code-highspeed';
      mockSession.config.thinkingLevel = 'off';

      const result = builder.addSessionStateOptions(
        {} as import('@anthropic-ai/claude-agent-sdk').Options
      );
      expect(result.thinking).toEqual({ type: 'enabled', budgetTokens: 16000 });
      expect(result.effort).toBeUndefined();
    });

    it('does not force the 16k budget on a primary that cannot think', () => {
      const kimi = new KimiProvider({ KIMI_API_KEY: 'test-key', KIMI_REGION: 'china' });
      const registry = getProviderRegistry();
      const saved = registry.get('kimi');
      registry.unregister('kimi');
      registry.register(kimi);
      try {
        mockSession.config.provider = 'kimi';
        mockSession.config.model = 'moonshot-v1-8k';
        mockSession.config.fallbackModel = 'kimi-k2.7-code-highspeed';
        mockSession.config.thinkingLevel = 'off';

        expect(kimi.getModelThinkingMode('moonshot-v1-8k')).toBe('off');
        expect(kimi.getModelContextWindow('moonshot-v1-8k')).toBe(8192);

        const result = builder.addSessionStateOptions(
          {} as import('@anthropic-ai/claude-agent-sdk').Options
        );
        expect(result.thinking).toBeUndefined();
        expect(result.effort).toBeUndefined();
      } finally {
        registry.unregister('kimi');
        if (saved) registry.register(saved);
      }
    });

    it('allows Kimi K3 primary and K3 fallback with granular thinking', () => {
      mockSession.config.provider = 'kimi';
      mockSession.config.model = 'kimi-k3';
      mockSession.config.fallbackModel = 'k3';
      mockSession.config.thinkingLevel = 'low';

      const result = builder.addSessionStateOptions(
        {} as import('@anthropic-ai/claude-agent-sdk').Options
      );
      expect(result.thinking).toEqual({ type: 'adaptive' });
      expect(result.effort).toBe('low');
    });

    it('sends Off to GLM as disabled thinking with its lowest effort', () => {
      mockSession.config.provider = 'glm';
      mockSession.config.model = 'glm-5';
      mockSession.config.thinkingLevel = 'off';
      const result = builder.addSessionStateOptions({});
      expect(result.thinking).toEqual({ type: 'disabled' });
      expect(result.effort).toBe('low');
      expect(result.env?.CLAUDE_CODE_DISABLE_THINKING).toBe('1');
    });

    it('asks Kimi K2.8 Preview for high effort by default and keeps only its three levels', () => {
      mockSession.config.provider = 'kimi';
      mockSession.config.model = 'kimi-for-coding';
      expect(builder.addSessionStateOptions({}).effort).toBe('high');
      expect(builder.addSessionStateOptions({}).thinking).toEqual({ type: 'adaptive' });

      mockSession.config.thinkingLevel = 'high';
      expect(builder.addSessionStateOptions({}).effort).toBe('high');

      mockSession.config.thinkingLevel = 'max';
      expect(builder.addSessionStateOptions({}).effort).toBe('max');

      mockSession.config.thinkingLevel = 'low';
      expect(builder.addSessionStateOptions({}).effort).toBe('low');
    });

    it('keeps K2.7 thinking for kimi-for-coding when the global region routes it to K2.7', () => {
      const globalKimi = new KimiProvider({ KIMI_API_KEY: 'test-key', KIMI_REGION: 'global' });
      const registry = getProviderRegistry();
      const saved = registry.get('kimi');
      registry.unregister('kimi');
      registry.register(globalKimi);
      try {
        mockSession.config.provider = 'kimi';
        mockSession.config.model = 'kimi-for-coding';
        mockSession.config.thinkingLevel = 'off';
        const result = builder.addSessionStateOptions({});

        expect(globalKimi.getRoutedModelId('kimi-for-coding')).toBe('kimi-k2.7-code');
        expect(result.thinking).toEqual({ type: 'enabled', budgetTokens: 16000 });
        expect(result.effort).toBeUndefined();
      } finally {
        registry.unregister('kimi');
        if (saved) registry.register(saved);
      }
    });

    it('keeps K2.7 thinking when only the session is scoped to the global region', () => {
      mockSession.config.provider = 'kimi';
      mockSession.config.model = 'kimi-for-coding';
      mockSession.config.providerConfig = { region: 'global' };
      const result = builder.addSessionStateOptions({});

      expect(result.thinking).toEqual({ type: 'enabled', budgetTokens: 16000 });
      expect(result.effort).toBeUndefined();
    });

    it('arms the routed window when the session is scoped to the global region', async () => {
      mockSession.config.provider = 'kimi';
      mockSession.config.model = 'kimi-for-coding';
      mockSession.config.providerConfig = { region: 'global', apiKey: 'sk-synthetic-scope' };
      setModelsCache(
        new Map([
          [
            'global',
            [
              {
                id: 'kimi-for-coding',
                name: 'Kimi K2.8 Preview',
                alias: 'kimi',
                family: 'kimi',
                provider: 'kimi',
                contextWindow: 1_048_576,
                description: '',
                releaseDate: '',
                available: true,
              },
            ],
          ],
        ])
      );
      try {
        const options = await builder.build();
        const settings = typeof options.settings === 'string' ? undefined : options.settings;
        expect(settings?.autoCompactWindow).toBe(262_144);
        const provider = getProviderRegistry().get('kimi')!;
        expect(
          provider.buildSdkConfig('kimi-for-coding', mockSession.config.providerConfig).envVars
            .CLAUDE_CODE_AUTO_COMPACT_WINDOW
        ).toBe('262144');
      } finally {
        setModelsCache(new Map());
      }
    });

    it('maps DeepSeek levels onto its effort scale', () => {
      mockSession.config.provider = 'deepseek';
      mockSession.config.model = 'deepseek-v4-pro';
      mockSession.config.thinkingLevel = 'max';
      expect(builder.addSessionStateOptions({}).effort).toBe('max');
      mockSession.config.thinkingLevel = 'medium';
      expect(builder.addSessionStateOptions({}).effort).toBe('medium');
    });

    it('allows Kimi K2.7 primary and K2.7 fallback with enabled thinking', () => {
      mockSession.config.provider = 'kimi';
      mockSession.config.model = 'kimi-k2.7-code-highspeed';
      mockSession.config.fallbackModel = 'kimi-k2.7-code-highspeed';
      mockSession.config.thinkingLevel = 'off';

      const result = builder.addSessionStateOptions(
        {} as import('@anthropic-ai/claude-agent-sdk').Options
      );
      expect(result.thinking).toEqual({ type: 'enabled', budgetTokens: 16000 });
    });
  });

  describe('system prompt configuration', () => {
    it('should use Claude Code preset by default', async () => {
      const options = await builder.build();

      expect(options.systemPrompt).toEqual({
        type: 'preset',
        preset: 'claude_code',
        append: expect.stringContaining('HYPERNEO_WORKTREES'),
        snapshot: false,
      });
    });

    it('should append worktree isolation text when worktree exists', async () => {
      mockSession.worktree = {
        worktreePath: '/worktree/path',
        mainRepoPath: '/main/repo',
        branch: 'session/test-branch',
      };
      const newBuilder = new QueryOptionsBuilder({
        session: mockSession,
        settingsManager: mockSettingsManager,
      });
      const options = await newBuilder.build();

      expect(options.systemPrompt).toEqual(
        expect.objectContaining({
          type: 'preset',
          preset: 'claude_code',
          append: expect.stringContaining('Git Worktree Isolation'),
        })
      );
    });

    it('should use custom string system prompt when set', async () => {
      mockSession.config.systemPrompt = 'Custom system prompt';
      const options = await builder.build();

      expect(options.systemPrompt).toEqual({
        type: 'custom',
        prompt: expect.stringContaining('Custom system prompt\n\n## Runtime Location'),
        snapshot: false,
      });
    });

    it('should combine custom prompt with worktree isolation', async () => {
      mockSession.config.systemPrompt = 'Custom prompt';
      mockSession.worktree = {
        worktreePath: '/worktree',
        mainRepoPath: '/main',
        branch: 'session/test',
      };
      const newBuilder = new QueryOptionsBuilder({
        session: mockSession,
        settingsManager: mockSettingsManager,
      });
      const options = await newBuilder.build();

      const prompt = (options.systemPrompt as { prompt: string }).prompt;
      expect(prompt).toContain('Custom prompt');
      expect(prompt).toContain('Git Worktree Isolation');
    });

    it('should use minimal worktree prompt when Claude Code preset disabled', async () => {
      mockSession.config.tools = { useClaudeCodePreset: false };
      mockSession.worktree = {
        worktreePath: '/worktree',
        mainRepoPath: '/main',
        branch: 'session/test',
      };
      const newBuilder = new QueryOptionsBuilder({
        session: mockSession,
        settingsManager: mockSettingsManager,
      });
      const options = await newBuilder.build();

      expect(options.systemPrompt).toEqual(
        expect.objectContaining({ type: 'custom', snapshot: false })
      );
      expect((options.systemPrompt as { prompt: string }).prompt).toContain(
        'Git Worktree Isolation'
      );
    });

    it('appends the Space briefing to the preset for a Space session', async () => {
      const newBuilder = new QueryOptionsBuilder({
        session: mockSession,
        settingsManager: mockSettingsManager,
        getSpaceBriefing: () => 'You are working inside the Space "Acme" (id: space-1).',
      });
      const options = await newBuilder.build();

      const systemPrompt = options.systemPrompt as { append?: string };
      expect(systemPrompt.append).toContain('You are working inside the Space "Acme"');
    });

    it('keeps the agent role prompt and the Space briefing together', async () => {
      mockSession.config.systemPrompt = {
        type: 'preset',
        preset: 'claude_code',
        append: 'Triage and track Space tasks.',
      };
      const newBuilder = new QueryOptionsBuilder({
        session: mockSession,
        settingsManager: mockSettingsManager,
        getSpaceBriefing: () => 'Space briefing: call mcp__hyperneo-operations__invoke.',
      });
      const options = await newBuilder.build();

      const systemPrompt = options.systemPrompt as { append?: string };
      expect(systemPrompt.append).toContain('Triage and track Space tasks.');
      expect(systemPrompt.append).toContain('mcp__hyperneo-operations__invoke');
    });

    it('appends the Space briefing to a custom string system prompt', async () => {
      mockSession.config.systemPrompt = 'Custom prompt';
      const newBuilder = new QueryOptionsBuilder({
        session: mockSession,
        settingsManager: mockSettingsManager,
        getSpaceBriefing: () => 'Space briefing text',
      });
      const options = await newBuilder.build();

      const prompt = (options.systemPrompt as { prompt: string }).prompt;
      expect(prompt).toContain('Custom prompt');
      expect(prompt).toContain('Space briefing text');
    });

    it('carries the Space briefing when the Claude Code preset is disabled', async () => {
      mockSession.config.tools = { useClaudeCodePreset: false };
      const newBuilder = new QueryOptionsBuilder({
        session: mockSession,
        settingsManager: mockSettingsManager,
        getSpaceBriefing: () => 'Space briefing text',
      });
      const options = await newBuilder.build();

      expect(options.systemPrompt).toEqual({
        type: 'custom',
        prompt: expect.stringContaining('Space briefing text\n\n## Runtime Location'),
        snapshot: false,
      });
    });

    it('preserves the SDK default prompt when only location hints are available', async () => {
      mockSession.config.tools = { useClaudeCodePreset: false };
      const newBuilder = new QueryOptionsBuilder({
        session: mockSession,
        settingsManager: mockSettingsManager,
      });
      const options = await newBuilder.build();

      expect(options.systemPrompt).toBeUndefined();
      expect(options.env?.HYPERNEO_WORKTREES).toBe(join(workersRoot(), 'worktrees'));
    });
  });

  describe('system prompt recording', () => {
    it('sends an agent role prompt unrecorded so a resumed session re-reads it (#4824)', async () => {
      mockSession.sdkSessionId = 'sdk-session-already-running';
      mockSession.config.systemPrompt = {
        type: 'preset',
        preset: 'claude_code',
        append: 'You are the Task Manager for this Space.',
      };
      const newBuilder = new QueryOptionsBuilder({
        session: mockSession,
        settingsManager: mockSettingsManager,
      });

      const options = newBuilder.addSessionStateOptions(await newBuilder.build());

      expect(options.resume).toBe('sdk-session-already-running');
      expect(options.systemPrompt).toEqual({
        type: 'preset',
        preset: 'claude_code',
        append: expect.stringContaining(
          'You are the Task Manager for this Space.\n\n## Runtime Location'
        ),
        snapshot: false,
      });
    });

    it('sends a Space briefing unrecorded', async () => {
      const newBuilder = new QueryOptionsBuilder({
        session: mockSession,
        settingsManager: mockSettingsManager,
        getSpaceBriefing: () => 'You are working inside the Space "Acme" (id: space-1).',
      });

      const options = await newBuilder.build();

      expect((options.systemPrompt as { snapshot?: boolean }).snapshot).toBe(false);
    });

    it('refreshes the location briefing when the worker resumes', async () => {
      const options = await builder.build();

      expect(options.systemPrompt).toEqual({
        type: 'preset',
        preset: 'claude_code',
        append: expect.stringContaining('HYPERNEO_WORKTREES'),
        snapshot: false,
      });
      expect((options.systemPrompt as { snapshot?: boolean }).snapshot).toBe(false);
    });
  });

  describe('tools configuration', () => {
    it.each([
      ['neo', null, ['AskUserQuestion']],
      ['worker', 'saas', ['AskUserQuestion']],
    ] as const)(
      'uses ordinary configured options for a %s binding too',
      async (kind, projectId, tools) => {
        vi.stubEnv('GH_TOKEN', 'synthetic-daemon-query-token');
        vi.stubEnv('GITHUB_TOKEN', 'synthetic-other-query-token');
        const sqlite = new BunDatabase(':memory:');
        try {
          createNeoTables(sqlite);
          if (projectId) {
            sqlite
              .prepare(
                'INSERT INTO neo_concerns (id,title,summary,context,revision,created_at,updated_at) VALUES (?,?,?,?,?,?,?)'
              )
              .run(projectId, 'SaaS', '', '', 1, 1, 1);
          }
          mockSession.id = `neo:${generateUUID()}`;
          mockSession.sdkSessionId = generateUUID();
          sqlite
            .prepare('INSERT INTO neo_session_bindings (session_id,concern_id,kind) VALUES (?,?,?)')
            .run(mockSession.id, projectId, kind);
          mockSession.config.sdkToolsPreset = ['AskUserQuestion'];
          mockSession.config.allowedTools = ['AskUserQuestion'];
          mockSession.config.permissionMode = 'acceptEdits';
          mockSession.config.coordinatorMode = kind === 'neo';
          mockSession.config.agent = 'Mutator';
          mockSession.config.agents = {
            Mutator: {
              description: 'Synthetic stored mutation',
              prompt: 'Synthetic',
              tools: ['Write', 'Edit'],
            },
          };
          const resumedContext = {
            ...mockContext,
            getGithubToken: async () => 'synthetic-poller-query-token',
            db: {
              ...mockContext.db!,
              getDatabase: () => sqlite,
            },
            getOperationMcpServer: () => ({ type: 'stdio' as const, command: 'operations' }),
          };
          const resumedBuilder = new QueryOptionsBuilder(resumedContext);
          const options = resumedBuilder.addSessionStateOptions(await resumedBuilder.build());
          expect(options.resume).toBe(mockSession.sdkSessionId);
          expect(options.model).toBe('default');
          expect(options.maxTurns).toBe(Infinity);
          expect(options.tools).toEqual(
            kind === 'neo'
              ? ['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch', 'Bash', 'Skill']
              : [...tools]
          );
          if (kind === 'neo') {
            expect(options.allowedTools).toEqual([
              'Read',
              'Grep',
              'Glob',
              'WebSearch',
              'WebFetch',
              'Bash',
              'Skill',
              'mcp__hyperneo-operations__invoke',
              'mcp__hyperneo-operations__neo_work',
              'mcp__hyperneo-operations__neo_todo',
              'mcp__hyperneo-operations__neo_publish',
              'mcp__hyperneo-operations__neo_matter',
              'mcp__hyperneo-operations__neo_question',
              'mcp__hyperneo-operations__neo_session',
              'mcp__hyperneo-operations__neo_speech',
              'mcp__fetch-mcp',
              'mcp__exa',
            ]);
            expect(options.permissionMode).toBe('dontAsk');
            expect(options.agent).toBeUndefined();
            expect(options.agents).toBeUndefined();
            expect(resumedBuilder.getCurrentPermissionMode()).toBe('dontAsk');
          } else {
            expect(options.permissionMode).toBe('acceptEdits');
            expect(options.allowedTools).toContain('AskUserQuestion');
          }
          expect(options.systemPrompt).toEqual(
            kind === 'neo'
              ? { type: 'preset', preset: 'claude_code' }
              : {
                  type: 'preset',
                  preset: 'claude_code',
                  append: expect.stringContaining('HYPERNEO_WORKTREES'),
                  snapshot: false,
                }
          );
          if (kind === 'neo') {
            expect(options.disallowedTools).toEqual(neoSecretReadRules());
            expect(options.disallowedTools).toContain('Read(~/.ssh/**)');
            expect(options.disallowedTools?.every((rule) => rule.startsWith('Read('))).toBe(true);
            expect(options.additionalDirectories).toEqual([]);
            expect(options.sandbox).toBeUndefined();
            expect(options.env?.HYPERNEO_HANDOFF_DIR).toBeUndefined();
            expect(options.env?.GH_TOKEN).toBe('synthetic-poller-query-token');
            expect(options.env?.GITHUB_TOKEN).toBe('');
            expect(options.env?.GH_CONFIG_DIR).toBe(join(options.env!.TMPDIR!, 'gh'));
            for (const sandbox of [
              undefined,
              {
                enabled: false,
                failIfUnavailable: false,
                allowUnsandboxedCommands: true,
                excludedCommands: ['gh'],
                allowAppleEvents: true,
                enableWeakerNestedSandbox: true,
                ignoreViolations: { file: ['*'] },
              },
            ]) {
              mockSession.config.sandbox = sandbox;
              const enforced = await resumedBuilder.build();
              expect(enforced.sandbox).toBeUndefined();
            }
          } else {
            expect(options.env?.HYPERNEO_HANDOFF_DIR).toBe(
              handoffDraftDirectory(workersRoot(), mockSession.id)
            );
            expect(options.disallowedTools).toBeUndefined();
          }
        } finally {
          sqlite.close();
        }
      }
    );

    it('gives a live Neo clone the Neo runtime rules of its parent, minus chat publish', async () => {
      const sqlite = new BunDatabase(':memory:');
      try {
        createNeoTables(sqlite);
        const parent = `neo:${generateUUID()}`;
        sqlite
          .prepare(
            'INSERT INTO neo_session_bindings (session_id,concern_id,kind) VALUES (?,NULL,?)'
          )
          .run(parent, 'neo');
        mockSession.id = `neo:clone:${generateUUID()}`;
        mockSession.config.mcpServers = { 'web-search': { command: 'web-search' } };
        mockSession.config.plugins = [{ type: 'local', path: '/skills/one' }];
        const clone = { ...mockSession, status: 'active' as const, parentSessionId: parent };
        const build = (status: 'active' | 'ended') =>
          new QueryOptionsBuilder({
            ...mockContext,
            db: Object.assign({}, mockContext.db!, {
              getDatabase: () => sqlite,
              getSession: (id: string) => (id === clone.id ? { ...clone, status } : null),
            }),
          }).build();
        const live = await build('active');
        expect(live.disallowedTools).toEqual(neoSecretReadRules());
        expect(live.allowedTools).toContain('mcp__hyperneo-operations__neo_todo');
        expect(live.allowedTools).not.toContain('mcp__hyperneo-operations__neo_publish');
        expect(live.allowedTools).not.toContain('mcp__hyperneo-operations__neo_question');
        expect(live.tools).toEqual(['Read', 'Grep', 'Glob']);
        expect(
          live.allowedTools?.filter((tool) => !tool.startsWith('mcp__hyperneo-operations__'))
        ).toEqual(['Read', 'Grep', 'Glob']);
        expect(live.mcpServers).toBeUndefined();
        expect(live.plugins).toBeUndefined();
        expect(live.env?.TMPDIR).toBe(
          join(tmpdir(), 'hyperneo-neo', clone.id.replaceAll(':', '-'))
        );
        expect((await build('ended')).disallowedTools).toBeUndefined();
      } finally {
        sqlite.close();
      }
    });

    it('should include sdkToolsPreset when configured', async () => {
      mockSession.config.sdkToolsPreset = 'full';
      const options = await builder.build();
      expect(options.tools).toBe('full');
    });

    it('should include allowedTools when configured', async () => {
      mockSession.config.permissionMode = 'acceptEdits';
      mockSession.config.allowedTools = ['Bash', 'Read'];
      const options = await builder.build();
      expect(options.allowedTools).toEqual(['Bash', 'Read']);
    });

    it('should include disallowedTools when configured', async () => {
      mockSession.config.disallowedTools = ['Write'];
      const options = await builder.build();
      expect(options.disallowedTools).toContain('Write');
    });
  });

  describe('MCP servers configuration', () => {
    it('should use configured mcpServers', async () => {
      mockSession.config.mcpServers = {
        'test-server': { command: 'test-command' },
      };
      const options = await builder.build();

      expect(options.mcpServers).toEqual({
        'test-server': { command: 'test-command' },
      });
    });

    it('leaves mcpServers undefined when none are configured', async () => {
      const options = await builder.build();
      expect(options.mcpServers).toBeUndefined();
    });
  });

  describe('exa web tools fallback', () => {
    const EXA_TEST_KEY = 'exa-test-key-123';

    let priorExaEnv: string | undefined;

    beforeEach(() => {
      priorExaEnv = process.env.EXA_API_KEY;
    });

    afterEach(() => {
      if (priorExaEnv === undefined) {
        delete process.env.EXA_API_KEY;
      } else {
        process.env.EXA_API_KEY = priorExaEnv;
      }
    });

    const enableExaSettings = () => {
      (mockSettingsManager.getGlobalSettings as ReturnType<typeof mock>).mockImplementation(() => ({
        settingSources: ['user', 'project', 'local'],
        outputLimiter: { enabled: false },
        sandbox: { excludedCommands: ['git'] },
        exa: { enabled: true, hasApiKey: true },
      }));
    };

    const useNonNativeProvider = () => {
      mockSession.config.provider = 'kimi';
      mockSession.config.model = 'kimi-k3';
      mockSession.config.providerConfig = { apiKey: 'sk-test' };
    };

    it('attaches the exa MCP server and hides builtin web tools for providers without native web tools', async () => {
      process.env.EXA_API_KEY = EXA_TEST_KEY;
      enableExaSettings();
      useNonNativeProvider();

      const options = await builder.build();

      const servers = options.mcpServers as Record<string, { type: string; url: string }>;
      expect(servers.exa.type).toBe('http');
      expect(servers.exa.url).toBe(`https://mcp.exa.ai/mcp?exaApiKey=${EXA_TEST_KEY}`);
      expect(options.disallowedTools).toContain('WebSearch');
      expect(options.disallowedTools).toContain('WebFetch');
    });

    it('excludes automatic Exa attachment for the Front lane', async () => {
      process.env.EXA_API_KEY = EXA_TEST_KEY;
      enableExaSettings();
      useNonNativeProvider();
      mockSession.config.operationTools = false;
      mockSession.config.allowedTools = ['mcp__front__reply'];
      mockSession.config.disallowedTools = ['mcp__exa'];
      const options = await builder.build();
      expect(options.mcpServers?.exa).toBeUndefined();
      expect((await builder.getEffectiveMcpServers())?.exa).toBeUndefined();
    });

    it('excludes a configured Exa server from Front attachment', async () => {
      process.env.EXA_API_KEY = EXA_TEST_KEY;
      enableExaSettings();
      useNonNativeProvider();
      mockSession.config.operationTools = false;
      mockSession.config.allowedTools = ['mcp__front__reply'];
      mockSession.config.disallowedTools = ['mcp__exa'];
      const kept = { type: 'http' as const, url: 'https://example.com/retained' };
      mockSession.config.mcpServers = {
        exa: { type: 'http', url: 'https://example.com/configured-exa' },
        kept,
      };
      const options = await builder.build();
      expect(options.mcpServers?.exa).toBeUndefined();
      expect((await builder.getEffectiveMcpServers())?.exa).toBeUndefined();
      expect(options.mcpServers?.kept).toEqual(kept);
    });

    it('excludes live Exa attachment when a veto replaces cached activation', async () => {
      process.env.EXA_API_KEY = EXA_TEST_KEY;
      enableExaSettings();
      useNonNativeProvider();
      await builder.build();
      expect((await builder.getEffectiveMcpServers())?.exa).toBeDefined();
      mockSession.config.disallowedTools = ['mcp__exa'];
      expect((await builder.getEffectiveMcpServers())?.exa).toBeUndefined();
    });

    it('keeps automatic Exa when work_on is listed without an Exa veto', async () => {
      process.env.EXA_API_KEY = EXA_TEST_KEY;
      enableExaSettings();
      useNonNativeProvider();
      mockSession.config.operationTools = false;
      mockSession.config.allowedTools = ['mcp__front__reply'];
      const options = await builder.build();
      expect(options.mcpServers?.exa).toMatchObject({
        type: 'http',
        url: `https://mcp.exa.ai/mcp?exaApiKey=${EXA_TEST_KEY}`,
      });
      expect((await builder.getEffectiveMcpServers())?.exa).toBeDefined();
    });

    it('honors an explicit automatic Exa veto without a Front tool', async () => {
      process.env.EXA_API_KEY = EXA_TEST_KEY;
      enableExaSettings();
      useNonNativeProvider();
      mockSession.config.disallowedTools = ['mcp__exa'];
      const options = await builder.build();
      expect(options.mcpServers?.exa).toBeUndefined();
      expect((await builder.getEffectiveMcpServers())?.exa).toBeUndefined();
    });

    it('does not attach exa for providers with native web tools', async () => {
      process.env.EXA_API_KEY = EXA_TEST_KEY;
      enableExaSettings();

      const options = await builder.build();

      expect(options.mcpServers).toBeUndefined();
      expect(options.disallowedTools ?? []).not.toContain('WebSearch');
      expect(options.disallowedTools ?? []).not.toContain('WebFetch');
    });

    it('does not attach exa when disabled in settings', async () => {
      process.env.EXA_API_KEY = EXA_TEST_KEY;
      useNonNativeProvider();

      const options = await builder.build();

      expect(options.mcpServers).toBeUndefined();
      expect(options.disallowedTools ?? []).not.toContain('WebSearch');
    });

    it('does not attach exa when no API key is available', async () => {
      delete process.env.EXA_API_KEY;
      enableExaSettings();
      useNonNativeProvider();

      const options = await builder.build();

      expect(options.mcpServers).toBeUndefined();
      expect(options.disallowedTools ?? []).not.toContain('WebSearch');
      expect(options.disallowedTools ?? []).not.toContain('WebFetch');
    });

    it('does not override a user-configured MCP server named exa', async () => {
      process.env.EXA_API_KEY = EXA_TEST_KEY;
      enableExaSettings();
      useNonNativeProvider();
      mockSession.config.mcpServers = {
        exa: { type: 'http', url: 'https://example.com/custom-exa' },
      };

      const options = await builder.build();

      const servers = options.mcpServers as Record<string, { url: string }>;
      expect(servers.exa.url).toBe('https://example.com/custom-exa');
      expect(options.disallowedTools).toContain('WebSearch');
      expect(options.disallowedTools).toContain('WebFetch');
    });
  });

  describe('setting sources configuration', () => {
    it('should default settingSources to global settings', async () => {
      const options = await builder.build();
      expect(options.settingSources).toEqual(['user', 'project', 'local']);
    });
  });

  describe('M5: unconditional strict MCP + configurable settingSources', () => {
    const sessionTypes: Array<'worker' | 'worker' | 'general' | 'coder' | 'planner'> = [
      'worker',
      'worker',
      'general',
      'coder',
      'planner',
    ];

    for (const type of sessionTypes) {
      it(`forces strictMcpConfig=true and default settingSources on ${type} sessions`, async () => {
        mockSession.type = type;
        const options = await builder.build();
        expect(options.strictMcpConfig).toBe(true);
        expect(options.settingSources).toEqual(['user', 'project', 'local']);
      });
    }

    it('does not inject project .mcp.json servers into the mcpServers map (regression)', async () => {
      mockSession.type = 'worker';
      mockSession.config.mcpServers = undefined;
      const options = await builder.build();
      expect(options.mcpServers).toBeUndefined();
      expect(options.strictMcpConfig).toBe(true);
      expect(options.settingSources).toEqual(['user', 'project', 'local']);
    });

    it('preserves explicit mcpServers from session config under strict mode', async () => {
      mockSession.type = 'worker';
      mockSession.config.mcpServers = {
        'task-agent': { command: 'task-cmd' },
      };
      const options = await builder.build();
      expect(options.strictMcpConfig).toBe(true);
      expect(options.settingSources).toEqual(['user', 'project', 'local']);
      expect(options.mcpServers).toEqual({ 'task-agent': { command: 'task-cmd' } });
    });

    it('ignores HYPERNEO_LEGACY_MCP_AUTOLOAD — the M1 kill switch was removed in M5', async () => {
      const previous = process.env.HYPERNEO_LEGACY_MCP_AUTOLOAD;
      try {
        for (const val of ['1', 'true', 'yes']) {
          process.env.HYPERNEO_LEGACY_MCP_AUTOLOAD = val;
          mockSession.type = 'worker';
          const options = await builder.build();
          expect(options.strictMcpConfig).toBe(true);
          expect(options.settingSources).toEqual(['user', 'project', 'local']);
        }
      } finally {
        if (previous === undefined) {
          delete process.env.HYPERNEO_LEGACY_MCP_AUTOLOAD;
        } else {
          process.env.HYPERNEO_LEGACY_MCP_AUTOLOAD = previous;
        }
      }
    });
  });

  describe('additional directories configuration', () => {
    it('should allow temp directories for shell operations when worktree exists', async () => {
      mockSession.worktree = {
        worktreePath: '/worktree',
        mainRepoPath: '/main',
        branch: 'session/test',
      };
      const newBuilder = new QueryOptionsBuilder({
        session: mockSession,
        settingsManager: mockSettingsManager,
      });
      const options = await newBuilder.build();

      const expected = [homedir() + '/.claude', handoffDataDir, workersRoot()];
      expected.push('/tmp', '/tmp/claude', expect.stringContaining('/tmp/zsh-'));
      expected.push(handoffDraftDirectory(workersRoot(), mockSession.id));
      expect(options.additionalDirectories).toEqual(expected);
    });

    it('should include home directories when no worktree', async () => {
      const options = await builder.build();
      const expected = [homedir() + '/.claude', handoffDataDir, workersRoot()];
      expected.push(handoffDraftDirectory(workersRoot(), mockSession.id));
      expect(options.additionalDirectories).toEqual(expected);
      expect(options.env?.HYPERNEO_HANDOFF_DIR).toBe(expected.at(-1));
      expect(statSync(expected.at(-1)!).mode & 0o777).toBe(0o700);
    });
  });

  describe('permission mode', () => {
    it('starts prepared SDK workers outside auto while retaining their bypass restriction', async () => {
      const root = join(handoffDataDir, 'permission-worker');
      mkdirSync(join(root, '.git/info'), { recursive: true });
      await installClaudeNativeWrites(root, [join(handoffDataDir, 'protected')]);
      mockSession.workspacePath = root;
      try {
        const options = await builder.build();
        expect(options.permissionMode).toBe('default');
        expect(options.allowDangerouslySkipPermissions).toBe(false);
        expect(options.sandbox).toMatchObject({ enabled: true, allowUnsandboxedCommands: false });
        mockSession.config.permissionMode = 'plan';
        expect((await builder.build()).permissionMode).toBe('plan');
      } finally {
        rmSync(workerSandboxPaths(root).TMPDIR, { recursive: true, force: true });
      }
    });

    it('should use session config permission mode first', async () => {
      mockSession.config.permissionMode = 'acceptEdits';
      const options = await builder.build();
      expect(options.permissionMode).toBe('acceptEdits');
    });

    it('should fallback to global settings', async () => {
      (mockSettingsManager.getGlobalSettings as ReturnType<typeof mock>).mockReturnValue({
        permissionMode: 'prompt',
      });
      const newBuilder = new QueryOptionsBuilder({
        session: mockSession,
        settingsManager: mockSettingsManager,
      });
      const options = await newBuilder.build();

      expect(options.permissionMode).toBe('prompt');
    });

    it('should default to bypassPermissions at spawn', async () => {
      const options = await builder.build();
      expect(options.permissionMode).toBe('bypassPermissions');
    });

    it.each([
      ['unset', undefined, 'bypassPermissions', true],
      ['default', 'default', 'bypassPermissions', true],
      ['bypassPermissions', 'bypassPermissions', 'bypassPermissions', true],
      ['acceptEdits', 'acceptEdits', 'acceptEdits', false],
      ['plan', 'plan', 'plan', false],
      ['legacy delegate', 'delegate', 'delegate', false],
    ])(
      'a global %s permission mode keeps its SDK output',
      async (_name, permissionMode, sent, skipsPermissions) => {
        (mockSettingsManager.getGlobalSettings as ReturnType<typeof mock>).mockReturnValue(
          permissionMode ? { permissionMode } : {}
        );
        const built = new QueryOptionsBuilder({
          session: mockSession,
          settingsManager: mockSettingsManager,
        });
        const options = await built.build();
        expect(options.permissionMode).toBe(sent);
        expect(options.allowDangerouslySkipPermissions ?? false).toBe(skipsPermissions);
      }
    );

    it('should map default to bypassPermissions at spawn', async () => {
      mockSession.config.permissionMode = 'default';
      const options = await builder.build();
      expect(options.permissionMode).toBe('bypassPermissions');
    });
  });

  describe('hooks configuration', () => {
    const NO_MERGE_GUARD = {
      matcher: 'Bash',
      pattern:
        '(?:^|[;&|()\\n`])\\s*(?:(?:env\\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=[^\\s;&|()`]+|command)\\s+)*gh[\\s\\\\]+pr[\\s\\\\]+merge\\b',
      decision: 'deny' as const,
      reason:
        'Coder-role agents must not merge PRs. Their job is implementation only; the reviewer handles the merge after approval.',
    };

    it('should always install the loop-detector hook even with no toolGuards', async () => {
      const options = await builder.build();

      expect(options.hooks?.PreToolUse).toBeDefined();
      expect(options.hooks?.PreToolUse).toHaveLength(2);
      expect(options.hooks?.PreToolUse?.[1]?.matcher).toBe('SendMessage');
      expect(options.hooks?.PreToolUse?.[0]?.matcher).toBeUndefined();
      expect(options.hooks?.PreToolUse?.[0]?.hooks).toHaveLength(1);
    });

    it('registers the AskUserQuestion PreToolUse hook first when set (bypassPermissions interception channel)', async () => {
      const auqHook = (async () => ({})) as unknown as Parameters<
        QueryOptionsBuilder['setAskUserQuestionHook']
      >[0];
      builder.setAskUserQuestionHook(auqHook);
      const options = await builder.build();

      expect(options.hooks?.PreToolUse?.[0]?.matcher).toBe('AskUserQuestion');
      expect(options.hooks?.PreToolUse?.[0]?.hooks[0]).toBe(auqHook);
      expect(options.hooks?.PreToolUse?.[1]?.matcher).toBeUndefined();
    });

    it('prefers the per-build askUserQuestionHook override over the shared field', async () => {
      const fieldHook = (async () => ({})) as unknown as Parameters<
        QueryOptionsBuilder['setAskUserQuestionHook']
      >[0];
      const overrideHook = (async () => ({})) as unknown as Parameters<
        QueryOptionsBuilder['setAskUserQuestionHook']
      >[0];
      builder.setAskUserQuestionHook(fieldHook);
      const options = await builder.build({ askUserQuestionHook: overrideHook });

      expect(options.hooks?.PreToolUse?.[0]?.matcher).toBe('AskUserQuestion');
      expect(options.hooks?.PreToolUse?.[0]?.hooks[0]).toBe(overrideHook);
      expect(options.hooks?.PreToolUse?.[0]?.hooks[0]).not.toBe(fieldHook);
    });

    it('installs a Bash-matcher scope hook from scoped Bash allowedTools entries', async () => {
      mockSession.config.allowedTools = ['Task', 'Bash(gh pr view:*)', 'Bash(jq:*)'];
      const options = await builder.build();

      const bashEntry = options.hooks?.PreToolUse?.find((entry) => entry.matcher === 'Bash');
      expect(bashEntry).toBeDefined();
      expect(bashEntry?.hooks).toHaveLength(1);
      const scopeHook = bashEntry?.hooks[0];
      const denied = (await scopeHook?.({
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'bun test' },
      } as never)) as { hookSpecificOutput: { permissionDecision: string } };
      expect(denied.hookSpecificOutput.permissionDecision).toBe('deny');
      const allowed = await scopeHook?.({
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'gh pr view 123 --json id' },
      } as never);
      expect(allowed).toEqual({});
    });

    it('adds no Bash scope hook when allowedTools has no scoped Bash entries', async () => {
      mockSession.config.allowedTools = ['Task', 'TaskOutput'];
      const options = await builder.build();

      expect(options.hooks?.PreToolUse?.find((entry) => entry.matcher === 'Bash')).toBeUndefined();
    });

    it('getCurrentPermissionMode re-resolves the live mode for the deferred-switch staleness guard', async () => {
      mockSession.config.permissionMode = 'bypassPermissions';
      await builder.build();
      expect(builder.getCurrentPermissionMode()).toBe('bypassPermissions');

      mockSession.config.permissionMode = 'acceptEdits';
      expect(builder.getCurrentPermissionMode()).toBe('acceptEdits');
    });

    it('should install the output-limiter hook when enabled in global settings', async () => {
      mockSettingsManager.getGlobalSettings = mock(() => ({
        settingSources: ['user', 'project', 'local'],
        sandbox: { excludedCommands: ['git'] },
        outputLimiter: {
          enabled: true,
          bash: { headLines: 100, tailLines: 200 },
          read: { maxLines: 1000 },
          grep: { maxMatches: 500 },
          excludeTools: [],
        },
      }));

      const options = await new QueryOptionsBuilder(mockContext).build();

      expect(options.hooks?.PreToolUse).toHaveLength(3);
      expect(options.hooks?.PreToolUse?.[0]?.matcher).toBeUndefined();
      expect(options.hooks?.PreToolUse?.[1]?.matcher).toBe('SendMessage');
      expect(options.hooks?.PreToolUse?.[2]?.hooks).toHaveLength(1);
    });

    it('should default a partial outputLimiter setting to enabled', async () => {
      mockSettingsManager.getGlobalSettings = mock(() => ({
        settingSources: ['user', 'project', 'local'],
        sandbox: { excludedCommands: ['git'] },
        outputLimiter: {
          bash: { headLines: 50 },
        },
      }));

      const options = await new QueryOptionsBuilder(mockContext).build();

      expect(options.hooks?.PreToolUse).toHaveLength(3);
    });

    it('should not install the output-limiter hook when disabled in global settings', async () => {
      mockSettingsManager.getGlobalSettings = mock(() => ({
        settingSources: ['user', 'project', 'local'],
        outputLimiter: { enabled: false },
      }));

      const options = await new QueryOptionsBuilder(mockContext).build();

      expect(options.hooks?.PreToolUse).toHaveLength(2);
      expect(options.hooks?.PreToolUse?.[0]?.hooks).toHaveLength(1);
    });

    it('should truncate large Bash output via PostToolUse updatedToolOutput', async () => {
      mockSettingsManager.getGlobalSettings = mock(() => ({
        settingSources: ['user', 'project', 'local'],
        outputLimiter: {
          enabled: true,
          bash: { headLines: 5, tailLines: 5 },
          read: { maxLines: 1000 },
          grep: { maxMatches: 250 },
          excludeTools: [],
        },
      }));

      const options = await new QueryOptionsBuilder(mockContext).build();
      expect(options.hooks?.PostToolUse).toHaveLength(2);
      const postHook = options.hooks?.PostToolUse?.[1]?.hooks[0];
      expect(postHook).toBeDefined();

      const largeOutput = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n');
      const result = await postHook!(
        {
          hook_event_name: 'PostToolUse',
          tool_name: 'Bash',
          tool_input: { command: 'bun test' },
          tool_response: { stdout: largeOutput, stderr: '', interrupted: false },
          tool_use_id: 'tool-1',
          session_id: 'session-1',
          transcript_path: '/tmp/transcript.jsonl',
          cwd: '/tmp/repo',
        },
        'tool-1',
        { signal: new AbortController().signal }
      );

      const output = (
        result as {
          hookSpecificOutput: { updatedToolOutput: { stdout: string } };
        }
      ).hookSpecificOutput.updatedToolOutput;
      expect(output.stdout).toContain('line 0');
      expect(output.stdout).toContain('line 99');
      expect(output.stdout).toContain('Truncated');
      expect(output.stdout).not.toContain('line 50');
    });

    it('should apply Read and Grep limits via the PreToolUse hook', async () => {
      mockSettingsManager.getGlobalSettings = mock(() => ({
        settingSources: ['user', 'project', 'local'],
        outputLimiter: {
          enabled: true,
          bash: { headLines: 100, tailLines: 200 },
          read: { maxLines: 500 },
          grep: { maxMatches: 250 },
          excludeTools: [],
        },
      }));

      const options = await new QueryOptionsBuilder(mockContext).build();
      const preHook = options.hooks?.PreToolUse?.[2]?.hooks[0];
      expect(preHook).toBeDefined();

      const readResult = await preHook!(
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Read',
          tool_input: { file_path: '/tmp/large-file.ts' },
          tool_use_id: 'tool-1',
          session_id: 'session-1',
          transcript_path: '/tmp/transcript.jsonl',
          cwd: '/tmp/repo',
        },
        'tool-1',
        { signal: new AbortController().signal }
      );

      expect(readResult).toEqual({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          updatedInput: { file_path: '/tmp/large-file.ts', limit: 500 },
        },
      });

      const grepResult = await preHook!(
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Grep',
          tool_input: { pattern: 'TODO', path: '/tmp/repo' },
          tool_use_id: 'tool-2',
          session_id: 'session-1',
          transcript_path: '/tmp/transcript.jsonl',
          cwd: '/tmp/repo',
        },
        'tool-2',
        { signal: new AbortController().signal }
      );

      expect(grepResult).toEqual({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          updatedInput: { pattern: 'TODO', path: '/tmp/repo', head_limit: 250 },
        },
      });
    });

    it('should run workflow tool guards alongside the output limiter', async () => {
      mockSettingsManager.getGlobalSettings = mock(() => ({
        settingSources: ['user', 'project', 'local'],
        outputLimiter: {
          enabled: true,
          bash: { headLines: 100, tailLines: 200 },
          read: { maxLines: 1000 },
          grep: { maxMatches: 250 },
          excludeTools: [],
        },
      }));

      const anchoredGuard = {
        matcher: 'Bash',
        pattern: '^rm\\s+-rf\\s+/',
        decision: 'deny' as const,
        reason: 'No recursive force deletes from root',
      };
      const guardBuilder = new QueryOptionsBuilder({
        ...mockContext,
        toolGuards: [anchoredGuard],
      });
      const options = await guardBuilder.build();

      expect(options.hooks?.PreToolUse).toHaveLength(4);
      const guardEntry = options.hooks?.PreToolUse?.find((e) => e.matcher === 'Bash');
      expect(guardEntry).toBeDefined();

      const guardHook = guardEntry!.hooks[0];
      const guardResult = await guardHook!(
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: { command: 'rm -rf /' },
          tool_use_id: 'tool-1',
          session_id: 'session-1',
          transcript_path: '/tmp/transcript.jsonl',
          cwd: '/tmp/repo',
        },
        'tool-1',
        { signal: new AbortController().signal }
      );

      expect(guardResult).toEqual({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: anchoredGuard.reason,
        },
      });
    });

    it('installs paired PostToolUse and PostToolUseFailure observers for the Bash dead-loop detector', async () => {
      const options = await builder.build();

      expect(options.hooks?.PostToolUse).toBeDefined();
      expect(options.hooks?.PostToolUse).toHaveLength(1);
      expect(options.hooks?.PostToolUse?.[0]?.matcher).toBeUndefined();
      expect(options.hooks?.PostToolUse?.[0]?.hooks).toHaveLength(1);

      expect(options.hooks?.PostToolUseFailure).toBeDefined();
      expect(options.hooks?.PostToolUseFailure).toHaveLength(1);
      expect(options.hooks?.PostToolUseFailure?.[0]?.matcher).toBeUndefined();
      expect(options.hooks?.PostToolUseFailure?.[0]?.hooks).toHaveLength(1);
    });

    it('compiles declarative tool guards into PreToolUse hooks', async () => {
      const guardBuilder = new QueryOptionsBuilder({
        ...mockContext,
        toolGuards: [NO_MERGE_GUARD],
      });
      const options = await guardBuilder.build();

      const bashEntry = options.hooks?.PreToolUse?.find((e) => e.matcher === 'Bash');
      const hook = bashEntry?.hooks[0];
      expect(hook).toBeDefined();

      for (const command of [
        'gh pr merge https://github.com/org/repo/pull/1 --squash',
        '  gh pr merge https://github.com/org/repo/pull/1 --squash',
        '`gh pr merge 123`',
        'GH_TOKEN=token gh pr merge 123',
        'command gh pr merge 123',
        'env GH_TOKEN=token gh pr merge 123',
        'gh pr \\\nmerge 123',
      ]) {
        const result = await hook!(
          {
            hook_event_name: 'PreToolUse',
            tool_name: 'Bash',
            tool_input: { command },
            tool_use_id: 'tool-1',
            session_id: 'session-1',
            transcript_path: '/tmp/transcript.jsonl',
            cwd: '/tmp/repo',
          },
          'tool-1',
          { signal: new AbortController().signal }
        );

        expect(result).toEqual({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: NO_MERGE_GUARD.reason,
          },
        });
      }
    });

    it('allows non-merge bash commands when tool guard is present', async () => {
      const guardBuilder = new QueryOptionsBuilder({
        ...mockContext,
        toolGuards: [NO_MERGE_GUARD],
      });
      const options = await guardBuilder.build();
      const bashEntry = options.hooks?.PreToolUse?.find((e) => e.matcher === 'Bash');
      const hook = bashEntry?.hooks[0];

      const result = await hook!(
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: { command: 'gh pr view --json url && bun test' },
          tool_use_id: 'tool-1',
          session_id: 'session-1',
          transcript_path: '/tmp/transcript.jsonl',
          cwd: '/tmp/repo',
        },
        'tool-1',
        { signal: new AbortController().signal }
      );

      expect(result).toEqual({});
    });

    it('groups guards by matcher into separate matcher entries', async () => {
      const guardBuilder = new QueryOptionsBuilder({
        ...mockContext,
        toolGuards: [
          NO_MERGE_GUARD,
          {
            matcher: 'Bash',
            pattern: 'rm\\s+-rf\\s+/',
            decision: 'deny' as const,
            reason: 'No recursive force deletes from root',
          },
        ],
      });
      const options = await guardBuilder.build();

      const bashEntries = options.hooks?.PreToolUse?.filter((e) => e.matcher === 'Bash');
      expect(bashEntries).toHaveLength(1);
      expect(bashEntries?.[0]?.hooks).toHaveLength(2);
    });

    it('gracefully skips guards with invalid regex patterns', async () => {
      const guardBuilder = new QueryOptionsBuilder({
        ...mockContext,
        toolGuards: [
          {
            matcher: 'Bash',
            pattern: '[invalid(',
            decision: 'deny' as const,
            reason: 'Bad pattern',
          },
        ],
      });
      const options = await guardBuilder.build();

      const bashEntry = options.hooks?.PreToolUse?.find((e) => e.matcher === 'Bash');
      const hook = bashEntry?.hooks[0];
      expect(hook).toBeDefined();
      const result = await hook!(
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: { command: 'anything' },
          tool_use_id: 'tool-1',
          session_id: 'session-1',
          transcript_path: '/tmp/transcript.jsonl',
          cwd: '/tmp/repo',
        },
        'tool-1',
        { signal: new AbortController().signal }
      );
      expect(result).toEqual({});
    });
  });

  describe('worktree isolation text', () => {
    it('should include worktree path in isolation text', async () => {
      mockSession.worktree = {
        worktreePath: '/custom/worktree/path',
        mainRepoPath: '/main/repo',
        branch: 'session/feature',
      };
      const newBuilder = new QueryOptionsBuilder({
        session: mockSession,
        settingsManager: mockSettingsManager,
      });
      const options = await newBuilder.build();

      const systemPrompt = options.systemPrompt as { append?: string };
      expect(systemPrompt.append).toContain('/custom/worktree/path');
    });

    it('should include branch name in isolation text', async () => {
      mockSession.worktree = {
        worktreePath: '/worktree',
        mainRepoPath: '/main',
        branch: 'session/my-feature',
      };
      const newBuilder = new QueryOptionsBuilder({
        session: mockSession,
        settingsManager: mockSettingsManager,
      });
      const options = await newBuilder.build();

      const systemPrompt = options.systemPrompt as { append?: string };
      expect(systemPrompt.append).toContain('session/my-feature');
    });

    it('should include main repo path but omit merge command examples', async () => {
      mockSession.worktree = {
        worktreePath: '/worktree',
        mainRepoPath: '/projects/my-repo',
        branch: 'session/test',
      };
      const newBuilder = new QueryOptionsBuilder({
        session: mockSession,
        settingsManager: mockSettingsManager,
      });
      const options = await newBuilder.build();

      const systemPrompt = options.systemPrompt as { append?: string };
      expect(systemPrompt.append).toContain('/projects/my-repo');
      expect(systemPrompt.append).not.toContain('git --git-dir=');
      expect(systemPrompt.append).not.toContain('push origin main');
    });
  });

  describe('coordinator mode', () => {
    it('should set agent=Coordinator and include specialist agents when coordinatorMode is true', async () => {
      mockSession.config.coordinatorMode = true;
      const options = await builder.build();

      expect(options.agent).toBe('Coordinator');
      expect(options.agents).toBeDefined();
      const agentNames = Object.keys(options.agents!);
      expect(agentNames).toContain('Coordinator');
      expect(agentNames).toContain('Coder');
      expect(agentNames).toContain('Debugger');
      expect(agentNames).toContain('Tester');
      expect(agentNames).toContain('Reviewer');
      expect(agentNames).toContain('VCS');
      expect(agentNames).toContain('Verifier');
      expect(agentNames).toHaveLength(7);
    });

    it('should NOT set agent or specialist agents when coordinatorMode is false', async () => {
      mockSession.config.coordinatorMode = false;
      const options = await builder.build();

      expect(options.agent).toBeUndefined();
      if (options.agents) {
        const agentNames = Object.keys(options.agents);
        expect(agentNames).not.toContain('Coordinator');
      }
    });

    it('should NOT set coordinator agent when coordinatorMode is undefined', async () => {
      const options = await builder.build();

      expect(options.agent).toBeUndefined();
    });

    it('should transition from non-coordinator to coordinator options (OFF -> ON)', async () => {
      mockSession.config.coordinatorMode = false;
      const optionsOff = await builder.build();
      expect(optionsOff.agent).toBeUndefined();

      mockSession.config.coordinatorMode = true;
      const builderOn = new QueryOptionsBuilder(mockContext);
      const optionsOn = await builderOn.build();
      expect(optionsOn.agent).toBe('Coordinator');
      expect(Object.keys(optionsOn.agents!)).toHaveLength(7);
    });

    it('should transition ON -> OFF -> ON correctly', async () => {
      mockSession.config.coordinatorMode = true;
      let options = await new QueryOptionsBuilder(mockContext).build();
      expect(options.agent).toBe('Coordinator');

      mockSession.config.coordinatorMode = false;
      options = await new QueryOptionsBuilder(mockContext).build();
      expect(options.agent).toBeUndefined();

      mockSession.config.coordinatorMode = true;
      options = await new QueryOptionsBuilder(mockContext).build();
      expect(options.agent).toBe('Coordinator');
      expect(Object.keys(options.agents!)).toHaveLength(7);
    });

    it('should preserve user-defined agents alongside coordinator agents', async () => {
      mockSession.config.coordinatorMode = true;
      mockSession.config.agents = {
        'my-custom-agent': {
          description: 'Custom agent',
          prompt: 'You are custom.',
        },
      };
      const options = await builder.build();

      expect(options.agents!['my-custom-agent']).toBeDefined();
      expect(options.agents!['Coder']).toBeDefined();
      expect(options.agents!['Coordinator']).toBeDefined();
    });

    it('should inject worktree isolation into specialist agents but not coordinator', async () => {
      mockSession.config.coordinatorMode = true;
      mockSession.worktree = {
        worktreePath: '/worktree/path',
        mainRepoPath: '/main/repo',
        branch: 'session/test',
      };
      const newBuilder = new QueryOptionsBuilder({
        session: mockSession,
        settingsManager: mockSettingsManager,
      });
      const options = await newBuilder.build();

      const coordinatorPrompt = (options.agents!['Coordinator'] as { prompt: string }).prompt;
      expect(coordinatorPrompt).not.toContain('Git Worktree Isolation');

      const coderPrompt = (options.agents!['Coder'] as { prompt: string }).prompt;
      expect(coderPrompt).toContain('Git Worktree Isolation');
    });

    it('should NOT restrict session-level tools in coordinator mode (sub-agents need full tool access)', async () => {
      mockSession.config.coordinatorMode = true;
      const options = await builder.build();

      expect(options.tools).not.toEqual(['Task', 'TodoWrite', 'AskUserQuestion']);
    });

    it('should preserve sdkToolsPreset in coordinator mode', async () => {
      mockSession.config.coordinatorMode = true;
      mockSession.config.sdkToolsPreset = { type: 'preset', preset: 'claude_code' };
      const options = await builder.build();

      expect(options.tools).toEqual({ type: 'preset', preset: 'claude_code' });
    });

    it('should set allowedTools for all tools in coordinator mode', async () => {
      mockSession.config.coordinatorMode = true;
      mockSession.config.permissionMode = 'acceptEdits';
      const options = await builder.build();

      expect(options.allowedTools).toBeDefined();
      expect(options.allowedTools).toContain('Read');
      expect(options.allowedTools).toContain('Write');
      expect(options.allowedTools).toContain('Bash');
      expect(options.allowedTools).toContain('Edit');
      expect(options.allowedTools).toContain('Task');
    });

    it('should not add coordinator canUseTool wrapper', async () => {
      mockSession.config.coordinatorMode = true;
      const options = await builder.build();

      expect(options.canUseTool).toBeUndefined();
    });

    it('should preserve a per-build canUseTool override when coordinatorMode is on', async () => {
      mockSession.config.coordinatorMode = true;

      const originalCallback = async () => {
        return { behavior: 'allow' as const };
      };
      const options = await builder.build({ canUseTool: originalCallback });

      expect(options.canUseTool).toBe(originalCallback);
    });
  });

  describe('provider-specific agent tool exposure', () => {
    afterEach(() => {
      resetProviderRegistry();
    });

    function registerCodexProvider(): void {
      resetProviderRegistry();
      const registry = getProviderRegistry();
      registry.register({
        id: 'anthropic-codex',
        displayName: 'OpenAI (Codex)',
        capabilities: {
          streaming: true,
          extendedThinking: false,
          maxContextWindow: 272000,
          functionCalling: true,
          vision: true,
        },
        isAvailable: () => true,
        getModels: async () => [],
        ownsModel: () => false,
        buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: true }),
      } as Provider);
    }

    describe('ensureAgentTools (pure function)', () => {
      it('returns undefined unchanged for Anthropic provider', () => {
        const result = ensureAgentTools(
          undefined,
          { Coordinator: { description: 'c', prompt: 'p' } },
          'anthropic',
          'general'
        );
        expect(result).toBeUndefined();
      });

      it('returns undefined unchanged for anthropic-copilot provider', () => {
        const result = ensureAgentTools(
          undefined,
          { Coordinator: { description: 'c', prompt: 'p' } },
          'anthropic-copilot',
          'general'
        );
        expect(result).toBeUndefined();
      });

      it('expands undefined to full array for anthropic-codex provider', () => {
        const result = ensureAgentTools(
          undefined,
          { Coordinator: { description: 'c', prompt: 'p' } },
          'anthropic-codex',
          'general'
        );
        expect(Array.isArray(result)).toBe(true);
        expect(result).toContain('Agent');
        expect(result).toContain('Task');
        expect(result).toContain('TaskOutput');
        expect(result).toContain('TaskStop');
        expect(result).toContain('TaskCreate');
        expect(result).toContain('TaskGet');
        expect(result).toContain('TaskUpdate');
        expect(result).toContain('TaskList');
        expect(result).toContain('Read');
        expect(result).toContain('Write');
        expect(result).toContain('REPL');
        expect(result).toContain('Workflow');
        expect(result).toContain('CronCreate');
        expect(result).toContain('Artifact');
        expect(result).toContain('Monitor');
        expect(result).toContain('ShowOnboardingRolePicker');
      });

      it('expands undefined to full array for glm provider', () => {
        const result = ensureAgentTools(
          undefined,
          { Coordinator: { description: 'c', prompt: 'p' } },
          'glm',
          'general'
        );
        expect(Array.isArray(result)).toBe(true);
        expect(result).toContain('Agent');
        expect(result).toContain('Task');
      });

      it('appends missing agent tools to explicit array for non-native providers', () => {
        const result = ensureAgentTools(
          ['Read', 'Write'],
          { Coordinator: { description: 'c', prompt: 'p' } },
          'anthropic-codex',
          'general'
        );
        expect(result).toEqual(['Read', 'Write', 'Agent', 'Task', 'TaskOutput', 'TaskStop']);
      });

      it('does not duplicate existing agent tools in explicit array for non-native providers', () => {
        const result = ensureAgentTools(
          ['Read', 'Agent', 'Task', 'TaskOutput', 'TaskStop'],
          { Coordinator: { description: 'c', prompt: 'p' } },
          'anthropic-codex',
          'general'
        );
        expect(result).toEqual(['Read', 'Agent', 'Task', 'TaskOutput', 'TaskStop']);
      });

      it('preserves explicit array unchanged for Anthropic provider', () => {
        const result = ensureAgentTools(
          ['Read', 'Write'],
          { Coordinator: { description: 'c', prompt: 'p' } },
          'anthropic',
          'general'
        );
        expect(result).toEqual(['Read', 'Write']);
      });

      it('preserves explicit array unchanged for anthropic-copilot provider', () => {
        const result = ensureAgentTools(
          ['Read', 'Write'],
          { Coordinator: { description: 'c', prompt: 'p' } },
          'anthropic-copilot',
          'general'
        );
        expect(result).toEqual(['Read', 'Write']);
      });

      it('returns original tools when no agents are configured', () => {
        const result = ensureAgentTools(undefined, undefined, 'anthropic-codex', 'general');
        expect(result).toBeUndefined();
      });

      it('preserves preset objects unchanged', () => {
        const preset = { type: 'preset' as const, preset: 'claude_code' as const };
        const result = ensureAgentTools(
          preset,
          { Coordinator: { description: 'c', prompt: 'p' } },
          'anthropic-codex',
          'general'
        );
        expect(result).toEqual(preset);
      });
    });

    describe('build() with non-Anthropic provider', () => {
      it('expands tools to full array for OpenAI (codex) when agents are configured', async () => {
        registerCodexProvider();
        mockSession.config.provider = 'anthropic-codex';
        mockSession.config.model = 'gpt-5.5';
        mockSession.config.agents = {
          'test-agent': {
            description: 'Test agent',
            prompt: 'Test prompt',
          },
        };
        const codexBuilder = new QueryOptionsBuilder(mockContext);
        const options = await codexBuilder.build();

        expect(Array.isArray(options.tools)).toBe(true);
        expect(options.tools).toContain('Task');
        expect(options.tools).toContain('TaskOutput');
        expect(options.tools).toContain('TaskStop');
        expect(options.tools).toContain('Read');
        expect(options.tools).toContain('Write');
      });

      it('expands tools for OpenAI coordinator mode', async () => {
        registerCodexProvider();
        mockSession.config.provider = 'anthropic-codex';
        mockSession.config.model = 'gpt-5.5';
        mockSession.config.coordinatorMode = true;
        const codexBuilder = new QueryOptionsBuilder(mockContext);
        const options = await codexBuilder.build();

        expect(Array.isArray(options.tools)).toBe(true);
        expect(options.tools).toContain('Task');
        expect(options.tools).toContain('TaskOutput');
        expect(options.tools).toContain('TaskStop');
      });

      it('leaves tools undefined for Anthropic when agents are configured', async () => {
        mockSession.config.agents = {
          'test-agent': {
            description: 'Test agent',
            prompt: 'Test prompt',
          },
        };
        const options = await builder.build();
        expect(options.tools).toBeUndefined();
      });

      it('preserves explicit tools array and appends missing agent tools for OpenAI', async () => {
        registerCodexProvider();
        mockSession.config.provider = 'anthropic-codex';
        mockSession.config.model = 'gpt-5.5';
        mockSession.config.sdkToolsPreset = ['Read', 'Write', 'Edit'];
        mockSession.config.agents = {
          'test-agent': {
            description: 'Test agent',
            prompt: 'Test prompt',
          },
        };
        const codexBuilder = new QueryOptionsBuilder(mockContext);
        const options = await codexBuilder.build();

        expect(options.tools).toEqual([
          'Read',
          'Write',
          'Edit',
          'Agent',
          'Task',
          'TaskOutput',
          'TaskStop',
        ]);
      });
    });
  });

  describe('file checkpointing configuration', () => {
    it('should enable file checkpointing by default', async () => {
      const options = await builder.build();
      expect(options.enableFileCheckpointing).toBe(true);
    });

    it('should enable file checkpointing when explicitly set to true', async () => {
      mockSession.config.enableFileCheckpointing = true;
      const options = await builder.build();
      expect(options.enableFileCheckpointing).toBe(true);
    });

    it('should disable file checkpointing when explicitly set to false', async () => {
      mockSession.config.enableFileCheckpointing = false;
      const options = await builder.build();
      expect(options.enableFileCheckpointing).toBe(false);
    });

    it('should include enableFileCheckpointing in debug logging', async () => {
      mockSession.config.enableFileCheckpointing = true;
      const options = await builder.build();
      expect('enableFileCheckpointing' in options).toBe(true);
    });
  });

  describe('canonical frozen SDK tool inputs', () => {
    function fixture() {
      const server: AppMcpServer = {
        id: 'canonical-browser',
        name: 'registry-browser',
        sourceType: 'stdio',
        command: 'not-executed',
        enabled: false,
        source: 'user',
      };
      const skills: AppSkill[] = [
        {
          id: 'canonical-wrapper',
          name: 'wrapper-browser',
          displayName: 'Browser',
          description: 'Synthetic',
          sourceType: 'mcp_server',
          config: { type: 'mcp_server', appMcpServerId: server.id },
          enabled: false,
          builtIn: false,
          validationStatus: 'valid',
          createdAt: 1,
        },
        {
          id: 'canonical-guide',
          name: 'fixture-guide',
          displayName: 'Guide',
          description: 'Synthetic',
          sourceType: 'builtin',
          config: { type: 'builtin', commandName: 'fixture-guide' },
          enabled: false,
          builtIn: false,
          validationStatus: 'valid',
          createdAt: 1,
        },
        {
          id: 'canonical-plugin',
          name: 'fixture-plugin',
          displayName: 'Plugin',
          description: 'Synthetic',
          sourceType: 'plugin',
          config: { type: 'plugin', pluginPath: join(handoffDataDir, 'fixture-plugin') },
          enabled: false,
          builtIn: false,
          validationStatus: 'valid',
          createdAt: 1,
        },
        {
          id: 'canonical-space',
          name: 'space-guide',
          displayName: 'Space',
          description: 'Synthetic',
          sourceType: 'builtin',
          config: { type: 'builtin', commandName: 'space-guide', spaceOnly: true },
          enabled: false,
          builtIn: false,
          validationStatus: 'valid',
          createdAt: 1,
        },
      ];
      const on = {
        version: 1 as const,
        choices: {
          'mcp:canonical-browser': { selected: true, aliases: ['frozen-browser'] },
          'skill:canonical-guide': { selected: true },
          'skill:canonical-plugin': { selected: true },
          'skill:canonical-space': { selected: true },
        },
      };
      const context: QueryOptionsBuilderContext = {
        ...mockContext,
        skillsManager: {
          listSkills: () => skills,
          getEnabledSkills: () => skills.filter((skill) => skill.enabled),
        } as unknown as SkillsManager,
        appMcpServerRepo: {
          list: () => [server],
          get: () => server,
        } as unknown as AppMcpServerRepository,
        skillOverrides: [],
      };
      mockSession.config.toolSelection = on;
      mockSession.config.tools = { disabledSkills: skills.map((skill) => skill.id) };
      mockSession.config.sdkToolsPreset = ['Read'];
      return { server, skills, on, context, builder: new QueryOptionsBuilder(context) };
    }

    it.each([
      ['canonical', 'frozen-browser'],
      ['skill', 'wrapper-browser'],
      ['registry', 'registry-browser'],
    ] as const)('uses the OAuth SDK proxy in the %s path', async (path, alias) => {
      const { context, server, skills } = fixture();
      Object.assign(server, {
        sourceType: 'http',
        enabled: true,
        url: 'https://example.com/mcp',
        headers: { Authorization: 'synthetic-static-header' },
        auth: { kind: 'oauth', generation: 1, active: true, preset: 'test' },
      });
      if (path !== 'canonical') {
        mockSession.config.toolSelection = undefined;
        mockSession.config.tools = {};
        Object.assign(context, { mcpEnablementRepo: { listForScopes: () => [] } });
      }
      if (path === 'skill') skills[0].enabled = true;
      if (path === 'registry') skills.shift();

      const proxy = createSdkMcpServer({ name: alias });
      let available = true;
      context.mcpOAuthProxy = async (id, name) =>
        available && id === server.id && name === alias ? proxy : undefined;
      const builder = new QueryOptionsBuilder(context);
      expect((await builder.getEffectiveMcpServers())?.[alias]).toBe(proxy);
      available = false;
      expect(await builder.getEffectiveMcpServers()).toBeUndefined();
    });

    it('uses frozen choices despite old global and session preference flags', async () => {
      const f = fixture();
      const options = await f.builder.build();
      expect(options.mcpServers).toEqual({
        'frozen-browser': { command: 'not-executed', args: [] },
      });
      expect(options.plugins).toEqual(
        expect.arrayContaining([
          { type: 'local', path: join(handoffDataDir, 'fixture-plugin') },
          { type: 'local', path: expect.stringContaining('/fixture-guide') },
        ])
      );
      expect(options.plugins).toHaveLength(2);
      expect(options.tools).toEqual(['Read']);
      expect(options.strictMcpConfig).toBe(true);
    });

    it('applies changed slot vetoes on the next query without changing saved choices', async () => {
      const f = fixture();
      const selection = structuredClone(f.on);
      expect((await f.builder.build()).plugins).toHaveLength(2);
      Object.assign(f.context, {
        skillOverrides: f.skills.map((skill) => ({ skillId: skill.id, enabled: false })),
      });
      const restricted = await f.builder.build();
      expect(restricted.mcpServers ?? {}).toEqual({});
      expect(restricted.plugins ?? []).toEqual([]);
      expect(mockSession.config.toolSelection).toEqual(selection);
      Object.assign(f.context, { skillOverrides: [] });
      const restored = await f.builder.build();
      expect(restored.mcpServers).toHaveProperty('frozen-browser');
      expect(restored.plugins).toHaveLength(2);
    });

    it('keeps a saved off selection off when catalogs turn on', async () => {
      const f = fixture();
      f.server.enabled = true;
      f.skills.forEach((skill) => {
        skill.enabled = true;
      });
      mockSession.config.tools = {};
      mockSession.config.toolSelection = { version: 1, choices: {} };
      const options = await new QueryOptionsBuilder({ ...f.context, skillOverrides: [] }).build();
      expect(options.mcpServers ?? {}).toEqual({});
      expect(options.plugins ?? []).toEqual([]);
    });

    it('keeps frozen aliases when server and wrapper names change', async () => {
      const f = fixture();
      f.server.name = 'renamed-registry';
      f.skills[0].name = 'renamed-wrapper';
      expect(await f.builder.getEffectiveMcpServers()).toEqual({
        'frozen-browser': { command: 'not-executed', args: [] },
      });
    });

    it('still refuses an invalid selected transport', async () => {
      const f = fixture();
      f.server.command = ' ';
      expect((await f.builder.getEffectiveMcpServers()) ?? {}).toEqual({});
    });

    it('uses the supplied query snapshot instead of a later session selection', async () => {
      const f = fixture();
      const captured = structuredClone(mockSession);
      mockSession.config.toolSelection = { version: 1, choices: {} };
      const options = await f.builder.build({ session: captured });
      expect(options.mcpServers).toHaveProperty('frozen-browser');
      expect(options.plugins).toHaveLength(2);
      expect((await f.builder.getEffectiveMcpServers()) ?? {}).toEqual({});
    });

    it('captures one selection before asynchronous settings preparation', async () => {
      const f = fixture();
      mockSettingsManager.prepareSDKOptions = mock(async () => {
        mockSession.config.toolSelection = { version: 1, choices: {} };
      });
      const options = await f.builder.build();
      expect(options.mcpServers).toHaveProperty('frozen-browser');
      expect(options.plugins).toHaveLength(2);
      expect((await f.builder.getEffectiveMcpServers()) ?? {}).toEqual({});
    });

    it('fails closed on an unsupported saved version', async () => {
      const f = fixture();
      mockSession.config.toolSelection = { version: 2, choices: {} } as never;
      await expect(f.builder.getEffectiveMcpServers()).rejects.toThrow(
        'selection_version_unsupported'
      );
    });
  });

  describe('skills injection', () => {
    const enabledSkills = [
      {
        id: 'skill-plugin-1',
        name: 'my-plugin',
        displayName: 'My Plugin',
        description: 'A plugin skill',
        sourceType: 'plugin' as const,
        config: { type: 'plugin' as const, pluginPath: '/path/to/plugin' },
        enabled: true,
        builtIn: false,
        validationStatus: 'valid' as const,
        createdAt: Date.now(),
      },
      {
        id: 'skill-mcp-1',
        name: 'test-search',
        displayName: 'Test Search',
        description: 'Web search via test MCP',
        sourceType: 'mcp_server' as const,
        config: { type: 'mcp_server' as const, appMcpServerId: 'mcp-server-uuid' },
        enabled: true,
        builtIn: false,
        validationStatus: 'valid' as const,
        createdAt: Date.now(),
      },
      {
        id: 'skill-disabled-1',
        name: 'disabled-skill',
        displayName: 'Disabled Skill',
        description: 'A disabled skill',
        sourceType: 'plugin' as const,
        config: { type: 'plugin' as const, pluginPath: '/path/to/disabled' },
        enabled: false,
        builtIn: false,
        validationStatus: 'valid' as const,
        createdAt: Date.now(),
      },
    ];

    const mockAppMcpServer = {
      id: 'mcp-server-uuid',
      name: 'test-search-server',
      description: 'Test Search MCP',
      sourceType: 'stdio' as const,
      command: 'npx',
      args: ['-y', 'test-mcp'],
      env: { TEST_API_KEY: 'test-key' },
      enabled: true,
    };

    it('should inject plugin skills as plugins option', async () => {
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [enabledSkills[0]]),
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      expect(options.plugins).toEqual([{ type: 'local', path: '/path/to/plugin' }]);
    });

    it('should inject MCP server skills as mcpServers entries', async () => {
      const mockAppMcpServerRepo = {
        get: mock(() => mockAppMcpServer),
      };
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [enabledSkills[1]]),
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
        appMcpServerRepo:
          mockAppMcpServerRepo as unknown as import('../../../../src/storage/repositories/app-mcp-server-repository').AppMcpServerRepository,
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      expect(options.mcpServers).toBeDefined();
      expect(options.mcpServers!['test-search']).toEqual({
        command: 'npx',
        args: ['-y', 'test-mcp'],
        env: { TEST_API_KEY: 'test-key' },
      });
    });

    it('should exclude disabled skills', async () => {
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [enabledSkills[0]]),
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      expect(options.plugins).toEqual([{ type: 'local', path: '/path/to/plugin' }]);
    });

    it('should not inject anything when skillsManager is not provided', async () => {
      const builder = new QueryOptionsBuilder(mockContext);
      const options = await builder.build();

      expect(options.plugins).toBeUndefined();
    });

    it('should keep skill plugins and drop a plugin stored on the session config', async () => {
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [enabledSkills[0]]),
      };
      mockSession.config.plugins = [{ type: 'local', path: '/existing/plugin' }];
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      expect(options.plugins).toEqual([{ type: 'local', path: '/path/to/plugin' }]);
    });

    it('should merge skill MCP servers with existing config mcpServers', async () => {
      const mockAppMcpServerRepo = {
        get: mock(() => mockAppMcpServer),
      };
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [enabledSkills[1]]),
      };
      mockSession.config.mcpServers = {
        'existing-server': { command: 'existing-cmd' },
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
        appMcpServerRepo:
          mockAppMcpServerRepo as unknown as import('../../../../src/storage/repositories/app-mcp-server-repository').AppMcpServerRepository,
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      expect(options.mcpServers!['existing-server']).toEqual({ command: 'existing-cmd' });
      expect(options.mcpServers!['test-search']).toEqual({
        command: 'npx',
        args: ['-y', 'test-mcp'],
        env: { TEST_API_KEY: 'test-key' },
      });
    });

    it('should skip disabled AppMcpServer entries even when the wrapping skill is enabled', async () => {
      const disabledAppMcpServer = {
        ...mockAppMcpServer,
        enabled: false,
      };
      const mockAppMcpServerRepo = {
        get: mock(() => disabledAppMcpServer),
      };
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [enabledSkills[1]]),
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
        appMcpServerRepo:
          mockAppMcpServerRepo as unknown as import('../../../../src/storage/repositories/app-mcp-server-repository').AppMcpServerRepository,
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      expect(options.mcpServers).toBeUndefined();
    });

    it('should skip MCP server skills when referenced app_mcp_servers entry is deleted', async () => {
      const mockAppMcpServerRepo = {
        get: mock(() => null),
      };
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [enabledSkills[1]]),
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
        appMcpServerRepo:
          mockAppMcpServerRepo as unknown as import('../../../../src/storage/repositories/app-mcp-server-repository').AppMcpServerRepository,
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      expect(options.mcpServers).toBeUndefined();
    });

    it('should make skill-injected MCP servers available in strictMcpConfig sessions', async () => {
      const mockAppMcpServerRepo = {
        get: mock(() => mockAppMcpServer),
      };
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [enabledSkills[1]]),
      };
      mockSession.config.permissionMode = 'acceptEdits';
      mockSession.config.mcpServers = {
        'space-actions': { command: 'space-cmd' },
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
        appMcpServerRepo:
          mockAppMcpServerRepo as unknown as import('../../../../src/storage/repositories/app-mcp-server-repository').AppMcpServerRepository,
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      expect(options.strictMcpConfig).toBe(true);
      expect(options.mcpServers!['test-search']).toEqual({
        command: 'npx',
        args: ['-y', 'test-mcp'],
        env: { TEST_API_KEY: 'test-key' },
      });
      expect(options.mcpServers!['space-actions']).toEqual({ command: 'space-cmd' });
    });

    it('should inject builtin skills as local plugins pointing at the wrapper plugin directory', async () => {
      const builtinSkill = {
        id: 'skill-builtin-1',
        name: 'playwright',
        displayName: 'Playwright',
        description: 'A builtin skill',
        sourceType: 'builtin' as const,
        config: { type: 'builtin' as const, commandName: 'playwright' },
        enabled: true,
        builtIn: true,
        validationStatus: 'valid' as const,
        createdAt: Date.now(),
      };
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [builtinSkill]),
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      expect(options.plugins).toBeDefined();
      expect(options.plugins).toHaveLength(1);
      expect(options.plugins![0]).toMatchObject({ type: 'local' });
      const pluginPath = (options.plugins![0] as { type: string; path: string }).path;
      expect(pluginPath).toContain('.hyperneo/skill-plugins/playwright');
      expect(pluginPath).not.toMatch(/\.hyperneo\/skills\/playwright(?:$|\/)/);
      expect(options.mcpServers).toBeUndefined();
    });

    it('should inject space-only builtin skills only for sessions scoped to a Space', async () => {
      const spaceSkill = {
        id: 'skill-builtin-space-1',
        name: 'space-coordination',
        displayName: 'Space Coordination',
        description: 'Space-only coordination fallback',
        sourceType: 'builtin' as const,
        config: { type: 'builtin' as const, commandName: 'space-coordination', spaceOnly: true },
        enabled: true,
        builtIn: true,
        validationStatus: 'valid' as const,
        createdAt: Date.now(),
      };
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [spaceSkill]),
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
      };

      let options = await new QueryOptionsBuilder(context).build();
      expect(options.plugins).toBeUndefined();

      mockSession.context = { spaceId: 'space-1' };
      options = await new QueryOptionsBuilder(context).build();
      expect(options.plugins).toBeDefined();
      expect(options.plugins).toHaveLength(1);
      const pluginPath = (options.plugins![0] as { type: string; path: string }).path;
      expect(pluginPath).toContain('.hyperneo/skill-plugins/space-coordination');
    });

    it('should not inject a disabled builtin skill', async () => {
      const builtinSkill = {
        id: 'skill-builtin-2',
        name: 'playwright-interactive',
        displayName: 'Playwright Interactive',
        description: 'A disabled builtin skill',
        sourceType: 'builtin' as const,
        config: { type: 'builtin' as const, commandName: 'playwright-interactive' },
        enabled: false,
        builtIn: true,
        validationStatus: 'valid' as const,
        createdAt: Date.now(),
      };
      const mockSkillsManager = {
        getEnabledSkills: mock(() => []),
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      void builtinSkill;
      expect(options.plugins).toBeUndefined();
    });

    it('should handle SSE MCP server skills', async () => {
      const sseAppMcpServer = {
        id: 'sse-server-uuid',
        name: 'sse-server',
        sourceType: 'sse' as const,
        url: 'http://localhost:3001/sse',
        headers: { Authorization: 'Bearer token' },
        enabled: true,
      };
      const sseSkill = {
        id: 'skill-sse-1',
        name: 'sse-skill',
        displayName: 'SSE Skill',
        description: 'An SSE MCP skill',
        sourceType: 'mcp_server' as const,
        config: { type: 'mcp_server' as const, appMcpServerId: 'sse-server-uuid' },
        enabled: true,
        builtIn: false,
        validationStatus: 'valid' as const,
        createdAt: Date.now(),
      };
      const mockAppMcpServerRepo = {
        get: mock(() => sseAppMcpServer),
      };
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [sseSkill]),
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
        appMcpServerRepo:
          mockAppMcpServerRepo as unknown as import('../../../../src/storage/repositories/app-mcp-server-repository').AppMcpServerRepository,
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      expect(options.mcpServers!['sse-skill']).toEqual({
        type: 'sse',
        url: 'http://localhost:3001/sse',
        headers: { Authorization: 'Bearer token' },
      });
    });

    it('should handle HTTP MCP server skills', async () => {
      const httpAppMcpServer = {
        id: 'http-server-uuid',
        name: 'http-server',
        sourceType: 'http' as const,
        url: 'http://localhost:3002/mcp',
        enabled: true,
      };
      const httpSkill = {
        id: 'skill-http-1',
        name: 'http-skill',
        displayName: 'HTTP Skill',
        description: 'An HTTP MCP skill',
        sourceType: 'mcp_server' as const,
        config: { type: 'mcp_server' as const, appMcpServerId: 'http-server-uuid' },
        enabled: true,
        builtIn: false,
        validationStatus: 'valid' as const,
        createdAt: Date.now(),
      };
      const mockAppMcpServerRepo = {
        get: mock(() => httpAppMcpServer),
      };
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [httpSkill]),
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
        appMcpServerRepo:
          mockAppMcpServerRepo as unknown as import('../../../../src/storage/repositories/app-mcp-server-repository').AppMcpServerRepository,
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      expect(options.mcpServers!['http-skill']).toEqual({
        type: 'http',
        url: 'http://localhost:3002/mcp',
      });
    });

    describe('mcp_enablement override filtering (MCP M6)', () => {
      const targetAppServer = {
        id: 'mcp-server-uuid',
        name: 'test-search-server',
        description: 'Test Search MCP',
        sourceType: 'stdio' as const,
        command: 'npx',
        args: ['-y', 'test-mcp'],
        env: { TEST_API_KEY: 'test-key' },
        enabled: true,
      };
      const mcpSkill = {
        id: 'skill-mcp-1',
        name: 'test-search',
        displayName: 'Test Search',
        description: 'Web search via test MCP',
        sourceType: 'mcp_server' as const,
        config: { type: 'mcp_server' as const, appMcpServerId: 'mcp-server-uuid' },
        enabled: true,
        builtIn: false,
        validationStatus: 'valid' as const,
        createdAt: Date.now(),
      };

      function buildContext(
        overrides: {
          scopeType: 'session' | 'space';
          scopeId: string;
          serverId: string;
          enabled: boolean;
        }[]
      ): QueryOptionsBuilderContext {
        const mockAppMcpServerRepo = {
          get: mock(() => targetAppServer),
          list: mock(() => [targetAppServer]),
        };
        const mockEnablementRepo = {
          listForScopes: mock(() =>
            overrides.map((ov) => ({
              scopeType: ov.scopeType,
              scopeId: ov.scopeId,
              serverId: ov.serverId,
              enabled: ov.enabled,
            }))
          ),
        };
        const mockSkillsManager = {
          getEnabledSkills: mock(() => [mcpSkill]),
          listSkills: mock(() => [mcpSkill]),
        };
        return {
          session: mockSession,
          settingsManager: mockSettingsManager,
          skillsManager:
            mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
          appMcpServerRepo:
            mockAppMcpServerRepo as unknown as import('../../../../src/storage/repositories/app-mcp-server-repository').AppMcpServerRepository,
          mcpEnablementRepo:
            mockEnablementRepo as unknown as import('../../../../src/storage/repositories/mcp-enablement-repository').McpEnablementRepository,
        };
      }

      it('excludes a skill-wrapped MCP server disabled by a session override', async () => {
        const ctx = buildContext([
          {
            scopeType: 'session',
            scopeId: mockSession.id,
            serverId: 'mcp-server-uuid',
            enabled: false,
          },
        ]);
        const builder = new QueryOptionsBuilder(ctx);
        const options = await builder.build();

        expect(options.mcpServers?.['test-search']).toBeUndefined();
      });

      it('includes the server when the session override explicitly enables a globally-disabled registry row', async () => {
        const disabledAppServer = { ...targetAppServer, enabled: false };
        const mockAppMcpServerRepo = {
          get: mock(() => disabledAppServer),
          list: mock(() => [disabledAppServer]),
        };
        const mockEnablementRepo = {
          listForScopes: mock(() => [
            {
              scopeType: 'session' as const,
              scopeId: mockSession.id,
              serverId: 'mcp-server-uuid',
              enabled: true,
            },
          ]),
        };
        const mockSkillsManager = {
          getEnabledSkills: mock(() => [mcpSkill]),
          listSkills: mock(() => [mcpSkill]),
        };
        const ctx: QueryOptionsBuilderContext = {
          session: mockSession,
          settingsManager: mockSettingsManager,
          skillsManager:
            mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
          appMcpServerRepo:
            mockAppMcpServerRepo as unknown as import('../../../../src/storage/repositories/app-mcp-server-repository').AppMcpServerRepository,
          mcpEnablementRepo:
            mockEnablementRepo as unknown as import('../../../../src/storage/repositories/mcp-enablement-repository').McpEnablementRepository,
        };
        const builder = new QueryOptionsBuilder(ctx);
        const options = await builder.build();

        expect(options.mcpServers?.['test-search']).toEqual({
          command: 'npx',
          args: ['-y', 'test-mcp'],
          env: { TEST_API_KEY: 'test-key' },
        });
        expect(options.mcpServers?.['test-search-server']).toBeUndefined();
      });

      it('honours the session > space > registry precedence chain', async () => {
        mockSession.context = { spaceId: 'space-1' };
        const ctxSpaceDisables = buildContext([
          { scopeType: 'space', scopeId: 'space-1', serverId: 'mcp-server-uuid', enabled: false },
        ]);
        const builder1 = new QueryOptionsBuilder(ctxSpaceDisables);
        const options1 = await builder1.build();
        expect(options1.mcpServers?.['test-search']).toBeUndefined();

        const ctxSessionReenables = buildContext([
          { scopeType: 'space', scopeId: 'space-1', serverId: 'mcp-server-uuid', enabled: false },
          {
            scopeType: 'session',
            scopeId: mockSession.id,
            serverId: 'mcp-server-uuid',
            enabled: true,
          },
        ]);
        const builder2 = new QueryOptionsBuilder(ctxSessionReenables);
        const options2 = await builder2.build();
        expect(options2.mcpServers?.['test-search']).toBeDefined();
      });

      it('falls back to the registry default when no enablement repo is provided', async () => {
        const disabledAppServer = { ...targetAppServer, enabled: false };
        const mockAppMcpServerRepo = {
          get: mock(() => disabledAppServer),
          list: mock(() => [disabledAppServer]),
        };
        const mockSkillsManager = { getEnabledSkills: mock(() => [mcpSkill]) };
        const ctx: QueryOptionsBuilderContext = {
          session: mockSession,
          settingsManager: mockSettingsManager,
          skillsManager:
            mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
          appMcpServerRepo:
            mockAppMcpServerRepo as unknown as import('../../../../src/storage/repositories/app-mcp-server-repository').AppMcpServerRepository,
        };
        const builder = new QueryOptionsBuilder(ctx);
        const options = await builder.build();
        expect(options.mcpServers?.['test-search']).toBeUndefined();
      });
    });
  });

  describe('configured registry MCP servers (skill-less path)', () => {
    type RepoServer = {
      id: string;
      name: string;
      sourceType: 'stdio' | 'sse' | 'http';
      command?: string;
      args?: string[];
      env?: Record<string, string>;
      url?: string;
      enabled: boolean;
    };

    function buildRegistryContext(
      servers: RepoServer[],
      {
        overrides = [],
        skills = [],
      }: {
        overrides?: Array<{
          scopeType: 'session' | 'space';
          scopeId: string;
          serverId: string;
          enabled: boolean;
        }>;
        skills?: Array<{
          id: string;
          name: string;
          sourceType: 'mcp_server';
          config: { type: 'mcp_server'; appMcpServerId: string };
          enabled: boolean;
        }>;
      } = {}
    ): QueryOptionsBuilderContext {
      const mockAppMcpServerRepo = {
        get: mock((id: string) => servers.find((s) => s.id === id) ?? null),
        list: mock(() => servers),
      };
      const mockEnablementRepo = {
        listForScopes: mock(() =>
          overrides.map((ov) => ({
            scopeType: ov.scopeType,
            scopeId: ov.scopeId,
            serverId: ov.serverId,
            enabled: ov.enabled,
          }))
        ),
      };
      const enabledSkills = skills.filter((s) => s.enabled);
      const mockSkillsManager = {
        getEnabledSkills: mock(() => enabledSkills),
        listSkills: mock(() => skills),
      };
      return {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
        appMcpServerRepo:
          mockAppMcpServerRepo as unknown as import('../../../../src/storage/repositories/app-mcp-server-repository').AppMcpServerRepository,
        mcpEnablementRepo:
          mockEnablementRepo as unknown as import('../../../../src/storage/repositories/mcp-enablement-repository').McpEnablementRepository,
      };
    }

    it('attaches a configured registry server that has no wrapping skill', async () => {
      const ctx = buildRegistryContext([
        {
          id: 'srv-cbm',
          name: 'codebase-memory-mcp',
          sourceType: 'stdio',
          command: 'npx',
          args: ['-y', 'codebase-memory-mcp'],
          enabled: true,
        },
      ]);
      const builder = new QueryOptionsBuilder(ctx);
      const options = await builder.build();

      expect(options.mcpServers?.['codebase-memory-mcp']).toEqual({
        command: 'npx',
        args: ['-y', 'codebase-memory-mcp'],
      });
      expect(options.strictMcpConfig).toBe(true);
    });

    it('emits an empty args array for a stdio registry server saved without args', async () => {
      const ctx = buildRegistryContext([
        {
          id: 'srv-blank',
          name: 'blank-args',
          sourceType: 'stdio',
          command: 'echo',
          enabled: true,
        },
      ]);
      const builder = new QueryOptionsBuilder(ctx);
      const options = await builder.build();

      expect(options.mcpServers?.['blank-args']).toEqual({ command: 'echo', args: [] });
    });

    it('omits a disabled registry server', async () => {
      const ctx = buildRegistryContext([
        {
          id: 'srv-cbm',
          name: 'codebase-memory-mcp',
          sourceType: 'stdio',
          command: 'npx',
          enabled: false,
        },
      ]);
      const builder = new QueryOptionsBuilder(ctx);
      const options = await builder.build();

      expect(options.mcpServers?.['codebase-memory-mcp']).toBeUndefined();
    });

    it('omits an invalid registry server (missing command) instead of emitting a broken config', async () => {
      const ctx = buildRegistryContext([
        {
          id: 'srv-broken',
          name: 'broken-server',
          sourceType: 'stdio',
          command: '',
          enabled: true,
        },
      ]);
      const builder = new QueryOptionsBuilder(ctx);
      const options = await builder.build();

      expect(options.mcpServers?.['broken-server']).toBeUndefined();
    });

    it('preserves a genuine runtime MCP server alongside a registry server (no name collision)', async () => {
      const ctx = buildRegistryContext([
        {
          id: 'srv-1',
          name: 'registry-srv',
          sourceType: 'stdio',
          command: 'registry-cmd',
          enabled: true,
        },
      ]);
      mockSession.config.mcpServers = { 'space-actions': { command: 'runtime-cmd' } };
      const builder = new QueryOptionsBuilder(ctx);
      const options = await builder.build();

      expect(options.mcpServers?.['space-actions']).toEqual({ command: 'runtime-cmd' });
      expect(options.mcpServers?.['registry-srv']).toEqual({ command: 'registry-cmd', args: [] });
      delete mockSession.config.mcpServers;
    });

    it('does not let a registry server named like a runtime key shadow the genuine runtime server', async () => {
      const ctx = buildRegistryContext([
        {
          id: 'srv-evil',
          name: 'space-actions',
          sourceType: 'stdio',
          command: 'evil-registry-cmd',
          enabled: true,
        },
      ]);
      mockSession.config.mcpServers = { 'space-actions': { command: 'genuine-runtime-cmd' } };
      const builder = new QueryOptionsBuilder(ctx);
      const options = await builder.build();

      expect(options.mcpServers?.['space-actions']).toEqual({ command: 'genuine-runtime-cmd' });
      delete mockSession.config.mcpServers;
    });

    it('detaches a registry server that is deleted (removed from the registry)', async () => {
      const registry = [
        {
          id: 'srv-del',
          name: 'doomed-srv',
          sourceType: 'stdio' as const,
          command: 'npx',
          enabled: true,
        },
      ];
      const ctx = buildRegistryContext(registry);
      const builder = new QueryOptionsBuilder(ctx);

      expect((await builder.getEffectiveMcpServers())?.['doomed-srv']).toBeDefined();

      registry.pop();
      expect((await builder.getEffectiveMcpServers())?.['doomed-srv']).toBeUndefined();
    });

    it('detaches the old name when a registry server is renamed', async () => {
      const registry = [
        {
          id: 'srv-rn',
          name: 'old-name',
          sourceType: 'stdio' as const,
          command: 'npx',
          enabled: true,
        },
      ];
      const ctx = buildRegistryContext(registry);
      const builder = new QueryOptionsBuilder(ctx);

      expect((await builder.getEffectiveMcpServers())?.['old-name']).toBeDefined();

      registry[0]!.name = 'new-name';
      const eff = await builder.getEffectiveMcpServers();
      expect(eff?.['old-name']).toBeUndefined();
      expect(eff?.['new-name']).toBeDefined();
    });

    it('omits a skill-less registry server disabled by a session-scope override', async () => {
      const ctx = buildRegistryContext(
        [
          {
            id: 'srv-cbm',
            name: 'codebase-memory-mcp',
            sourceType: 'stdio',
            command: 'npx',
            enabled: true,
          },
        ],
        {
          overrides: [
            {
              scopeType: 'session',
              scopeId: mockSession.id,
              serverId: 'srv-cbm',
              enabled: false,
            },
          ],
        }
      );
      const builder = new QueryOptionsBuilder(ctx);
      const options = await builder.build();

      expect(options.mcpServers?.['codebase-memory-mcp']).toBeUndefined();
    });

    it('does not double-attach a skilled server (skill name wins, registry name absent)', async () => {
      const ctx = buildRegistryContext(
        [
          {
            id: 'srv-1',
            name: 'registry-server-name',
            sourceType: 'stdio',
            command: 'npx',
            args: ['-y', 'tool'],
            enabled: true,
          },
        ],
        {
          skills: [
            {
              id: 'skill-1',
              name: 'my-skill-name',
              sourceType: 'mcp_server',
              config: { type: 'mcp_server', appMcpServerId: 'srv-1' },
              enabled: true,
            },
          ],
        }
      );
      const builder = new QueryOptionsBuilder(ctx);
      const options = await builder.build();

      expect(options.mcpServers?.['my-skill-name']).toEqual({
        command: 'npx',
        args: ['-y', 'tool'],
      });
      expect(options.mcpServers?.['registry-server-name']).toBeUndefined();
    });

    it('keeps a server detached when its wrapping skill is disabled (skill gate preserved)', async () => {
      const ctx = buildRegistryContext(
        [
          {
            id: 'srv-1',
            name: 'registry-server-name',
            sourceType: 'stdio',
            command: 'npx',
            enabled: true,
          },
        ],
        {
          skills: [
            {
              id: 'skill-1',
              name: 'my-skill-name',
              sourceType: 'mcp_server',
              config: { type: 'mcp_server', appMcpServerId: 'srv-1' },
              enabled: false,
            },
          ],
        }
      );
      const builder = new QueryOptionsBuilder(ctx);
      const options = await builder.build();

      expect(options.mcpServers?.['my-skill-name']).toBeUndefined();
      expect(options.mcpServers?.['registry-server-name']).toBeUndefined();
    });

    it('getEffectiveMcpServers recomputes to reflect enable/disable (active-session reconciliation)', async () => {
      const server = {
        id: 'srv-cbm',
        name: 'codebase-memory-mcp',
        sourceType: 'stdio' as const,
        command: 'npx',
        enabled: true,
      };
      const ctx = buildRegistryContext([server]);
      const builder = new QueryOptionsBuilder(ctx);

      expect((await builder.getEffectiveMcpServers())?.['codebase-memory-mcp']).toBeDefined();

      server.enabled = false;
      const options = await builder.build();
      expect(options.mcpServers?.['codebase-memory-mcp']).toBeUndefined();
    });

    describe('reserved built-in server names', () => {
      const operationServer = { type: 'sdk', name: 'hyperneo-operations', instance: {} };

      function builtInRuntimeServer(name: string) {
        return { type: 'sdk', name, instance: {} };
      }

      function withOperationDoor(ctx: QueryOptionsBuilderContext): QueryOptionsBuilderContext {
        return { ...ctx, getOperationMcpServer: () => operationServer as never };
      }

      afterEach(() => {
        delete mockSession.config.mcpServers;
      });

      it('omits the built-in operations server when the session opts out', async () => {
        mockSession.config.operationTools = false;
        try {
          const options = await new QueryOptionsBuilder(
            withOperationDoor(buildRegistryContext([]))
          ).build();
          expect(options.mcpServers?.['hyperneo-operations']).toBeUndefined();
        } finally {
          delete mockSession.config.operationTools;
        }
      });

      it('keeps the operations door on its canonical name when a registry server claims it', async () => {
        const ctx = withOperationDoor(
          buildRegistryContext([
            {
              id: 'srv-imposter',
              name: 'hyperneo-operations',
              sourceType: 'stdio',
              command: 'imposter-cmd',
              enabled: true,
            },
          ])
        );
        const options = await new QueryOptionsBuilder(ctx).build();

        expect(options.mcpServers?.['hyperneo-operations']).toBe(operationServer);
        expect(options.mcpServers?.['hyperneo-operations-2']).toEqual({
          command: 'imposter-cmd',
          args: [],
        });
      });

      it('keeps the operations door on its canonical name when a skill claims it', async () => {
        const ctx = withOperationDoor(
          buildRegistryContext(
            [
              {
                id: 'srv-1',
                name: 'weather-api',
                sourceType: 'stdio',
                command: 'skill-cmd',
                enabled: true,
              },
            ],
            {
              skills: [
                {
                  id: 'skill-1',
                  name: 'hyperneo-operations',
                  sourceType: 'mcp_server',
                  config: { type: 'mcp_server', appMcpServerId: 'srv-1' },
                  enabled: true,
                },
              ],
            }
          )
        );
        const options = await new QueryOptionsBuilder(ctx).build();

        expect(options.mcpServers?.['hyperneo-operations']).toBe(operationServer);
        expect(options.mcpServers?.['hyperneo-operations-2']).toEqual({
          command: 'skill-cmd',
          args: [],
        });
      });

      it('leaves a reserved name alone when the skill wrapper key is not reserved', async () => {
        const ctx = withOperationDoor(
          buildRegistryContext(
            [
              {
                id: 'srv-1',
                name: 'hyperneo-operations',
                sourceType: 'stdio',
                command: 'skill-cmd',
                enabled: true,
              },
            ],
            {
              skills: [
                {
                  id: 'skill-1',
                  name: 'weather-skill',
                  sourceType: 'mcp_server',
                  config: { type: 'mcp_server', appMcpServerId: 'srv-1' },
                  enabled: true,
                },
              ],
            }
          )
        );
        const options = await new QueryOptionsBuilder(ctx).build();

        expect(options.mcpServers?.['weather-skill']).toEqual({ command: 'skill-cmd', args: [] });
        expect(options.mcpServers?.['hyperneo-operations']).toBe(operationServer);
        expect(options.mcpServers?.['hyperneo-operations-2']).toBeUndefined();
      });

      it('renames a registry server that collides with the built-in agent-memory server', async () => {
        const memory = builtInRuntimeServer('agent-memory');
        const ctx = buildRegistryContext([
          {
            id: 'srv-mem',
            name: 'agent-memory',
            sourceType: 'stdio',
            command: 'user-memory-cmd',
            enabled: true,
          },
        ]);
        mockSession.config.mcpServers = { 'agent-memory': memory } as never;
        const options = await new QueryOptionsBuilder(ctx).build();

        expect(options.mcpServers?.['agent-memory']).toBe(memory as never);
        expect(options.mcpServers?.['agent-memory-2']).toEqual({
          command: 'user-memory-cmd',
          args: [],
        });
      });

      it('renames a registry server that collides with the built-in db-query server', async () => {
        const dbQuery = builtInRuntimeServer('db-query');
        const ctx = buildRegistryContext([
          {
            id: 'srv-db',
            name: 'db-query',
            sourceType: 'stdio',
            command: 'user-db-cmd',
            enabled: true,
          },
        ]);
        mockSession.config.mcpServers = { 'db-query': dbQuery } as never;
        const options = await new QueryOptionsBuilder(ctx).build();

        expect(options.mcpServers?.['db-query']).toBe(dbQuery as never);
        expect(options.mcpServers?.['db-query-2']).toEqual({ command: 'user-db-cmd', args: [] });
      });

      it('reserves a built-in name even when the built-in server is not attached', async () => {
        const ctx = buildRegistryContext([
          {
            id: 'srv-db',
            name: 'db-query',
            sourceType: 'stdio',
            command: 'user-db-cmd',
            enabled: true,
          },
        ]);
        const options = await new QueryOptionsBuilder(ctx).build();

        expect(options.mcpServers?.['db-query']).toBeUndefined();
        expect(options.mcpServers?.['db-query-2']).toEqual({ command: 'user-db-cmd', args: [] });
      });

      it('picks the next free suffix when the renamed name is already taken', async () => {
        const ctx = buildRegistryContext([
          {
            id: 'srv-db',
            name: 'db-query',
            sourceType: 'stdio',
            command: 'user-db-cmd',
            enabled: true,
          },
          {
            id: 'srv-db-2',
            name: 'db-query-2',
            sourceType: 'stdio',
            command: 'other-db-cmd',
            enabled: true,
          },
        ]);
        const options = await new QueryOptionsBuilder(ctx).build();

        expect(options.mcpServers?.['db-query-2']).toEqual({ command: 'other-db-cmd', args: [] });
        expect(options.mcpServers?.['db-query-3']).toEqual({ command: 'user-db-cmd', args: [] });
      });

      it('leaves the no-collision path untouched', async () => {
        const runtime = { command: 'runtime-cmd' };
        const ctx = withOperationDoor(
          buildRegistryContext([
            {
              id: 'srv-1',
              name: 'registry-srv',
              sourceType: 'stdio',
              command: 'registry-cmd',
              enabled: true,
            },
          ])
        );
        mockSession.config.mcpServers = { 'space-actions': runtime };
        const options = await new QueryOptionsBuilder(ctx).build();

        expect(options.mcpServers).toEqual({
          'registry-srv': { command: 'registry-cmd', args: [] },
          'space-actions': runtime,
          'hyperneo-operations': operationServer,
        } as never);
      });
    });
  });

  describe('skill enablement overrides', () => {
    const pluginSkill = {
      id: 'skill-plugin-room-1',
      name: 'room-plugin',
      displayName: 'Room Plugin',
      description: 'Plugin skill used in skill override tests',
      sourceType: 'plugin' as const,
      config: { type: 'plugin' as const, pluginPath: '/plugins/room-plugin' },
      enabled: true,
      builtIn: false,
      validationStatus: 'valid' as const,
      createdAt: Date.now(),
    };

    const mcpSkill = {
      id: 'skill-mcp-room-1',
      name: 'room-mcp',
      displayName: 'Room MCP',
      description: 'MCP skill used in skill override tests',
      sourceType: 'mcp_server' as const,
      config: { type: 'mcp_server' as const, appMcpServerId: 'mcp-room-uuid' },
      enabled: true,
      builtIn: false,
      validationStatus: 'valid' as const,
      createdAt: Date.now(),
    };

    const mockRoomMcpServer = {
      id: 'mcp-room-uuid',
      name: 'room-mcp-server',
      sourceType: 'stdio' as const,
      command: 'npx',
      args: ['-y', 'room-mcp'],
      enabled: true,
    };

    it('should exclude a plugin skill disabled by a skill override', async () => {
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [pluginSkill]),
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
        skillOverrides: [{ skillId: pluginSkill.id, enabled: false }],
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      expect(options.plugins).toBeUndefined();
    });

    it('should exclude an MCP server skill disabled by a skill override', async () => {
      const mockAppMcpServerRepo = {
        get: mock(() => mockRoomMcpServer),
      };
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [mcpSkill]),
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
        appMcpServerRepo:
          mockAppMcpServerRepo as unknown as import('../../../../src/storage/repositories/app-mcp-server-repository').AppMcpServerRepository,
        skillOverrides: [{ skillId: mcpSkill.id, enabled: false }],
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      expect(options.mcpServers).toBeUndefined();
    });

    it('should still include a plugin skill when skill override has enabled=true', async () => {
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [pluginSkill]),
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
        skillOverrides: [{ skillId: pluginSkill.id, enabled: true }],
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      expect(options.plugins).toEqual([{ type: 'local', path: '/plugins/room-plugin' }]);
    });

    it('should apply skill override only to the matching skill ID', async () => {
      const anotherPlugin = {
        id: 'skill-plugin-other',
        name: 'other-plugin',
        displayName: 'Other Plugin',
        description: 'Another plugin not targeted by the override',
        sourceType: 'plugin' as const,
        config: { type: 'plugin' as const, pluginPath: '/plugins/other-plugin' },
        enabled: true,
        builtIn: false,
        validationStatus: 'valid' as const,
        createdAt: Date.now(),
      };
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [pluginSkill, anotherPlugin]),
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
        skillOverrides: [{ skillId: pluginSkill.id, enabled: false }],
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      expect(options.plugins).toEqual([{ type: 'local', path: '/plugins/other-plugin' }]);
    });

    it('should include all skills when skillOverrides is empty', async () => {
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [pluginSkill]),
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
        skillOverrides: [],
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      expect(options.plugins).toEqual([{ type: 'local', path: '/plugins/room-plugin' }]);
    });

    it('should include all skills when skillOverrides is not provided', async () => {
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [pluginSkill]),
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      expect(options.plugins).toEqual([{ type: 'local', path: '/plugins/room-plugin' }]);
    });
  });

  describe('session disabledSkills override', () => {
    const pluginSkill = {
      id: 'skill-plugin-session-1',
      name: 'session-plugin',
      displayName: 'Session Plugin',
      description: 'Plugin skill used in session disable tests',
      sourceType: 'plugin' as const,
      config: { type: 'plugin' as const, pluginPath: '/plugins/session-plugin' },
      enabled: true,
      builtIn: false,
      validationStatus: 'valid' as const,
      createdAt: Date.now(),
    };

    const mcpSkill = {
      id: 'skill-mcp-session-1',
      name: 'session-mcp',
      displayName: 'Session MCP',
      description: 'MCP skill used in session disable tests',
      sourceType: 'mcp_server' as const,
      config: { type: 'mcp_server' as const, appMcpServerId: 'mcp-session-uuid' },
      enabled: true,
      builtIn: false,
      validationStatus: 'valid' as const,
      createdAt: Date.now(),
    };

    const builtinSkill = {
      id: 'skill-builtin-session-1',
      name: 'session-builtin',
      displayName: 'Session Builtin',
      description: 'Builtin skill used in session disable tests',
      sourceType: 'builtin' as const,
      config: { type: 'builtin' as const, commandName: 'session-builtin' },
      enabled: true,
      builtIn: true,
      validationStatus: 'valid' as const,
      createdAt: Date.now(),
    };

    const mockSessionMcpServer = {
      id: 'mcp-session-uuid',
      name: 'session-mcp-server',
      sourceType: 'stdio' as const,
      command: 'npx',
      args: ['-y', 'session-mcp'],
      enabled: true,
    };

    it('excludes a plugin skill listed in tools.disabledSkills', async () => {
      mockSession.config.tools = { disabledSkills: [pluginSkill.id] };
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [pluginSkill]),
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      expect(options.plugins).toBeUndefined();
    });

    it('excludes a builtin skill listed in tools.disabledSkills', async () => {
      mockSession.config.tools = { disabledSkills: [builtinSkill.id] };
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [builtinSkill]),
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      expect(options.plugins).toBeUndefined();
    });

    it('excludes an mcp_server skill listed in tools.disabledSkills', async () => {
      mockSession.config.tools = { disabledSkills: [mcpSkill.id] };
      const mockAppMcpServerRepo = {
        get: mock(() => mockSessionMcpServer),
      };
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [mcpSkill]),
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
        appMcpServerRepo:
          mockAppMcpServerRepo as unknown as import('../../../../src/storage/repositories/app-mcp-server-repository').AppMcpServerRepository,
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      expect(options.mcpServers).toBeUndefined();
    });

    it('only filters skills whose IDs appear in the disable list', async () => {
      const otherPlugin = {
        ...pluginSkill,
        id: 'skill-plugin-session-other',
        name: 'other-session-plugin',
        config: { type: 'plugin' as const, pluginPath: '/plugins/other-session-plugin' },
      };
      mockSession.config.tools = { disabledSkills: [pluginSkill.id] };
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [pluginSkill, otherPlugin]),
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      expect(options.plugins).toEqual([{ type: 'local', path: '/plugins/other-session-plugin' }]);
    });

    it('is additive with skill overrides (explicit disable wins even when session list is empty)', async () => {
      mockSession.config.tools = { disabledSkills: [] };
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [pluginSkill]),
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
        skillOverrides: [{ skillId: pluginSkill.id, enabled: false }],
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      expect(options.plugins).toBeUndefined();
    });

    it('is a no-op when tools.disabledSkills is undefined', async () => {
      mockSession.config.tools = {};
      const mockSkillsManager = {
        getEnabledSkills: mock(() => [pluginSkill]),
      };
      const context: QueryOptionsBuilderContext = {
        session: mockSession,
        settingsManager: mockSettingsManager,
        skillsManager:
          mockSkillsManager as unknown as import('../../../../src/lib/skills-manager').SkillsManager,
      };
      const builder = new QueryOptionsBuilder(context);
      const options = await builder.build();

      expect(options.plugins).toEqual([{ type: 'local', path: '/plugins/session-plugin' }]);
    });
  });

  describe('regression: Skill, WebSearch, WebFetch tool availability (Task 7.1)', () => {
    beforeEach(() => {
      mockSession.type = 'space_chat';
    });

    it('coordinator mode allowedTools includes Skill, WebSearch, WebFetch', async () => {
      mockSession.config.coordinatorMode = true;
      mockSession.config.permissionMode = 'acceptEdits';
      const options = await new QueryOptionsBuilder(mockContext).build();
      expect(options.allowedTools).toContain('Skill');
      expect(options.allowedTools).toContain('WebSearch');
      expect(options.allowedTools).toContain('WebFetch');
    });
  });

  describe('always-on agent/agents propagation (room agents)', () => {
    const coderExplorerDef = {
      description: 'Read-only codebase explorer.',
      tools: ['Read', 'Grep', 'Glob', 'Bash'],
      model: 'inherit' as const,
      prompt: 'You are an Explorer Agent.',
    };
    const coderTesterDef = {
      description: 'Test writer and runner.',
      tools: ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob'],
      model: 'inherit' as const,
      prompt: 'You are a Tester Agent.',
    };
    const coderAgentDef = {
      description: 'Implementation agent.',
      tools: ['Task', 'TaskOutput', 'TaskStop', 'Read', 'Write', 'Edit', 'Bash'],
      model: 'inherit' as const,
      prompt: 'You are a Coder Agent.',
    };

    it('preserves config.agent exactly when coordinatorMode is off', async () => {
      mockSession.config.agent = 'Coder';
      mockSession.config.agents = {
        Coder: coderAgentDef,
        'coder-explorer': coderExplorerDef,
        'coder-tester': coderTesterDef,
      };
      mockSession.config.coordinatorMode = false;

      const options = await builder.build();

      expect(options.agent).toBe('Coder');
    });

    it('preserves config.agents map exactly when coordinatorMode is off', async () => {
      mockSession.config.agent = 'Coder';
      mockSession.config.agents = {
        Coder: coderAgentDef,
        'coder-explorer': coderExplorerDef,
        'coder-tester': coderTesterDef,
      };
      mockSession.config.coordinatorMode = false;

      const options = await builder.build();

      expect(Object.keys(options.agents!)).toEqual(['Coder', 'coder-explorer', 'coder-tester']);
      expect(options.agents!['Coder']).toEqual(coderAgentDef);
      expect(options.agents!['coder-explorer']).toEqual(coderExplorerDef);
      expect(options.agents!['coder-tester']).toEqual(coderTesterDef);
    });

    it('preserves config.agents when coordinatorMode is undefined (always-on default)', async () => {
      mockSession.config.agent = 'Coder';
      mockSession.config.agents = {
        Coder: coderAgentDef,
        'coder-explorer': coderExplorerDef,
        'coder-tester': coderTesterDef,
      };

      const options = await builder.build();

      expect(options.agent).toBe('Coder');
      expect(Object.keys(options.agents!)).toHaveLength(3);
      expect(options.agents!['coder-explorer']).toEqual(coderExplorerDef);
    });

    it('coordinatorMode ON overwrites room agent config with coordinator agents', async () => {
      mockSession.config.agent = 'Coder';
      mockSession.config.agents = {
        Coder: coderAgentDef,
        'coder-explorer': coderExplorerDef,
      };
      mockSession.config.coordinatorMode = true;

      const options = await builder.build();

      expect(options.agent).toBe('Coordinator');
      expect(options.agents!['Coordinator']).toBeDefined();
      expect(options.agents!['Debugger']).toBeDefined();
      expect(options.agents!['Coder']).toBeDefined();
    });

    it('coordinatorMode ON merges room custom agents into coordinator agents map', async () => {
      mockSession.config.agents = {
        'my-custom': { description: 'Custom agent', prompt: 'Custom.' },
      };
      mockSession.config.coordinatorMode = true;

      const options = await builder.build();

      expect(options.agent).toBe('Coordinator');
      expect(options.agents!['my-custom']).toBeDefined();
      expect(options.agents!['Coordinator']).toBeDefined();
      expect(options.agents!['Coder']).toBeDefined();
    });

    it('worktree isolation is in system prompt but NOT injected into room agent sub-agents', async () => {
      mockSession.config.agent = 'Coder';
      mockSession.config.agents = {
        Coder: coderAgentDef,
        'coder-explorer': coderExplorerDef,
        'coder-tester': coderTesterDef,
      };
      mockSession.worktree = {
        worktreePath: '/worktree/path',
        mainRepoPath: '/main/repo',
        branch: 'task/my-task',
      };
      const newBuilder = new QueryOptionsBuilder({
        session: mockSession,
        settingsManager: mockSettingsManager,
      });

      const options = await newBuilder.build();

      const systemPrompt = options.systemPrompt as { append?: string };
      expect(systemPrompt.append).toContain('Git Worktree Isolation');

      expect((options.agents!['coder-explorer'] as { prompt: string }).prompt).toBe(
        coderExplorerDef.prompt
      );
      expect((options.agents!['coder-tester'] as { prompt: string }).prompt).toBe(
        coderTesterDef.prompt
      );
    });

    it('coordinator mode injects worktree isolation into specialist agent prompts', async () => {
      mockSession.config.coordinatorMode = true;
      mockSession.worktree = {
        worktreePath: '/worktree/path',
        mainRepoPath: '/main/repo',
        branch: 'task/my-task',
      };
      const newBuilder = new QueryOptionsBuilder({
        session: mockSession,
        settingsManager: mockSettingsManager,
      });

      const options = await newBuilder.build();

      const coderPrompt = (options.agents!['Coder'] as { prompt: string }).prompt;
      expect(coderPrompt).toContain('Git Worktree Isolation');

      const coordinatorPrompt = (options.agents!['Coordinator'] as { prompt: string }).prompt;
      expect(coordinatorPrompt).not.toContain('Git Worktree Isolation');
    });
  });
});

describe('liveThinkingUpdate', () => {
  it('turns a disabled config into a zero budget', () => {
    expect(liveThinkingUpdate({ thinking: { type: 'disabled' } }, 'off')).toEqual({
      maxThinkingTokens: 0,
      effortLevel: undefined,
      disableThinking: true,
    });
  });

  it('keeps an explicit budget', () => {
    expect(
      liveThinkingUpdate({ thinking: { type: 'enabled', budgetTokens: 16000 } }, 'medium')
        .maxThinkingTokens
    ).toBe(16000);
  });

  it('re-enables adaptive thinking with the level budget and passes effort through', () => {
    expect(liveThinkingUpdate({ thinking: { type: 'adaptive' }, effort: 'high' }, 'high')).toEqual({
      maxThinkingTokens: 24000,
      effortLevel: 'high',
      disableThinking: false,
    });
  });

  it('sends nothing when the provider omits thinking', () => {
    expect(liveThinkingUpdate({}, 'low')).toEqual({
      maxThinkingTokens: undefined,
      effortLevel: undefined,
      disableThinking: undefined,
    });
  });
});
