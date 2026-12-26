import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageHub } from '@hyperneo/shared';
import {
  setupProviderHandlers,
  resolveCredentialsForHydration,
} from '../../../../src/lib/rpc-handlers/provider-handlers';
import { getProviderRegistry, resetProviderRegistry } from '../../../../src/lib/providers/registry';
import { resetProviderFactory } from '../../../../src/lib/providers/factory';
import { AnthropicProvider } from '../../../../src/lib/providers/anthropic-provider';
import { GlmProvider } from '../../../../src/lib/providers/glm-provider';
import {
  clearModelsCache,
  getModelsCache,
  hasRefreshBeenAttemptedFor,
  setModelsCache,
} from '../../../../src/lib/model-service';
import { detectStrandedProviders } from '../../../../src/lib/rpc-handlers/session-handlers';
import {
  recordClassifiedProviderFailure,
  resetProviderFailureStore,
} from '../../../../src/lib/providers/provider-failure-store';
import type { ProviderRepository } from '../../../../src/storage/repositories/provider-repository';
import { attachProviderWriter } from '../../../helpers/provider-rpc-writes';
import type { ProviderCredentialManager } from '../../../../src/lib/credentials/provider-credential-manager';
import { KeychainUnavailableError } from '../../../../src/lib/credentials/credential-store';
import type { ProviderRecord, CreateProviderParams, ModelInfo } from '@hyperneo/shared';
import type { Provider, ProviderState } from '@hyperneo/shared/provider';
import type {
  DaemonInternalEventMap,
  InternalEventBus,
} from '../../../../src/lib/internal-event-bus';

const loginDir = mkdtempSync(join(tmpdir(), 'hyperneo-provider-handlers-'));
const previousDataDir = process.env.HYPERNEO_DATA_DIR;
process.env.HYPERNEO_DATA_DIR = loginDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.HYPERNEO_DATA_DIR;
  else process.env.HYPERNEO_DATA_DIR = previousDataDir;
  rmSync(loginDir, { recursive: true, force: true });
});

type RequestHandler = (data: unknown, context: unknown) => Promise<unknown>;

function createMockInternalEventBus(): InternalEventBus<DaemonInternalEventMap> {
  return {
    publishAsync: mock(() => {}),
    publish: mock(async () => ({ delivered: 0, failures: [] })),
    subscribe: mock(() => () => {}),
    off: mock(() => {}),
    clear: mock(() => {}),
    getHandlerCount: mock(() => 0),
  } as unknown as InternalEventBus<DaemonInternalEventMap>;
}

function createMockMessageHub(): { hub: MessageHub; handlers: Map<string, RequestHandler> } {
  const handlers = new Map<string, RequestHandler>();
  const hub = {
    onRequest: mock((method: string, handler: RequestHandler) => {
      handlers.set(method, handler);
      return () => handlers.delete(method);
    }),
  } as unknown as MessageHub;
  return { hub, handlers };
}

function createMockProviderRepo(): ProviderRepository {
  const records = new Map<string, ProviderRecord>();
  let nextId = 1;

  const repository = {
    listProviders: () => Array.from(records.values()).sort((a, b) => a.sortOrder - b.sortOrder),
    listEnabledProviders: () =>
      Array.from(records.values())
        .filter((r) => r.isEnabled)
        .sort((a, b) => a.sortOrder - b.sortOrder),
    getProvider: (id: string) => records.get(id) ?? null,
    getProviderByProviderId: (providerId: string) =>
      Array.from(records.values()).find((r) => r.providerId === providerId) ?? null,
    isProviderIdTaken: (providerId: string) =>
      Array.from(records.values()).some((r) => r.providerId === providerId),
    createProvider: (params: CreateProviderParams) => {
      const id = String(nextId++);
      const now = Date.now();
      const record: ProviderRecord = {
        id,
        providerId: params.providerId,
        displayName: params.displayName,
        kind: params.kind,
        authType: params.authType,
        isEnabled: params.isEnabled ?? true,
        isDefault: params.isDefault ?? false,
        sortOrder: params.sortOrder ?? 0,
        baseUrl: params.baseUrl,
        configJson: params.configJson,
        customEndpointConfigJson: params.customEndpointConfigJson,
        healthStatus: 'unknown',
        createdAt: now,
        updatedAt: now,
      };
      records.set(id, record);
      return record;
    },
    updateProvider: (id: string, params) => {
      const existing = records.get(id);
      if (!existing) return null;
      const updated = { ...existing, ...params, updatedAt: Date.now() };
      records.set(id, updated);
      return updated;
    },
    deleteProvider: (id: string) => {
      return records.delete(id);
    },
    setDefaultProvider: (id: string) => {
      for (const r of records.values()) {
        r.isDefault = r.id === id;
      }
    },
    countProviders: () => records.size,
  } as unknown as ProviderRepository;
  attachProviderWriter(repository);
  return repository;
}

function createMockCredentialManager(): ProviderCredentialManager {
  const store = new Map<string, string>();
  return {
    storeApiKey: mock(async (providerId: string, apiKey: string) => {
      store.set(providerId, apiKey);
    }),
    storeOAuthTokens: mock(async (providerId: string, tokens: object) => {
      store.set(providerId, JSON.stringify(tokens));
    }),
    hasAnthropicSettingsLogin: mock(async () => false),
    getCredentials: mock(async (providerId: string) => {
      const raw = store.get(providerId);
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw);
        if (parsed.accessToken !== undefined) {
          return { type: 'oauth' as const, accessToken: parsed.accessToken };
        }
      } catch {}
      return { type: 'api_key' as const, apiKey: raw };
    }),
    removeCredentials: mock(async (providerId: string) => {
      store.delete(providerId);
    }),
  } as unknown as ProviderCredentialManager;
}

describe('Provider RPC handlers', () => {
  let hubData: ReturnType<typeof createMockMessageHub>;
  let repo: ReturnType<typeof createMockProviderRepo>;
  let creds: ReturnType<typeof createMockCredentialManager>;
  let eventBus: ReturnType<typeof createMockInternalEventBus>;

  beforeEach(() => {
    hubData = createMockMessageHub();
    repo = createMockProviderRepo();
    creds = createMockCredentialManager();
    eventBus = createMockInternalEventBus();
    resetProviderRegistry();
    resetProviderFactory();
  });

  afterEach(() => {
    resetProviderRegistry();
    resetProviderFactory();
    clearModelsCache();
  });

  function setup(): Map<string, RequestHandler> {
    setupProviderHandlers({
      messageHub: hubData.hub,
      providerRepo: repo,
      credentialManager: creds,
      internalEventBus: eventBus,
    });
    return hubData.handlers;
  }

  describe('providers.list', () => {
    beforeEach(() => resetProviderFailureStore());
    afterEach(() => resetProviderFailureStore());

    it('returns empty array when no providers', async () => {
      const handlers = setup();
      const result = (await handlers.get('providers.list')!({}, {})) as {
        providers: ProviderRecord[];
      };
      expect(result.providers).toEqual([]);
    });

    it('returns providers with availability', async () => {
      repo.createProvider({
        providerId: 'anthropic',
        displayName: 'Anthropic',
        kind: 'built_in',
        authType: 'api_key',
      });
      const handlers = setup();
      const result = (await handlers.get('providers.list')!({}, {})) as {
        providers: Array<ProviderRecord & { available: boolean }>;
      };
      expect(result.providers.length).toBe(1);
      expect(result.providers[0].providerId).toBe('anthropic');
    });

    it('marks a throwing provider unavailable instead of failing the whole listing', async () => {
      const healthy = repo.createProvider({
        providerId: 'probe-ok',
        displayName: 'Probe OK',
        kind: 'built_in',
        authType: 'api_key',
      });
      const broken = repo.createProvider({
        providerId: 'probe-broken',
        displayName: 'Probe Broken',
        kind: 'built_in',
        authType: 'api_key',
      });
      getProviderRegistry().register({
        id: 'probe-ok',
        displayName: 'Probe OK',
        isAvailable: mock(async () => true),
      } as Provider);
      getProviderRegistry().register({
        id: 'probe-broken',
        displayName: 'Probe Broken',
        isAvailable: mock(async () => {
          throw new Error('probe exploded');
        }),
      } as Provider);
      const handlers = setup();

      const result = (await handlers.get('providers.list')!({}, {})) as {
        providers: Array<ProviderRecord & { available: boolean; state: ProviderState }>;
      };

      expect(result.providers).toHaveLength(2);
      const ok = result.providers.find((p) => p.id === healthy.id);
      const failed = result.providers.find((p) => p.id === broken.id);
      expect(ok?.available).toBe(true);
      expect(ok?.state).toBe('ready');
      expect(failed?.available).toBe(false);
      expect(failed?.state).toBe('unreachable');
    });

    it('leaves inherited account lookups to the auth details request', async () => {
      repo.createProvider({
        providerId: 'anthropic',
        displayName: 'Anthropic',
        kind: 'built_in',
        authType: 'oauth',
      });
      let lookups = 0;
      const provider = new AnthropicProvider({ CLAUDE_CODE_OAUTH_TOKEN: 'synthetic' });
      Object.defineProperty(provider, 'readControlQuery', {
        value: async () => {
          lookups++;
          throw new Error('account unavailable');
        },
      });
      getProviderRegistry().register(provider);
      const list = setup().get('providers.list')!;
      for (const options of [{}, { forNewSession: true }, { forSettings: true }]) {
        expect(await list(options, {})).toMatchObject({ providers: [{ state: 'ready' }] });
      }
      expect(lookups).toBe(0);
      await provider.getAuthStatus();
      expect(lookups).toBe(1);
    });

    it('lists usability without returning provider credentials or auth details', async () => {
      const cases = [
        ['disabled', 'api_key', false, 'off'],
        ['missing', 'api_key', false, 'needs_sign_in'],
        ['local', 'none', false, 'unreachable'],
        ['ollama', 'api_key', false, 'unreachable'],
        ['refresh', 'oauth', false, 'ready'],
        ['inherited', 'api_key', true, 'ready'],
        ['key-refused', 'api_key', true, 'refused'],
        ['signin-refused', 'oauth', true, 'needs_sign_in'],
        ['outage', 'api_key', true, 'unreachable'],
        ['login-required', 'oauth', true, 'needs_sign_in'],
        ['failed-check', 'api_key', true, 'unreachable'],
      ] as const;
      for (const [id, authType, available] of cases) {
        const record = repo.createProvider({
          providerId: id,
          displayName: id,
          kind: 'built_in',
          authType,
          isEnabled: id !== 'disabled',
        });
        if (id === 'disabled') continue;
        if (id === 'login-required') {
          repo.updateProvider(record.id, { healthStatus: 'unhealthy', needsLoginAt: 123 });
        }
        if (id === 'failed-check') repo.updateProvider(record.id, { healthStatus: 'unhealthy' });
        if (id.endsWith('-refused') || id === 'outage') {
          recordClassifiedProviderFailure(id, {
            errorKind: id === 'outage' ? 'transient' : 'credential',
            message: 'failure detail',
          });
        }
        getProviderRegistry().register({
          id,
          displayName: id,
          isAvailable: async () => available,
          getAuthStatus: async () => ({
            isAuthenticated: available || id === 'ollama',
            needsRefresh: id === 'refresh',
            credentialSource: id === 'inherited' ? 'inherited' : undefined,
          }),
          getCredentials: async () => ({ type: 'api_key', apiKey: 'secret-marker' }),
        } as Provider);
      }
      const result = (await setup().get('providers.list')!({}, {})) as {
        providers: Array<ProviderRecord & { state: ProviderState }>;
      };
      expect(result.providers.map((p) => [p.providerId, p.state])).toEqual(
        cases.map(([id, , , state]) => [id, state])
      );
      expect(JSON.stringify(result)).not.toContain('secret-marker');
      expect(JSON.stringify(result)).not.toContain('failure detail');
    });
  });

  describe('providers.listRemoteModels', () => {
    it('routes options through the provider capability and returns curation candidates', async () => {
      const created = repo.createProvider({
        providerId: 'remote',
        displayName: 'Remote',
        kind: 'built_in',
        authType: 'api_key',
      });
      const listRemoteModels = mock(async () => [
        {
          id: 'remote-model',
          name: 'Remote Model',
          alias: 'remote',
          family: 'remote',
          provider: 'remote',
          contextWindow: 1000,
          description: 'Remote model',
          releaseDate: '2026-01-01',
          available: true,
        },
      ]);
      getProviderRegistry().register({
        id: 'remote',
        listRemoteModels,
      } as unknown as Provider);
      const handlers = setup();

      const result = await handlers.get('providers.listRemoteModels')!(
        { id: created.id, options: { force: true, baseUrl: ' https://models.example/v1 ' } },
        {}
      );

      expect(listRemoteModels).toHaveBeenCalledWith({
        force: true,
        baseUrl: 'https://models.example/v1',
      });
      expect(result).toEqual({
        models: [{ id: 'remote-model', name: 'Remote Model', provider: 'remote' }],
      });
    });

    it('rejects unknown, unregistered, and unsupported providers', async () => {
      const unregistered = repo.createProvider({
        providerId: 'unregistered',
        displayName: 'Unregistered',
        kind: 'built_in',
        authType: 'none',
      });
      const unsupported = repo.createProvider({
        providerId: 'unsupported',
        displayName: 'Unsupported',
        kind: 'built_in',
        authType: 'none',
      });
      getProviderRegistry().register({ id: 'unsupported' } as Provider);
      const handlers = setup();
      const handler = handlers.get('providers.listRemoteModels')!;

      await expect(handler({ id: 'missing' }, {})).rejects.toThrow('Provider missing not found');
      await expect(handler({ id: unregistered.id }, {})).rejects.toThrow(
        'Provider unregistered is not registered'
      );
      await expect(handler({ id: unsupported.id }, {})).rejects.toThrow(
        'Provider unsupported does not support remote model listing'
      );
    });

    it.each([
      [null, 'Invalid remote model request'],
      [{}, 'Provider id is required'],
      [{ id: 'provider', extra: true }, 'Unknown remote model request field: extra'],
      [{ id: 'provider', options: null }, 'Remote model options must be an object'],
      [{ id: 'provider', options: { extra: true } }, 'Unknown remote model option: extra'],
      [{ id: 'provider', options: { force: 'yes' } }, 'force must be a boolean'],
      [{ id: 'provider', options: { command: 42 } }, 'Unknown remote model option: command'],
      [{ id: 'provider', options: { baseUrl: 42 } }, 'baseUrl must be a string'],
      [
        { id: 'provider', options: { baseUrl: `https://${'x'.repeat(2048)}` } },
        'baseUrl must be ≤ 2048 chars',
      ],
      [{ id: 'provider', options: { baseUrl: 'not a URL' } }, 'Invalid baseUrl'],
      [
        { id: 'provider', options: { baseUrl: 'file:///tmp/models' } },
        'baseUrl must use http:// or https://',
      ],
    ])('rejects invalid request %#', async (data: unknown, error: string) => {
      const created = repo.createProvider({
        providerId: 'provider',
        displayName: 'Provider',
        kind: 'built_in',
        authType: 'none',
      });
      const handlers = setup();
      const request =
        data && typeof data === 'object' && !Array.isArray(data) && 'id' in data
          ? { ...(data as Record<string, unknown>), id: created.id }
          : data;

      await expect(handlers.get('providers.listRemoteModels')!(request, {})).rejects.toThrow(error);
    });

    it('reports a removed stored provider as unavailable for discovery', async () => {
      const created = repo.createProvider({
        providerId: 'acp',
        displayName: 'Old stored provider',
        kind: 'built_in',
        authType: 'none',
      });
      const handler = setup().get('providers.listRemoteModels')!;
      await expect(handler({ id: created.id }, {})).rejects.toThrow(
        'Provider acp is not registered'
      );
    });
  });

  describe('voice credential namespace', () => {
    it('rejects creating a provider with a voice host credential id', async () => {
      await expect(
        setup().get('providers.create')!(
          {
            params: {
              providerId: 'voice-transcription:api.example.com',
              displayName: 'Voice',
              kind: 'built_in',
              authType: 'api_key',
            },
            credentials: { apiKey: 'other-key' },
          },
          {}
        )
      ).rejects.toThrow("providerId 'voice-transcription:api.example.com' is reserved");
    });

    it('allows updates and deletion of existing voice host credential ids', async () => {
      const record = repo.createProvider({
        providerId: 'voice-transcription:api.example.com',
        displayName: 'Voice',
        kind: 'built_in',
        authType: 'api_key',
      });
      const handlers = setup();
      const updated = (await handlers.get('providers.update')!(
        { id: record.id, params: { displayName: 'Updated' }, credentials: { apiKey: 'other-key' } },
        {}
      )) as { success: boolean; provider: ProviderRecord };
      expect(updated.success).toBe(true);
      expect(updated.provider.displayName).toBe('Updated');
      const deleted = (await handlers.get('providers.delete')!({ id: record.id }, {})) as {
        success: boolean;
      };
      expect(deleted.success).toBe(true);
    });
  });

  describe('checked provider saves', () => {
    const params = {
      providerId: 'anthropic',
      displayName: 'Claude',
      kind: 'built_in',
      authType: 'none',
    } as const;
    const credentials = { apiKey: 'candidate' };

    it('reserves time for the unknown reply before the default RPC timeout', async () => {
      const handlers = setup();
      const deadline = spyOn(AbortSignal, 'timeout');
      const request = spyOn(globalThis, 'fetch').mockRejectedValue(
        new DOMException('timeout', 'TimeoutError')
      );
      try {
        const reply = await handlers.get('providers.create')!(
          { params, credentials, checkKey: true },
          {}
        );
        expect(reply).toEqual({ success: false, keyCheck: 'unknown' });
        expect(request).toHaveBeenCalledTimes(1);
        expect(deadline.mock.calls[0][0]).toBeLessThanOrEqual(8000);
      } finally {
        request.mockRestore();
        deadline.mockRestore();
      }
    });

    it('rejects a checked save based on settings changed before the request', async () => {
      const handlers = setup();
      const { id } = repo.createProvider({ ...params, providerId: 'kimi' });
      const check = mock(async () => 'accepted' as const);
      getProviderRegistry().checkKey = check;
      const configJson = '{"region":"china","models":[{"id":"kimi-k3"}]}';
      repo.updateProvider(id, { configJson });
      for (const expectedConfigJson of [null, '{"region":"china"}']) {
        const reply = await handlers.get('providers.update')!(
          {
            id,
            params: { configJson: '{"region":"global"}' },
            expectedConfigJson,
            credentials,
            checkKey: true,
          },
          {}
        );
        expect(reply).toEqual({ success: false, keyCheck: 'unknown', configChanged: true });
      }
      expect(check).not.toHaveBeenCalled();
      expect(creds.storeApiKey).not.toHaveBeenCalled();
      expect(repo.getProvider(id)?.configJson).toBe(configJson);
    });

    it('lets ordinary saves finish during probes and rejects a stale Kimi check', async () => {
      const handlers = setup();
      const { id } = repo.createProvider({
        ...params,
        providerId: 'kimi',
        configJson: '{"region":"china"}',
      });
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const check = mock(async () => {
        await pending;
        return 'accepted' as const;
      });
      getProviderRegistry().checkKey = check;
      const create = handlers.get('providers.create')!;
      const update = handlers.get('providers.update')!;
      const creating = create({ params, credentials, checkKey: true }, {});
      const replacing = update({ id, params: {}, credentials, checkKey: true }, {});
      const ordinary = update({ id, params: { configJson: '{"region":"global"}' } }, {});
      const first = await Promise.race([
        ordinary,
        new Promise((resolve) => setImmediate(() => resolve('blocked'))),
      ]);
      release();
      const [created, replaced] = await Promise.all([creating, replacing, ordinary]);
      expect(first).toMatchObject({ success: true });
      expect(created).toMatchObject({ success: true });
      expect(replaced).toEqual({ success: false, keyCheck: 'unknown' });
      expect(creds.storeApiKey).toHaveBeenCalledTimes(1);
      expect(creds.storeApiKey).toHaveBeenCalledWith('anthropic', 'candidate');
    });

    for (const keyCheck of ['refused', 'unknown'] as const) {
      it(`leaves no provider or credential when creation returns ${keyCheck}`, async () => {
        const handlers = setup();
        const check = mock(async () => keyCheck);
        getProviderRegistry().checkKey = check;
        const reply = await handlers.get('providers.create')!(
          { params, credentials, checkKey: true },
          {}
        );
        expect(reply).toEqual({ success: false, keyCheck });
        expect(check).toHaveBeenCalledWith({
          providerId: 'anthropic',
          apiKey: 'candidate',
          region: undefined,
        });
        expect(repo.countProviders()).toBe(0);
        expect(creds.storeApiKey).not.toHaveBeenCalled();
        expect(eventBus.publish).not.toHaveBeenCalled();
      });

      it(`keeps the provider and original key when replacement returns ${keyCheck}`, async () => {
        const handlers = setup();
        const record = repo.createProvider({ ...params, authType: 'api_key' });
        await creds.storeApiKey(record.providerId, 'original');
        getProviderRegistry().checkKey = mock(async () => keyCheck);
        const reply = await handlers.get('providers.update')!(
          {
            id: record.id,
            params: { displayName: 'Changed', isEnabled: false },
            credentials,
            checkKey: true,
          },
          {}
        );
        expect(reply).toEqual({ success: false, keyCheck });
        expect(repo.getProvider(record.id)).toEqual(record);
        expect(creds.storeApiKey).toHaveBeenCalledTimes(1);
        expect(await creds.getCredentials(record.providerId)).toMatchObject({ apiKey: 'original' });
        expect(eventBus.publish).not.toHaveBeenCalled();
      });
    }

    it('uses the selected Kimi region, retaining it for a key-only replacement', async () => {
      const handlers = setup();
      const check = mock(async () => 'accepted' as const);
      getProviderRegistry().checkKey = check;
      const created = await handlers.get('providers.create')!(
        {
          params: { ...params, providerId: 'kimi', configJson: '{"region":"global"}' },
          credentials,
          checkKey: true,
        },
        {}
      );
      expect(created).toMatchObject({
        success: true,
        keyCheck: 'accepted',
        provider: { authType: 'api_key' },
      });
      expect(check).toHaveBeenCalledWith({
        providerId: 'kimi',
        apiKey: 'candidate',
        region: 'global',
      });
      const id = repo.getProviderByProviderId('kimi')!.id;
      for (const region of ['global', 'china']) {
        const apiKey = 'replacement-' + region;
        const reply = await handlers.get('providers.update')!(
          {
            id,
            params: region === 'global' ? {} : { configJson: JSON.stringify({ region }) },
            credentials: { apiKey },
            checkKey: true,
          },
          {}
        );
        expect(reply).toMatchObject({ success: true, keyCheck: 'accepted' });
        expect(check).toHaveBeenLastCalledWith({ providerId: 'kimi', apiKey, region });
        expect(await creds.getCredentials('kimi')).toMatchObject({ apiKey });
      }
    });

    it('cannot fall back to an unchecked save without a typed key', async () => {
      const handlers = setup();
      for (const credentials of [undefined, { apiKey: '  ' }, { oauthAccessToken: 'token' }]) {
        expect(
          await handlers.get('providers.create')!({ params, credentials, checkKey: true }, {})
        ).toEqual({ success: false, keyCheck: 'unknown' });
      }
      expect(repo.countProviders()).toBe(0);
      expect(creds.storeOAuthTokens).not.toHaveBeenCalled();
    });

    it('keeps both full settings saves unchecked', async () => {
      const handlers = setup();
      const check = mock(async () => 'refused' as const);
      getProviderRegistry().checkKey = check;
      const created = await handlers.get('providers.create')!(
        {
          params: { ...params, authType: 'api_key' },
          credentials,
        },
        {}
      );
      const record = repo.getProviderByProviderId('anthropic')!;
      expect(created).toEqual({ success: true, provider: record });
      const updated = await handlers.get('providers.update')!(
        {
          id: record.id,
          params: {},
          credentials: { apiKey: 'unchecked' },
        },
        {}
      );
      expect(updated).toEqual({ success: true, provider: repo.getProvider(record.id) });
      expect(check).not.toHaveBeenCalled();
      expect(creds.storeApiKey).toHaveBeenCalledWith('anthropic', 'unchecked');
    });
  });

  describe('providers.create', () => {
    it('creates a provider and stores credentials', async () => {
      const handlers = setup();
      const result = (await handlers.get('providers.create')!(
        {
          params: {
            providerId: 'openrouter',
            displayName: 'OpenRouter',
            kind: 'built_in',
            authType: 'api_key',
          },
          credentials: { apiKey: 'sk-or-test' },
        },
        {}
      )) as { success: boolean; provider: ProviderRecord };

      expect(result.success).toBe(true);
      expect(result.provider.providerId).toBe('openrouter');
      expect(creds.storeApiKey).toHaveBeenCalledWith('openrouter', 'sk-or-test');
    });

    it('does not store custom_endpoint credentials in the credential store', async () => {
      const handlers = setup();
      const result = (await handlers.get('providers.create')!(
        {
          params: {
            providerId: 'custom:lm',
            displayName: 'LM Studio',
            kind: 'custom_endpoint',
            authType: 'api_key',
          },
          credentials: { apiKey: 'inline-key' },
        },
        {}
      )) as { success: boolean; provider: ProviderRecord };

      expect(result.success).toBe(true);
      expect(creds.storeApiKey).not.toHaveBeenCalled();
    });

    it('does not log out a live built-in provider when created as disabled', async () => {
      const logout = mock(async () => {});
      getProviderRegistry().register({
        id: 'glm',
        displayName: 'GLM',
        capabilities: {
          streaming: false,
          extendedThinking: false,
          thinkingModes: 'off',
          maxContextWindow: 1000,
          functionCalling: false,
          vision: false,
        },
        isAvailable: () => true,
        getModels: async () => [],
        ownsModel: () => false,
        getModelForTier: () => undefined,
        buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: false }),
        logout,
        shutdown: mock(async () => {}),
      } as Provider);
      const handlers = setup();

      const result = (await handlers.get('providers.create')!(
        {
          params: {
            providerId: 'glm',
            displayName: 'GLM',
            kind: 'built_in',
            authType: 'none',
            isEnabled: false,
          },
        },
        {}
      )) as { provider: ProviderRecord };

      expect(result.provider.isEnabled).toBe(false);
      expect(getProviderRegistry().has('glm')).toBe(false);
      expect(logout).not.toHaveBeenCalled();
    });

    it('rolls back the provider row and surfaces keychain guidance when storeApiKey throws KeychainUnavailableError', async () => {
      creds.storeApiKey = mock(async () => {
        throw new KeychainUnavailableError('User interaction is not allowed.');
      });
      const handlers = setup();

      await expect(
        handlers.get('providers.create')!(
          {
            params: {
              providerId: 'openrouter',
              displayName: 'OpenRouter',
              kind: 'built_in',
              authType: 'api_key',
            },
            credentials: { apiKey: 'sk-or-test' },
          },
          {}
        )
      ).rejects.toThrow('macOS Keychain is locked or unavailable');

      expect(repo.listProviders()).toEqual([]);
      expect(eventBus.publishAsync).not.toHaveBeenCalled();
    });

    it('re-registers a built-in provider that was previously unregistered', async () => {
      const registry = getProviderRegistry();
      registry.unregister('anthropic-codex');
      expect(registry.has('anthropic-codex')).toBe(false);

      const handlers = setup();
      const result = (await handlers.get('providers.create')!(
        {
          params: {
            providerId: 'anthropic-codex',
            displayName: 'OpenAI (Codex)',
            kind: 'built_in',
            authType: 'oauth',
          },
        },
        {}
      )) as { success: boolean; provider: ProviderRecord };

      expect(result.success).toBe(true);
      expect(registry.has('anthropic-codex')).toBe(true);
    });

    it('rejects invalid kind', async () => {
      const handlers = setup();
      await expect(
        handlers.get('providers.create')!(
          {
            params: {
              providerId: 'x',
              displayName: 'X',
              kind: 'invalid',
              authType: 'api_key',
            },
          },
          {}
        )
      ).rejects.toThrow('kind must be one of');
    });

    it('emits providers.changed after creation', async () => {
      const handlers = setup();
      await handlers.get('providers.create')!(
        {
          params: {
            providerId: 'openrouter',
            displayName: 'OpenRouter',
            kind: 'built_in',
            authType: 'api_key',
          },
          credentials: { apiKey: 'sk-or-test' },
        },
        {}
      );
      expect(eventBus.publishAsync).toHaveBeenCalledWith('providers.changed', {
        sessionId: 'global',
      });
    });
  });

  describe('providers.update', () => {
    it('updates display name', async () => {
      const created = repo.createProvider({
        providerId: 'anthropic',
        displayName: 'Anthropic',
        kind: 'built_in',
        authType: 'api_key',
      });
      const handlers = setup();
      const result = (await handlers.get('providers.update')!(
        { id: created.id, params: { displayName: 'Anthropic Inc' } },
        {}
      )) as { success: boolean; provider: ProviderRecord };

      expect(result.success).toBe(true);
      expect(result.provider.displayName).toBe('Anthropic Inc');
    });

    it('emits providers.changed after update', async () => {
      const created = repo.createProvider({
        providerId: 'anthropic',
        displayName: 'Anthropic',
        kind: 'built_in',
        authType: 'api_key',
      });
      const handlers = setup();
      await handlers.get('providers.update')!(
        { id: created.id, params: { displayName: 'Anthropic Inc' } },
        {}
      );
      expect(eventBus.publishAsync).toHaveBeenCalledWith('providers.changed', {
        sessionId: 'global',
      });
    });
  });

  describe('providers.delete', () => {
    it('removes a built-in provider row', async () => {
      const created = repo.createProvider({
        providerId: 'anthropic',
        displayName: 'Anthropic',
        kind: 'built_in',
        authType: 'api_key',
      });
      const handlers = setup();
      const result = (await handlers.get('providers.delete')!({ id: created.id }, {})) as {
        success: boolean;
      };

      expect(result.success).toBe(true);
      expect(repo.getProvider(created.id)).toBeNull();
      expect(repo.listProviders().map((p) => p.providerId)).not.toContain('anthropic');
    });

    it('throws when provider not found', async () => {
      const handlers = setup();
      await expect(handlers.get('providers.delete')!({ id: 'missing' }, {})).rejects.toThrow(
        'not found'
      );
    });

    it('emits providers.changed after deletion', async () => {
      const created = repo.createProvider({
        providerId: 'anthropic',
        displayName: 'Anthropic',
        kind: 'built_in',
        authType: 'api_key',
      });
      const handlers = setup();
      await handlers.get('providers.delete')!({ id: created.id }, {});
      expect(eventBus.publishAsync).toHaveBeenCalledWith('providers.changed', {
        sessionId: 'global',
      });
    });
  });

  describe('providers.setDefault', () => {
    it('sets default provider', async () => {
      const a = repo.createProvider({
        providerId: 'a',
        displayName: 'A',
        kind: 'built_in',
        authType: 'none',
      });
      const b = repo.createProvider({
        providerId: 'b',
        displayName: 'B',
        kind: 'built_in',
        authType: 'none',
      });
      const cachedModels = [{ id: 'sonnet', provider: 'anthropic' } as ModelInfo];
      setModelsCache(new Map([['global', cachedModels]]));
      const handlers = setup();

      await handlers.get('providers.setDefault')!({ id: b.id }, {});
      expect(repo.getProvider(a.id)?.isDefault).toBe(false);
      expect(repo.getProvider(b.id)?.isDefault).toBe(true);
      expect(eventBus.publishAsync).toHaveBeenCalledWith('providers.changed', {
        sessionId: 'global',
      });
      expect(getModelsCache().get('global')).toEqual(cachedModels);
    });
  });

  describe('providers.create', () => {
    it('creates a provider and stores apiKey credentials', async () => {
      const handlers = setup();
      const result = (await handlers.get('providers.create')!(
        {
          params: {
            providerId: 'openrouter',
            displayName: 'OpenRouter',
            kind: 'built_in',
            authType: 'api_key',
          },
          credentials: { apiKey: 'sk-or-test' },
        },
        {}
      )) as { success: boolean; provider: ProviderRecord };

      expect(result.success).toBe(true);
      expect(result.provider.providerId).toBe('openrouter');
      expect(creds.storeApiKey).toHaveBeenCalledWith('openrouter', 'sk-or-test');
    });

    it('creates a provider and stores OAuth credentials', async () => {
      const handlers = setup();
      const result = (await handlers.get('providers.create')!(
        {
          params: {
            providerId: 'anthropic-codex',
            displayName: 'OpenAI (Codex)',
            kind: 'built_in',
            authType: 'oauth',
          },
          credentials: {
            oauthAccessToken: 'tok-test',
            oauthRefreshToken: 'ref-test',
            oauthExpiresAt: 12345678,
          },
        },
        {}
      )) as { success: boolean; provider: ProviderRecord };

      expect(result.success).toBe(true);
      expect(creds.storeOAuthTokens).toHaveBeenCalledWith('anthropic-codex', {
        accessToken: 'tok-test',
        refreshToken: 'ref-test',
        expiresAt: 12345678,
      });
    });

    it('rejects invalid kind', async () => {
      const handlers = setup();
      await expect(
        handlers.get('providers.create')!(
          {
            params: {
              providerId: 'x',
              displayName: 'X',
              kind: 'invalid',
              authType: 'api_key',
            },
          },
          {}
        )
      ).rejects.toThrow('kind must be one of');
    });
  });

  describe('providers.update', () => {
    it('updates display name', async () => {
      const created = repo.createProvider({
        providerId: 'anthropic',
        displayName: 'Anthropic',
        kind: 'built_in',
        authType: 'api_key',
      });
      const handlers = setup();
      const result = (await handlers.get('providers.update')!(
        { id: created.id, params: { displayName: 'Anthropic Inc' } },
        {}
      )) as { success: boolean; provider: ProviderRecord };

      expect(result.success).toBe(true);
      expect(result.provider.displayName).toBe('Anthropic Inc');
    });

    it('updates OAuth credentials', async () => {
      const created = repo.createProvider({
        providerId: 'anthropic-codex',
        displayName: 'OpenAI (Codex)',
        kind: 'built_in',
        authType: 'none',
      });
      const handlers = setup();
      const result = (await handlers.get('providers.update')!(
        {
          id: created.id,
          params: {},
          credentials: {
            oauthAccessToken: 'new-tok',
            oauthRefreshToken: 'new-ref',
            oauthExpiresAt: 87654321,
          },
        },
        {}
      )) as { success: boolean; provider: ProviderRecord };

      expect(result.success).toBe(true);
      expect(result.provider.authType).toBe('oauth');
      expect(creds.storeOAuthTokens).toHaveBeenCalledWith('anthropic-codex', {
        accessToken: 'new-tok',
        refreshToken: 'new-ref',
        expiresAt: 87654321,
      });
    });

    it('strips persisted discovery when credential update changes identity', async () => {
      const created = repo.createProvider({
        providerId: 'anthropic',
        displayName: 'Anthropic',
        kind: 'built_in',
        authType: 'api_key',
        configJson: JSON.stringify({
          command: 'test-command',
          discoveredModels: { models: [{ id: 'old-model' }] },
        }),
      });
      const handlers = setup();
      const result = (await handlers.get('providers.update')!(
        {
          id: created.id,
          params: {},
          credentials: { apiKey: 'new-key' },
        },
        {}
      )) as { success: boolean; provider: ProviderRecord };

      expect(result.success).toBe(true);
      expect(result.provider.authType).toBe('api_key');
      expect(result.provider.configJson).toBe(JSON.stringify({ command: 'test-command' }));
      const after = repo.getProvider(created.id);
      expect(after?.configJson).toBe(JSON.stringify({ command: 'test-command' }));
      expect(eventBus.publishAsync).toHaveBeenCalledTimes(1);
    });

    it('strips and clears cache even when the provider-row update fails after a credential write', async () => {
      const created = repo.createProvider({
        providerId: 'anthropic',
        displayName: 'Anthropic',
        kind: 'built_in',
        authType: 'api_key',
        configJson: JSON.stringify({
          command: 'test-command',
          discoveredModels: { models: [{ id: 'old-model' }] },
        }),
      });
      const originalUpdateProvider = repo.updateProvider.bind(repo);
      repo.updateProvider = (id: string, params: unknown) => {
        if ((params as Record<string, unknown>).authType !== undefined) {
          throw new Error('db fail');
        }
        return originalUpdateProvider(id, params as Partial<CreateProviderParams>);
      };

      const handlers = setup();
      await expect(
        handlers.get('providers.update')!(
          { id: created.id, params: {}, credentials: { apiKey: 'new-key' } },
          {}
        )
      ).rejects.toThrow('db fail');

      const after = repo.getProvider(created.id);
      expect(after?.configJson).toBe(JSON.stringify({ command: 'test-command' }));
      expect(eventBus.publishAsync).toHaveBeenCalledTimes(1);
    });

    it('surfaces keychain guidance and leaves the record untouched when storeApiKey throws KeychainUnavailableError', async () => {
      const created = repo.createProvider({
        providerId: 'anthropic',
        displayName: 'Anthropic',
        kind: 'built_in',
        authType: 'none',
      });
      creds.storeApiKey = mock(async () => {
        throw new KeychainUnavailableError('User interaction is not allowed.');
      });
      const handlers = setup();

      await expect(
        handlers.get('providers.update')!(
          { id: created.id, params: {}, credentials: { apiKey: 'sk-new' } },
          {}
        )
      ).rejects.toThrow('macOS Keychain is locked or unavailable');

      const after = repo.getProvider(created.id);
      expect(after?.authType).toBe('none');
      expect(eventBus.publishAsync).not.toHaveBeenCalled();
    });

    it('clears the global models cache and stranded-probe gate on disable→enable so recovery can run', async () => {
      const created = repo.createProvider({
        providerId: 'glm',
        displayName: 'GLM',
        kind: 'built_in',
        authType: 'none',
      });

      getProviderRegistry().register({
        id: 'glm',
        displayName: 'GLM',
        capabilities: {
          streaming: false,
          extendedThinking: false,
          thinkingModes: 'off',
          maxContextWindow: 1000,
          functionCalling: false,
          vision: false,
        },
        isAvailable: () => true,
        getModels: async () => [],
        ownsModel: () => true,
        getModelForTier: () => undefined,
        buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: false }),
      } as Provider);

      const anthropicOnly = [{ id: 'sonnet', provider: 'anthropic' } as ModelInfo];
      setModelsCache(new Map([['global', anthropicOnly]]));

      expect(await detectStrandedProviders(anthropicOnly)).toEqual(['glm']);
      expect(hasRefreshBeenAttemptedFor('glm')).toBe(true);
      expect(await detectStrandedProviders(anthropicOnly)).toEqual([]);

      const handlers = setup();

      await handlers.get('providers.update')!({ id: created.id, params: { isEnabled: false } }, {});
      expect(getProviderRegistry().has('glm')).toBe(false);
      expect(getModelsCache().size).toBe(0);
      expect(hasRefreshBeenAttemptedFor('glm')).toBe(false);

      await handlers.get('providers.update')!(
        { id: created.id, params: { isEnabled: true }, credentials: { apiKey: 'glm-key' } },
        {}
      );
      expect(getProviderRegistry().has('glm')).toBe(true);
      expect(hasRefreshBeenAttemptedFor('glm')).toBe(false);

      const provider = getProviderRegistry().get('glm');
      expect(provider).toBeDefined();
      expect(await provider!.isAvailable()).toBe(true);

      expect(await detectStrandedProviders(anthropicOnly)).toEqual(['glm']);
    });

    it('disable preserves stored credentials: disable must not log the provider out', async () => {
      const created = repo.createProvider({
        providerId: 'glm',
        displayName: 'GLM',
        kind: 'built_in',
        authType: 'none',
      });
      await creds.storeOAuthTokens('glm', { accessToken: 'glm-oauth-token' });

      const logout = mock(async () => {});
      getProviderRegistry().register({
        id: 'glm',
        displayName: 'GLM',
        capabilities: {
          streaming: false,
          extendedThinking: false,
          thinkingModes: 'off',
          maxContextWindow: 1000,
          functionCalling: false,
          vision: false,
        },
        isAvailable: () => true,
        getModels: async () => [],
        ownsModel: () => true,
        getModelForTier: () => undefined,
        buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: false }),
        logout,
        shutdown: mock(async () => {}),
      } as Provider);

      const handlers = setup();

      await handlers.get('providers.update')!({ id: created.id, params: { isEnabled: false } }, {});
      expect(getProviderRegistry().has('glm')).toBe(false);
      expect(logout).not.toHaveBeenCalled();
      expect(await creds.getCredentials('glm')).toEqual({
        type: 'oauth',
        accessToken: 'glm-oauth-token',
      });

      await handlers.get('providers.update')!({ id: created.id, params: { isEnabled: true } }, {});
      expect(getProviderRegistry().has('glm')).toBe(true);
      expect(logout).not.toHaveBeenCalled();
      expect(await creds.getCredentials('glm')).toEqual({
        type: 'oauth',
        accessToken: 'glm-oauth-token',
      });
    });
  });

  describe('providers.delete', () => {
    it('removes a built-in provider row', async () => {
      const created = repo.createProvider({
        providerId: 'anthropic',
        displayName: 'Anthropic',
        kind: 'built_in',
        authType: 'api_key',
      });
      const handlers = setup();
      const result = (await handlers.get('providers.delete')!({ id: created.id }, {})) as {
        success: boolean;
      };

      expect(result.success).toBe(true);
      expect(repo.getProvider(created.id)).toBeNull();
      expect(repo.listProviders().map((p) => p.providerId)).not.toContain('anthropic');
    });

    it('throws when provider not found', async () => {
      const handlers = setup();
      await expect(handlers.get('providers.delete')!({ id: 'missing' }, {})).rejects.toThrow(
        'not found'
      );
    });

    it('logs the provider out on delete (destructive removal clears stored credentials)', async () => {
      const created = repo.createProvider({
        providerId: 'anthropic',
        displayName: 'Anthropic',
        kind: 'built_in',
        authType: 'api_key',
      });
      const logout = mock(async () => {});
      getProviderRegistry().register({
        id: 'anthropic',
        displayName: 'Anthropic',
        capabilities: {
          streaming: false,
          extendedThinking: false,
          thinkingModes: 'off',
          maxContextWindow: 1000,
          functionCalling: false,
          vision: false,
        },
        isAvailable: () => true,
        getModels: async () => [],
        ownsModel: () => false,
        getModelForTier: () => undefined,
        buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: false }),
        logout,
        shutdown: mock(async () => {}),
      } as Provider);
      const handlers = setup();

      const result = (await handlers.get('providers.delete')!({ id: created.id }, {})) as {
        success: boolean;
      };

      expect(result.success).toBe(true);
      expect(logout).toHaveBeenCalled();
    });

    it('blocks delete when removeCredentials throws KeychainUnavailableError for built_in', async () => {
      const created = repo.createProvider({
        providerId: 'my-provider',
        displayName: 'My Provider',
        kind: 'built_in',
        authType: 'api_key',
      });
      creds.removeCredentials = mock(async () => {
        throw new KeychainUnavailableError('The user name or passphrase is not correct');
      });
      const handlers = setup();

      await expect(handlers.get('providers.delete')!({ id: created.id }, {})).rejects.toThrow(
        'security unlock-keychain'
      );

      expect(repo.getProvider(created.id)).not.toBeNull();
      expect(creds.removeCredentials).toHaveBeenCalledWith('my-provider');
      expect(eventBus.publishAsync).not.toHaveBeenCalled();
    });

    it('allows custom_endpoint delete even when keychain is locked', async () => {
      const created = repo.createProvider({
        providerId: 'my-endpoint',
        displayName: 'My Endpoint',
        kind: 'custom_endpoint',
        authType: 'api_key',
      });
      creds.removeCredentials = mock(async () => {
        throw new KeychainUnavailableError('keychain locked');
      });
      const handlers = setup();

      const result = (await handlers.get('providers.delete')!({ id: created.id }, {})) as {
        success: boolean;
      };

      expect(result.success).toBe(true);
      expect(repo.getProvider(created.id)).toBeNull();
      expect(creds.removeCredentials).not.toHaveBeenCalled();
      expect(eventBus.publishAsync).toHaveBeenCalledWith('providers.changed', {
        sessionId: 'global',
      });
    });

    it('rethrows non-keychain errors from removeCredentials', async () => {
      const created = repo.createProvider({
        providerId: 'my-provider',
        displayName: 'My Provider',
        kind: 'built_in',
        authType: 'api_key',
      });
      creds.removeCredentials = mock(async () => {
        throw new Error('database is locked');
      });
      const handlers = setup();

      await expect(handlers.get('providers.delete')!({ id: created.id }, {})).rejects.toThrow(
        'database is locked'
      );
    });
  });

  describe('providers.setDefault', () => {
    it('sets default provider', async () => {
      const a = repo.createProvider({
        providerId: 'a',
        displayName: 'A',
        kind: 'built_in',
        authType: 'none',
      });
      const b = repo.createProvider({
        providerId: 'b',
        displayName: 'B',
        kind: 'built_in',
        authType: 'none',
      });
      const handlers = setup();

      await handlers.get('providers.setDefault')!({ id: b.id }, {});
      expect(repo.getProvider(a.id)?.isDefault).toBe(false);
      expect(repo.getProvider(b.id)?.isDefault).toBe(true);
    });
  });

  describe('providers.test', () => {
    it('returns healthy for available provider', async () => {
      repo.createProvider({
        providerId: 'anthropic',
        displayName: 'Anthropic',
        kind: 'built_in',
        authType: 'api_key',
      });
      const registry = getProviderRegistry();
      registry.register({
        id: 'anthropic',
        displayName: 'Anthropic',
        capabilities: {
          streaming: true,
          extendedThinking: true,
          thinkingModes: 'granular',
          maxContextWindow: 200000,
          functionCalling: true,
          vision: true,
        },
        isAvailable: () => true,
        getModels: async () => [],
        ownsModel: () => true,
        getModelForTier: () => 'sonnet',
        buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: true }),
      } as Provider);

      const handlers = setup();
      const result = (await handlers.get('providers.test')!(
        { id: repo.listProviders()[0].id },
        {}
      )) as {
        healthy: boolean;
      };

      expect(result.healthy).toBe(true);
      expect(eventBus.publishAsync).toHaveBeenCalledWith('providers.changed', {
        sessionId: 'global',
      });
    });

    it('returns unhealthy for missing provider', async () => {
      const created = repo.createProvider({
        providerId: 'missing',
        displayName: 'Missing',
        kind: 'built_in',
        authType: 'api_key',
      });
      const handlers = setup();
      const result = (await handlers.get('providers.test')!({ id: created.id }, {})) as {
        healthy: boolean;
        error: string;
      };

      expect(result.healthy).toBe(false);
      expect(eventBus.publishAsync).toHaveBeenCalledWith('providers.changed', {
        sessionId: 'global',
      });
    });
  });

  describe('credential hydration (connected-vs-available gap)', () => {
    it('hydrates the live GLM provider on create with an API key', async () => {
      const handlers = setup();
      await handlers.get('providers.create')!(
        {
          params: {
            providerId: 'glm',
            displayName: 'GLM',
            kind: 'built_in',
            authType: 'api_key',
          },
          credentials: { apiKey: 'glm-key' },
        },
        {}
      );

      const provider = getProviderRegistry().get('glm');
      expect(provider).toBeDefined();
      expect(await provider!.isAvailable()).toBe(true);
    });

    it('hydrates from the request even when the credential-store read returns null', async () => {
      creds.getCredentials = mock(async () => null);
      const handlers = setup();

      await handlers.get('providers.create')!(
        {
          params: {
            providerId: 'glm',
            displayName: 'GLM',
            kind: 'built_in',
            authType: 'api_key',
          },
          credentials: { apiKey: 'glm-key' },
        },
        {}
      );

      const provider = getProviderRegistry().get('glm');
      expect(provider).toBeDefined();
      expect(await provider!.isAvailable()).toBe(true);
    });

    it('hydrates the live provider on update with an API key', async () => {
      const created = repo.createProvider({
        providerId: 'glm',
        displayName: 'GLM',
        kind: 'built_in',
        authType: 'none',
      });
      const handlers = setup();
      expect(getProviderRegistry().has('glm')).toBe(false);

      await handlers.get('providers.update')!(
        { id: created.id, params: {}, credentials: { apiKey: 'glm-key' } },
        {}
      );

      const provider = getProviderRegistry().get('glm');
      expect(provider).toBeDefined();
      expect(await provider!.isAvailable()).toBe(true);
    });

    it('invalidates the model cache when credentials change', async () => {
      const handlers = setup();
      await handlers.get('providers.create')!(
        {
          params: {
            providerId: 'glm',
            displayName: 'GLM',
            kind: 'built_in',
            authType: 'api_key',
          },
          credentials: { apiKey: 'glm-key' },
        },
        {}
      );

      expect(eventBus.publishAsync).toHaveBeenCalledWith('providers.changed', {
        sessionId: 'global',
      });
    });

    it('preserves the live key on a config-only resync instead of re-reading a stale store', async () => {
      const handlers = setup();
      await handlers.get('providers.create')!(
        {
          params: {
            providerId: 'glm',
            displayName: 'GLM',
            kind: 'built_in',
            authType: 'api_key',
          },
          credentials: { apiKey: 'new' },
        },
        {}
      );
      const provider = getProviderRegistry().get('glm') as GlmProvider | undefined;
      const credAfterCreate = provider?.getCredentials();
      expect(credAfterCreate?.type === 'api_key' && credAfterCreate.apiKey).toBe('new');

      creds.getCredentials = mock(async () => ({ type: 'api_key', apiKey: 'old' }));

      const created = repo.listProviders().find((p) => p.providerId === 'glm')!;
      await handlers.get('providers.update')!(
        { id: created.id, params: { configJson: '{"region":"x"}' } },
        {}
      );

      const credAfterUpdate = provider?.getCredentials();
      expect(credAfterUpdate?.type === 'api_key' && credAfterUpdate.apiKey).toBe('new');
    });

    it('hydrateOAuth: submitted tokens win over a stale store, raw preserved', async () => {
      const staleCm = {
        getCredentials: mock(async () => ({
          type: 'oauth' as const,
          accessToken: 'stale-tok',
          refreshToken: 'stale-ref',
          expiresAt: 111,
          raw: { accountId: 'acct-1', planType: 'pro' },
        })),
      } as unknown as ProviderCredentialManager;

      const creds = await resolveCredentialsForHydration(staleCm, 'anthropic-codex', {
        oauthAccessToken: 'fresh-tok',
        oauthRefreshToken: 'fresh-ref',
        oauthExpiresAt: 222,
      });

      expect(creds).toEqual({
        type: 'oauth',
        accessToken: 'fresh-tok',
        refreshToken: 'fresh-ref',
        expiresAt: 222,
        raw: { accountId: 'acct-1', planType: 'pro' },
      });
    });

    it('hydrateOAuth: submitted tokens do not inherit the stored login owner', async () => {
      const importedCm = {
        getCredentials: mock(async () => ({
          type: 'oauth' as const,
          accessToken: 'imported-tok',
          raw: { accountId: 'acct-1', owner: 'codex' },
        })),
      } as unknown as ProviderCredentialManager;

      const creds = await resolveCredentialsForHydration(importedCm, 'anthropic-codex', {
        oauthAccessToken: 'supplied-tok',
        oauthRefreshToken: 'supplied-ref',
      });

      expect(creds).toEqual({
        type: 'oauth',
        accessToken: 'supplied-tok',
        refreshToken: 'supplied-ref',
        expiresAt: undefined,
        raw: { accountId: 'acct-1' },
      });
    });

    it('hydrateOAuth: falls back to submitted tokens with no raw when store is empty', async () => {
      const emptyCm = {
        getCredentials: mock(async () => null),
      } as unknown as ProviderCredentialManager;

      const creds = await resolveCredentialsForHydration(emptyCm, 'anthropic-codex', {
        oauthAccessToken: 'fresh-tok',
        oauthRefreshToken: 'fresh-ref',
        oauthExpiresAt: 222,
      });

      expect(creds).toEqual({
        type: 'oauth',
        accessToken: 'fresh-tok',
        refreshToken: 'fresh-ref',
        expiresAt: 222,
      });
    });
  });
});
