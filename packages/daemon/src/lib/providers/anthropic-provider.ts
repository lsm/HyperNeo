import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { QueryLike } from '../agent/query-like.ts';
import type {
  Provider,
  ProviderAuthStatusInfo,
  ProviderCapabilities,
  ProviderCredentials,
  ProviderOAuthFlowData,
  ProviderSdkConfig,
  ModelTier,
  ListRemoteModelsOptions,
  ProviderUsageResult,
  TokenRefreshResult,
} from '@hyperneo/shared/provider';
import type { SDKControlGetUsageResponse } from '@hyperneo/shared/sdk';
import type { ModelInfo } from '@hyperneo/shared';
import { awaitSDKCliPath, isRunningUnderBun } from '../agent/sdk-cli-resolver.js';
import { withSdkTranscriptRetention } from '../agent/sdk-transcript-retention.ts';
import { applyRecordedFailureToAuthStatus } from './provider-failure-store.js';
import { providerEnvCoordinator } from './provider-env-enrollment.ts';
import { anthropicContextWindow, isAnthropicSdkModelId } from './anthropic-sdk-models.js';
import {
  CLAUDE_SUBSCRIPTION_OAUTH_CONFIG,
  buildClaudeSubscriptionAuthorizeUrl,
  createClaudeSubscriptionPkce,
  createClaudeSubscriptionState,
  exchangeClaudeSubscriptionCode,
  parseClaudeSubscriptionCallback,
  refreshClaudeSubscriptionToken,
  type ClaudeSubscriptionTokenResponse,
} from './anthropic-subscription-oauth.js';
import { Logger } from '../logger.js';
import { PROVIDER_MODEL_LOAD_TIMEOUT_MS } from './discovery-refresh-pipeline.js';
import { usageWindowsFromControl } from './anthropic-usage-source.ts';
import { runClaudeControlQuery } from './claude-control-query.ts';

const logger = new Logger('anthropic-provider');

const OAUTH_FLOW_TIMEOUT_MS = 5 * 60 * 1000;
const ACCOUNT_QUERY_TIMEOUT_MS = 5_000;
const OAUTH_REFRESH_WINDOW_MS = 10 * 60 * 1000;

const CREDENTIAL_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_AUTH_TOKEN',
] as const;

type CredentialEnvKey = (typeof CREDENTIAL_ENV_KEYS)[number];

interface SdkModelRow {
  value: string;
  resolvedModel?: string;
  displayName: string;
  description: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: ModelInfo['effortLevels'];
}

function anthropicFamily(label: string): ModelInfo['family'] {
  const lower = label.toLowerCase();
  return (['opus', 'haiku', 'fable'] as const).find((family) => lower.includes(family)) ?? 'sonnet';
}

function readAccountEmail(credentials: ProviderCredentials | null): string | undefined {
  if (credentials?.type !== 'oauth') return undefined;
  const account = credentials.raw?.account as { email_address?: unknown } | undefined;
  return typeof account?.email_address === 'string' ? account.email_address : undefined;
}

export class AnthropicProvider implements Provider {
  readonly id = 'anthropic';
  readonly displayName = 'Anthropic';

  readonly capabilities: ProviderCapabilities = {
    streaming: true,
    extendedThinking: true,
    thinkingModes: 'granular',
    maxContextWindow: 200000,
    functionCalling: true,
    vision: true,
    nativeWebTools: true,
  };

  private modelCache: ModelInfo[] | null = null;
  private readonly sdkModelResolutions = new Map<string, string>();
  private credentials: ProviderCredentials | null = null;
  private requiresOwnLogin = false;
  private credentialsVersion = 0;
  private loginGeneration = 0;
  private credentialSignature: string | undefined;
  private inheritedAccountEmail: Promise<string | undefined> | undefined;
  private readonly credentialListeners = new Set<
    (credentials: ProviderCredentials) => void | Promise<void>
  >();
  private activeOAuthFlow: {
    state: string;
    verifier: string;
    authUrl: string;
    completed: boolean;
    submitting: boolean;
    committing: boolean;
    finish: ((error?: Error) => void) | null;
  } | null = null;

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly modelCacheKey: string = 'anthropic-global',
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  setCredentials(credentials: ProviderCredentials): void {
    if (credentials.type === 'oauth') this.requireOwnLogin();
    this.applyCredentials(credentials, true);
  }

  private applyCredentials(credentials: ProviderCredentials, startsLogin = false): void {
    const signature = JSON.stringify(credentials);
    if (signature !== this.credentialSignature) {
      this.credentialsVersion++;
      if (startsLogin) this.loginGeneration++;
      this.clearModelCache();
    }
    this.credentialSignature = signature;
    this.credentials = credentials;
  }

  requireOwnLogin(): void {
    if (this.requiresOwnLogin) return;
    this.requiresOwnLogin = true;
    this.loginGeneration++;
    this.credentialsVersion++;
    this.clearModelCache();
  }

  getCredentials(): ProviderCredentials | null {
    return this.credentials;
  }

  get credentialVersion(): number {
    return this.credentialsVersion;
  }

  get sdkLoginGeneration(): number {
    return this.loginGeneration;
  }

  get ownsLogin(): boolean {
    return this.requiresOwnLogin;
  }

  onCredentialsChanged(
    listener: (credentials: ProviderCredentials) => void | Promise<void>
  ): () => void {
    this.credentialListeners.add(listener);
    return () => this.credentialListeners.delete(listener);
  }

  private notifyCredentialsChanged(credentials: ProviderCredentials): void {
    for (const listener of this.credentialListeners) {
      void listener(credentials);
    }
  }

  async startOAuthFlow(): Promise<ProviderOAuthFlowData> {
    if (this.activeOAuthFlow && !this.activeOAuthFlow.completed) {
      return {
        type: 'redirect',
        authUrl: this.activeOAuthFlow.authUrl,
        message: 'OAuth flow already in progress. Complete authentication in your browser.',
      };
    }

    const { verifier, challenge } = createClaudeSubscriptionPkce();
    const state = createClaudeSubscriptionState();
    const flow = {
      state,
      verifier,
      authUrl: buildClaudeSubscriptionAuthorizeUrl({
        state,
        codeChallenge: challenge,
        redirectUri: CLAUDE_SUBSCRIPTION_OAUTH_CONFIG.manualRedirectUrl,
      }),
      completed: false,
      submitting: false,
      committing: false,
      finish: null as ((error?: Error) => void) | null,
    };
    this.activeOAuthFlow = flow;
    this.awaitOAuthFlowCompletion(flow).catch((error) => {
      logger.error('Claude subscription OAuth flow failed:', error);
    });

    return {
      type: 'redirect',
      authUrl: flow.authUrl,
      message:
        'Authorize in your browser, then paste the code shown on the Anthropic page to finish.',
    };
  }

  private awaitOAuthFlowCompletion(
    flow: NonNullable<AnthropicProvider['activeOAuthFlow']>
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!flow.committing) flow.finish?.(new Error('OAuth flow timed out'));
      }, OAUTH_FLOW_TIMEOUT_MS);
      flow.finish = (error?: Error) => {
        clearTimeout(timer);
        flow.completed = true;
        flow.finish = null;
        if (this.activeOAuthFlow === flow) {
          this.activeOAuthFlow = null;
        }
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      };
    });
  }

  async submitOAuthCallback(
    callbackInput: string,
    persist?: {
      write: (credentials: ProviderCredentials) => Promise<void>;
      serialize: (commit: () => Promise<boolean>) => Promise<boolean>;
    }
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const flow = this.activeOAuthFlow;
    if (!flow || flow.completed) {
      return {
        ok: false,
        error: 'No active OAuth login flow. Start the login again and paste the code.',
      };
    }
    if (flow.submitting) return { ok: false, error: 'Login is already being completed.' };
    const parsed = parseClaudeSubscriptionCallback(callbackInput);
    if (!parsed) {
      return {
        ok: false,
        error: 'Paste the authorization code shown after authorizing (code#state).',
      };
    }
    if ('error' in parsed) {
      flow.finish?.(new Error(parsed.error));
      return { ok: false, error: `Authorization failed: ${parsed.error}` };
    }
    if (parsed.state !== flow.state) {
      return {
        ok: false,
        error:
          'The pasted code does not match the current login flow. Restart the login and paste the new code.',
      };
    }
    flow.submitting = true;
    try {
      const tokens = await exchangeClaudeSubscriptionCode({
        code: parsed.code,
        state: flow.state,
        codeVerifier: flow.verifier,
        redirectUri: CLAUDE_SUBSCRIPTION_OAUTH_CONFIG.manualRedirectUrl,
        fetchImpl: this.fetchImpl,
      });
      const credentials = this.toClaudeSubscriptionCredentials(tokens, null);
      const commit = async () => {
        if (this.activeOAuthFlow !== flow) return false;
        flow.committing = true;
        await persist?.write(credentials);
        this.setCredentials(credentials);
        this.notifyCredentialsChanged(credentials);
        flow.finish?.();
        return true;
      };
      return (persist ? await persist.serialize(commit) : await commit())
        ? { ok: true }
        : { ok: false, error: 'Login was cancelled.' };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Token exchange failed';
      flow.finish?.(error instanceof Error ? error : new Error(message));
      return { ok: false, error: message };
    }
  }

  private toClaudeSubscriptionCredentials(
    tokens: ClaudeSubscriptionTokenResponse,
    previous: ProviderCredentials | null
  ): ProviderCredentials {
    const previousOauth = previous?.type === 'oauth' ? previous : null;
    const raw: Record<string, unknown> = { ...previousOauth?.raw };
    if (tokens.scope !== undefined) raw.scope = tokens.scope;
    if (tokens.account !== undefined) raw.account = tokens.account;
    if (tokens.organization !== undefined) raw.organization = tokens.organization;
    return {
      type: 'oauth',
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? previousOauth?.refreshToken,
      expiresAt: Date.now() + tokens.expires_in * 1000,
      raw,
    };
  }

  async refreshToken(): Promise<TokenRefreshResult> {
    const credentials = this.credentials;
    if (credentials?.type !== 'oauth' || !credentials.refreshToken) return 'definitive';
    const credentialsVersion = this.credentialsVersion;
    const result = await refreshClaudeSubscriptionToken({
      refreshToken: credentials.refreshToken,
      fetchImpl: this.fetchImpl,
    });
    if (credentialsVersion !== this.credentialsVersion) return 'superseded';
    if (!result.ok) {
      const outcome = result.definitive ? 'definitive' : 'transient';
      return result.oauthError ? { outcome, oauthError: result.oauthError } : outcome;
    }
    this.applyCredentials(this.toClaudeSubscriptionCredentials(result.token, credentials));
    return 'refreshed';
  }

  async logout(): Promise<void> {
    this.activeOAuthFlow?.finish?.(new Error('OAuth flow cancelled'));
    this.activeOAuthFlow = null;
    if (this.credentials !== null) {
      this.credentials = null;
      this.credentialSignature = undefined;
      this.loginGeneration++;
      this.credentialsVersion++;
      this.clearModelCache();
    }
  }

  isAvailable(): boolean {
    return !!this.getApiKey();
  }

  private selectedCredential(): { key: CredentialEnvKey; value: string } | null {
    const credentials = this.credentials;
    if (credentials?.type === 'api_key' && credentials.apiKey) {
      return { key: 'ANTHROPIC_API_KEY', value: credentials.apiKey };
    }
    if (credentials?.type === 'oauth' && credentials.accessToken) {
      return { key: 'CLAUDE_CODE_OAUTH_TOKEN', value: credentials.accessToken };
    }
    if (!this.requiresOwnLogin) {
      for (const key of CREDENTIAL_ENV_KEYS) {
        const value = this.env[key];
        if (value) return { key, value };
      }
    }
    return null;
  }

  getApiKey(): string | undefined {
    return this.selectedCredential()?.value;
  }

  async getAuthStatus(): Promise<ProviderAuthStatusInfo> {
    const version = this.credentialsVersion;
    const inherited =
      !this.requiresOwnLogin &&
      !this.credentials &&
      this.selectedCredential()?.key === 'CLAUDE_CODE_OAUTH_TOKEN';
    const lookup = inherited
      ? (this.inheritedAccountEmail ??= this.readControlQuery(async (query) => {
          const account = await query.accountInfo();
          return account.email;
        }, ACCOUNT_QUERY_TIMEOUT_MS).catch(() => undefined))
      : undefined;
    const inheritedEmail = await lookup;
    if (!inheritedEmail && this.inheritedAccountEmail === lookup) {
      this.inheritedAccountEmail = undefined;
    }
    return providerEnvCoordinator.runWithLease('anthropic.isAvailable', () => {
      const selected = this.selectedCredential();
      const credentials = this.credentials;
      const expiresAt = credentials?.type === 'oauth' ? credentials.expiresAt : undefined;
      const needsRefresh =
        typeof expiresAt === 'number' && expiresAt - Date.now() <= OAUTH_REFRESH_WINDOW_MS;
      const account =
        readAccountEmail(credentials) ??
        (version === this.credentialsVersion ? inheritedEmail : undefined);
      return applyRecordedFailureToAuthStatus(this.id, {
        isAuthenticated: !!selected,
        method:
          credentials?.type ??
          (selected?.key === 'CLAUDE_CODE_OAUTH_TOKEN' || this.requiresOwnLogin
            ? 'oauth'
            : 'api_key'),
        credentialSource:
          credentials || this.requiresOwnLogin ? 'hyperneo' : selected ? 'inherited' : undefined,
        credentialVersion: this.credentialsVersion,
        expiresAt,
        needsRefresh: needsRefresh || undefined,
        user: account ? { email: account } : undefined,
        error: selected
          ? undefined
          : this.requiresOwnLogin
            ? 'Sign in to Anthropic in HyperNeo Settings.'
            : 'Set ANTHROPIC_API_KEY, inherit Claude Code credentials, or log in with a Claude subscription.',
      });
    });
  }

  async shutdown(): Promise<void> {}

  async getModels(): Promise<ModelInfo[]> {
    if (this.modelCache) {
      return this.modelCache;
    }

    if (!this.isAvailable()) {
      return [];
    }

    return this.listRemoteModels();
  }

  async listRemoteModels(options?: ListRemoteModelsOptions): Promise<ModelInfo[]> {
    if (!this.isAvailable()) {
      throw new Error('Anthropic is not authenticated');
    }

    if (options?.force) {
      this.clearModelCache();
    } else if (this.modelCache) {
      return this.modelCache;
    }

    const credentialsVersion = this.credentialsVersion;
    const models = await this.loadModelsFromSdk();
    if (credentialsVersion !== this.credentialsVersion) {
      throw new Error('Anthropic credentials changed during model discovery');
    }
    this.modelCache = models;
    return models;
  }

  async getUsage(): Promise<ProviderUsageResult> {
    const version = this.credentialsVersion;
    if (this.selectedCredential()?.key === 'CLAUDE_CODE_OAUTH_TOKEN') {
      const response = (await this.readControlQuery((query) =>
        query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })
      ).catch(() => null)) as SDKControlGetUsageResponse | null;
      const windows = usageWindowsFromControl(response);
      if (windows && version === this.credentialsVersion) {
        return { supported: true, provider: this.id, windows };
      }
      return {
        supported: false,
        provider: this.id,
        reason: 'not_supported',
        detail: 'Claude returned no plan usage for this sign-in.',
      };
    }
    return { supported: false, provider: this.id, reason: 'not_supported' };
  }

  private loginScopes(): string | undefined {
    if (this.credentials?.type !== 'oauth') return undefined;
    const granted = this.credentials.raw?.scope;
    return typeof granted === 'string' && granted
      ? granted
      : CLAUDE_SUBSCRIPTION_OAUTH_CONFIG.refreshScopes.join(' ');
  }

  private async readControlQuery<T>(
    read: (
      query: ReturnType<typeof import('@anthropic-ai/claude-agent-sdk')['query']>
    ) => Promise<T>,
    timeout?: number
  ): Promise<T> {
    const env: Record<string, string | undefined> = { ...this.env };
    for (const [key, value] of Object.entries(this.buildSdkConfig().envVars)) {
      env[key] = value === '' ? undefined : value;
    }
    const scopes = this.loginScopes();
    if (scopes) env.CLAUDE_CODE_OAUTH_SCOPES = scopes;
    const cli = await awaitSDKCliPath();
    const profile = await mkdtemp(join(tmpdir(), 'hyperneo-usage-'));
    try {
      return await runClaudeControlQuery(
        {
          env: { ...env, CLAUDE_CONFIG_DIR: profile },
          cwd: profile,
          pathToClaudeCodeExecutable: cli,
        },
        read,
        timeout
      );
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  }

  private async loadModelsFromSdk(
    timeout: number = PROVIDER_MODEL_LOAD_TIMEOUT_MS
  ): Promise<ModelInfo[]> {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const env: Record<string, string | undefined> = { ...this.env };
    for (const [key, value] of Object.entries(this.buildSdkConfig().envVars)) {
      env[key] = value === '' ? undefined : value;
    }
    const tmpQuery = query({
      prompt: '',
      options: {
        model: 'default',
        env,
        cwd: process.cwd(),
        maxTurns: 0,
        pathToClaudeCodeExecutable: await awaitSDKCliPath(),
        executable: isRunningUnderBun() ? 'bun' : undefined,
        settings: withSdkTranscriptRetention(),
      },
    });

    try {
      const sdkModels = await Promise.race([
        tmpQuery.supportedModels(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('SDK model load timeout')), timeout)
        ),
      ]);
      return this.convertSdkModels(sdkModels);
    } finally {
      tmpQuery.interrupt().catch(() => {});
    }
  }

  convertSdkModels(sdkModels: SdkModelRow[]): ModelInfo[] {
    for (const model of sdkModels) {
      this.sdkModelResolutions.set(model.value, model.resolvedModel ?? model.value);
    }
    const models = sdkModels
      .filter((sdkModel) => isAnthropicSdkModelId(sdkModel.value))
      .map((sdkModel) => ({
        id: sdkModel.value === 'default' ? 'default' : (sdkModel.resolvedModel ?? sdkModel.value),
        name: sdkModel.displayName || sdkModel.value,
        alias: sdkModel.value,
        ...(/^(claude-)?sonnet(-|\[1m\]$|$)/i.test(sdkModel.value)
          ? { tier: 'cheap' as const }
          : /^(claude-)?opus(-|\[1m\]$|$)/i.test(sdkModel.value)
            ? { tier: 'strong' as const }
            : {}),
        family: anthropicFamily(
          `${sdkModel.resolvedModel ?? sdkModel.value} ${sdkModel.displayName}`
        ),
        provider: 'anthropic',
        contextWindow: /\[1m\]$/i.test(sdkModel.value)
          ? 1_000_000
          : anthropicContextWindow(sdkModel.resolvedModel ?? sdkModel.value),
        description: sdkModel.description || '',
        releaseDate: '',
        available: true,
        ...(sdkModel.supportsEffort && sdkModel.supportedEffortLevels?.length
          ? { effortLevels: sdkModel.supportedEffortLevels }
          : {}),
      }));
    return models.filter((model) => {
      const same = models.filter(({ id }) => id === model.id);
      return (same.find(({ alias }) => alias !== model.id) ?? same[0]) === model;
    });
  }

  translateModelIdForSdk(modelId: string): string {
    const resolved =
      this.sdkModelResolutions.get(modelId) ??
      this.modelCache?.find((model) => model.id === modelId || model.alias === modelId)?.id ??
      modelId;
    return anthropicContextWindow(resolved) === 1_000_000 && !/\[1m\]$/i.test(modelId)
      ? `${resolved}[1m]`
      : modelId;
  }

  getModelEffortLevels(modelId: string): ModelInfo['effortLevels'] {
    return this.modelCache?.find((model) => model.id === modelId || model.alias === modelId)
      ?.effortLevels;
  }

  ownsModel(modelId: string): boolean {
    const lower = modelId.toLowerCase();

    if (['sonnet', 'opus', 'haiku', 'fable'].includes(lower)) {
      return true;
    }

    if (lower === 'default') {
      return true;
    }

    if (lower.startsWith('claude-')) {
      return true;
    }

    const otherProviderPrefixes = [
      'glm-',
      'deepseek-',
      'openai-',
      'gpt-',
      'qwen-',
      'copilot-',
      'minimax-',
    ];
    if (otherProviderPrefixes.some((prefix) => lower.startsWith(prefix))) {
      return false;
    }

    return true;
  }

  getModelForTier(tier: ModelTier): string | undefined {
    const tierMap: Record<ModelTier, string> = {
      sonnet: 'sonnet',
      haiku: 'haiku',
      opus: 'opus',
      default: 'sonnet',
    };
    return tierMap[tier];
  }

  buildSdkConfig(): ProviderSdkConfig {
    const envVars: Record<string, string> = {};
    const selected = this.selectedCredential();
    if (!selected && this.requiresOwnLogin)
      throw new Error('Sign in to Anthropic in HyperNeo Settings.');
    if (selected) {
      envVars[selected.key] = selected.value;
      for (const key of CREDENTIAL_ENV_KEYS) {
        if (key !== selected.key && (selected.key === 'CLAUDE_CODE_OAUTH_TOKEN' || this.env[key])) {
          envVars[key] = '';
        }
      }
    }

    return {
      envVars,
      isAnthropicCompatible: true,
      apiVersion: 'v1',
    };
  }

  setModelCache(models: ModelInfo[]): void {
    this.modelCache = models;
  }

  clearModelCache(): void {
    this.modelCache = null;
    this.sdkModelResolutions.clear();
  }
}

export async function getAnthropicModelsFromQuery(
  queryObject: QueryLike | null
): Promise<ModelInfo[]> {
  if (!queryObject || typeof queryObject.supportedModels !== 'function') {
    return [];
  }

  const provider = new AnthropicProvider();
  try {
    const sdkModels = await queryObject.supportedModels();
    return provider.convertSdkModels(sdkModels);
  } catch {
    return [];
  }
}
