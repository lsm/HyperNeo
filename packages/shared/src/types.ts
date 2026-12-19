import type { ResolvedQuestion } from './state-types.ts';
import type { SDKConfig, ToolsPresetConfig } from './types/sdk-config.ts';
import type { ChatDisplayMode, FallbackModelEntry, SettingSource } from './types/settings.ts';
import type { DeclarativeToolGuard } from './types/space.ts';
import type { OxapHarnessId } from './types/oxap-harnesses.ts';
import type { SessionToolProfile, SessionToolSelection } from './types/session-tool-choice.ts';
import { parseThinking, THINKING, THINKING_LABELS, type Thinking } from './thinking.ts';

export type {
  ProviderCapabilities,
  ProviderId,
  ProviderSdkConfig,
  ProviderSessionConfig,
} from './provider/types.ts';
export type {
  AppMcpServer,
  AppMcpServerAuth,
  AppMcpServerSourceType,
  CreateAppMcpServerRequest,
  UpdateAppMcpServerRequest,
} from './types/app-mcp-server.ts';
export type {
  AgentDefinition,
  McpHttpServerConfig,
  McpServerConfig,
  McpSSEServerConfig,
  McpStdioServerConfig,
  SDKConfig,
  SystemPromptConfig,
  ThinkingConfig,
  ToolsPresetConfig,
  ValidationResult,
} from './types/sdk-config.ts';
export * from './types/daemon-config.ts';

export type SessionType = 'worker' | 'lobby' | 'space_chat';

export interface SessionContext {
  roomId?: string;
  lobbyId?: string;
  spaceId?: string;
  taskId?: string;
}

export interface SessionFeatures {
  rewind: boolean;
  worktree: boolean;
  coordinator: boolean;
  archive: boolean;
  sessionInfo: boolean;
}

export const DEFAULT_WORKER_FEATURES: SessionFeatures = {
  rewind: true,
  worktree: true,
  coordinator: true,
  archive: true,
  sessionInfo: true,
};

/** @public */
export const DEFAULT_LOBBY_FEATURES: SessionFeatures = {
  rewind: false,
  worktree: false,
  coordinator: false,
  archive: false,
  sessionInfo: false,
};

export interface SessionInfo {
  id: string;
  title: string;
  workspacePath: string | null;
  createdAt: string;
  lastActiveAt: string;
  status: SessionStatus;
  config: SessionConfig;
  metadata: SessionMetadata;
  worktree?: WorktreeMetadata;
  gitBranch?: string;
  sdkSessionId?: string;
  acpSessionId?: string;
  sdkOriginPath?: string;
  availableCommands?: string[];
  processingState?: string;
  archivedAt?: string;
  type?: SessionType;
  context?: SessionContext;
  parentSessionId?: string | null;
}

export type Session = SessionInfo;

export interface WorktreeMetadata {
  isWorktree: true;
  worktreePath: string;
  mainRepoPath: string;
  branch: string;
}

export interface CommitInfo {
  hash: string;
  message: string;
  author: string;
  date: string;
}

export interface WorktreeCommitStatus {
  hasCommitsAhead: boolean;
  commits: CommitInfo[];
  baseBranch: string;
}

export type SessionStatus = 'active' | 'pending_worktree_choice' | 'paused' | 'ended' | 'archived';
export type { RuntimeState } from './types/neo.ts';

export type Provider =
  | 'anthropic'
  | 'glm'
  | 'minimax'
  | 'opencode'
  | 'command-code'
  | 'deepseek'
  | 'kimi'
  | 'openrouter'
  | 'ollama'
  | 'ollama-cloud'
  | 'anthropic-copilot'
  | 'anthropic-codex';

export interface ProviderConfig {
  apiKey?: string;
  baseUrl?: string;
  [key: string]: unknown;
}

export interface ProviderInfo {
  id: Provider;
  name: string;
  baseUrl?: string;
  models: string[];
  available: boolean;
}

export type { Thinking } from './thinking.ts';

export function readThinkingLevel(level: unknown): Thinking {
  return parseThinking(level) ?? 'off';
}

export const PROVIDER_THINKING_MODES: Record<Provider, 'off' | 'on' | 'granular'> = {
  anthropic: 'granular',
  glm: 'granular',
  kimi: 'on',
  minimax: 'off',
  opencode: 'granular',
  'command-code': 'granular',
  deepseek: 'granular',
  openrouter: 'granular',
  ollama: 'off',
  'ollama-cloud': 'off',
  'anthropic-copilot': 'off',
  'anthropic-codex': 'granular',
};

export type ThinkingEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const THINKING_EFFORTS: readonly ThinkingEffort[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

export const THINKING_OPTIONS = THINKING.map((value) => ({ value, label: THINKING_LABELS[value] }));

export interface SessionConfig extends Omit<SDKConfig, 'tools'> {
  harness?: 'sdk' | OxapHarnessId;

  toolSelection?: SessionToolSelection;
  toolProfile?: SessionToolProfile;

  provider?: Provider;

  providerConfig?: ProviderConfig;

  model: string;

  maxTokens: number;

  temperature: number;

  autoScroll?: boolean;

  chatDisplayMode?: ChatDisplayMode;

  coordinatorMode?: boolean;

  thinkingLevel?: Thinking;

  autoCompactPercent?: number;

  autoCompactWindow?: number;

  queryMode?: 'immediate' | 'manual';

  tools?: ToolsConfig;

  sdkToolsPreset?: ToolsPresetConfig;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  spawnClaudeCodeProcess?: (options: any) => any;

  type?: SessionType;

  context?: SessionContext;

  features?: SessionFeatures;

  toolGuards?: DeclarativeToolGuard[];

  operationTools?: boolean;

  workerOperations?: boolean;
}

export interface ToolsConfig {
  useClaudeCodePreset?: boolean;
  settingSources?: SettingSource[];
  loadSettingSources?: boolean;
  disabledSkills?: string[];
}

export interface GlobalToolsConfig {
  systemPrompt: {
    claudeCodePreset: {
      allowed: boolean;
      defaultEnabled: boolean;
    };
  };
  settingSources: {
    project: {
      allowed: boolean;
      defaultEnabled: boolean;
    };
  };
  mcp: {
    allowProjectMcp: boolean;
    defaultProjectMcp: boolean;
  };
}

export const DEFAULT_GLOBAL_TOOLS_CONFIG: GlobalToolsConfig = {
  systemPrompt: {
    claudeCodePreset: {
      allowed: true,
      defaultEnabled: true,
    },
  },
  settingSources: {
    project: {
      allowed: true,
      defaultEnabled: true,
    },
  },
  mcp: {
    allowProjectMcp: true,
    defaultProjectMcp: false,
  },
};

export type SessionProgressStatus = 'pending' | 'in_progress' | 'completed';

export interface SessionProgressItem {
  id: string;
  content: string;
  status: SessionProgressStatus;
  activeForm?: string;
}

export interface SessionProgress {
  source: 'todo' | 'task';
  items: SessionProgressItem[];
  updatedAt: string;
  pendingTaskIds?: Record<string, string>;
}

export interface PendingModelSwitch {
  thinkingLevel?: Thinking;
  model: string;
  provider: string;
  requestedAt: number;
}

export interface ModelLimit {
  until: number;
  fallback: string;
}

export interface SessionMetadata {
  pendingHandoff?: {
    note: string;
    inputId: string;
    resumeId: string;
    sourceSdkId: string;
  };
  workerTemplate?: string;
  desktopControlChain?: FallbackModelEntry[];
  queryFailureEpisode?: {
    id: string;
    failures: number;
    retryAt: number;
    error: string;
    failed: boolean;
  };
  taskNotificationRequeryEpisode?: {
    episode: number;
    attempts: number;
    escalation: 'none' | 'pending' | 'done';
    closed: boolean;
  };
  executionProjectPath?: string;
  pendingAutoCompactPercent?: number | null;
  messageCount: number;
  progress?: SessionProgress;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  totalCost: number;
  toolCallCount: number;
  titleGenerated?: boolean;
  titleSetBy?: 'user' | 'auto';
  workspaceInitialized?: boolean;
  lastContextInfo?: ContextInfo | null;
  modelLimits?: Record<string, ModelLimit>;
  inputDraft?: string | null;
  inputDraftVoicePending?: string | null;
  inputDraftVoiceAppendLog?: Array<{ id: string; ts: number }> | null;
  removedOutputs?: string[];
  resolvedQuestions?: Record<string, ResolvedQuestion>;
  lastSdkCost?: number;
  costBaseline?: number;
  refusalRewindTargetUuid?: string | null;
  sdkCapabilities?: string[];
  pastSdkSessionIds?: string[];
  oapClearThreadId?: string;
  oapRecovery?: {
    previous: string | null;
    text: string;
    pendingOpen: boolean;
    claim?: string;
    failure?: 'same_native_thread';
  };
  pendingModelSwitch?: PendingModelSwitch | null;
  worktreeChoice?: {
    status: 'pending' | 'completed';
    choice?: 'worktree' | 'direct';
    createdAt?: string;
    completedAt?: string;
  };
  worktreeCleanup?: { directory: string; removed: boolean; reason?: string };
  exclusiveWorkspaceReleased?: true;
  archivedWorktree?: {
    mainRepoPath: string;
    worktreePath: string;
    branch: string;
  };
  sessionType?: SessionType;
  pairedSessionId?: string;
  currentTaskId?: string;
  clone?: {
    returnedAt?: string;
  };
  movedUnderParent?: boolean;
  recoveryContext?: {
    lastKnownState: string;
    pendingInstruction?: string;
    retryCount: number;
  };
  promptProvenance?: {
    source: string;
    hash: string;
    agentId?: string;
    agentName?: string;
    workflowRunId?: string;
    workflowId?: string;
    nodeId?: string;
    nodeName?: string;
  };
}

export type MessageContent = TextContent | ImageContent | ToolResultContent;

export interface TextContent {
  type: 'text';
  text: string;
}

export interface ImageContent {
  type: 'image';
  source: {
    type: 'base64';
    media_type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
    data: string;
  };
}

export interface ToolResultContent {
  type: 'tool_result';
  tool_use_id: string;
  content: string;
}

export interface MessageImage {
  data: string;

  media_type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
}

export type MessageDeliveryMode = 'immediate' | 'defer';

export type MessageOrigin = 'human' | 'system';

export type MessageInputKind = 'task' | 'human' | 'system';

export type HyperNeoActionMessage = {
  type: 'hyperneo_action';
  uuid: string;
  session_id: string;
  action: 'sdk_resume_choice';
  resolved: boolean;
  chosenOption?: 'start_fresh' | 'leave_as_is';
  error?: string;
  repairError?: string;
  timestamp: number;
};

export interface Tool {
  name: string;
  description: string;
  category: string;
  parameters: unknown;
}

export interface ToolBundle {
  name: string;
  tools: string[];
  description: string;
}

export interface Event {
  id: string;
  sessionId: string;
  type: EventType;
  data: unknown;
  timestamp: string;
}

export type EventType =
  | 'sdk.message'
  | 'context.updated'
  | 'context.compacting'
  | 'context.compacted'
  | 'tools.loaded'
  | 'tools.unloaded'
  | 'session.created'
  | 'session.updated'
  | 'session.voiceLanded'
  | 'session.deleted'
  | 'session.ended'
  | 'session.interrupted'
  | 'message.queued'
  | 'message.processing'
  | 'error'
  | 'session.create.request'
  | 'session.list.request'
  | 'session.get.request'
  | 'session.update.request'
  | 'session.delete.request'
  | 'message.send'
  | 'message.list.request'
  | 'message.sdkMessages.request'
  | 'system.health.request'
  | 'auth.status.request'
  | 'session.create.response'
  | 'session.list.response'
  | 'session.get.response'
  | 'session.update.response'
  | 'session.delete.response'
  | 'message.list.response'
  | 'message.sdkMessages.response'
  | 'system.health.response'
  | 'auth.status.response'
  | 'message.cancel'
  | 'client.typing'
  | 'client.presence'
  | 'client.cursor'
  | 'client.action'
  | 'client.interrupt'
  | 'client.ack'
  | 'ping'
  | 'pong';

export interface DataMigrationStatus {
  name: 'sdk_message_columns_backfill_v2';
  state: 'pending' | 'running' | 'complete' | 'failed';
  through: number;
  total: number;
}

export interface HealthStatus {
  dataMigration?: DataMigrationStatus;
  status: 'ok' | 'error';
  version: string;
  uptime: number;
  sessions: {
    active: number;
    total: number;
  };
  desktopApp?: {
    version: string | null;
    commit: string | null;
    matchesDaemon: boolean;
  } | null;
}

export type AuthMethod = 'oauth' | 'oauth_token' | 'api_key' | 'none';

export interface AuthStatus {
  method: AuthMethod;
  isAuthenticated: boolean;
  user?: {
    email?: string;
    name?: string;
  };
  expiresAt?: number;
  source?: 'env' | 'database';
}

export interface SlashCommand {
  name: string;
  description: string;
  usage?: string;
  aliases?: string[];
  category?: 'chat' | 'session' | 'system' | 'debug';
  requiresConfirmation?: boolean;
  parameters?: CommandParameter[];
}

export interface CommandParameter {
  name: string;
  description: string;
  type: 'string' | 'number' | 'boolean';
  required?: boolean;
  default?: unknown;
}

export interface ContextCategoryBreakdown {
  tokens: number;
  percent: number | null;
}

export interface ContextAPIUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  webSearchRequests?: number;
}

export interface ContextMessageBreakdown {
  toolCallTokens: number;
  toolResultTokens: number;
  attachmentTokens: number;
  assistantMessageTokens: number;
  userMessageTokens: number;
  redirectedContextTokens?: number;
  unattributedTokens?: number;
  toolCallsByType?: Array<{ name: string; callTokens: number; resultTokens: number }>;
  attachmentsByType?: Array<{ name: string; tokens: number }>;
}

export interface ContextInfo {
  model: string | null;
  totalUsed: number;
  totalCapacity: number;
  percentUsed: number;
  breakdown: Record<string, ContextCategoryBreakdown>;
  apiUsage?: ContextAPIUsage;
  autoCompactThreshold?: number;
  sdkAutoCompactThreshold?: number;
  autoCompactPercent?: number;
  autoCompactPercentOverride?: number;
  daemonBackstopActive?: boolean;
  isAutoCompactEnabled?: boolean;
  messageBreakdown?: ContextMessageBreakdown;
  lastUpdated?: number;
  source?: 'stream' | 'context-command' | 'sdk-get-context-usage' | 'merged';
}
