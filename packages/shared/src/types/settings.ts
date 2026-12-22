import type { Thinking } from '../thinking.ts';
import type { CustomEndpointConfig } from './custom-endpoint.ts';
import type { SessionToolSelection } from './session-tool-choice.ts';

export const MAX_GITHUB_POLLING_INTERVAL_SECONDS = Math.floor(2_147_483_647 / 1000);

export type SettingSource = 'user' | 'project' | 'local';

export type PermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'dontAsk';

export interface SDKSupportedSettings {
  model?: string;

  permissionMode?: PermissionMode;
  allowedTools?: string[];
  disallowedTools?: string[];
  additionalDirectories?: string[];

  maxThinkingTokens?: number | null;

  env?: Record<string, string>;

  maxTurns?: number;
  maxBudgetUsd?: number;

  sandbox?: {
    enabled?: boolean;
    autoAllowBashIfSandboxed?: boolean;
    excludedCommands?: string[];
    allowUnsandboxedCommands?: boolean;
    network?: {
      allowUnixSockets?: string[];
      allowLocalBinding?: boolean;
      allowedDomains?: string[];
      allowAllUnixSockets?: boolean;
      httpProxyPort?: number;
      socksProxyPort?: number;
    };
  };

  betas?: Array<'context-1m-2025-08-07'>;

  systemPrompt?: string;
}

export interface FileOnlySettings {
  askPermissions?: string[];

  excludedCommands?: string[];
  allowUnsandboxedCommands?: boolean;

  outputStyle?: string;
  showArchived?: boolean;

  attribution?: {
    commit?: string;
    pr?: string;
  };

  outputLimiter?: {
    enabled?: boolean;
    bash?: {
      headLines?: number;
      tailLines?: number;
      excludedCommandPrefixes?: string[];
    };
    read?: {
      maxLines?: number;
    };
    grep?: {
      maxMatches?: number;
    };
    excludeTools?: string[];
  };
}

export interface FallbackModelEntry {
  model: string;
  provider: string;
  thinkingLevel?: Thinking;
}

export interface VoiceSettings {
  enabled: boolean;
  endpoint: string;
  model: string;
  apiKey?: string;
  hasApiKey?: boolean;
  apiKeyEndpoint?: string;
  hostKey?: { host: string; apiKey?: string };
  allowInsecureTls?: boolean;
  allowPrivateNetwork?: boolean;
  mode?: VoiceMode;
  tlsCaPem?: string;
  streamEndpoint?: string;
  streamProtocol?: VoiceStreamProtocol;
  recorded?: VoiceRecordedPart;
  live?: VoiceLivePart;
  speech?: VoiceSpeechPart;
}

export interface VoiceRecordedPart {
  provider: 'openai' | 'deepgram';
  endpoint: string;
  model: string;
}

export interface VoiceLivePart {
  provider: VoiceStreamProtocol;
  endpoint: string;
}

export interface VoiceSpeechPart {
  enabled?: boolean;
  provider: 'openai' | 'deepgram';
  endpoint: string;
  model?: string;
  voice?: string;
}

export type VoiceMode = 'batch' | 'streaming' | 'auto';

export type VoiceStreamProtocol = 'deepgram' | 'openai-realtime';

export interface NeoCompactionLimits {
  turnEndTokens?: number;
  hardLimitTokens?: number;
}

export interface NeoModelPreference {
  compaction?: NeoCompactionLimits;
  model: string;
  provider: string;
  thinkingLevel: Thinking;
  fallbacks?: (FallbackModelEntry & {
    thinkingLevel: Thinking;
    compaction?: NeoCompactionLimits;
  })[];
}

export const NEO_WORKER_PERMISSION_MODES = [
  'bypassPermissions',
  'auto',
  'acceptEdits',
  'default',
] as const;
export type NeoWorkerPermissionMode = (typeof NEO_WORKER_PERMISSION_MODES)[number];

export type NeoRuleSource = { sessionId: string; messageId: string } | { questionId: string };

export interface NeoSettings {
  front?: { enabled?: boolean; model?: NeoModelPreference };
  standingRules?: string[];
  standingRuleSources?: Record<string, NeoRuleSource>;
  preferences?: NeoModelPreference;
  packs?: string[];
  mutedSessions?: string[];
  autoDispatch?: boolean;
  workerPermissionMode?: NeoWorkerPermissionMode;
  maxRunningTodos?: number;
  maxRunningTodosPerProject?: number;
}

export const NEO_DEFAULT_PACKS = ['coding', 'delegation', 'model-routing'];

export const NEO_TODO_LIMIT_DEFAULTS = { running: 6, perGroup: 3 } as const;

const neoTodoLimit = (value: number | undefined, fallback: number) =>
  Number.isInteger(value) && value! >= 1 ? value! : fallback;

export function neoTodoLimits(settings?: NeoSettings): { running: number; perGroup: number } {
  return {
    running: neoTodoLimit(settings?.maxRunningTodos, NEO_TODO_LIMIT_DEFAULTS.running),
    perGroup: neoTodoLimit(settings?.maxRunningTodosPerProject, NEO_TODO_LIMIT_DEFAULTS.perGroup),
  };
}

export function neoWorkerPermissionMode(settings?: NeoSettings): NeoWorkerPermissionMode {
  const mode = settings?.workerPermissionMode;
  return mode && NEO_WORKER_PERMISSION_MODES.includes(mode) ? mode : 'auto';
}

export const NEO_STANDING_RULES_MAX = 20;
export const NEO_STANDING_RULE_MAX_CHARS = 500;

export function neoStandingRules(settings?: NeoSettings): string[] {
  return [...(settings?.standingRules ?? [])];
}

export interface ExaSettings {
  enabled: boolean;
  apiKey?: string;
  hasApiKey?: boolean;
  apiKeyFromEnv?: boolean;
}

export const VOICE_MAX_AUDIO_BYTES = 10 * 1024 * 1024;

export type ChatDisplayMode = 'full' | 'compact' | 'minimal';

export type LanguageSetting = 'system' | 'en' | 'zh-Hans';

export const WORKER_SANDBOX_MODES = ['off', 'always', 'on-demand'] as const;
export type WorkerSandboxMode = (typeof WORKER_SANDBOX_MODES)[number];

export interface DriverHealth {
  status: 'ok' | 'degraded' | 'unavailable';
  reason: string;
  clientVersions: Record<string, string>;
  checkedAt: number;
  unverifiedVersion: boolean;
  verifiedVersions?: Record<string, string>;
  verifiedAt?: number;
  verifiedJourney?: string;
  since?: number;
  limitedUntil?: number;
}

export interface GlobalSettings extends SDKSupportedSettings, FileOnlySettings {
  driverHealth?: Record<string, DriverHealth>;
  workerSandbox?: WorkerSandboxMode;
  desktopObservationCollapse?: boolean;
  toolSelectionDefaults?: SessionToolSelection;

  settingSources: SettingSource[];

  language?: LanguageSetting;

  providerModelAllowlists?: Record<string, string[]>;

  thinkingLevel?: Thinking;

  autoScroll?: boolean;

  chatDisplayMode?: ChatDisplayMode;

  githubPollingInterval?: number;

  coordinatorMode?: boolean;

  maxConcurrentWorkers?: number;

  modelProvider?: string;

  judgeModel?: { provider: string; model: string };

  fallbackModels?: FallbackModelEntry[];

  desktopControlModels?: FallbackModelEntry[];

  modelFallbackMap?: Record<string, FallbackModelEntry[]>;

  customEndpoints?: CustomEndpointConfig[];

  attachedDaemons?: { daemonId: string; url: string; displayName?: string }[];
  allowedHosts?: string[];

  voice?: VoiceSettings;

  exa?: ExaSettings;

  neo?: NeoSettings;

  workFeedScope?: 'all' | 'own';
  codexCuAutoReap?: boolean;
  codexAppServerBridge?: {
    enabled: boolean;
    port?: number;
    originalUrl?: string | null;
    remoteControl?: 'enabled' | 'skipped';
    decision?: 'asked' | 'approved' | 'declined';
    questionId?: string;
    unconfirmed?: true;
  };
  oxapHub?: { path: string; version: string; sha256: string };
}

export const DEFAULT_GLOBAL_SETTINGS: GlobalSettings = {
  workerSandbox: 'off',
  settingSources: ['user', 'project', 'local'],
  permissionMode: 'default',
  model: 'sonnet',
  showArchived: false,
  autoScroll: true,
  chatDisplayMode: 'compact',
  githubPollingInterval: 120,
  voice: {
    enabled: false,
    endpoint: '',
    model: '',
    allowInsecureTls: false,
    allowPrivateNetwork: false,
    mode: 'auto',
  },
  exa: {
    enabled: false,
  },
  coordinatorMode: false,
  maxConcurrentWorkers: 3,
  sandbox: {
    enabled: false,
    autoAllowBashIfSandboxed: true,
    excludedCommands: ['git'],
    network: {
      allowedDomains: [
        'github.com',
        '*.github.com',
        'gist.github.com',
        '*.npmjs.org',
        'registry.npmjs.org',
        '*.yarnpkg.com',
        'registry.yarnpkg.com',
        'packages.gitlab.com',
        '*.pkg.dev',
        'go.dev',
        'crates.io',
        'pypi.org',
        '*.pypi.org',
        'rubygems.org',
        '*.rubygems.org',
        '*.maven.org',
        '*.gradle.org',
        'cdn.jsdelivr.net',
        '*.cloudflare.com',
        'openai.com',
        '*.openai.com',
        'anthropic.com',
        '*.anthropic.com',
        'openrouter.ai',
        '*.openrouter.ai',
        '*.google.dev',
        '*.google.com',
        '*.googleapis.com',
        '*.googleusercontent.com',
        '*.gcp.goog',
        '*.run.app',
        '*.appspot.com',
        '*.cloudfunctions.net',
        'cohere.com',
        '*.cohere.com',
        'mistral.ai',
        '*.mistral.ai',
        'huggingface.co',
        '*.huggingface.co',
        'replicate.com',
        '*.replicate.com',
        'together.ai',
        '*.together.ai',
        'api.together.xyz',
        'groq.com',
        '*.groq.com',
      ],
      allowLocalBinding: true,
      allowAllUnixSockets: true,
    },
  },
  outputLimiter: {
    enabled: true,
    bash: {
      headLines: 100,
      tailLines: 200,
      excludedCommandPrefixes: [],
    },
    read: {
      maxLines: 1000,
    },
    grep: {
      maxMatches: 250,
    },
    excludeTools: [],
  },
};
