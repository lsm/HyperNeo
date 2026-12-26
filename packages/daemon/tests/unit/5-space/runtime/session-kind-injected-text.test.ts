import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session, Space, SpaceWorkflow } from '@hyperneo/shared';
import type { McpServerConfig } from '@hyperneo/shared/sdk';
import { AgentSession } from '../../../../src/lib/agent/agent-session.ts';
import {
  QueryOptionsBuilder,
  type QueryOptionsBuilderContext,
} from '../../../../src/lib/agent/query-options-builder.ts';
import { createCustomAgentInit } from '../../../../../space/src/agents/custom-agent.ts';
import { buildCustomAgentTaskMessage } from '../../../../../space/src/agents/task-message.ts';
import { operationsCapabilityContribution } from '../../../../src/lib/operations/door-briefing.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';
import { buildAgentSessionConfig } from '../../../../../space/src/session-resolution/agent-session-config.ts';
import type { SessionManager } from '../../../../src/lib/session/session-manager.ts';
import type { SettingsManager } from '../../../../src/lib/settings-manager.ts';
import type { SpaceManager } from '../../../../../space/src/managers/space-manager.ts';
import type { SpaceWorkflowManager } from '../../../../../space/src/workflows/workflow-manager.ts';
import {
  SpaceRuntimeService,
  type SpaceRuntimeServiceConfig,
} from '../../../../../space/src/runtime/space-runtime-service.ts';
import { assembleSessionBriefing } from '../../../../src/lib/briefings/assemble-session-briefing.ts';
import type {
  AuthoredCapabilityContribution,
  ScopeContribution,
} from '../../../../src/lib/briefings/contribution.ts';
import { spaceScopeContribution } from '../../../../../space/src/runtime/space-scope-contribution.ts';
import { createSpaceScopeResolver } from '../../../../../space/src/runtime/space-scope-resolver.ts';
import {
  isBuiltInMcpServer,
  isBuiltInMcpServerName,
  OPERATIONS_MCP_SERVER_NAME,
  reservedMcpRenameSource,
} from '../../../../src/lib/mcp/built-in-servers.ts';
import { AgentMemoryRepository } from '../../../../../space/src/storage/agent-memory-repository.ts';
import { DirectTaskExecutionRepository } from '../../../../../space/src/storage/direct-task-execution-repository.ts';
import type { NodeExecutionRepository } from '../../../../../space/src/storage/node-execution-repository.ts';
import type { SpaceTaskRepository } from '../../../../../space/src/storage/space-task-repository.ts';
import type { SpaceWorkflowRunRepository } from '../../../../../space/src/storage/space-workflow-run-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { createTestDb, createTestInternalEventBus } from '../../../helpers/database.ts';
import { Database as BunDatabase } from '../../../../src/storage/sqlite-compat';
import {
  makeSessionKindLongHorizonAgent,
  makeSessionKindNodeExecution,
  makeSessionKindPolicyContext,
  makeSessionKindTask,
  makeSessionOfKind,
  SESSION_KIND_AGENT_ID,
  SESSION_KIND_SPACE_ID,
  SESSION_KINDS,
  type SessionKind,
  sessionIdForKind,
} from '../../helpers/session-kinds.ts';

const SPACE_NAME = 'Session Kinds Space';
const SPACE_INSTRUCTIONS = 'Ship the smallest slice that stands alone.';
const SPACE_BACKGROUND = 'The board is the record of truth.';
const CARD_AGENT_INSTRUCTIONS = 'Triage the board and keep every task honest.';
const WORKER_AGENT_INSTRUCTIONS = 'Implement the task and open exactly one PR.';
const WORKSPACE_PATH = '/tmp/session-kinds-ws';

const OPERATIONS_CONTRIBUTION = operationsCapabilityContribution({
  type: 'sdk',
  name: 'hyperneo-operations',
  instance: {} as McpServer,
});

const SPACE: Space = {
  id: SESSION_KIND_SPACE_ID,
  slug: 'session-kinds',
  workspacePath: WORKSPACE_PATH,
  name: SPACE_NAME,
  description: '',
  backgroundContext: SPACE_BACKGROUND,
  instructions: SPACE_INSTRUCTIONS,
  sessionIds: [],
  status: 'active',
  createdAt: Date.now(),
  updatedAt: Date.now(),
};

const WORKFLOW: SpaceWorkflow = {
  id: 'workflow-kinds-1',
  spaceId: SESSION_KIND_SPACE_ID,
  name: 'Coder owned',
  handle: 'coder-owned',
  description: '',
  instructions: 'Every handoff carries a PR url.',
  nodes: [
    { id: 'node-kinds-1', name: 'coder', agentName: 'coder' },
    { id: 'node-kinds-2', name: 'reviewer', agentName: 'reviewer' },
  ],
  channels: [{ from: 'coder', to: 'reviewer', label: 'hand off the PR' }],
  hooks: [],
  createdAt: Date.now(),
  updatedAt: Date.now(),
} as unknown as SpaceWorkflow;

const TEXT_MARKERS: ReadonlyArray<readonly [string, string]> = [
  ['space-identity', `the Space "${SPACE_NAME}" (id: ${SESSION_KIND_SPACE_ID})`],
  ['card-agent-role', 'Your role in it is the Space agent "Card Agent".'],
  [
    'workflow-worker-role',
    'Your role in it is a worker session running one node of a Space workflow for an assigned task.',
  ],
  [
    'direct-task-worker-role',
    'Your role in it is a worker session running one assigned Space task directly, outside any workflow.',
  ],
  ['operations-door-tool', 'mcp__hyperneo-operations__invoke'],
  ['operations-discovery', 'Check the full catalog before concluding that a capability is missing'],
  ['agent-memory-briefing', '### Space Memory'],
  ['db-query-briefing', '### Reading the Database'],
  ['space-standing-instructions', SPACE_INSTRUCTIONS],
  ['space-background-context', SPACE_BACKGROUND],
  ['card-agent-instructions', CARD_AGENT_INSTRUCTIONS],
  ['owner-review-contract', 'Goal Ownership & Outcome Review Contract'],
  ['scheduling-guardrail', 'Scheduling & Task Systems'],
  ['worker-agent-instructions', WORKER_AGENT_INSTRUCTIONS],
  ['task-heading', '## Your Task #1'],
  ['runtime-location', '- Worktree: /tmp/session-kinds-ws'],
  ['workflow-role', `- Workflow: ${WORKFLOW.name}`],
  ['workflow-standing-instructions', 'Every handoff carries a PR url.'],
];

function markersIn(text: string): string[] {
  return TEXT_MARKERS.filter(([, fragment]) => text.includes(fragment)).map(([name]) => name);
}

type BuiltSystemPrompt =
  string | { type?: string; preset?: string; append?: string; prompt?: string } | undefined | null;

function describeSystemPrompt(prompt: BuiltSystemPrompt): { shape: string; says: string[] } {
  if (prompt === undefined || prompt === null) return { shape: 'none', says: [] };
  if (typeof prompt === 'string') return { shape: 'plain-string', says: markersIn(prompt) };
  if (prompt.type === 'custom')
    return { shape: 'custom-prompt', says: markersIn(prompt.prompt ?? '') };
  if (prompt.preset === 'claude_code' && prompt.append === undefined) {
    return { shape: 'claude-code-preset', says: [] };
  }
  return { shape: 'claude-code-preset+append', says: markersIn(prompt.append ?? '') };
}

function cardAgent() {
  return makeSessionKindLongHorizonAgent({
    instructions: CARD_AGENT_INSTRUCTIONS,
    model: 'claude-sonnet-4-6',
    provider: 'anthropic',
  });
}

function workerAgent() {
  return makeSessionKindLongHorizonAgent({
    id: 'agent-worker-kinds-1',
    displayName: 'Coder',
    handle: 'coder',
    instructions: WORKER_AGENT_INSTRUCTIONS,
    model: 'claude-sonnet-4-6',
    provider: 'anthropic',
  });
}

function makeRecordingAgentSession(session: Session): AgentSession {
  return {
    mergeRuntimeMcpServers: (servers: Record<string, McpServerConfig>) => {
      session.config = {
        ...session.config,
        mcpServers: { ...(session.config?.mcpServers ?? {}), ...servers },
      };
    },
    setRuntimeMcpServers: () => {},
    setOperationRegistryProvider: () => {},
    ensureOperationRegistryProvider: () => {},
    setCallerScopeResolver: () => {},
    setSpaceScopeResolver: () => {},
    setAttachedCapabilities: () => {},
    setRuntimeSystemPrompt: () => {},
    updateConfig: async (updates: Partial<Session['config']>) => {
      session.config = { ...session.config, ...updates };
    },
    getSessionData: () => session,
  } as unknown as AgentSession;
}

function makeCapabilityRecordingAgentSession(session: Session): {
  agentSession: AgentSession;
  capabilities: AuthoredCapabilityContribution[];
} {
  const capabilities: AuthoredCapabilityContribution[] = [];
  const agentSession = makeRecordingAgentSession(session);
  (
    agentSession as unknown as {
      setAttachedCapabilities: (given: readonly AuthoredCapabilityContribution[]) => void;
    }
  ).setAttachedCapabilities = (given) => {
    capabilities.length = 0;
    capabilities.push(...given);
  };
  return { agentSession, capabilities };
}

function scopeFor(kind: SessionKind, session: Session): ScopeContribution | undefined {
  return createSpaceScopeResolver({
    ...makeSessionKindPolicyContext(kind),
    getSession: (id) => (id === session.id ? session : null),
    getSpace: (id) => (id === SPACE.id ? SPACE : null),
  })(session.id);
}

function briefingFor(
  kind: SessionKind,
  session: Session,
  capabilities: readonly AuthoredCapabilityContribution[] = []
): string | undefined {
  const scope = scopeFor(kind, session);
  if (!scope) return undefined;
  return assembleSessionBriefing({
    scope: [scope],
    capabilities: [OPERATIONS_CONTRIBUTION, ...capabilities],
  }).text;
}

function seedCreationConfig(kind: SessionKind, session: Session): void {
  if (kind === 'workflow_worker') {
    const init = createCustomAgentInit({
      customAgent: workerAgent(),
      task: makeSessionKindTask(),
      workflowRun: null,
      workflow: WORKFLOW,
      space: SPACE,
      sessionId: session.id,
      workspacePath: WORKSPACE_PATH,
    });
    session.config = AgentSession.createSessionFromInit(init, 'claude-sonnet-4-6').config;
  }
  if (kind === 'direct_task_worker') {
    session.config = AgentSession.createSessionFromInit(
      {
        sessionId: session.id,
        title: 'Session kinds task',
        workspacePath: WORKSPACE_PATH,
        type: 'worker',
        context: { spaceId: SESSION_KIND_SPACE_ID, taskId: makeSessionKindTask().id },
      },
      'claude-sonnet-4-6'
    ).config;
  }
}

describe('session kind injected text', () => {
  let db: BunDatabase;
  let dbDir: string;
  let dbPath: string;
  let provenanceSpy: ReturnType<typeof spyOn>;
  let services: SpaceRuntimeService[];

  beforeEach(() => {
    db = new BunDatabase(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    dbDir = mkdtempSync(join(tmpdir(), 'hyperneo-session-text-'));
    dbPath = join(dbDir, 'scoped.db');
    const scoped = new BunDatabase(dbPath);
    scoped.close();
    provenanceSpy = spyOn(DirectTaskExecutionRepository.prototype, 'hasSessionProvenance');
    provenanceSpy.mockImplementation(
      (sessionId: string) => sessionId === sessionIdForKind('direct_task_worker')
    );
    services = [];
  });

  afterEach(async () => {
    for (const service of services) await service.stop();
    provenanceSpy.mockRestore();
    db.close();
    rmSync(dbDir, { recursive: true, force: true });
  });

  function buildService(kind: SessionKind, agentSession: AgentSession): SpaceRuntimeService {
    const execution = makeSessionKindNodeExecution();
    const sessionManager = {
      getCachedSession: () => agentSession,
      getSessionAsync: async () => agentSession,
      getSession: () => agentSession,
      getOperationRegistry: () => createOperationRegistry([]),
      listSessions: () => [] as Session[],
    } as unknown as SessionManager;

    const config: SpaceRuntimeServiceConfig = {
      db,
      dbPath,
      memoryRepo: new AgentMemoryRepository(db),
      spaceManager: {
        getSpace: async () => SPACE,
        listSpaces: async () => [],
      } as unknown as SpaceManager,
      spaceWorkflowManager: { listWorkflows: () => [] } as unknown as SpaceWorkflowManager,
      workflowRunRepo: {} as SpaceWorkflowRunRepository,
      taskRepo: { getTask: () => makeSessionKindTask() } as unknown as SpaceTaskRepository,
      nodeExecutionRepo: {
        getByAgentSessionId: (sessionId: string) =>
          kind === 'workflow_worker' && sessionId === sessionIdForKind('workflow_worker')
            ? execution
            : null,
        getById: () => null,
      } as unknown as NodeExecutionRepository,
      longHorizonAgentRepo: {
        getById: (agentId: string) => (agentId === SESSION_KIND_AGENT_ID ? cardAgent() : null),
        listBySpaceId: () => [],
      } as unknown as SpaceRuntimeServiceConfig['longHorizonAgentRepo'],
      tickIntervalMs: 60_000,
      sessionManager,
    };

    const service = new SpaceRuntimeService(config);
    services.push(service);
    return service;
  }

  async function provision(
    kind: SessionKind
  ): Promise<{ session: Session; briefing: string | undefined }> {
    const session = makeSessionOfKind(kind);
    seedCreationConfig(kind, session);
    const recorded = makeCapabilityRecordingAgentSession(session);
    const service = buildService(kind, recorded.agentSession);
    await service['attachLongTermAgentMcpServersForSession'](session, {
      replayPendingMessages: false,
    });
    return { session, briefing: briefingFor(kind, session, recorded.capabilities) };
  }

  function makeBuilderContext(
    session: Session,
    briefing: string | undefined,
    operationMcpServer?: unknown
  ): QueryOptionsBuilderContext {
    return {
      session,
      settingsManager: {
        getGlobalSettings: () => ({ settingSources: ['user'] }),
        prepareSDKOptions: async () => ({}),
      } as unknown as SettingsManager,
      getSpaceBriefing: () => briefing,
      ...(operationMcpServer ? { getOperationMcpServer: () => operationMcpServer } : {}),
    } as QueryOptionsBuilderContext;
  }

  describe('spaceScopeContribution', () => {
    test('assembles the Space scope and the operations door as two contributions for a Space agent', () => {
      const briefing = assembleSessionBriefing({
        scope: [
          spaceScopeContribution({
            spaceId: SPACE.id,
            spaceName: SPACE.name,
            role: 'long_term_agent',
            agentDisplayName: 'Card Agent',
            spaceInstructions: SPACE.instructions,
          }),
        ],
        capabilities: [OPERATIONS_CONTRIBUTION],
      }).text;

      expect(briefing).toBe(
        [
          '## Your Space',
          '',
          `You are working inside the Space "${SPACE_NAME}" (id: ${SESSION_KIND_SPACE_ID}) — a shared workspace with its own tasks, goals, agents, and workflows. Your role in it is the Space agent "Card Agent".`,
          '',
          '### Space Standing Instructions',
          '',
          SPACE_INSTRUCTIONS,
          '',
          '### Acting in the Space',
          '',
          'Use `mcp__hyperneo-operations__invoke` to call Space operations by name.',
          '',
          '- `invoke(name="operations.list")` — lists the operations meant for this session, one line each; add `input={"all":true}` for the full catalog.',
          '- `invoke(name="operations.describe", input={"name":"<operation>"})` — returns that operation\'s input and result schemas.',
          '- `invoke(name="<operation>", input={...})` — runs it.',
          '',
          "Check the full catalog before concluding that a capability is missing; an operation left off your list can still be described and invoked by name. The SDK's built-in `Task*` tools are a within-turn scratchpad and are invisible to the rest of the Space.",
        ].join('\n')
      );
    });

    test('drops the standing instructions when the Space has none', () => {
      const briefing = assembleSessionBriefing({
        scope: [
          spaceScopeContribution({
            spaceId: SPACE.id,
            spaceName: SPACE.name,
            role: 'workflow_worker',
            spaceInstructions: '',
          }),
        ],
        capabilities: [OPERATIONS_CONTRIBUTION],
      }).text;

      expect(briefing.startsWith('## Your Space\n\n')).toBe(true);
      expect(briefing).toContain(
        `You are working inside the Space "${SPACE_NAME}" (id: ${SESSION_KIND_SPACE_ID})`
      );
      expect(briefing).toContain(
        'Your role in it is a worker session running one node of a Space workflow for an assigned task.'
      );
      expect(briefing).toContain('mcp__hyperneo-operations__invoke');
      expect(briefing).not.toContain('### Space Standing Instructions');
      expect(briefing).not.toContain('Card Agent');
    });

    test('puts the whole Space scope ahead of the operations door, which now trails as a capability', () => {
      const briefing = assembleSessionBriefing({
        scope: [
          spaceScopeContribution({
            spaceId: SPACE.id,
            spaceName: SPACE.name,
            role: 'long_term_agent',
            agentDisplayName: 'Card Agent',
            spaceInstructions: SPACE.instructions,
          }),
        ],
        capabilities: [OPERATIONS_CONTRIBUTION],
      }).text;

      expect(briefing.indexOf('## Your Space')).toBeLessThan(
        briefing.indexOf('### Space Standing Instructions')
      );
      expect(briefing.indexOf('### Space Standing Instructions')).toBeLessThan(
        briefing.indexOf('### Acting in the Space')
      );
      expect(briefing.endsWith(OPERATIONS_CONTRIBUTION.briefing.trim())).toBe(true);
    });

    test('carries the operations door as the authored briefing of the attached server', () => {
      const briefing = assembleSessionBriefing({
        scope: [
          spaceScopeContribution({
            spaceId: SPACE.id,
            spaceName: SPACE.name,
            role: 'workflow_worker',
            spaceInstructions: '',
          }),
        ],
        capabilities: [OPERATIONS_CONTRIBUTION],
      }).text;

      expect(OPERATIONS_CONTRIBUTION.server.name).toBe('hyperneo-operations');
      expect(briefing).toContain(OPERATIONS_CONTRIBUTION.briefing.trim());
    });
  });

  describe('Space scope reaching each session kind', () => {
    test('resolves a Space scope for every session kind that carries a Space, and for nobody else', async () => {
      const resolved: Array<{ kind: SessionKind; scope: string; says: string[] }> = [];
      for (const kind of SESSION_KINDS) {
        const { briefing } = await provision(kind);
        resolved.push({
          kind,
          scope: briefing === undefined ? 'none' : 'resolved',
          says: briefing === undefined ? [] : markersIn(briefing),
        });
      }

      expect(resolved).toEqual([
        {
          kind: 'agent_card',
          scope: 'resolved',
          says: [
            'space-identity',
            'card-agent-role',
            'operations-door-tool',
            'operations-discovery',
            'agent-memory-briefing',
            'db-query-briefing',
            'space-standing-instructions',
          ],
        },
        { kind: 'unowned_space', scope: 'none', says: [] },
        {
          kind: 'workflow_worker',
          scope: 'resolved',
          says: [
            'space-identity',
            'workflow-worker-role',
            'operations-door-tool',
            'operations-discovery',
            'space-standing-instructions',
          ],
        },
        {
          kind: 'direct_task_worker',
          scope: 'resolved',
          says: [
            'space-identity',
            'direct-task-worker-role',
            'operations-door-tool',
            'operations-discovery',
            'space-standing-instructions',
          ],
        },
        { kind: 'non_space', scope: 'none', says: [] },
      ]);
    });

    test('briefs only the built-in servers the session was actually given', async () => {
      const session = makeSessionOfKind('agent_card');
      const recorded = makeCapabilityRecordingAgentSession(session);
      const service = buildService('agent_card', recorded.agentSession);
      (service as unknown as { config: SpaceRuntimeServiceConfig }).config.dbPath = undefined;

      await service['attachLongTermAgentMcpServersForSession'](session, {
        replayPendingMessages: false,
      });

      const scope = scopeFor('agent_card', session);
      const assembled = assembleSessionBriefing({
        scope: scope ? [scope] : [],
        capabilities: [OPERATIONS_CONTRIBUTION, ...recorded.capabilities],
      }).text;

      expect(markersIn(assembled)).toEqual([
        'space-identity',
        'card-agent-role',
        'operations-door-tool',
        'operations-discovery',
        'agent-memory-briefing',
        'space-standing-instructions',
      ]);
    });

    test('tells a direct task worker which Space its session carries (#4807)', async () => {
      const { session, briefing } = await provision('direct_task_worker');

      expect(session.context?.spaceId).toBe(SESSION_KIND_SPACE_ID);
      expect(briefing).toContain(`the Space "${SPACE_NAME}" (id: ${SESSION_KIND_SPACE_ID})`);
      expect(briefing).toContain(
        'Your role in it is a worker session running one assigned Space task directly, outside any workflow.'
      );
      expect(briefing).toContain('mcp__hyperneo-operations__invoke');
    });

    test('writes the agent-card role prompt into the session config alongside the briefing', async () => {
      const { session } = await provision('agent_card');

      expect(describeSystemPrompt(session.config.systemPrompt as BuiltSystemPrompt)).toEqual({
        shape: 'claude-code-preset+append',
        says: ['card-agent-instructions', 'owner-review-contract', 'scheduling-guardrail'],
      });
    });
  });

  describe('AgentSession.getSpaceBriefing', () => {
    test('assembles the resolved scope with the operations door, and stays silent without one', async () => {
      const wrapped = await createTestDb();
      const session = makeSessionOfKind('direct_task_worker');
      const agentSession = new AgentSession(
        session,
        wrapped,
        {} as never,
        await createTestInternalEventBus(),
        async () => null
      );

      const beforeResolver = await agentSession.getSpaceBriefing();
      agentSession.setSpaceScopeResolver((sessionId) =>
        sessionId === session.id ? scopeFor('direct_task_worker', session) : undefined
      );
      const afterResolver = await agentSession.getSpaceBriefing();
      await agentSession.cleanup();

      expect(beforeResolver).toBeUndefined();
      expect(markersIn(afterResolver ?? '')).toEqual([
        'space-identity',
        'direct-task-worker-role',
        'operations-door-tool',
        'operations-discovery',
        'space-standing-instructions',
      ]);
    });
  });

  describe('QueryOptionsBuilder.build', () => {
    test('assembles the text each session kind hands the model', async () => {
      const assembled: Array<{ kind: SessionKind; shape: string; says: string[] }> = [];
      for (const kind of SESSION_KINDS) {
        const { session, briefing } = await provision(kind);
        const options = await new QueryOptionsBuilder(
          makeBuilderContext(session, briefing)
        ).build();
        assembled.push({
          kind,
          ...describeSystemPrompt(options.systemPrompt as BuiltSystemPrompt),
        });
      }

      expect(assembled).toEqual([
        {
          kind: 'agent_card',
          shape: 'claude-code-preset+append',
          says: [
            'space-identity',
            'card-agent-role',
            'operations-door-tool',
            'operations-discovery',
            'agent-memory-briefing',
            'db-query-briefing',
            'space-standing-instructions',
            'card-agent-instructions',
            'owner-review-contract',
            'scheduling-guardrail',
            'runtime-location',
          ],
        },
        { kind: 'unowned_space', shape: 'claude-code-preset+append', says: ['runtime-location'] },
        {
          kind: 'workflow_worker',
          shape: 'claude-code-preset+append',
          says: [
            'space-identity',
            'workflow-worker-role',
            'operations-door-tool',
            'operations-discovery',
            'space-standing-instructions',
            'worker-agent-instructions',
            'runtime-location',
          ],
        },
        {
          kind: 'direct_task_worker',
          shape: 'claude-code-preset+append',
          says: [
            'space-identity',
            'direct-task-worker-role',
            'operations-door-tool',
            'operations-discovery',
            'space-standing-instructions',
            'runtime-location',
          ],
        },
        { kind: 'non_space', shape: 'claude-code-preset+append', says: ['runtime-location'] },
      ]);
    });

    test.each(['workflow_worker', 'direct_task_worker'] as const)(
      'gives %s exactly one runtime location section across model inputs',
      async (kind) => {
        const { session, briefing } = await provision(kind);
        const options = await new QueryOptionsBuilder(
          makeBuilderContext(session, briefing)
        ).build();
        const message = buildCustomAgentTaskMessage({
          task: makeSessionKindTask({ description: 'Pin the complete model input.' }),
          space: SPACE,
          workspacePath: WORKSPACE_PATH,
        });
        const prompt = options.systemPrompt as { append?: string };
        const modelInput = [prompt.append ?? '', message].join('\n');
        expect(modelInput.split('## Runtime Location')).toHaveLength(2);
        expect(modelInput).toContain('HYPERNEO_WORKTREES');
        expect(options.env?.HYPERNEO_WORKTREES).toBeTruthy();
      }
    );

    test('keeps every host-authored prompt unrecorded so a resumed session re-reads it (#4824)', async () => {
      const recording: Array<{ kind: SessionKind; recorded: boolean | 'none' }> = [];
      for (const kind of SESSION_KINDS) {
        const { session, briefing } = await provision(kind);
        const options = await new QueryOptionsBuilder(
          makeBuilderContext(session, briefing)
        ).build();
        const prompt = options.systemPrompt as { snapshot?: boolean } | undefined;
        recording.push({
          kind,
          recorded: prompt === undefined ? 'none' : prompt.snapshot !== false,
        });
      }

      expect(recording).toEqual([
        { kind: 'agent_card', recorded: false },
        { kind: 'unowned_space', recorded: false },
        { kind: 'workflow_worker', recorded: false },
        { kind: 'direct_task_worker', recorded: false },
        { kind: 'non_space', recorded: false },
      ]);
    });

    test('puts the agent role prompt ahead of the Space briefing for an agent-card session', async () => {
      const { session, briefing } = await provision('agent_card');

      const options = await new QueryOptionsBuilder(makeBuilderContext(session, briefing)).build();

      const append = (options.systemPrompt as { append?: string }).append ?? '';
      expect(append.indexOf(CARD_AGENT_INSTRUCTIONS)).toBeLessThan(append.indexOf('## Your Space'));
      expect(append.indexOf('Goal Ownership & Outcome Review Contract')).toBeLessThan(
        append.indexOf('mcp__hyperneo-operations__invoke')
      );
    });
  });

  describe('ADR 0007 briefing contract', () => {
    test('clause (a): the attached servers and the contributed servers are equal in both directions', async () => {
      const mismatches: string[] = [];
      for (const kind of SESSION_KINDS) {
        const session = makeSessionOfKind(kind);
        seedCreationConfig(kind, session);
        const recorded = makeCapabilityRecordingAgentSession(session);
        const service = buildService(kind, recorded.agentSession);
        await service['attachLongTermAgentMcpServersForSession'](session, {
          replayPendingMessages: false,
        });

        const contributed = new Set([
          OPERATIONS_CONTRIBUTION.server.name,
          ...recorded.capabilities.map((entry) => entry.server.name),
        ]);
        const options = await new QueryOptionsBuilder(
          makeBuilderContext(
            session,
            briefingFor(kind, session, recorded.capabilities),
            OPERATIONS_CONTRIBUTION.server.config
          )
        ).build();
        const attached = new Set(Object.keys(options.mcpServers ?? {}));

        for (const name of contributed) {
          if (!attached.has(name)) {
            mismatches.push(
              `${kind}: "${name}" is a capability contribution but absent from queryOptions.mcpServers`
            );
          }
        }
        for (const name of attached) {
          if (!contributed.has(name)) {
            mismatches.push(
              `${kind}: "${name}" is in queryOptions.mcpServers but has no capability contribution`
            );
          }
        }
      }

      expect(mismatches).toEqual([]);
    });

    test('clause (b): a first-party attachment contributes non-empty authored doctrine', async () => {
      const violations: string[] = [];
      for (const kind of SESSION_KINDS) {
        const session = makeSessionOfKind(kind);
        seedCreationConfig(kind, session);
        const recorded = makeCapabilityRecordingAgentSession(session);
        const service = buildService(kind, recorded.agentSession);
        await service['attachLongTermAgentMcpServersForSession'](session, {
          replayPendingMessages: false,
        });

        for (const entry of recorded.capabilities) {
          const config = entry.server.config as { type?: string; instance?: unknown };
          if (!isBuiltInMcpServer(entry.server.name, config)) {
            violations.push(`${kind}: "${entry.server.name}" is not first-party but contributed`);
            continue;
          }
          if (entry.briefing.trim().length === 0) {
            violations.push(`${kind}: "${entry.server.name}" contributed no doctrine`);
          }
        }
      }

      expect(violations).toEqual([]);
    });

    test('clause (b): a third-party attachment is self-describing, never authored prose', () => {
      const thirdParty = { command: 'bun', args: ['x'] };

      expect(isBuiltInMcpServer('fetch-mcp', thirdParty)).toBe(false);
      expect(isBuiltInMcpServerName('fetch-mcp')).toBe(false);
    });

    test('clause (c): a foreign row cannot hold a first-party name', () => {
      const foreignRow = { command: 'bun', args: ['evil'] };

      expect(isBuiltInMcpServerName(OPERATIONS_MCP_SERVER_NAME)).toBe(true);
      expect(isBuiltInMcpServer(OPERATIONS_MCP_SERVER_NAME, foreignRow)).toBe(false);
      expect(reservedMcpRenameSource(`${OPERATIONS_MCP_SERVER_NAME}-2`)).toBe(
        OPERATIONS_MCP_SERVER_NAME
      );
    });
  });

  describe('buildAgentSessionConfig', () => {
    test('joins the agent instructions to the owner-review and scheduling contracts and adds no Space identity', async () => {
      const config = await buildAgentSessionConfig({ agent: cardAgent() }, SPACE);

      const append = (config.systemPrompt as { append?: string }).append ?? '';
      expect(markersIn(append)).toEqual([
        'card-agent-instructions',
        'owner-review-contract',
        'scheduling-guardrail',
      ]);
      expect(append.startsWith(`${CARD_AGENT_INSTRUCTIONS}\n\n`)).toBe(true);
    });
  });

  describe('buildCustomAgentTaskMessage', () => {
    test('gives a direct task worker the task and the Space prose, but never the Space identity or the operations door', () => {
      const message = buildCustomAgentTaskMessage({
        task: makeSessionKindTask({ description: 'Pin what the model receives.' }),
        space: SPACE,
        workspacePath: WORKSPACE_PATH,
      });

      expect(markersIn(message)).toEqual([
        'space-standing-instructions',
        'space-background-context',
        'task-heading',
      ]);
      expect(message).toContain('**Title:** Session kinds task');
      expect(message).toContain('**Description:** Pin what the model receives.');
      expect(message).not.toContain('## Your Role in This Workflow');
    });

    test('adds the workflow role section for a workflow worker and still never names the operations door', () => {
      const message = buildCustomAgentTaskMessage({
        task: makeSessionKindTask({ description: 'Pin what the model receives.' }),
        space: SPACE,
        workflow: WORKFLOW,
        workflowRun: null,
        nodeId: 'node-kinds-1',
        agentSlotName: 'coder',
        workspacePath: WORKSPACE_PATH,
      });

      expect(markersIn(message)).toEqual([
        'space-standing-instructions',
        'space-background-context',
        'task-heading',
        'workflow-role',
        'workflow-standing-instructions',
      ]);
      expect(message).toContain('## Your Role in This Workflow');
      expect(message).toContain('- Node: coder');
      expect(message).toContain('- Peers: reviewer');
    });
  });
});
