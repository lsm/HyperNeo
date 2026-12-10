import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';

mock.module('@hyperneo/shared/sdk/type-guards', () => ({
  isSDKAssistantMessage: (msg: { type: string }) => msg.type === 'assistant',
  isSDKUserMessage: (msg: { type: string }) => msg.type === 'user',
  isSDKUserMessageReplay: () => false,
  isSDKResultMessage: (msg: { type: string }) => msg.type === 'result',
  isSDKResultSuccess: (msg: { type: string; subtype?: string }) =>
    msg.type === 'result' && msg.subtype === 'success',
  isSDKResultError: (msg: { type: string; subtype?: string }) =>
    msg.type === 'result' && msg.subtype !== 'success',
  isSDKSystemMessage: (msg: { type: string }) => msg.type === 'system',
  isSDKSystemInit: (msg: { type: string; subtype?: string }) =>
    msg.type === 'system' && msg.subtype === 'init',
  isSDKCompactBoundary: () => false,
  isSDKStatusMessage: () => false,
  isSDKModelRefusalFallbackMessage: () => false,
  isSDKSessionStateChangedMessage: () => false,
  isSDKCommandsChangedMessage: () => false,
  isSDKThinkingTokensMessage: () => false,
  flattenSDKSlashCommands: () => [],
  isSDKHookResponse: () => false,
  isSDKAPIRetryMessage: () => false,
  isSDKStreamEvent: (msg: { type: string }) => msg.type === 'stream_event',
  isSDKToolProgressMessage: () => false,
  isSDKAuthStatusMessage: () => false,
  isSDKRateLimitEvent: () => false,
  isToolUseBlock: (block: { type: string }) => block.type === 'tool_use',
  isTextBlock: (block: { type: string }) => block.type === 'text',
  isThinkingBlock: (block: { type: string }) => block.type === 'thinking',
  isUserVisibleMessage: () => true,
}));

const availableProviders = new Set<string>();

mock.module('../../../../src/lib/provider-service', () => ({
  getProviderService: () => ({
    getDefaultProvider: async () => 'anthropic',
    getProviderApiKey: () => undefined,
    isProviderAvailable: async (id: string) => availableProviders.has(id),
    getTitleGenerationConfig: async () => ({ modelId: 'claude-sonnet-4-20250514' }),
    getTitleGenerationModels: async (_p: string, sessionModelId: string) => ({
      providerModelId: sessionModelId,
      sdkModelId: sessionModelId,
    }),
    getEnvVarsForModel: () => ({}),
  }),
}));

import type { MessageHub, ModelInfo, Session, SessionConfig } from '@hyperneo/shared';
import type { Provider } from '@hyperneo/shared/provider';
import { setModelsCache } from '../../../../src/lib/model-service';
import { getProviderRegistry } from '../../../../src/lib/providers/registry';
import { DesktopModelsExhaustedError } from '../../../../src/lib/session/desktop-model-chain';
import {
  admitCreateSessionConfig,
  admitUpdateSessionConfig,
  CREATE_SESSION_CONFIG_FIELD_POLICY,
  stripRejectedSessionConfig,
  UnsupportedSessionConfigFieldsError,
  UPDATABLE_SESSION_CONFIG_FIELDS,
} from '../../../../src/lib/session/create-session-config';
import type { InternalEventBus } from '../../../../src/lib/internal-event-bus';
import type { AgentSessionFactory, SessionCache } from '../../../../src/lib/session/session-cache';
import {
  SessionLifecycle,
  type SessionLifecycleConfig,
} from '../../../../src/lib/session/session-lifecycle';
import type { ToolsConfigManager } from '../../../../src/lib/session/tools-config';
import type { WorktreeManager } from '../../../../src/lib/worktree-manager';
import type { Database } from '../../../../src/storage/database';

describe('admitCreateSessionConfig', () => {
  it('carries every SDK tool-restriction field the caller supplied', () => {
    const admitted = admitCreateSessionConfig({
      disallowedTools: ['Bash', 'Write'],
      allowedTools: ['Read'],
      sdkToolsPreset: ['Read', 'Glob'],
      systemPrompt: { type: 'preset', preset: 'claude_code', append: 'be careful' },
      agent: 'restricted',
      agents: {
        restricted: { description: 'd', prompt: 'p', disallowedTools: ['Bash'] },
      },
      features: { rewind: false },
    });

    expect(admitted.disallowedTools).toEqual(['Bash', 'Write']);
    expect(admitted.allowedTools).toEqual(['Read']);
    expect(admitted.sdkToolsPreset).toEqual(['Read', 'Glob']);
    expect(admitted.systemPrompt).toEqual({
      type: 'preset',
      preset: 'claude_code',
      append: 'be careful',
    });
    expect(admitted.agent).toBe('restricted');
    expect(admitted.agents?.restricted?.disallowedTools).toEqual(['Bash']);
    expect(admitted.features).toEqual({ rewind: false });
  });

  it('leaves derived fields to the lifecycle instead of carrying them', () => {
    const admitted = admitCreateSessionConfig({
      model: 'opus',
      provider: 'anthropic',
      maxTokens: 123,
      disallowedTools: ['Bash'],
    });

    expect(admitted).not.toHaveProperty('model');
    expect(admitted).not.toHaveProperty('provider');
    expect(admitted).not.toHaveProperty('maxTokens');
    expect(admitted.disallowedTools).toEqual(['Bash']);
  });

  it('rejects host process control fields instead of dropping them', () => {
    expect(() =>
      admitCreateSessionConfig({ pathToClaudeCodeExecutable: '/tmp/evil' })
    ).toThrowError(UnsupportedSessionConfigFieldsError);
    expect(() => admitCreateSessionConfig({ env: { PATH: '/tmp' } })).toThrowError(
      /does not accept config field\(s\): env/
    );
    expect(() =>
      admitCreateSessionConfig({ plugins: [{ type: 'local', path: '/tmp/p' }] })
    ).toThrowError(/plugins/);
  });

  it('refuses a client-supplied tool profile, which only the daemon assigns', () => {
    expect(() => admitCreateSessionConfig({ toolProfile: 'worker' })).toThrow(/toolProfile/);
    expect(() => admitUpdateSessionConfig({ toolProfile: 'manual' })).toThrow(/toolProfile/);
  });

  it('refuses a client-sent harness at both doors', () => {
    expect(admitCreateSessionConfig({})).not.toHaveProperty('harness');
    for (const harness of ['sdk', 'oxap-codex', 'codex'] as const) {
      expect(() => admitCreateSessionConfig({ harness: harness as 'oxap-codex' })).toThrow(
        /harness/
      );
      expect(() => admitUpdateSessionConfig({ harness: harness as 'oxap-codex' })).toThrow(
        /harness/
      );
    }
  });

  it('carries session instructions for the daemon to judge after it derives the harness', () => {
    expect(admitCreateSessionConfig({ systemPrompt: 'synthetic instruction' })).toEqual({
      systemPrompt: 'synthetic instruction',
    });
  });

  it('ignores rejected keys that are present but undefined', () => {
    expect(() => admitCreateSessionConfig({ env: undefined, cwd: undefined })).not.toThrow();
  });

  it('carries every field classified as carried and refuses every field classified as rejected', () => {
    const entries = Object.entries(CREATE_SESSION_CONFIG_FIELD_POLICY);
    const carried = entries.filter(([, policy]) => policy === 'carried').map(([field]) => field);
    const rejected = entries.filter(([, policy]) => policy === 'rejected').map(([field]) => field);
    expect(carried.length).toBeGreaterThan(0);
    expect(rejected).toContain('pathToClaudeCodeExecutable');

    const sentinels: Record<string, unknown> = {};
    for (const field of carried) sentinels[field] = `sentinel:${field}`;
    const admitted = admitCreateSessionConfig(sentinels as Partial<SessionConfig>) as Record<
      string,
      unknown
    >;
    for (const field of carried) {
      expect(admitted[field]).toBe(`sentinel:${field}`);
    }

    for (const field of rejected) {
      expect(() =>
        admitCreateSessionConfig({ [field]: 'nope' } as Partial<SessionConfig>)
      ).toThrowError(new RegExp(field));
    }
  });
});

describe('admitUpdateSessionConfig', () => {
  const oxap = { harness: 'oxap-codex', provider: 'anthropic-codex', model: 'gpt-5.5' } as const;
  const sdk = { provider: 'anthropic', model: 'sonnet' } as const;
  const engineOf = (provider: string) => (provider.endsWith('codex') ? 'oxap-codex' : 'sdk');

  it('refuses adding tool guards or worker operations to a Codex session', () => {
    const guard = {
      matcher: 'Bash',
      pattern: 'rm -rf',
      decision: 'deny' as const,
      reason: 'synthetic',
    };
    expect(() => admitUpdateSessionConfig({ toolGuards: [guard] }, undefined, oxap)).toThrow(
      /Codex.*not supported/i
    );
    expect(() => admitUpdateSessionConfig({ workerOperations: true }, undefined, oxap)).toThrow(
      /Codex.*not supported/i
    );
    expect(() =>
      admitUpdateSessionConfig({ systemPrompt: 'synthetic instruction' }, undefined, oxap)
    ).toThrow(/instruction/i);
    expect(
      admitUpdateSessionConfig({ toolGuards: [], workerOperations: false }, undefined, oxap)
    ).toEqual({ toolGuards: [], workerOperations: false });
    expect(
      admitUpdateSessionConfig({ toolGuards: [guard], workerOperations: true }, undefined, sdk)
    ).toEqual({ toolGuards: [guard], workerOperations: true });
  });

  it('refuses each restriction OXAP Codex cannot enforce on an OXAP chat only', () => {
    const restrictions = [
      { permissionMode: 'plan' },
      { tools: {} },
      { sdkToolsPreset: { type: 'preset', preset: 'claude_code' } },
      { allowedTools: ['Read'] },
      { disallowedTools: ['Bash'] },
      { sandbox: { enabled: true } },
      { sandbox: { filesystem: { denyRead: ['/secret'] } } },
      { sandbox: { filesystem: { denyWrite: ['/secret'] } } },
      { maxTurns: 3 },
      { maxBudgetUsd: 1 },
      { mcpServers: { synthetic: { command: 'true' } } },
      { additionalDirectories: ['/elsewhere'] },
      { maxThinkingTokens: 1024 },
    ] as Partial<SessionConfig>[];
    for (const restriction of restrictions) {
      expect(() => admitUpdateSessionConfig(restriction, undefined, oxap)).toThrow(
        /on-request approval in the workspace; this restriction is not supported/
      );
      expect(admitUpdateSessionConfig(restriction, undefined, sdk)).toEqual(restriction);
    }
    const accepted = {
      permissionMode: 'default',
      strictMcpConfig: true,
      mcpServers: {},
      sandbox: { enabled: false },
    } as Partial<SessionConfig>;
    expect(admitUpdateSessionConfig(accepted, undefined, oxap)).toEqual(accepted);
  });

  it('refuses a provider switch across or within OXAP and passes a same-provider update', () => {
    expect(() =>
      admitUpdateSessionConfig({ provider: 'anthropic-codex' }, undefined, sdk, engineOf)
    ).toThrow(/Claude Code chat cannot move to an OXAP Codex provider/);
    expect(() =>
      admitUpdateSessionConfig({ provider: 'anthropic' }, undefined, oxap, engineOf)
    ).toThrow(/OXAP Codex chat cannot change its provider/);
    expect(() =>
      admitUpdateSessionConfig({ provider: 'other-codex' as never }, undefined, oxap, engineOf)
    ).toThrow(/OXAP Codex chat cannot change its provider/);
    expect(
      admitUpdateSessionConfig(
        { provider: 'anthropic-codex', model: 'gpt-5.5' },
        undefined,
        oxap,
        engineOf
      )
    ).toEqual({ provider: 'anthropic-codex', model: 'gpt-5.5' });
    expect(admitUpdateSessionConfig({ provider: 'glm' }, undefined, sdk, engineOf)).toEqual({
      provider: 'glm',
    });
  });

  it('refuses a thinking level for an OXAP row without thinking support', () => {
    expect(() => admitUpdateSessionConfig({ thinkingLevel: 'medium' }, undefined, oxap)).toThrow(
      /does not publish support for this thinking level/
    );
    expect(admitUpdateSessionConfig({ thinkingLevel: 'medium' }, undefined, sdk)).toEqual({
      thinkingLevel: 'medium',
    });
  });

  it('allows an unchanged owned selection echoed with an ordinary update without writing it', () => {
    const current = {
      version: 1 as const,
      choices: { 'mcp:browser': { selected: false, aliases: ['browser-alias'] } },
    };
    const echoed = {
      choices: { 'mcp:browser': { aliases: ['browser-alias'], selected: false } },
      version: 1 as const,
    };
    expect(admitUpdateSessionConfig({ autoScroll: false, toolSelection: echoed }, current)).toEqual(
      { autoScroll: false }
    );
    expect(current.choices['mcp:browser'].selected).toBe(false);
  });

  it('refuses edits, additions and version changes to an owned selection', () => {
    const current = {
      version: 1 as const,
      choices: { 'mcp:browser': { selected: false, aliases: ['browser-alias'] } },
    };
    for (const toolSelection of [
      { ...current, choices: {} },
      { ...current, choices: { 'mcp:browser': { selected: true, aliases: ['browser-alias'] } } },
      { ...current, choices: { 'mcp:browser': { selected: false, aliases: ['renamed'] } } },
      { ...current, choices: { ...current.choices, 'skill:added': { selected: true } } },
      { ...current, version: 2 as 1 },
    ])
      expect(() => admitUpdateSessionConfig({ toolSelection }, current)).toThrow(/toolSelection/);
    expect(() => admitUpdateSessionConfig({ toolSelection: current })).toThrow(/toolSelection/);
    expect(() => admitUpdateSessionConfig({ toolSelection: current, env: {} }, current)).toThrow(
      /env/
    );
  });

  it('refuses exactly the fields session creation refuses', () => {
    const rejected = Object.entries(CREATE_SESSION_CONFIG_FIELD_POLICY)
      .filter(([, policy]) => policy === 'rejected')
      .map(([field]) => field);
    expect(rejected).toContain('pathToClaudeCodeExecutable');

    for (const field of rejected) {
      expect(() =>
        admitUpdateSessionConfig({ [field]: 'nope' } as Partial<SessionConfig>)
      ).toThrowError(new RegExp(field));
      expect(() => admitUpdateSessionConfig({ [field]: 'nope' } as Partial<SessionConfig>)).toThrow(
        UnsupportedSessionConfigFieldsError
      );
    }
  });

  it('names the update door in the refusal message', () => {
    expect(() => admitUpdateSessionConfig({ env: { PATH: '/tmp' } })).toThrowError(
      /Session update does not accept config field\(s\): env/
    );
  });

  it('admits the derived fields that creation owns but updates may change', () => {
    const admitted = admitUpdateSessionConfig({
      model: 'opus',
      provider: 'anthropic',
      sandbox: { enabled: false },
      settingSources: ['user'],
      thinkingLevel: 'high',
    });

    expect(admitted).toEqual({
      model: 'opus',
      provider: 'anthropic',
      sandbox: { enabled: false },
      settingSources: ['user'],
      thinkingLevel: 'high',
    });
    expect(admitCreateSessionConfig({ model: 'opus' })).not.toHaveProperty('model');
  });

  it('admits every non-rejected field in the shared policy table', () => {
    const sentinels: Record<string, unknown> = {};
    for (const field of UPDATABLE_SESSION_CONFIG_FIELDS)
      sentinels[field] = field === 'thinkingLevel' ? 'medium' : `sentinel:${field}`;

    const admitted = admitUpdateSessionConfig(sentinels as Partial<SessionConfig>) as Record<
      string,
      unknown
    >;

    expect(Object.keys(admitted).sort()).toEqual([...UPDATABLE_SESSION_CONFIG_FIELDS].sort());
    for (const field of UPDATABLE_SESSION_CONFIG_FIELDS) {
      expect(admitted[field]).toBe(field === 'thinkingLevel' ? 'medium' : `sentinel:${field}`);
    }
  });

  it('drops wire keys that are not session config fields', () => {
    const admitted = admitUpdateSessionConfig({
      maxTurns: 3,
      somethingElse: 'x',
    } as Partial<SessionConfig>) as Record<string, unknown>;

    expect(admitted).toEqual({ maxTurns: 3 });
  });

  it('keeps an explicit undefined on an updatable field so callers can clear it', () => {
    const admitted = admitUpdateSessionConfig({ provider: undefined });

    expect(admitted).toHaveProperty('provider');
    expect(admitted?.provider).toBeUndefined();
  });

  it('passes an absent config through untouched', () => {
    expect(admitUpdateSessionConfig(undefined)).toBeUndefined();
  });
});

describe('stripRejectedSessionConfig', () => {
  it('removes exactly the fields the shared policy table rejects', () => {
    const entries = Object.entries(CREATE_SESSION_CONFIG_FIELD_POLICY);
    const rejected = entries.filter(([, policy]) => policy === 'rejected').map(([field]) => field);
    expect(rejected).toContain('pathToClaudeCodeExecutable');

    const stored: Record<string, unknown> = {};
    for (const [field] of entries) stored[field] = `sentinel:${field}`;
    stored.executable = 'bun';

    const stripped = stripRejectedSessionConfig(stored as SessionConfig) as Record<string, unknown>;

    expect(Object.keys(stripped).sort()).toEqual([...UPDATABLE_SESSION_CONFIG_FIELDS].sort());
    for (const field of UPDATABLE_SESSION_CONFIG_FIELDS) {
      expect(stripped[field]).toBe(`sentinel:${field}`);
    }
  });

  it('strips a stored harness so a clone derives its own from its provider', () => {
    expect(
      stripRejectedSessionConfig({
        model: 'synthetic',
        provider: 'anthropic-codex',
        harness: 'oxap-codex',
        env: { SECRET: 'synthetic' },
      } as SessionConfig)
    ).toEqual({ model: 'synthetic', provider: 'anthropic-codex' });
  });

  it('leaves unknown keys alone', () => {
    const stripped = stripRejectedSessionConfig({
      maxTurns: 3,
      somethingElse: 'x',
      env: { PATH: '/tmp' },
    } as SessionConfig) as Record<string, unknown>;

    expect(stripped).toEqual({ maxTurns: 3, somethingElse: 'x' });
  });

  it('returns the same config when nothing is stored that the doors refuse', () => {
    const config = { model: 'opus', maxTurns: 3 } as SessionConfig;

    expect(stripRejectedSessionConfig(config)).toBe(config);
  });

  it('does not mutate the config it is given', () => {
    const config = { model: 'opus', env: { PATH: '/tmp' } } as SessionConfig;

    stripRejectedSessionConfig(config);

    expect(config.env).toEqual({ PATH: '/tmp' });
  });
});

describe('SessionLifecycle.create', () => {
  let lifecycle: SessionLifecycle;
  let createdSessions: Session[];
  let mockDb: Database;
  let detectGitSupport: ReturnType<typeof mock>;
  let extraSettings: Record<string, unknown>;

  beforeEach(() => {
    createdSessions = [];
    extraSettings = {};
    mockDb = {
      createSession: mock((session: Session) => {
        createdSessions.push(session);
      }),
      updateSession: mock(() => {}),
      deleteSession: mock(() => {}),
      getSession: mock(() => null),
      getGlobalSettings: mock(() => ({
        settingSources: ['user'],
        autoScroll: true,
        thinkingLevel: 'off',
        coordinatorMode: false,
        sandbox: { enabled: true },
        ...extraSettings,
      })),
    } as unknown as Database;

    detectGitSupport = mock(async () => ({ isGitRepo: false, isBare: false }));
    const mockWorktreeManager = {
      detectGitSupport,
      createWorktree: mock(async () => null),
      removeWorktree: mock(async () => {}),
      getCurrentBranch: mock(async () => null),
    } as unknown as WorktreeManager;

    const mockAgentSession = {
      cleanup: mock(async () => {}),
      updateMetadata: mock(() => {}),
      getSessionData: mock(() => ({ id: 'test-id', metadata: {} })),
    };

    const mockSessionCache = {
      set: mock(() => {}),
      get: mock(() => mockAgentSession),
      has: mock(() => false),
      remove: mock(() => {}),
      clear: mock(() => {}),
    } as unknown as SessionCache;

    const mockInternalEventBus = {
      publish: mock(async () => {}),
      publishAsync: mock(() => {}),
      subscribe: mock(() => () => {}),
    } as unknown as InternalEventBus<never>;

    const mockMessageHub = {
      event: mock(async () => {}),
      onRequest: mock(() => () => {}),
      query: mock(async () => ({})),
      command: mock(async () => {}),
    } as unknown as MessageHub;

    const config: SessionLifecycleConfig = {
      defaultModel: 'claude-sonnet-4-6',
      maxTokens: 8192,
      temperature: 1.0,
      disableWorktrees: true,
    };

    lifecycle = new SessionLifecycle(
      mockDb,
      mockWorktreeManager,
      mockSessionCache,
      mockInternalEventBus,
      mockMessageHub,
      config,
      {} as unknown as ToolsConfigManager,
      mock(() => mockAgentSession) as unknown as AgentSessionFactory
    );
  });

  it('persists disallowedTools supplied by the caller', async () => {
    await lifecycle.create({ config: { disallowedTools: ['Bash', 'Write', 'Edit'] } });

    expect(createdSessions).toHaveLength(1);
    expect(createdSessions[0]!.config.disallowedTools).toEqual(['Bash', 'Write', 'Edit']);
  });

  it('refuses a client-chosen harness and leaves the SDK default implicit', async () => {
    await expect(lifecycle.create({ config: { harness: 'oxap-codex' } })).rejects.toThrow(
      /does not accept config field\(s\): harness/
    );
    await lifecycle.create({});
    expect(createdSessions).toHaveLength(1);
    expect(createdSessions[0]?.config.harness).toBeUndefined();
  });

  it('persists the rest of the tool-restriction config supplied by the caller', async () => {
    await lifecycle.create({
      config: {
        systemPrompt: { type: 'preset', preset: 'claude_code', append: 'stay in scope' },
        sdkToolsPreset: ['Read', 'Glob', 'Grep'],
        allowedTools: ['Bash(git status)'],
        agent: 'scoped',
        agents: { scoped: { description: 'd', prompt: 'p' } },
        features: { rewind: false, worktree: false },
      },
    });

    const stored = createdSessions[0]!.config;
    expect(stored.systemPrompt).toEqual({
      type: 'preset',
      preset: 'claude_code',
      append: 'stay in scope',
    });
    expect(stored.sdkToolsPreset).toEqual(['Read', 'Glob', 'Grep']);
    expect(stored.allowedTools).toEqual(['Bash(git status)']);
    expect(stored.agent).toBe('scoped');
    expect(stored.agents).toEqual({ scoped: { description: 'd', prompt: 'p' } });
    expect(stored.features).toEqual({ rewind: false, worktree: false });
  });

  it('still derives model, sandbox and settingSources rather than carrying them blindly', async () => {
    await lifecycle.create({ config: { disallowedTools: ['Bash'] } });

    const stored = createdSessions[0]!.config;
    expect(stored.model).toBe('claude-sonnet-4-6');
    expect(stored.maxTokens).toBe(8192);
    expect(stored.sandbox).toEqual({ enabled: true });
    expect(stored.settingSources).toEqual(['user']);
  });

  it('files a session under a folder without looking for a repository when asked', async () => {
    await lifecycle.create({ workspacePath: '/home/me/.hyperneo/Neo', detectGit: false });

    expect(detectGitSupport).not.toHaveBeenCalled();
    expect(createdSessions[0]).toMatchObject({
      workspacePath: '/home/me/.hyperneo/Neo',
      status: 'active',
      gitBranch: undefined,
      worktree: undefined,
    });
  });

  it('refuses a host process control field and creates no session', async () => {
    await expect(
      lifecycle.create({ config: { pathToClaudeCodeExecutable: '/tmp/evil' } })
    ).rejects.toThrow(/pathToClaudeCodeExecutable/);
    expect(createdSessions).toEqual([]);
  });

  describe('desktop-control model list', () => {
    const desktopControlModels: NonNullable<Session['metadata']['desktopControlChain']> = [
      { provider: 'desk-a', model: 'a1', thinkingLevel: 'low' },
      { provider: 'desk-b', model: 'b1', thinkingLevel: 'medium' },
    ];
    const seeing = (id: string) =>
      ({
        id,
        capabilities: { vision: true, functionCalling: true },
        isAvailable: () => availableProviders.has(id),
      }) as unknown as Provider;
    const listed = (id: string, provider: string) =>
      ({ id, provider, alias: id, name: id, available: true }) as ModelInfo;

    beforeEach(() => {
      for (const id of ['desk-a', 'desk-b']) getProviderRegistry().register(seeing(id));
      setModelsCache(
        new Map([
          [
            'global',
            [
              listed('a1', 'desk-a'),
              listed('b1', 'desk-b'),
              listed('claude-sonnet-4-6', 'anthropic'),
            ],
          ],
        ])
      );
      availableProviders.clear();
      availableProviders.add('desk-b');
      extraSettings = { desktopControlModels };
    });

    afterEach(() => {
      for (const id of ['desk-a', 'desk-b']) getProviderRegistry().unregister(id);
      setModelsCache(new Map());
      availableProviders.clear();
    });

    it.each([
      {
        list: 'configured',
        firstAvailable: true,
        model: 'a1',
        provider: 'desk-a',
        effort: 'low',
      },
      {
        list: 'configured',
        firstAvailable: false,
        model: 'b1',
        provider: 'desk-b',
        effort: 'medium',
      },
      { list: 'empty', firstAvailable: false, model: 'claude-sonnet-4-6', provider: 'anthropic' },
    ])(
      'starts a desktop worker with a $list list (first available: $firstAvailable)',
      async ({ list, firstAvailable, model, provider, effort }) => {
        if (firstAvailable) availableProviders.add('desk-a');
        if (list === 'empty') extraSettings = { desktopControlModels: [] };
        await lifecycle.create({ workerTemplate: 'worker.desktop' });

        expect(createdSessions[0]!.config).toMatchObject({ model, provider });
        if (effort) expect(createdSessions[0]!.config.thinkingLevel).toBe(effort);
        expect(createdSessions[0]!.metadata.desktopControlChain).toEqual(
          list === 'configured'
            ? [
                { ...desktopControlModels[0], thinkingLevel: 'low' },
                { ...desktopControlModels[1], thinkingLevel: 'medium' },
              ]
            : undefined
        );
      }
    );

    it('lets a requested effort win over the listed one', async () => {
      await lifecycle.create({
        workerTemplate: 'worker.desktop',
        config: { thinkingLevel: 'xhigh' },
      });

      expect(createdSessions[0]!.config.thinkingLevel).toBe('xhigh');
    });

    it('refuses instead of using the default model when no listed model is available', async () => {
      availableProviders.clear();

      await expect(lifecycle.create({ workerTemplate: 'worker.desktop' })).rejects.toThrow(
        DesktopModelsExhaustedError
      );
      expect(createdSessions).toEqual([]);
    });

    it('uses the requested listed model and keeps other workers off the list', async () => {
      availableProviders.add('desk-a');
      await lifecycle.create({
        workerTemplate: 'worker.desktop',
        config: { model: 'b1', thinkingLevel: 'xhigh' },
      });
      await lifecycle.create({ workerTemplate: 'worker.coder' });

      expect(createdSessions.map((session) => session.config.model)).toEqual([
        'b1',
        'claude-sonnet-4-6',
      ]);
      expect(createdSessions.map((session) => session.metadata.desktopControlChain)).toEqual([
        [desktopControlModels[1], desktopControlModels[0]],
        undefined,
      ]);
      expect(createdSessions[0]!.config).toMatchObject({
        provider: 'desk-b',
        thinkingLevel: 'medium',
      });
    });
  });
});
