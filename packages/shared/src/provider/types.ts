import type { ModelInfo } from '../models.js';

export type ModelTier = 'sonnet' | 'haiku' | 'opus' | 'default';

export type ProviderId = string;

export interface ProviderCapabilities {
  streaming: boolean;
  extendedThinking: boolean;
  thinkingModes: 'off' | 'on' | 'granular';
  maxContextWindow: number;
  functionCalling: boolean;
  vision: boolean;
  nativeWebTools?: boolean;
}

export interface ProviderSdkConfig {
  envVars: Record<string, string>;
  sdkOptions?: Record<string, unknown>;
  isAnthropicCompatible: boolean;
  apiVersion?: string;
}

export type ProviderCredentials =
  | { type: 'api_key'; apiKey: string }
  | {
      type: 'oauth';
      accessToken?: string;
      refreshToken?: string;
      expiresAt?: number;
      raw?: Record<string, unknown>;
    };

export interface ProviderSessionConfig {
  apiKey?: string;
  baseUrl?: string;
  region?: unknown;
  workspacePath?: string;
  sessionId?: string;
  [key: string]: unknown;
}

export type ProviderFailureErrorKind = 'transient' | 'credential';

export interface ProviderAuthStatusInfo {
  isAuthenticated: boolean;
  method?: 'api_key' | 'oauth';
  credentialSource?: 'hyperneo' | 'inherited';
  credentialVersion?: number;
  expiresAt?: number;
  needsRefresh?: boolean;
  user?: {
    email?: string;
    name?: string;
  };
  error?: string;
  errorKind?: ProviderFailureErrorKind;
}

export type ProviderSignInState = 'waiting' | 'done' | 'failed';

export interface ProviderOAuthFlowData {
  type: 'redirect' | 'device';
  authUrl?: string;
  userCode?: string;
  verificationUri?: string;
  message: string;
}

export interface CuratedModel {
  id: string;
  name?: string;
}

export interface ListRemoteModelsOptions {
  force?: boolean;
  baseUrl?: string;
  discoveryOnly?: boolean;
}

export interface UsageWindow {
  label: string;
  used: number;
  limit: number;
  resetAt: string | null;
}

export interface UsageBalance {
  label: string;
  amount: number;
  currency: string;
  extra?: boolean;
}

export type ProviderUsageResult =
  | {
      supported: true;
      provider: string;
      windows: UsageWindow[];
      balances?: UsageBalance[];
    }
  | { supported: false; provider: string; reason: 'not_supported'; detail?: string };

export type TokenRefreshOutcome = 'refreshed' | 'transient' | 'definitive';

export type TokenRefreshResult =
  TokenRefreshOutcome | 'superseded' | { outcome: 'transient' | 'definitive'; oauthError: string };

export interface Provider {
  readonly id: ProviderId;

  readonly displayName: string;

  readonly capabilities: ProviderCapabilities;

  isAvailable(): Promise<boolean> | boolean;

  getModels(): Promise<ModelInfo[]>;

  getUsage?(): Promise<ProviderUsageResult>;

  getSignInState?(): ProviderSignInState | undefined;

  getCachedModels?(): ModelInfo[] | null;

  hasCuratedModelList?(): boolean;

  isCuratedModelVisible?(modelId: string): boolean;

  listRemoteModels?(options?: ListRemoteModelsOptions): Promise<ModelInfo[]>;

  getDiscoveryEndpointFingerprint?(discoveryBaseUrl?: string): string;

  ownsModel(modelId: string): boolean;

  getModelForTier(tier: ModelTier): string | undefined;

  buildSdkConfig(modelId: string, sessionConfig?: ProviderSessionConfig): ProviderSdkConfig;

  ensureBridgeStarted?(modelId: string, sessionConfig?: ProviderSessionConfig): Promise<void>;

  getModelsForSessionConfig?(sessionConfig?: ProviderSessionConfig): Promise<ModelInfo[]>;

  translateModelIdForSdk?(modelId: string): string;

  getTitleGenerationModel?(): string;

  getAuthStatus?(): Promise<ProviderAuthStatusInfo>;

  setCredentials?(credentials: ProviderCredentials): void | Promise<void>;

  getCredentials?(): Promise<ProviderCredentials | null> | ProviderCredentials | null;

  onCredentialsChanged?(
    listener: (credentials: ProviderCredentials) => void | Promise<void>
  ): () => void;

  startOAuthFlow?(): Promise<ProviderOAuthFlowData>;

  submitOAuthCallback?(callbackInput: string): Promise<{ ok: true } | { ok: false; error: string }>;

  logout?(): Promise<void>;

  refreshToken?(): Promise<TokenRefreshResult>;

  setSessionThinkingConfig?(
    sessionId: string,
    thinkingLevel: string | undefined
  ): void | Promise<void>;

  shutdown?(): Promise<void>;

  clearModelCache?(): void;

  setCuratedModels?(models: CuratedModel[] | undefined): void;

  setUseExtraCredits?(use: boolean): void;

  usesExtraCredits?(): boolean;

  getModelThinkingMode?(
    modelId: string,
    sessionConfig?: ProviderSessionConfig
  ): 'off' | 'on' | 'granular' | undefined;
  getModelEffortLevels?(
    modelId: string,
    sessionConfig?: ProviderSessionConfig
  ): Array<'low' | 'medium' | 'high' | 'xhigh' | 'max'> | undefined;
  getModelDefaultEffort?(
    modelId: string,
    sessionConfig?: ProviderSessionConfig
  ): 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined;
  getModelContextWindow?(modelId: string, sessionConfig?: ProviderSessionConfig): number;
  getServedModels?(): ModelInfo[];
  getRoutedModelId?(modelId: string, sessionConfig?: ProviderSessionConfig): string;
}

export interface ProviderContext {
  readonly provider: Provider;
  readonly sdkConfig: ProviderSdkConfig;
  readonly modelId: string;
  readonly sessionConfig?: ProviderSessionConfig;

  getSdkModelId(): string;

  buildSdkOptions<T extends Record<string, unknown>>(baseOptions: T): Promise<T>;
}

export interface ProviderInfo {
  id: ProviderId;
  name: string;
  available: boolean;
  capabilities: ProviderCapabilities;
  models: string[];
}
