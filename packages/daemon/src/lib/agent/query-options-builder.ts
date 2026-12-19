import {
  fitThinking,
  parseThinking,
  supportedThinking,
  thinkingBudget,
  type Thinking,
} from '@hyperneo/shared/thinking';
import { neoTurnContext } from '../neo/turn-context.ts';
import { workerWorkEnvironment, workerWorkLocationsBrief } from '../work-locations.ts';
import { NeoMatterRepository } from '../../storage/repositories/neo-matter-repository.ts';
import { neoPlanContextHooks } from './neo-plan-hook.ts';
import { NeoMemoryRepository } from '../../storage/repositories/neo-memory-repository.ts';
import type {
  CanUseTool,
  HookCallback,
  Options,
  PreToolUseHookInput,
  McpServerConfig as SdkMcpServerConfig,
  Settings,
} from '@anthropic-ai/claude-agent-sdk';
import { fillPrompt, MINIMAL_WORKTREE_PROMPT, WORKTREE_ISOLATION_PROMPT } from '@hyperneo/prompts';
import type {
  AgentDefinition,
  AppMcpServer,
  DeclarativeToolGuard,
  Session,
  SkillEnablementOverride,
  SystemPromptConfig,
  ThinkingConfig,
  ValidationResult,
} from '@hyperneo/shared';
import {
  isMcpServerSkillConfig,
  PROVIDER_THINKING_MODES,
  resolveAutoCompactPercent,
  type ThinkingEffort,
} from '@hyperneo/shared';
import type { PermissionMode } from '@hyperneo/shared/types/settings';
import { homedir } from 'os';
import { join } from 'path';
import type { Database } from '../../storage/database.ts';
import type { AppMcpServerRepository } from '../../storage/repositories/app-mcp-server-repository.ts';
import type { McpEnablementRepository } from '../../storage/repositories/mcp-enablement-repository.ts';
import { NON_DELEGATING_GENERAL_AGENT } from './non-delegating-agent.ts';
import { PROVIDER_KEY_ENV_VARS } from '../credential-discovery.ts';
import { getDataDir, workerRoot } from '../data-dir.ts';
import { readClaudeWorkerSandbox } from '../drivers/claude-native-writes.ts';
import { handoffDraftDirectory } from '../handoffs/outbox.ts';
import { Logger } from '../logger.ts';
import { mergeSessionMcpServers, OPERATIONS_MCP_SERVER_NAME } from '../mcp/built-in-servers.ts';
import { resolveMcpServers, scopeChainForSession } from '../mcp/resolve-mcp-servers.ts';
import { sessionDoorPath } from '../messaging/session-door.ts';
import { createSendMessageRedirectHook } from '../messaging/session-reply.ts';
import {
  getProviderCatalogEpoch,
  getSessionModelCacheKey,
  isCuratedOutModel,
  resolveSessionContextModelInfo,
} from '../model-service.ts';
import { neoReadAccess } from '../neo/read-access.ts';
import { neoSecretReadRules } from '../neo/secret-read-rules.ts';
import { neoHelperTools, neoReadTools } from '../neo/session-config.ts';
import {
  NEO_NIGHTLY_PREFIX,
  neoCloneParent,
  neoCompactionView,
  neoRuntimeBinding,
  neoSessionCompactPercent,
  neoSessionHardLimit,
} from '../neo/session-policy.ts';
import { NON_ANTHROPIC_PREFIX_PROVIDER_VARS } from '../provider-service.ts';
import {
  getProviderContextManager,
  getProviderRegistry,
  initializeProviders,
  waitForOptionalProviderRegistration,
} from '../providers/factory.js';
import { isCustomEndpointProviderId } from '../providers/custom-endpoint-provider.js';
import { KimiProvider } from '../providers/kimi-provider.js';
import { providerSessionConfigForSession } from '../providers/session-config.js';
import {
  hasExplicitAutoCompactWindow,
  stripRejectedSessionConfig,
} from '../session/create-session-config.ts';
import type { SettingsManager } from '../settings-manager.ts';
import type { SkillsManager } from '../skills-manager.ts';
import {
  prepareInitialSessionToolSelection,
  projectSessionToolInputs,
  type SessionToolInputs,
} from '../tools/session-tool-inputs.ts';
import { createBashScopeHook, extractBashScopePrefixes } from './bash-scope.ts';
import {
  builtinSkillPluginPath,
  defaultBuiltinSkillPluginRoot,
} from './builtin-skill-plugin-wrapper.ts';
import type { DesktopContextBudget } from './context-budget-enforcement.ts';
import { autoCompactReserveTokens } from './context-tracker.js';
import { getCoordinatorAgents } from './coordinator-agents.ts';
import { type ExaWebToolsActivation, resolveExaWebToolsActivation } from './exa-web-tools.ts';
import { decideFallbackModelCuration } from './fallback-model-curation.ts';
import { createLoopDetectorHooks } from './loop-detector-hook.ts';
import { createNeoBashTimeoutHook, NEO_BASH_TIMEOUT_ENV } from './neo-bash-cap.ts';
import {
  createOutputLimiterPostHook,
  createOutputLimiterPreHook,
  resolveConfig,
} from './output-limiter-hook.ts';
import type {
  QuestionInputOriginSource,
  ReceivedHumanInputsSource,
} from './question-input-origin.ts';
import type { DesktopTurn } from '../desktop/host-dispatch.ts';
import {
  DESKTOP_MCP_SERVER_NAME,
  DESKTOP_WORKER_PROMPT,
  DESKTOP_WORKER_TOOLS,
} from '../desktop/worker-profile.ts';
import { awaitSDKCliPathForQuery, isRunningUnderBun } from './sdk-cli-resolver.js';
import { withSdkTranscriptRetention } from './sdk-transcript-retention.ts';

const log = new Logger('QueryOptionsBuilder');

const RECORD_HOST_AUTHORED_PROMPT = false;

function buildHostAuthoredPrompt(prompt: string): Options['systemPrompt'] {
  return { type: 'custom', prompt, snapshot: RECORD_HOST_AUTHORED_PROMPT };
}

function compileToolGuard(guard: DeclarativeToolGuard): HookCallback {
  let pattern: RegExp;
  try {
    pattern = new RegExp(guard.pattern);
  } catch (err) {
    log.warn(
      `Ignoring invalid declarative tool guard pattern ${JSON.stringify(guard.pattern)}: ${err instanceof Error ? err.message : String(err)}`
    );
    return async () => ({});
  }
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const preInput = input as PreToolUseHookInput;

    const command = (preInput.tool_input as Record<string, unknown>)?.command;
    if (typeof command !== 'string') return {};
    if (!pattern.test(command)) return {};

    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse' as const,
        permissionDecision: guard.decision,
        permissionDecisionReason: guard.reason,
      },
    };
  };
}

const FULL_BUILTIN_TOOL_LIST = [
  'Read',
  'Write',
  'Edit',
  'MultiEdit',
  'Bash',
  'Grep',
  'Glob',
  'WebFetch',
  'WebSearch',
  'Agent',
  'Task',
  'TaskOutput',
  'TaskStop',
  'TaskCreate',
  'TaskGet',
  'TaskUpdate',
  'TaskList',
  'NotebookEdit',
  'TodoWrite',
  'AskUserQuestion',
  'EnterPlanMode',
  'ExitPlanMode',
  'Skill',
  'ToolSearch',
  'Projects',
  'REPL',
  'Workflow',
  'CronCreate',
  'CronDelete',
  'CronList',
  'ScheduleWakeup',
  'RemoteTrigger',
  'ShowOnboardingRolePicker',
  'Monitor',
  'Artifact',
  'PushNotification',
  'EnterWorktree',
  'ExitWorktree',
];

const AGENT_INVOCATION_TOOLS = ['Agent', 'Task', 'TaskOutput', 'TaskStop'];

function isNonDelegatingGeneralOverride(agents: Options['agents']): boolean {
  if (!agents || Object.keys(agents).length !== 1) return false;
  const agent = agents['general-purpose'];
  return (
    agent?.prompt === NON_DELEGATING_GENERAL_AGENT.prompt &&
    JSON.stringify(agent.tools) === JSON.stringify(NON_DELEGATING_GENERAL_AGENT.tools) &&
    JSON.stringify(agent.disallowedTools) ===
      JSON.stringify(NON_DELEGATING_GENERAL_AGENT.disallowedTools)
  );
}

const NATIVE_AGENT_TOOL_PROVIDERS = ['anthropic', 'anthropic-copilot'];

export function ensureAgentTools(
  tools: Options['tools'],
  agents: Options['agents'],
  providerId: string,
  sessionType: string
): Options['tools'] {
  const hasAgentsConfigured = agents && Object.keys(agents).length > 0;
  if (!hasAgentsConfigured) {
    return tools;
  }

  const onlyOverridesGeneralPurpose =
    sessionType === 'worker' && isNonDelegatingGeneralOverride(agents);
  if (onlyOverridesGeneralPurpose) {
    return tools;
  }

  if (Array.isArray(tools)) {
    if (NATIVE_AGENT_TOOL_PROVIDERS.includes(providerId)) {
      return tools;
    }
    const missing = AGENT_INVOCATION_TOOLS.filter((t) => !(tools as string[]).includes(t));
    if (missing.length > 0) {
      return [...(tools as string[]), ...missing];
    }
    return tools;
  }

  if (!tools && !NATIVE_AGENT_TOOL_PROVIDERS.includes(providerId)) {
    return [...FULL_BUILTIN_TOOL_LIST];
  }

  return tools;
}

export const NATIVE_CONTEXT_WINDOW_PROVIDER_IDS = [
  'anthropic',
  'anthropic-copilot',
  'anthropic-codex',
  'glm',
];

const ONE_MILLION_MODEL_SUFFIX = /\[1m\]$/i;

export function buildProviderSettings(
  providerId: string,
  contextWindow?: number | null,
  modelId?: string | null,
  autoCompactPercent?: number | null,
  autoCompactPercentOverride?: number
): Settings | undefined {
  if (
    NATIVE_CONTEXT_WINDOW_PROVIDER_IDS.includes(providerId) &&
    autoCompactPercentOverride === undefined
  ) {
    return undefined;
  }

  if (providerId === 'kimi' && modelId && KimiProvider.isKimiK3Model(modelId)) {
    const kimiWindow = KimiProvider.resolveContextWindow(modelId);
    if (autoCompactPercentOverride === undefined)
      return { autoCompactEnabled: true, autoCompactWindow: kimiWindow };
    return {
      autoCompactEnabled: true,
      autoCompactWindow: Math.floor(
        (kimiWindow * resolveAutoCompactPercent(autoCompactPercentOverride)) / 100
      ),
    };
  }

  if (!contextWindow) {
    return undefined;
  }

  autoCompactPercent = autoCompactPercentOverride ?? autoCompactPercent;
  const hasExplicitPercent =
    typeof autoCompactPercent === 'number' && Number.isFinite(autoCompactPercent);
  const autoCompactWindow =
    providerId === 'kimi' || !hasExplicitPercent
      ? contextWindow
      : Math.floor((contextWindow * resolveAutoCompactPercent(autoCompactPercent)) / 100) +
        autoCompactReserveTokens(providerId);

  return {
    autoCompactEnabled: true,
    autoCompactWindow,
  };
}

export interface QueryOptionsBuilderContext {
  getGithubToken?(): Promise<string | null>;
  getOperationMcpServer?(
    inputOrigin?: QuestionInputOriginSource,
    desktopTurn?: () => DesktopTurn | null,
    receivedHumanInputs?: ReceivedHumanInputsSource
  ): SdkMcpServerConfig | Promise<SdkMcpServerConfig>;
  getNightlyOperationMcpServer?(): SdkMcpServerConfig;
  mcpOAuthProxy?(id: string, name: string): Promise<SdkMcpServerConfig | undefined>;
  getSpaceBriefing?(): string | undefined | Promise<string | undefined>;
  readonly session: Session;
  readonly settingsManager: SettingsManager;
  readonly desktopContextBudget?: DesktopContextBudget;
  readonly db?: Database;
  consumePendingResumeSessionAt?(): string | undefined;
  peekPendingResumeSessionAt?(): string | undefined;
  readonly skillsManager?: SkillsManager;
  readonly appMcpServerRepo?: AppMcpServerRepository;
  readonly mcpEnablementRepo?: McpEnablementRepository;
  readonly skillOverrides?: SkillEnablementOverride[];
  readonly toolGuards?: DeclarativeToolGuard[];
}

type CanonicalToolInputs = Extract<SessionToolInputs, { ok: true }>;

export interface BuiltFallbackIdentity {
  providerId: string;
  primaryModel: string | undefined;
  fallbackModel: string | undefined;
  scopedApiKey?: string;
  scopedBaseUrl?: string;
  scopedRegion?: string;
  providerEpoch?: number;
}

const builtFallbackBySession = new WeakMap<object, BuiltFallbackIdentity>();

export function markBuiltFallbackIdentity(session: object, identity: BuiltFallbackIdentity): void {
  builtFallbackBySession.set(session, identity);
}

export function getBuiltFallbackIdentity(session: object): BuiltFallbackIdentity | undefined {
  return builtFallbackBySession.get(session);
}

export const DISABLE_THINKING_ENV = 'CLAUDE_CODE_DISABLE_THINKING';

export function offEffort(
  providerId: string | undefined,
  effortLevels: readonly ThinkingEffort[]
): ThinkingEffort | undefined {
  return providerId === 'anthropic' || isCustomEndpointProviderId(providerId ?? '')
    ? undefined
    : effortLevels[0];
}

export function liveThinkingUpdate(
  resolved: { thinking?: ThinkingConfig; effort?: ThinkingEffort },
  level: Thinking
): { maxThinkingTokens?: number; effortLevel?: ThinkingEffort; disableThinking?: boolean } {
  const { thinking, effort } = resolved;
  const maxThinkingTokens = !thinking
    ? undefined
    : thinking.type === 'disabled'
      ? 0
      : thinking.type === 'enabled'
        ? thinking.budgetTokens
        : (thinkingBudget(level) ?? thinkingBudget('low'));
  return {
    maxThinkingTokens,
    effortLevel: effort,
    disableThinking: thinking ? thinking.type === 'disabled' : undefined,
  };
}

export class QueryOptionsBuilder {
  private operationServer?: SdkMcpServerConfig;
  private askUserQuestionHook?: HookCallback;
  private effectiveFallbackCaptured = false;
  private effectiveFallbackModel?: string;
  private readonly logger = new Logger('QueryOptionsBuilder');
  private readonly warnedReservedMcpNames = new Set<string>();
  private exaWebToolsActivation?: ExaWebToolsActivation;

  constructor(private ctx: QueryOptionsBuilderContext) {}

  setAskUserQuestionHook(hook: HookCallback): void {
    this.askUserQuestionHook = hook;
  }

  getCurrentPermissionMode(): PermissionMode {
    return this.getPermissionMode();
  }

  getEffectiveMcpServers() {
    return this.computeEffectiveMcpServers();
  }

  private canonicalToolInputs(session = this.ctx.session): CanonicalToolInputs | null {
    const selection = session.config.toolSelection;
    if (!selection) return null;
    const catalog = {
      session,
      skills: this.ctx.skillsManager?.listSkills() ?? [],
      registry: this.ctx.appMcpServerRepo?.list() ?? [],
      overrides: [],
      skillOverrides: this.ctx.skillOverrides,
    };
    const restricted = prepareInitialSessionToolSelection(catalog, [], selection);
    if (!restricted.ok) throw new Error(restricted.reason);
    const inputs = projectSessionToolInputs(catalog, restricted.selection);
    if (!inputs.ok) throw new Error(inputs.reason);
    return inputs;
  }

  private async canonicalMcpServers(inputs: CanonicalToolInputs) {
    const servers: Record<string, SdkMcpServerConfig> = {};
    for (const { alias, server } of inputs.catalogServers) {
      const validation = this.validateAppMcpServer(server);
      if (!validation.valid) {
        this.logger.warn(`Skipping selected MCP server "${alias}": ${validation.error}`);
        continue;
      }
      const config = await this.appMcpServerToSdkConfig(server, alias);
      if (config) servers[alias] = config;
    }
    return servers;
  }

  private async computeEffectiveMcpServers(
    inputs = this.canonicalToolInputs(),
    config = this.admittedConfig()
  ): Promise<Record<string, SdkMcpServerConfig> | undefined> {
    if (this.ctx.session.id.startsWith(NEO_NIGHTLY_PREFIX)) {
      const granted = this.ctx.getNightlyOperationMcpServer?.();
      if (!granted) throw new Error('The nightly session has no active scoped operations grant.');
      return { [OPERATIONS_MCP_SERVER_NAME]: granted };
    }
    const operationServer =
      this.ctx.session.config.operationTools === false
        ? undefined
        : (this.operationServer ?? (await this.ctx.getOperationMcpServer?.()));
    if (this.ctx.session.config.toolProfile === 'desktop')
      return operationServer ? { [DESKTOP_MCP_SERVER_NAME]: operationServer } : undefined;
    if (this.isNeoHelper())
      return operationServer ? { [OPERATIONS_MCP_SERVER_NAME]: operationServer } : undefined;
    const runtimeServers = this.getMcpServers() as Record<string, SdkMcpServerConfig> | undefined;
    const { servers, renamed } = mergeSessionMcpServers<SdkMcpServerConfig>({
      registryServers: await (inputs
        ? this.canonicalMcpServers(inputs)
        : this.getMcpServersFromRegistry()),
      skillServers: inputs ? {} : await this.getMcpServersFromSkills(),
      runtimeServers,
      operationServer,
    });
    for (const { from, to } of renamed) this.warnReservedMcpServerName(from, to);
    const exa = this.exaWebToolsActivation;
    if (exa && !(exa.serverName in servers)) {
      servers[exa.serverName] = exa.serverConfig;
    }
    if (config.disallowedTools?.includes('mcp__exa')) delete servers.exa;
    return Object.keys(servers).length > 0 ? servers : undefined;
  }

  private warnReservedMcpServerName(from: string, to: string): void {
    const key = `${from} -> ${to}`;
    if (this.warnedReservedMcpNames.has(key)) return;
    this.warnedReservedMcpNames.add(key);
    this.logger.warn(
      `MCP server "${from}" uses a name reserved for a HyperNeo built-in server; attaching it as "${to}" instead`
    );
  }

  async build(overrides?: {
    askUserQuestionHook?: HookCallback;
    canUseTool?: CanUseTool;
    operationInputOrigin?: QuestionInputOriginSource;
    receivedHumanInputs?: ReceivedHumanInputsSource;
    desktopTurn?: () => DesktopTurn | null;
    session?: import('@hyperneo/shared').Session;
    onCompactionConfigured?: (
      autoCompactPercent: number | undefined,
      hardLimitTokens: number | undefined
    ) => void;
  }): Promise<Options> {
    const session = overrides?.session ?? this.ctx.session;
    const neoCompactPercent = neoSessionCompactPercent(this.ctx.db, session);
    const config = { ...this.admittedConfig(session), autoCompactPercent: neoCompactPercent };
    const toolInputs = this.canonicalToolInputs(session);
    const workerSandbox = await readClaudeWorkerSandbox(this.getCwd(), true);

    await this.ctx.settingsManager.prepareSDKOptions();

    initializeProviders();
    await waitForOptionalProviderRegistration();

    const contextManager = getProviderContextManager();
    await contextManager.ensureContextReady(session);
    const providerContext = contextManager.createContext(session);
    const providerId = providerContext.provider.id;
    const desktop = session.config.toolProfile === 'desktop';
    this.exaWebToolsActivation =
      desktop || config.disallowedTools?.includes('mcp__exa')
        ? undefined
        : await resolveExaWebToolsActivation({
            settings: this.ctx.settingsManager.getGlobalSettings(),
            db: this.ctx.db,
            nativeWebTools: providerContext.provider.capabilities.nativeWebTools === true,
          });
    const { modelInfo } = await resolveSessionContextModelInfo(
      neoCompactionView(this.ctx.db, session)
    );
    const sdkModelId = providerContext.getSdkModelId();
    let sdkFallbackModel: string | undefined;
    const providerEpoch = getProviderCatalogEpoch(providerId);
    if (config.fallbackModel) {
      const sessionScopedProvider =
        getSessionModelCacheKey({ id: session.id, config }) !== 'global';
      const outcome = await decideFallbackModelCuration({
        providerId,
        fallbackModel: config.fallbackModel,
        cacheKey: this.ctx.session.id,
        providerConfig: config.providerConfig ?? {},
        sessionScopedProvider,
        signalAborted: false,
        guardsIntact: () => true,
      });
      if (outcome === 'excluded') {
        this.logger.warn(
          `Ignoring curated-out fallback model '${config.fallbackModel}' for provider '${providerId}'`
        );
      } else if (outcome === 'allowed') {
        const contextManager = getProviderContextManager();
        const fallbackSession = {
          ...session,
          config: { ...session.config, model: config.fallbackModel },
        };
        try {
          await contextManager.ensureContextReady(fallbackSession);
          const fallbackContext = contextManager.createContext(fallbackSession);
          sdkFallbackModel = fallbackContext.getSdkModelId();
        } catch {
          this.logger.warn(
            `Ignoring fallback model '${config.fallbackModel}' rejected by provider '${providerId}'`
          );
        }
      }
    }

    const configuredFallbackModel = sdkFallbackModel ? config.fallbackModel : undefined;
    const configuredPrimaryModel = config.model;
    const configuredScopedApiKey = config.providerConfig?.apiKey;
    const configuredScopedBaseUrl = config.providerConfig?.baseUrl;
    const configuredScopedRegion = config.providerConfig?.region;
    this.effectiveFallbackCaptured = true;
    this.effectiveFallbackModel = configuredFallbackModel;
    markBuiltFallbackIdentity(this.ctx.session, {
      providerId,
      primaryModel: config.model,
      fallbackModel: configuredFallbackModel,
      scopedApiKey: configuredScopedApiKey,
      scopedBaseUrl: configuredScopedBaseUrl,
      scopedRegion:
        typeof config.providerConfig?.region === 'string'
          ? config.providerConfig.region
          : undefined,
      providerEpoch,
    });

    const systemPromptConfig = desktop
      ? buildHostAuthoredPrompt(DESKTOP_WORKER_PROMPT)
      : this.buildSystemPrompt(await this.ctx.getSpaceBriefing?.());
    const disallowedTools = this.getDisallowedTools();
    const allowedTools = desktop ? DESKTOP_WORKER_TOOLS : this.getAllowedTools();
    const neo = neoRuntimeBinding(this.ctx.db, session.id);
    const readAccess = neo
      ? await neoReadAccess(session.id, this.getCwd(), this.ctx.getGithubToken?.bind(this.ctx))
      : undefined;
    const additionalDirectories = neo ? [] : this.getAdditionalDirectories();
    const handoffDirectory = neo
      ? undefined
      : handoffDraftDirectory(workerRoot(), this.ctx.session.id);
    if (handoffDirectory) additionalDirectories?.push(handoffDirectory);
    if (handoffDirectory) workerSandbox?.sandbox.filesystem.allowWrite.push(handoffDirectory);
    const rootNeo = neo?.projectId === null;
    const hooks = this.buildHooks(
      overrides?.askUserQuestionHook ?? this.askUserQuestionHook,
      rootNeo,
      overrides?.receivedHumanInputs
    );
    const requestedPermissionMode = this.getPermissionMode();
    const permissionMode =
      requestedPermissionMode === 'bypassPermissions' &&
      workerSandbox?.permissions.disableBypassPermissionsMode === 'disable'
        ? 'default'
        : requestedPermissionMode;
    const pluginsFromSkills =
      desktop || this.isNeoHelper()
        ? []
        : [
            ...this.buildPluginsFromSkills(toolInputs),
            ...this.buildPluginsFromBuiltinSkills(toolInputs),
          ];
    const declaredWindow = this.routedContextWindow(providerId, modelInfo?.contextWindow);
    const hardLimit = neoSessionHardLimit(this.ctx.db, session, declaredWindow ?? undefined);
    const compactConfig =
      hardLimit === undefined
        ? config
        : {
            ...config,
            autoCompactWindow: Math.min(
              hardLimit + autoCompactReserveTokens(providerId),
              declaredWindow || Infinity
            ),
          };
    const sessionHasAutoCompactWindow = hasExplicitAutoCompactWindow(compactConfig);
    const providerSettings = buildProviderSettings(
      providerId,
      declaredWindow,
      this.ctx.session.config.model,
      modelInfo?.autoCompactPercent,
      modelInfo?.autoCompactPercentOverride
    );
    const compactPercent = sessionHasAutoCompactWindow
      ? undefined
      : (compactConfig.autoCompactPercent ??
        modelInfo?.autoCompactPercentOverride ??
        (NATIVE_CONTEXT_WINDOW_PROVIDER_IDS.includes(providerId)
          ? undefined
          : modelInfo?.autoCompactPercent));
    const compactWindow =
      !sessionHasAutoCompactWindow && modelInfo?.autoCompactPercentOverride !== undefined
        ? providerSettings?.autoCompactWindow
        : undefined;
    const windowCarriesPercent =
      !!compactWindow &&
      (providerId !== 'kimi' || KimiProvider.isKimiK3Model(this.ctx.session.config.model ?? ''));
    const compactEnv = {
      ...(compactWindow ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(compactWindow) } : {}),
      ...(compactPercent !== undefined && !windowCarriesPercent
        ? { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: String(resolveAutoCompactPercent(compactPercent)) }
        : {}),
    };
    const windowEnv =
      NATIVE_CONTEXT_WINDOW_PROVIDER_IDS.includes(providerId) ||
      !declaredWindow ||
      ONE_MILLION_MODEL_SUFFIX.test(sdkModelId)
        ? {}
        : {
            CLAUDE_CODE_DISABLE_1M_CONTEXT: '1',
            CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(declaredWindow),
          };
    const mergedEnv = this.getMergedEnvironmentVars(providerContext.sdkConfig.envVars);
    const sdkCliPath = await this.getSDKCliPath();

    this.operationServer =
      config.operationTools === false || session.id.startsWith(NEO_NIGHTLY_PREFIX)
        ? undefined
        : await this.ctx.getOperationMcpServer?.(
            overrides?.operationInputOrigin,
            overrides?.desktopTurn,
            overrides?.receivedHumanInputs
          );
    const mergedMcpServers = await this.computeEffectiveMcpServers(toolInputs, config);

    const queryOptions: Options = {
      model: sdkModelId,
      fallbackModel: sdkFallbackModel,
      maxTurns: config.maxTurns ?? Infinity,
      maxBudgetUsd: config.maxBudgetUsd,

      spawnClaudeCodeProcess: config.spawnClaudeCodeProcess,

      systemPrompt: systemPromptConfig,

      tools: desktop ? [] : config.sdkToolsPreset,
      allowedTools: allowedTools.length > 0 ? allowedTools : undefined,
      disallowedTools: disallowedTools.length > 0 ? disallowedTools : undefined,

      agent: desktop ? undefined : config.agent,
      agents: desktop ? undefined : (config.agents as Options['agents']),

      permissionMode,
      allowDangerouslySkipPermissions: permissionMode === 'bypassPermissions',

      sandbox: readAccess
        ? undefined
        : (workerSandbox?.sandbox ?? (config.sandbox as Options['sandbox'])),

      mcpServers: mergedMcpServers as Options['mcpServers'],
      strictMcpConfig: true,

      outputFormat: config.outputFormat,

      plugins: desktop ? undefined : this.mergePlugins(config.plugins, pluginsFromSkills),

      betas: config.betas,

      cwd: this.getCwd(),
      additionalDirectories,
      env: {
        ...mergedEnv,
        ...compactEnv,
        ...windowEnv,
        HYPERNEO_HANDOFF_DIR: handoffDirectory,
        ...(!neo && this.getCwd() ? workerWorkEnvironment(this.getCwd()!) : {}),
        ...workerSandbox?.env,
        ...readAccess?.env,
        ...(rootNeo ? NEO_BASH_TIMEOUT_ENV : {}),
      },
      executable: config.executable ?? (isRunningUnderBun() ? 'bun' : undefined),
      executableArgs: config.executableArgs,
      pathToClaudeCodeExecutable: sdkCliPath,
      extraArgs: desktop ? { 'disable-slash-commands': null } : undefined,

      settingSources: desktop
        ? []
        : (config.settingSources ?? this.ctx.settingsManager.getGlobalSettings().settingSources),
      settings: withSdkTranscriptRetention({
        ...providerSettings,
        ...(desktop ? { disableBundledSkills: true } : {}),
        ...(sessionHasAutoCompactWindow
          ? { autoCompactWindow: compactConfig.autoCompactWindow }
          : {}),
        precomputeCompactionEnabled: true,
      }),

      includePartialMessages: config.includePartialMessages ?? true,

      enableFileCheckpointing: config.enableFileCheckpointing ?? true,

      hooks,

      canUseTool: overrides?.canUseTool,
      onUserDialog: async (request, { signal }) => {
        if (request.dialogKind !== 'refusal_fallback_prompt') return { behavior: 'cancelled' };
        if (!configuredFallbackModel) {
          return { behavior: 'cancelled' };
        }
        const guardsIntact = () => {
          const configNow = this.ctx.session.config;
          return (
            !signal.aborted &&
            getProviderCatalogEpoch(providerId) === providerEpoch &&
            (configNow.provider ?? 'anthropic') === providerId &&
            configNow.fallbackModel === configuredFallbackModel &&
            configNow.model === configuredPrimaryModel &&
            configNow.providerConfig?.apiKey === configuredScopedApiKey &&
            configNow.providerConfig?.baseUrl === configuredScopedBaseUrl &&
            configNow.providerConfig?.region === configuredScopedRegion
          );
        };
        const outcome = await decideFallbackModelCuration({
          providerId,
          fallbackModel: configuredFallbackModel,
          cacheKey: this.ctx.session.id,
          providerConfig: this.ctx.session.config.providerConfig ?? {},
          sessionScopedProvider: Boolean(
            this.ctx.session.config.providerConfig?.apiKey ||
              this.ctx.session.config.providerConfig?.baseUrl ||
              this.ctx.session.config.providerConfig?.region
          ),
          signalAborted: signal.aborted,
          guardsIntact,
        });
        if (outcome !== 'allowed') {
          return { behavior: 'cancelled' };
        }
        return { behavior: 'completed', result: { continue: true } };
      },
      supportedDialogKinds: sdkFallbackModel ? ['refusal_fallback_prompt'] : undefined,
    };

    if (config.coordinatorMode && !desktop) {
      queryOptions.agent = 'Coordinator';
      const agents = getCoordinatorAgents(
        config.agents as Record<string, AgentDefinition> | undefined
      );

      if (this.ctx.session.worktree) {
        const worktreeText = this.getWorktreeIsolationText();
        for (const [name, agent] of Object.entries(agents)) {
          if (name === 'Coordinator') continue;
          agents[name] = {
            ...agent,
            prompt: agent.prompt + '\n\n' + worktreeText,
          };
        }
      }

      queryOptions.agents = agents as Options['agents'];

      const existing = queryOptions.allowedTools ?? [];
      queryOptions.allowedTools = [...new Set([...existing, ...FULL_BUILTIN_TOOL_LIST])];
    }

    queryOptions.tools = ensureAgentTools(
      queryOptions.tools,
      queryOptions.agents,
      providerId,
      this.ctx.session.type ?? 'worker'
    );

    if (permissionMode === 'bypassPermissions' && !desktop) {
      delete queryOptions.allowedTools;
    }

    const cleanedOptions = Object.fromEntries(
      Object.entries(queryOptions).filter(([, v]) => v !== undefined)
    ) as Options;

    overrides?.onCompactionConfigured?.(neoCompactPercent, hardLimit);
    return cleanedOptions;
  }

  private thinkingLevelToThinkingConfig(
    level: Thinking,
    thinkingModes: 'off' | 'on' | 'granular'
  ): ThinkingConfig | undefined {
    if (thinkingModes === 'off') {
      return undefined;
    }

    const tokens = thinkingBudget(level);

    if (tokens === undefined) {
      return { type: 'disabled' };
    }

    return { type: 'enabled', budgetTokens: tokens };
  }

  private routedContextWindow(
    providerId: string,
    contextWindow?: number | null
  ): number | null | undefined {
    try {
      const provider = getProviderRegistry().get(providerId);
      const model = this.ctx.session.config.model;
      if (!model || !provider?.getModelContextWindow) return contextWindow;
      return provider.getModelContextWindow(
        model,
        providerSessionConfigForSession(this.ctx.session)
      );
    } catch {
      return contextWindow;
    }
  }

  resolveThinkingOptions(): { thinking?: ThinkingConfig; effort?: ThinkingEffort } {
    const providerId = this.ctx.session.config.provider;
    let thinkingModes: 'off' | 'on' | 'granular' =
      PROVIDER_THINKING_MODES[providerId as keyof typeof PROVIDER_THINKING_MODES] ?? 'granular';
    let effortLevels: ThinkingEffort[] | undefined;
    let defaultEffort: ThinkingEffort | undefined;
    let kimiRoutedModel: string | undefined;
    let fallbackRoutedModel: string | undefined;
    try {
      if (providerId) {
        const provider = getProviderRegistry().get(providerId);
        const liveMode = provider?.capabilities?.thinkingModes;
        if (liveMode) thinkingModes = liveMode;
        const selectedModel = this.ctx.session.config.model;
        const scoped = providerSessionConfigForSession(this.ctx.session);
        const perModelMode = selectedModel
          ? provider?.getModelThinkingMode?.(selectedModel, scoped)
          : undefined;
        if (perModelMode) thinkingModes = perModelMode;
        effortLevels = selectedModel
          ? provider?.getModelEffortLevels?.(selectedModel, scoped)
          : undefined;
        kimiRoutedModel =
          providerId === 'kimi' && selectedModel
            ? provider?.getRoutedModelId?.(selectedModel, scoped)
            : undefined;
        const routedFallback =
          this.effectiveFallbackCaptured && this.effectiveFallbackModel
            ? this.effectiveFallbackModel
            : this.ctx.session.config.fallbackModel;
        fallbackRoutedModel =
          providerId === 'kimi' && routedFallback
            ? provider?.getRoutedModelId?.(routedFallback, scoped)
            : undefined;
        defaultEffort =
          selectedModel && !this.hasChosenThinkingLevel()
            ? provider?.getModelDefaultEffort?.(selectedModel, scoped)
            : undefined;
      }
    } catch {}
    const thinkingLevel = this.getEffectiveThinkingLevel();
    let effort =
      thinkingModes === 'granular' && effortLevels?.length
        ? thinkingLevel === 'off'
          ? (defaultEffort ?? offEffort(providerId, effortLevels))
          : (fitThinking(
              thinkingLevel,
              supportedThinking({ provider: providerId, publishedEfforts: effortLevels }),
              'down'
            ) as ThinkingEffort | undefined)
        : undefined;
    let thinkingConfig: ThinkingConfig | undefined =
      effort && (thinkingLevel !== 'off' || defaultEffort)
        ? { type: 'adaptive' }
        : this.thinkingLevelToThinkingConfig(thinkingLevel, thinkingModes);

    const selectedModel = this.ctx.session.config.model;
    if (providerId === 'kimi' && selectedModel) {
      const routed = kimiRoutedModel ?? selectedModel;
      const primaryIsK2 = KimiProvider.isKimiK2Point7Model(routed);
      const fallbackModel = this.effectiveFallbackCaptured
        ? this.effectiveFallbackModel
        : this.ctx.session.config.fallbackModel;
      const fallbackRouted = fallbackModel ? (fallbackRoutedModel ?? fallbackModel) : undefined;
      const fallbackIsK2 = fallbackRouted
        ? KimiProvider.isKimiK2Point7Model(fallbackRouted)
        : false;
      const mixedChain =
        thinkingModes !== 'off' &&
        Boolean(fallbackRouted) &&
        !isCuratedOutModel(fallbackModel!, providerId) &&
        fallbackIsK2 &&
        !primaryIsK2;
      const fixedBudgetNeeded = primaryIsK2
        ? thinkingConfig?.type !== 'enabled' ||
          thinkingConfig.budgetTokens !== thinkingBudget('medium')
        : mixedChain && (!thinkingConfig || thinkingConfig.type === 'disabled');
      if (fixedBudgetNeeded) {
        thinkingConfig = { type: 'enabled', budgetTokens: thinkingBudget('medium') };
        effort = undefined;
      }
    }

    return { thinking: thinkingConfig, effort };
  }

  addSessionStateOptions(options: Options): Options {
    const result = { ...options } as Options & { thinking?: ThinkingConfig };

    if (this.ctx.session.sdkSessionId) {
      result.resume = this.ctx.session.sdkSessionId;
    }

    const resumeSessionAt = this.ctx.peekPendingResumeSessionAt?.();
    if (resumeSessionAt && result.resume) {
      result.resumeSessionAt = resumeSessionAt;
    }

    const { thinking: thinkingConfig, effort } = this.resolveThinkingOptions();
    const env = { ...result.env };
    delete env[DISABLE_THINKING_ENV];
    if (thinkingConfig?.type === 'disabled') env[DISABLE_THINKING_ENV] = '1';
    result.env = env;

    if (thinkingConfig) {
      result.thinking = thinkingConfig;
    } else {
      delete (result as Record<string, unknown>).thinking;
    }
    if (effort) {
      result.effort = effort;
    } else {
      delete (result as Record<string, unknown>).effort;
    }

    return result as Options;
  }

  hasChosenThinkingLevel(): boolean {
    const persisted = this.ctx.db?.getSession(this.ctx.session.id)?.config?.thinkingLevel;
    const globalSettings = this.ctx.settingsManager.getGlobalSettings();
    return (
      (persisted ?? this.ctx.session.config.thinkingLevel ?? globalSettings.thinkingLevel) !==
      undefined
    );
  }

  getEffectiveThinkingLevel(): Thinking {
    const persisted = this.ctx.db?.getSession(this.ctx.session.id)?.config?.thinkingLevel;
    const globalSettings = this.ctx.settingsManager.getGlobalSettings();
    return (
      parseThinking(
        persisted ?? this.ctx.session.config.thinkingLevel ?? globalSettings.thinkingLevel
      ) ?? 'off'
    );
  }

  private getSdkResumeWorkspacePath(): string | undefined {
    return this.ctx.session.sdkOriginPath ?? this.getCwd();
  }

  getCwd(): string | undefined {
    if (this.ctx.session.worktree) {
      return this.ctx.session.worktree.worktreePath;
    }
    return this.ctx.session.workspacePath ?? undefined;
  }

  private buildSystemPrompt(spaceBriefing: string | undefined): Options['systemPrompt'] {
    const config = this.ctx.session.config;

    if (config.systemPrompt !== undefined) {
      return this.buildCustomSystemPrompt(config.systemPrompt, spaceBriefing);
    }

    const legacyToolsConfig = config.tools;
    const useClaudeCodePreset = legacyToolsConfig?.useClaudeCodePreset ?? true;

    if (useClaudeCodePreset) {
      const presetConfig: Options['systemPrompt'] = {
        type: 'preset',
        preset: 'claude_code',
      };

      const append = this.joinSystemPromptAppendParts([
        spaceBriefing,
        this.ctx.session.worktree ? this.getWorktreeIsolationText() : undefined,
      ]);
      if (append) {
        presetConfig.append = append;
        presetConfig.snapshot = RECORD_HOST_AUTHORED_PROMPT;
      }

      return presetConfig;
    }

    const parts = [
      spaceBriefing,
      this.ctx.session.worktree ? this.getMinimalWorktreePrompt() : undefined,
    ];
    const plain = parts.some((part) => part?.trim()) ? this.joinSystemPromptAppendParts(parts) : '';
    return plain ? buildHostAuthoredPrompt(plain) : undefined;
  }

  private buildCustomSystemPrompt(
    systemPrompt: SystemPromptConfig,
    spaceBriefing: string | undefined
  ): Options['systemPrompt'] {
    if (typeof systemPrompt === 'string') {
      return buildHostAuthoredPrompt(
        this.joinSystemPromptAppendParts([
          systemPrompt,
          spaceBriefing,
          this.ctx.session.worktree ? this.getWorktreeIsolationText() : undefined,
        ])
      );
    }

    if (systemPrompt.type === 'preset' && systemPrompt.preset === 'claude_code') {
      const presetConfig: Options['systemPrompt'] = {
        type: 'preset',
        preset: 'claude_code',
      };

      const append = this.joinSystemPromptAppendParts([
        systemPrompt.append,
        spaceBriefing,
        this.ctx.session.worktree ? this.getWorktreeIsolationText() : undefined,
      ]);
      if (append) {
        presetConfig.append = append;
        presetConfig.snapshot = RECORD_HOST_AUTHORED_PROMPT;
      }

      return presetConfig;
    }

    return undefined;
  }

  private joinSystemPromptAppendParts(parts: Array<string | undefined>): string {
    return [
      ...parts,
      !neoRuntimeBinding(this.ctx.db, this.ctx.session.id) && this.getCwd()
        ? workerWorkLocationsBrief(this.getCwd()!)
        : undefined,
    ]
      .map((part) => part?.trim())
      .filter((part): part is string => !!part)
      .join('\n\n');
  }

  private getWorktreeIsolationText(): string {
    const wt = this.ctx.session.worktree!;
    return fillPrompt(WORKTREE_ISOLATION_PROMPT, {
      worktree_path: wt.worktreePath,
      branch: wt.branch,
      main_repo_path: wt.mainRepoPath,
    });
  }

  private getMinimalWorktreePrompt(): string {
    const wt = this.ctx.session.worktree!;
    return fillPrompt(MINIMAL_WORKTREE_PROMPT, {
      worktree_path: wt.worktreePath,
      branch: wt.branch,
      main_repo_path: wt.mainRepoPath,
    });
  }

  private getDisallowedTools(): string[] {
    const config = this.ctx.session.config;
    const disallowedTools: string[] = [];

    if (config.disallowedTools && config.disallowedTools.length > 0) {
      disallowedTools.push(...config.disallowedTools);
    }

    if (this.exaWebToolsActivation) {
      disallowedTools.push(...this.exaWebToolsActivation.disallowedTools);
    }

    if (neoRuntimeBinding(this.ctx.db, this.ctx.session.id)) {
      disallowedTools.push(...neoSecretReadRules());
    }

    return [...new Set(disallowedTools)];
  }

  private getAllowedTools(): string[] {
    const config = this.admittedConfig();

    if (config.allowedTools && config.allowedTools.length > 0) {
      return [...config.allowedTools];
    }

    return [];
  }

  private getMcpServers(): Record<string, unknown> | undefined {
    const config = this.ctx.session.config;
    if (config.mcpServers !== undefined) {
      return config.mcpServers as Record<string, unknown>;
    }

    return undefined;
  }

  private mergePlugins(
    configPlugins: Options['plugins'],
    skillPlugins: Array<{ type: 'local'; path: string }>
  ): Options['plugins'] {
    if (!configPlugins && skillPlugins.length === 0) return undefined;
    return [...(configPlugins ?? []), ...skillPlugins];
  }

  private getAdditionalDirectories(): string[] | undefined {
    const directories: string[] = [];

    const dataDir = getDataDir();
    directories.push(join(homedir(), '.claude'));
    directories.push(dataDir);
    directories.push(workerRoot());

    if (this.ctx.session.worktree) {
      const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
      directories.push('/tmp', '/tmp/claude', `/tmp/zsh-${uid}`);
    }

    return directories;
  }

  private getMergedEnvironmentVars(
    sessionProviderEnvVars: Record<string, string> = {}
  ): Record<string, string> | undefined {
    const globalSettings = this.ctx.settingsManager.getGlobalSettings();
    const sessionEnv = this.admittedConfig().env;

    const providerEnvVars = new Set([
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_MODEL',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL',
      'ANTHROPIC_DEFAULT_SONNET_MODEL',
      'ANTHROPIC_DEFAULT_OPUS_MODEL',
      'API_TIMEOUT_MS',
      'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
    ]);
    providerEnvVars.add('CLAUDE_CODE_AUTO_COMPACT_WINDOW');
    providerEnvVars.add('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE');
    providerEnvVars.add('ANTHROPIC_CUSTOM_HEADERS');
    const processProviderEnvVars = new Set(providerEnvVars);
    processProviderEnvVars.add('CLAUDE_CODE_SUBAGENT_MODEL');
    processProviderEnvVars.add('ENABLE_TOOL_SEARCH');

    const excludedEnvVars = new Set(['PORT', 'HYPERNEO_PORT', 'NEOKAI_PORT']);
    const mergedEnv: Record<string, string> = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] =>
          entry[1] !== undefined &&
          !excludedEnvVars.has(entry[0]) &&
          !processProviderEnvVars.has(entry[0]) &&
          !PROVIDER_KEY_ENV_VARS.has(entry[0])
      )
    );
    mergedEnv.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS = '1';
    mergedEnv.HYPERNEO_SESSION_ID = this.ctx.session.id;
    mergedEnv.HYPERNEO_SESSION_DOOR = sessionDoorPath();

    if (this.ctx.session.config.provider === 'anthropic' || !this.ctx.session.config.provider) {
      const authToken = process.env.ANTHROPIC_AUTH_TOKEN;
      if (authToken?.startsWith('sk-ant-oat')) {
        mergedEnv.ANTHROPIC_AUTH_TOKEN = authToken;
      }
      const oauthToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
      if (oauthToken) {
        mergedEnv.CLAUDE_CODE_OAUTH_TOKEN = oauthToken;
      }
    } else {
      const providerVars = [
        'ANTHROPIC_BASE_URL',
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_AUTH_TOKEN',
        'ANTHROPIC_MODEL',
        'ANTHROPIC_DEFAULT_HAIKU_MODEL',
        'ANTHROPIC_DEFAULT_SONNET_MODEL',
        'ANTHROPIC_DEFAULT_OPUS_MODEL',
        'API_TIMEOUT_MS',
        'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
      ];
      for (const key of NON_ANTHROPIC_PREFIX_PROVIDER_VARS) {
        const value = sessionProviderEnvVars[key];
        if (value !== undefined && value !== '') {
          mergedEnv[key] = value;
        }
      }
      for (const key of providerVars) {
        const value = process.env[key];
        if (value !== undefined && value !== '') {
          mergedEnv[key] = value;
        }
      }
    }

    if (globalSettings.env) {
      for (const [key, value] of Object.entries(globalSettings.env)) {
        if (value !== undefined && !providerEnvVars.has(key)) {
          mergedEnv[key] = value;
        }
      }
    }

    if (sessionEnv) {
      for (const [key, value] of Object.entries(sessionEnv)) {
        if (value !== undefined && !providerEnvVars.has(key)) {
          mergedEnv[key] = value;
        }
      }
    }

    const proxyEnvVars = [
      'HTTPS_PROXY',
      'HTTP_PROXY',
      'NODE_USE_ENV_PROXY',
      'NODE_EXTRA_CA_CERTS',
    ] as const;
    for (const key of proxyEnvVars) {
      const value = process.env[key];
      if (value !== undefined) {
        mergedEnv[key] = value;
      }
    }

    return Object.keys(mergedEnv).length > 0 ? mergedEnv : undefined;
  }

  private getPermissionMode(): PermissionMode {
    const config = this.admittedConfig();
    if (config.permissionMode) {
      if (config.permissionMode === 'default') {
        return 'bypassPermissions';
      }
      return config.permissionMode;
    }

    const globalSettings = this.ctx.settingsManager.getGlobalSettings();
    if (globalSettings.permissionMode) {
      if (globalSettings.permissionMode === 'default') {
        return 'bypassPermissions';
      }
      return globalSettings.permissionMode;
    }

    return 'bypassPermissions';
  }

  private buildHooks(
    askUserQuestionHook?: HookCallback,
    rootNeo = false,
    receivedHumanInputs?: ReceivedHumanInputsSource
  ): Options['hooks'] {
    const hooks: NonNullable<Options['hooks']> = {};
    const preToolUse: NonNullable<Options['hooks']>['PreToolUse'] = [];

    if (askUserQuestionHook) {
      preToolUse.push({
        matcher: 'AskUserQuestion',
        timeout: 86400,
        hooks: [askUserQuestionHook],
      });
    }

    const loopDetectorHooks = createLoopDetectorHooks();
    preToolUse.push({
      hooks: [loopDetectorHooks.preToolUse],
    });

    const guards = this.ctx.toolGuards;
    if (guards?.length) {
      const byMatcher = new Map<string, DeclarativeToolGuard[]>();
      for (const guard of guards) {
        if (!guard || typeof guard !== 'object' || !guard.matcher) continue;
        const existing = byMatcher.get(guard.matcher) ?? [];
        existing.push(guard);
        byMatcher.set(guard.matcher, existing);
      }

      for (const [matcher, matcherGuards] of byMatcher) {
        preToolUse.push({
          matcher,
          hooks: matcherGuards.map(compileToolGuard),
        });
      }
    }

    preToolUse.push({
      matcher: 'SendMessage',
      hooks: [createSendMessageRedirectHook((id) => !!this.ctx.db?.getSession?.(id))],
    });

    const bashScopePrefixes = extractBashScopePrefixes(this.ctx.session.config.allowedTools ?? []);
    if (bashScopePrefixes.length > 0) {
      preToolUse.push({
        matcher: 'Bash',
        hooks: [createBashScopeHook(bashScopePrefixes)],
      });
    }

    if (this.ctx.desktopContextBudget) {
      preToolUse.push({
        hooks: [
          async (input) => {
            if (
              input.hook_event_name !== 'PreToolUse' ||
              !this.ctx.desktopContextBudget?.gated ||
              input.tool_name === `mcp__${DESKTOP_MCP_SERVER_NAME}__blue_pill`
            )
              return {};
            return {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason:
                  'Context is nearly full. Call blue_pill with your handoff (task, progress, next step) before any other tool.',
              },
            };
          },
        ],
      });
    }

    const globalSettings = this.ctx.settingsManager.getGlobalSettings();
    const outputLimiterSettings = globalSettings.outputLimiter;
    const outputLimiterEnabled =
      outputLimiterSettings && resolveConfig(outputLimiterSettings).enabled;
    if (outputLimiterEnabled) {
      preToolUse.push({
        hooks: [createOutputLimiterPreHook(outputLimiterSettings)],
      });
    }

    if (preToolUse.length > 0) {
      hooks.PreToolUse = preToolUse;
    }

    const postHooks: NonNullable<Options['hooks']>['PostToolUse'] = [];
    postHooks.push({ hooks: [loopDetectorHooks.postToolUse] });
    if (outputLimiterEnabled) {
      postHooks.push({ hooks: [createOutputLimiterPostHook(outputLimiterSettings)] });
    }
    hooks.PostToolUse = postHooks;

    const postFailureHooks: NonNullable<Options['hooks']>['PostToolUseFailure'] = [];
    postFailureHooks.push({ hooks: [loopDetectorHooks.postToolUseFailure] });
    if (rootNeo) {
      const todos = new NeoMatterRepository(this.ctx.db!.getDatabase());
      const memories = new NeoMemoryRepository(this.ctx.db!.gateway, () =>
        this.ctx.db!.getEmbedder()
      );
      Object.assign(
        hooks,
        neoPlanContextHooks(
          (withUnanswered) => todos.read('planContext', withUnanswered),
          (query) => memories.searchForInjection(query, 3),
          neoTurnContext(this.ctx.db!),
          { sessionId: this.ctx.session.id, humanInputs: () => receivedHumanInputs?.() ?? [] }
        )
      );
      const timeoutHook = createNeoBashTimeoutHook();
      postHooks.push({ matcher: 'Bash', hooks: [timeoutHook] });
      postFailureHooks.push({ matcher: 'Bash', hooks: [timeoutHook] });
    }
    hooks.PostToolUseFailure = postFailureHooks;
    return hooks;
  }

  private admittedConfig(session: Session = this.ctx.session): Session['config'] {
    const config = stripRejectedSessionConfig(session.config);
    if (!neoRuntimeBinding(this.ctx.db, session.id)) return config;
    return {
      ...config,
      ...(this.isNeoHelper(session)
        ? neoHelperTools()
        : neoReadTools(session.id.startsWith(NEO_NIGHTLY_PREFIX))),
    };
  }

  private isNeoHelper(session: Session = this.ctx.session): boolean {
    return !!neoCloneParent(this.ctx.db, session.id);
  }

  private async getSDKCliPath(): Promise<string | undefined> {
    const config = this.admittedConfig();

    if (config.pathToClaudeCodeExecutable) {
      return config.pathToClaudeCodeExecutable;
    }

    return awaitSDKCliPathForQuery();
  }

  private getOverrideDisabledSkillIds(): Set<string> {
    if (!this.ctx.skillOverrides?.length) return new Set();
    return new Set(this.ctx.skillOverrides.filter((o) => !o.enabled).map((o) => o.skillId));
  }

  private getSessionDisabledSkillIds(): Set<string> {
    const disabled = this.ctx.session.config.tools?.disabledSkills;
    if (!disabled?.length) return new Set();
    return new Set(disabled);
  }

  private isSkillScopeDisabled(
    skillId: string,
    overrideDisabled: Set<string>,
    sessionDisabled: Set<string>
  ): boolean {
    return overrideDisabled.has(skillId) || sessionDisabled.has(skillId);
  }

  private buildPluginsFromSkills(
    inputs = this.canonicalToolInputs()
  ): Array<{ type: 'local'; path: string }> {
    if (!this.ctx.skillsManager) return [];

    const skills = inputs?.instructionSkills ?? this.ctx.skillsManager.getEnabledSkills();
    const overrideDisabled = this.getOverrideDisabledSkillIds();
    const sessionDisabled = this.getSessionDisabledSkillIds();
    const plugins: Array<{ type: 'local'; path: string }> = [];

    for (const skill of skills) {
      if (!inputs && this.isSkillScopeDisabled(skill.id, overrideDisabled, sessionDisabled))
        continue;
      if (skill.sourceType === 'plugin' && skill.config.type === 'plugin') {
        plugins.push({ type: 'local', path: skill.config.pluginPath });
      }
    }

    return plugins;
  }

  private buildPluginsFromBuiltinSkills(
    inputs = this.canonicalToolInputs()
  ): Array<{ type: 'local'; path: string }> {
    if (!this.ctx.skillsManager) return [];

    const skills = inputs?.instructionSkills ?? this.ctx.skillsManager.getEnabledSkills();
    const overrideDisabled = this.getOverrideDisabledSkillIds();
    const sessionDisabled = this.getSessionDisabledSkillIds();
    const plugins: Array<{ type: 'local'; path: string }> = [];
    const wrappersRoot = defaultBuiltinSkillPluginRoot();

    for (const skill of skills) {
      if (!inputs && this.isSkillScopeDisabled(skill.id, overrideDisabled, sessionDisabled))
        continue;
      if (skill.sourceType === 'builtin' && skill.config.type === 'builtin') {
        if (!inputs && skill.config.spaceOnly === true && !this.ctx.session.context?.spaceId)
          continue;
        const wrapperDir = builtinSkillPluginPath(wrappersRoot, skill.config.commandName);
        plugins.push({ type: 'local', path: wrapperDir });
      }
    }

    return plugins;
  }

  private async getMcpServersFromSkills() {
    if (!this.ctx.skillsManager || !this.ctx.appMcpServerRepo) return {};

    const skills = this.ctx.skillsManager.getEnabledSkills();
    const overrideDisabled = this.getOverrideDisabledSkillIds();
    const sessionDisabled = this.getSessionDisabledSkillIds();
    const effectivelyEnabled = this.getEffectivelyEnabledAppServerIds();
    const servers: Record<string, SdkMcpServerConfig> = {};

    for (const skill of skills) {
      if (this.isSkillScopeDisabled(skill.id, overrideDisabled, sessionDisabled)) continue;
      if (skill.sourceType !== 'mcp_server' || skill.config.type !== 'mcp_server') continue;

      const appServer = this.ctx.appMcpServerRepo.get(skill.config.appMcpServerId);
      if (!appServer) continue;

      if (effectivelyEnabled !== null) {
        if (!effectivelyEnabled.has(appServer.id)) continue;
      } else if (!appServer.enabled) {
        continue;
      }

      const validation = this.validateAppMcpServer(appServer);
      if (!validation.valid) {
        this.logger.warn(`Skipping MCP server skill "${skill.name}": ${validation.error}`);
        continue;
      }

      const config = await this.appMcpServerToSdkConfig(appServer, skill.name);
      if (config) servers[skill.name] = config;
    }

    return servers;
  }

  private getEffectivelyEnabledAppServerIds(): Set<string> | null {
    const effective = this.resolveEffectiveRegistryServers();
    return effective === null ? null : new Set(effective.map((s) => s.id));
  }

  private resolveEffectiveRegistryServers(): AppMcpServer[] | null {
    if (!this.ctx.appMcpServerRepo || !this.ctx.mcpEnablementRepo) return null;
    const registry = this.ctx.appMcpServerRepo.list();
    const chain = scopeChainForSession(this.ctx.session);
    const overrides = this.ctx.mcpEnablementRepo.listForScopes(chain);
    return resolveMcpServers(this.ctx.session, registry, overrides);
  }

  private async getMcpServersFromRegistry() {
    const effective = this.resolveEffectiveRegistryServers();
    if (effective === null) return {};

    const skilledServerIds = this.getSkilledAppServerIds();
    const servers: Record<string, SdkMcpServerConfig> = {};
    for (const entry of effective) {
      if (skilledServerIds.has(entry.id)) continue;
      const validation = this.validateAppMcpServer(entry);
      if (!validation.valid) {
        this.logger.warn(`Skipping configured MCP server "${entry.name}": ${validation.error}`);
        continue;
      }
      const config = await this.appMcpServerToSdkConfig(entry, entry.name);
      if (config) servers[entry.name] = config;
    }
    return servers;
  }

  private getSkilledAppServerIds(): Set<string> {
    const skills = this.ctx.skillsManager?.listSkills() ?? [];
    const ids = new Set<string>();
    for (const skill of skills) {
      if (skill.sourceType !== 'mcp_server') continue;
      if (!isMcpServerSkillConfig(skill.config)) continue;
      ids.add(skill.config.appMcpServerId);
    }
    return ids;
  }

  private validateAppMcpServer(entry: AppMcpServer): ValidationResult {
    switch (entry.sourceType) {
      case 'stdio':
        if (!entry.command || entry.command.trim() === '') {
          return {
            valid: false,
            error: `stdio server "${entry.name}" is missing required field: command`,
          };
        }
        return { valid: true };
      case 'sse':
      case 'http':
        if (!entry.url || entry.url.trim() === '') {
          return {
            valid: false,
            error: `${entry.sourceType} server "${entry.name}" is missing required field: url`,
          };
        }
        return { valid: true };
      default: {
        const exhaustive: never = entry.sourceType;
        return {
          valid: false,
          error: `server "${entry.name}" has unknown sourceType: ${exhaustive}`,
        };
      }
    }
  }

  private async appMcpServerToSdkConfig(
    server: AppMcpServer,
    alias: string
  ): Promise<SdkMcpServerConfig | undefined> {
    if (server.auth) return this.ctx.mcpOAuthProxy?.(server.id, alias);
    switch (server.sourceType) {
      case 'stdio':
        return {
          command: server.command!,
          args: server.args ?? [],
          ...(server.env && Object.keys(server.env).length > 0 ? { env: server.env } : {}),
        };
      case 'sse':
        return {
          type: 'sse',
          url: server.url!,
          ...(server.headers && Object.keys(server.headers).length > 0
            ? { headers: server.headers }
            : {}),
        };
      case 'http':
        return {
          type: 'http',
          url: server.url!,
          ...(server.headers && Object.keys(server.headers).length > 0
            ? { headers: server.headers }
            : {}),
        };
      default: {
        const _exhaustive: never = server.sourceType;
        throw new Error(`Unknown MCP server source type: ${_exhaustive}`);
      }
    }
  }
}
