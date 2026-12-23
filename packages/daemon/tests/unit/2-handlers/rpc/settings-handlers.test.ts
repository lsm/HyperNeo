import { describe, expect, it, beforeEach, mock, afterEach } from 'bun:test';
import { MessageHub, type GlobalSettings, DEFAULT_GLOBAL_SETTINGS } from '@hyperneo/shared';
import {
  applyProviderModelAllowlistsToEnv,
  keepNeoOwnedSettings,
  publishGlobalSettings,
  registerSettingsHandlers,
} from '../../../../src/lib/rpc-handlers/settings-handlers';
import type { SettingsManager } from '../../../../src/lib/settings-manager';
import type { NeoPack } from '../../../../src/lib/neo/pack-contract';
import { neoPackBriefs, neoPacks } from '../../../../src/lib/neo/pack-selection';
import type { DaemonHub } from '../../../helpers/daemon-hub';
import type { Database } from '../../../../src/storage/database';
import type {
  InternalEventBus,
  DaemonInternalEventMap,
} from '../../../../src/lib/internal-event-bus';
import type { ProviderCredentialManager } from '../../../../src/lib/credentials/provider-credential-manager';

type RequestHandler = (data: unknown, context: unknown) => Promise<unknown>;

function createMockMessageHub(): {
  hub: MessageHub;
  handlers: Map<string, RequestHandler>;
} {
  const handlers = new Map<string, RequestHandler>();

  const hub = {
    onRequest: mock((method: string, handler: RequestHandler) => {
      handlers.set(method, handler);
      return () => handlers.delete(method);
    }),
    onEvent: mock(() => () => {}),
    request: mock(async () => {}),
    event: mock(() => {}),
    joinChannel: mock(async () => {}),
    leaveChannel: mock(async () => {}),
    isConnected: mock(() => true),
    getState: mock(() => 'connected' as const),
    onConnection: mock(() => () => {}),
    onMessage: mock(() => () => {}),
    cleanup: mock(() => {}),
    registerTransport: mock(() => () => {}),
    registerRouter: mock(() => {}),
    getRouter: mock(() => null),
    getPendingCallCount: mock(() => 0),
  } as unknown as MessageHub;

  return { hub, handlers };
}

function createMockDaemonHub(): {
  daemonHub: DaemonHub;
  emitMock: ReturnType<typeof mock>;
} {
  const emitMock = mock(async () => {});
  const daemonHub = {
    emit: emitMock,
    on: mock(() => () => {}),
    off: mock(() => {}),
    once: mock(async () => {}),
  } as unknown as DaemonHub;

  return { daemonHub, emitMock };
}

function createMockInternalEventBus(): {
  bus: InternalEventBus<DaemonInternalEventMap>;
  publishAsyncMock: ReturnType<typeof mock>;
} {
  const publishAsyncMock = mock(() => {});
  const bus = {
    publishAsync: publishAsyncMock,
    publish: mock(async () => ({ delivered: 0, failures: [] })),
    subscribe: mock(() => () => {}),
    getHandlerCount: mock(() => 0),
    getHandlerCountForNamespace: mock(() => 0),
    clear: mock(() => {}),
    off: mock(() => {}),
  } as unknown as InternalEventBus<DaemonInternalEventMap>;

  return { bus, publishAsyncMock };
}

const defaultGlobalSettings: GlobalSettings = {
  ...DEFAULT_GLOBAL_SETTINGS,
  showArchived: false,
  model: 'claude-sonnet-4-20250514',
};

function createMockSettingsManager(): {
  settingsManager: SettingsManager;
  mocks: {
    getGlobalSettings: ReturnType<typeof mock>;
    updateGlobalSettings: ReturnType<typeof mock>;
    saveGlobalSettings: ReturnType<typeof mock>;
  };
} {
  const mocks = {
    getGlobalSettings: mock(() => defaultGlobalSettings),
    updateGlobalSettings: mock((updates: Partial<GlobalSettings>) => ({
      ...defaultGlobalSettings,
      ...updates,
    })),
    saveGlobalSettings: mock(() => {}),
  };

  return {
    settingsManager: {
      ...mocks,
      updateGlobalSettingsAsync: (updates: Partial<GlobalSettings>) => {
        const before = mocks.getGlobalSettings();
        const settings = mocks.updateGlobalSettings(keepNeoOwnedSettings(updates, before));
        return { settings, before, after: settings };
      },
      rollbackGlobalSettingsAsync: ({ before }: { before: Partial<GlobalSettings> }) =>
        mocks.saveGlobalSettings(before),
    } as unknown as SettingsManager,
    mocks,
  };
}

function createMockDatabase(): {
  db: Database;
  mocks: {
    getSession: ReturnType<typeof mock>;
    getDatabase: ReturnType<typeof mock>;
  };
} {
  const stmt = {
    get: mock(() => ({ totalCost: 0, totalTokens: 0, totalMessages: 0, sessionCount: 0 })),
    all: mock(() => []),
  };
  const mocks = {
    getSession: mock(() => ({
      id: 'session-123',
      workspacePath: '/workspace/test',
    })),
    getDatabase: mock(() => ({
      prepare: mock(() => stmt),
    })),
  };

  return {
    db: {
      getSession: mocks.getSession,
      getDatabase: mocks.getDatabase,
      workspaceHistory: {
        list: mock(() => []),
      },
      appMcpServers: {
        listImported: mock(() => []),
      },
    } as unknown as Database,
    mocks,
  };
}

function createMockCredentialManager(): {
  manager: ProviderCredentialManager;
  storeApiKey: ReturnType<typeof mock>;
  removeCredentials: ReturnType<typeof mock>;
  getCredentials: ReturnType<typeof mock>;
} {
  const storeApiKey = mock(async () => {});
  const removeCredentials = mock(async () => {});
  const getCredentials = mock(async () => null);
  const hasEnvironmentCredentials = mock(() => false);
  return {
    manager: {
      storeApiKey,
      removeCredentials,
      getCredentials,
      hasEnvironmentCredentials,
    } as unknown as ProviderCredentialManager,
    storeApiKey,
    removeCredentials,
    getCredentials,
  };
}

describe('Settings RPC Handlers', () => {
  let messageHubData: ReturnType<typeof createMockMessageHub>;
  let internalEventBusData: ReturnType<typeof createMockInternalEventBus>;
  let settingsManagerData: ReturnType<typeof createMockSettingsManager>;
  let dbData: ReturnType<typeof createMockDatabase>;

  beforeEach(() => {
    messageHubData = createMockMessageHub();
    internalEventBusData = createMockInternalEventBus();
    settingsManagerData = createMockSettingsManager();
    dbData = createMockDatabase();

    registerSettingsHandlers(
      messageHubData.hub,
      settingsManagerData.settingsManager,
      internalEventBusData.bus,
      dbData.db
    );
  });

  afterEach(() => {
    delete process.env.HYPERNEO_PROVIDER_MODEL_ALLOWLISTS;
    mock.restore();
  });

  describe('provider model allowlist sync', () => {
    it('hydrates provider allowlists into env for startup model initialization', () => {
      applyProviderModelAllowlistsToEnv({
        openrouter: ['xai/grok-4.3', ' deepseek/deepseek-v4-pro '],
        anthropic: ['claude-sonnet-4.6'],
      });

      expect(process.env.HYPERNEO_PROVIDER_MODEL_ALLOWLISTS).toBe(
        'openrouter:xai/grok-4.3\nopenrouter:deepseek/deepseek-v4-pro\nanthropic:claude-sonnet-4.6'
      );
    });

    it('clears provider allowlist env when no persisted allowlists exist', () => {
      process.env.HYPERNEO_PROVIDER_MODEL_ALLOWLISTS = 'openrouter:xai/grok-4.3';

      applyProviderModelAllowlistsToEnv(undefined);

      expect(process.env.HYPERNEO_PROVIDER_MODEL_ALLOWLISTS).toBeUndefined();
    });

    it('advances the removed provider revision when its allowlist key is dropped', async () => {
      const { syncProviderModelAllowlists } = await import(
        '../../../../src/lib/rpc-handlers/settings-handlers'
      );
      const { getProviderCatalogEpoch } = await import('../../../../src/lib/model-service');
      process.env.HYPERNEO_PROVIDER_MODEL_ALLOWLISTS = 'openrouter:xai/grok-4.3';
      const before = getProviderCatalogEpoch('openrouter');

      await syncProviderModelAllowlists({});

      expect(process.env.HYPERNEO_PROVIDER_MODEL_ALLOWLISTS).toBeUndefined();
      expect(getProviderCatalogEpoch('openrouter')).toBeGreaterThan(before);
    });
  });

  describe('settings.global.update', () => {
    it('saves desktop thinking levels and leaves the list intact on legacy input', async () => {
      const handler = messageHubData.handlers.get('settings.global.update')!;
      const desktopControlModels = [
        { provider: 'anthropic', model: 'first', thinkingLevel: ' MEDIUM ' },
        { provider: 'anthropic', model: 'backup', thinkingLevel: 'medium' },
      ];
      const save = (entries: typeof desktopControlModels) =>
        handler({ updates: { desktopControlModels: entries } }, {});

      await expect(save(desktopControlModels)).resolves.toMatchObject({
        success: true,
        settings: {
          desktopControlModels: [
            { ...desktopControlModels[0], thinkingLevel: 'medium' },
            desktopControlModels[1],
          ],
        },
      });
      await expect(
        save([desktopControlModels[0], { ...desktopControlModels[1], thinkingLevel: 'think16k' }])
      ).rejects.toThrow(/desktopControlModels\[1\]\.thinkingLevel.*think16k/);
      expect(settingsManagerData.mocks.updateGlobalSettings).toHaveBeenCalledTimes(1);
    });

    it('refuses caller-supplied tool defaults before changing any settings', async () => {
      const handler = messageHubData.handlers.get('settings.global.update')!;
      await expect(
        handler(
          { updates: { model: 'changed', toolSelectionDefaults: { version: 1, choices: {} } } },
          {}
        )
      ).rejects.toThrow(/toolSelectionDefaults.*daemon/);
      expect(settingsManagerData.mocks.updateGlobalSettings).not.toHaveBeenCalled();
      expect(settingsManagerData.mocks.saveGlobalSettings).not.toHaveBeenCalled();
    });

    it('updates global settings partially', async () => {
      const handler = messageHubData.handlers.get('settings.global.update');
      expect(handler).toBeDefined();

      const result = (await handler!({ updates: { model: 'claude-opus' } }, {})) as {
        success: boolean;
        settings: GlobalSettings;
      };

      expect(result.success).toBe(true);
      expect(result.settings.model).toBe('claude-opus');
    });

    it('publishes settings.updated event through internalEventBus', async () => {
      const handler = messageHubData.handlers.get('settings.global.update');
      expect(handler).toBeDefined();

      await handler!({ updates: { model: 'claude-opus' } }, {});

      expect(internalEventBusData.publishAsyncMock).toHaveBeenCalledWith(
        'settings.updated',
        expect.objectContaining({
          namespaceId: 'global',
        })
      );
    });

    it('publishes settings.updated through internalEventBus when showArchived changes', async () => {
      const handler = messageHubData.handlers.get('settings.global.update');
      expect(handler).toBeDefined();

      await handler!({ updates: { showArchived: true } }, {});

      expect(internalEventBusData.publishAsyncMock).toHaveBeenCalledWith(
        'settings.updated',
        expect.objectContaining({
          namespaceId: 'global',
        })
      );
    });

    it('refuses enabling a second pack that ranks model lines and keeps the saved packs', async () => {
      const ranker = (id: string): NeoPack => ({
        id,
        describe: id,
        instructions: () => null,
        rankLines: () => ({ ranked: [], skipped: [], exhausted: true }),
      });
      const installed = [ranker('first-routing'), ranker('second-routing')];
      let saved: GlobalSettings = { ...defaultGlobalSettings };
      const settingsManager = {
        getGlobalSettings: () => saved,
        updateGlobalSettingsAsync: (updates: Partial<GlobalSettings>) => {
          const before = saved;
          saved = { ...saved, ...keepNeoOwnedSettings(updates, saved) };
          return { settings: saved, before, after: saved };
        },
        rollbackGlobalSettingsAsync: ({ before }: { before: GlobalSettings }) => {
          saved = before;
        },
      } as unknown as SettingsManager;
      const hubData = createMockMessageHub();
      registerSettingsHandlers(
        hubData.hub,
        settingsManager,
        internalEventBusData.bus,
        dbData.db,
        undefined,
        () => installed
      );
      const handler = hubData.handlers.get('settings.global.update')!;

      await handler({ updates: { neo: { packs: ['first-routing'] } } }, {});
      await expect(
        handler({ updates: { neo: { packs: ['first-routing', 'second-routing'] } } }, {})
      ).rejects.toThrow(
        'Only one enabled pack may rank model lines, but first-routing and second-routing both do.'
      );

      const enabled = saved.neo?.packs ?? [];
      expect(enabled).toEqual(['first-routing']);
      expect(neoPacks({ builtins: installed, filePacks: [], enabled }).map((p) => p.id)).toEqual([
        'first-routing',
      ]);
      expect(neoPackBriefs(enabled, installed).map((brief) => brief.id)).toEqual(['first-routing']);
    });

    it('handles multiple updates', async () => {
      const handler = messageHubData.handlers.get('settings.global.update');
      expect(handler).toBeDefined();

      const result = (await handler!(
        { updates: { model: 'claude-opus', showArchived: true } },
        {}
      )) as { success: boolean; settings: GlobalSettings };

      expect(result.success).toBe(true);
      expect(result.settings.model).toBe('claude-opus');
      expect(result.settings.showArchived).toBe(true);
    });

    it('stores voice apiKey in credentials and returns only hasApiKey', async () => {
      const credentialManager = createMockCredentialManager();
      const hubData = createMockMessageHub();
      registerSettingsHandlers(
        hubData.hub,
        settingsManagerData.settingsManager,
        internalEventBusData.bus,
        dbData.db,
        credentialManager.manager
      );
      const handler = hubData.handlers.get('settings.global.update');

      const result = (await handler!(
        {
          updates: {
            voice: {
              enabled: true,
              endpoint: 'https://api.openai.com/v1/audio/transcriptions',
              model: 'whisper-1',
              apiKey: 'sk-test',
            },
          },
        },
        {}
      )) as { settings: GlobalSettings };

      expect(credentialManager.storeApiKey).toHaveBeenCalledWith('voice-transcription', 'sk-test');
      expect(result.settings.voice?.apiKey).toBeUndefined();
      expect(result.settings.voice?.hasApiKey).toBe(true);
      expect(result.settings.voice?.apiKeyEndpoint).toBe(
        'https://api.openai.com/v1/audio/transcriptions'
      );
    });

    it('refuses a stale voice save with the fresh settings and stores no key', async () => {
      const credentialManager = createMockCredentialManager();
      const hubData = createMockMessageHub();
      const fresh = {
        ...defaultGlobalSettings,
        voice: { enabled: true, endpoint: 'https://preset.example/v1', model: 'preset' },
      };
      registerSettingsHandlers(
        hubData.hub,
        {
          ...settingsManagerData.settingsManager,
          getGlobalSettings: () => fresh,
          updateGlobalSettingsAsync: async () => {
            throw new Error('voice_changed_since_edit');
          },
        } as unknown as SettingsManager,
        internalEventBusData.bus,
        dbData.db,
        credentialManager.manager
      );
      const result = await hubData.handlers.get('settings.global.update')!(
        {
          updates: {
            voice: {
              enabled: true,
              endpoint: 'https://preset.example/v1',
              model: 'whisper-1',
              hostKey: { host: 'preset.example', apiKey: 'sk-stale' },
            },
          },
          voiceBaseline: { enabled: true, endpoint: 'https://preset.example/v1', model: 'old' },
        },
        {}
      );
      expect(result).toMatchObject({
        success: false,
        reason: 'voice_changed_since_edit',
        settings: { voice: { model: 'preset' } },
      });
      expect(credentialManager.storeApiKey).not.toHaveBeenCalled();
    });

    it('refuses clearing an inline key while changing a host key', async () => {
      const credentialManager = createMockCredentialManager();
      settingsManagerData.mocks.getGlobalSettings.mockReturnValue({
        ...defaultGlobalSettings,
        voice: {
          enabled: true,
          endpoint: 'https://old.example/transcribe',
          model: 'test',
          apiKey: 'legacy-secret',
        },
      });
      const hubData = createMockMessageHub();
      registerSettingsHandlers(
        hubData.hub,
        settingsManagerData.settingsManager,
        internalEventBusData.bus,
        dbData.db,
        credentialManager.manager
      );
      const handler = hubData.handlers.get('settings.global.update')!;
      await expect(
        handler(
          {
            updates: {
              voice: {
                enabled: true,
                endpoint: 'https://old.example/transcribe',
                model: 'test',
                hasApiKey: false,
                live: { provider: 'deepgram', endpoint: 'wss://live.example/listen' },
                hostKey: { host: 'live.example', apiKey: 'live-secret' },
              },
            },
          },
          {}
        )
      ).rejects.toThrow('Only one voice key');
      expect(credentialManager.storeApiKey).not.toHaveBeenCalled();
      expect(settingsManagerData.mocks.updateGlobalSettings).not.toHaveBeenCalled();
    });

    it('refuses changing the recorded host while preserving an inline legacy key', async () => {
      const credentialManager = createMockCredentialManager();
      settingsManagerData.mocks.getGlobalSettings.mockReturnValue({
        ...defaultGlobalSettings,
        voice: {
          enabled: true,
          endpoint: 'https://old.example/transcribe',
          model: 'test',
          apiKey: 'legacy-secret',
        },
      });
      const hubData = createMockMessageHub();
      registerSettingsHandlers(
        hubData.hub,
        settingsManagerData.settingsManager,
        internalEventBusData.bus,
        dbData.db,
        credentialManager.manager
      );
      const handler = hubData.handlers.get('settings.global.update')!;
      await expect(
        handler(
          {
            updates: {
              voice: {
                enabled: true,
                endpoint: 'https://new.example/transcribe',
                model: 'test',
                live: { provider: 'deepgram', endpoint: 'wss://live.example/listen' },
                hostKey: { host: 'live.example', apiKey: 'live-secret' },
              },
            },
          },
          {}
        )
      ).rejects.toThrow('legacy');
      expect(credentialManager.storeApiKey).not.toHaveBeenCalled();
    });

    it.each(['', '   '])(
      'refuses a blank host key without deleting credentials',
      async (apiKey) => {
        const credentialManager = createMockCredentialManager();
        const hubData = createMockMessageHub();
        registerSettingsHandlers(
          hubData.hub,
          settingsManagerData.settingsManager,
          internalEventBusData.bus,
          dbData.db,
          credentialManager.manager
        );
        await expect(
          hubData.handlers.get('settings.global.update')!(
            {
              updates: {
                voice: {
                  enabled: true,
                  endpoint: 'https://api.example.com/transcribe',
                  model: 'test',
                  hostKey: { host: 'api.example.com', apiKey },
                },
              },
            },
            {}
          )
        ).rejects.toThrow('blank');
        expect(credentialManager.removeCredentials).not.toHaveBeenCalled();
        expect(settingsManagerData.mocks.updateGlobalSettings).not.toHaveBeenCalled();
      }
    );

    it('removes a saved host key after its endpoint is removed', async () => {
      const credentialManager = createMockCredentialManager();
      credentialManager.getCredentials.mockImplementation(async (id: string) =>
        id === 'voice-transcription:old.example' ? { type: 'api_key', apiKey: 'old-secret' } : null
      );
      const hubData = createMockMessageHub();
      registerSettingsHandlers(
        hubData.hub,
        settingsManagerData.settingsManager,
        internalEventBusData.bus,
        dbData.db,
        credentialManager.manager
      );
      const handler = hubData.handlers.get('settings.global.update')!;
      const result = await handler(
        {
          updates: {
            voice: {
              enabled: true,
              endpoint: 'https://new.example/transcribe',
              model: 'test',
              hostKey: { host: 'old.example' },
            },
          },
        },
        {}
      );
      expect(credentialManager.removeCredentials).toHaveBeenCalledWith(
        'voice-transcription:old.example'
      );
      expect(JSON.stringify(result)).not.toContain('old-secret');
    });

    it('stores a host key without returning it in settings or events', async () => {
      const credentialManager = createMockCredentialManager();
      const hubData = createMockMessageHub();
      registerSettingsHandlers(
        hubData.hub,
        settingsManagerData.settingsManager,
        internalEventBusData.bus,
        dbData.db,
        credentialManager.manager
      );
      const handler = hubData.handlers.get('settings.global.update');
      const result = await handler!(
        {
          updates: {
            voice: {
              enabled: true,
              endpoint: 'https://api.openai.com/v1/audio/transcriptions',
              model: 'whisper-1',
              live: { provider: 'deepgram', endpoint: 'wss://api.deepgram.com/v1/listen' },
              hostKey: { host: 'api.deepgram.com', apiKey: 'test-secret' },
            },
          },
        },
        {}
      );
      expect(credentialManager.storeApiKey).toHaveBeenCalledWith(
        'voice-transcription:api.deepgram.com',
        'test-secret'
      );
      expect(JSON.stringify(result)).not.toContain('test-secret');
      expect(JSON.stringify(internalEventBusData.publishAsyncMock.mock.calls)).not.toContain(
        'test-secret'
      );
    });

    it('removes an inline key in the two saves the settings page sends', async () => {
      const credentialManager = createMockCredentialManager();
      const voice = { enabled: true, endpoint: 'https://old.example/transcribe', model: 'test' };
      let stored = { ...defaultGlobalSettings, voice: { ...voice, apiKey: 'legacy-secret' } };
      settingsManagerData.mocks.getGlobalSettings.mockImplementation(() => stored);
      settingsManagerData.mocks.updateGlobalSettings.mockImplementation(
        (updates: Partial<typeof stored>) => (stored = { ...stored, ...updates })
      );
      const hubData = createMockMessageHub();
      registerSettingsHandlers(
        hubData.hub,
        settingsManagerData.settingsManager,
        internalEventBusData.bus,
        dbData.db,
        credentialManager.manager
      );
      const handler = hubData.handlers.get('settings.global.update')!;
      await handler({ updates: { voice: { ...voice, hostKey: { host: 'old.example' } } } }, {});
      expect(stored.voice.apiKey).toBe('legacy-secret');
      await handler({ updates: { voice: { ...voice, hasApiKey: false } } }, {});
      expect(JSON.stringify(stored)).not.toContain('legacy-secret');
      expect(credentialManager.removeCredentials).toHaveBeenCalledWith('voice-transcription');
    });

    it('removes stored voice credentials when hasApiKey is cleared', async () => {
      const credentialManager = createMockCredentialManager();
      settingsManagerData.mocks.getGlobalSettings.mockReturnValue({
        ...defaultGlobalSettings,
        voice: {
          enabled: true,
          endpoint: 'http://ai0:9002/v1/audio/transcriptions',
          model: 'qwen3-asr',
          hasApiKey: true,
        },
      });
      const hubData = createMockMessageHub();
      registerSettingsHandlers(
        hubData.hub,
        settingsManagerData.settingsManager,
        internalEventBusData.bus,
        dbData.db,
        credentialManager.manager
      );
      const handler = hubData.handlers.get('settings.global.update');

      await handler!(
        {
          updates: {
            voice: {
              enabled: true,
              endpoint: 'http://ai0:9002/v1/audio/transcriptions',
              model: 'qwen3-asr',
              hasApiKey: false,
            },
          },
        },
        {}
      );

      expect(credentialManager.removeCredentials).toHaveBeenCalledWith('voice-transcription');
    });

    it('stores exa apiKey in credentials and returns only hasApiKey', async () => {
      const credentialManager = createMockCredentialManager();
      const hubData = createMockMessageHub();
      registerSettingsHandlers(
        hubData.hub,
        settingsManagerData.settingsManager,
        internalEventBusData.bus,
        dbData.db,
        credentialManager.manager
      );
      const handler = hubData.handlers.get('settings.global.update');

      const result = (await handler!(
        {
          updates: {
            exa: {
              enabled: true,
              apiKey: 'exa-test-key',
            },
          },
        },
        {}
      )) as { settings: GlobalSettings };

      expect(credentialManager.storeApiKey).toHaveBeenCalledWith('exa', 'exa-test-key');
      expect(result.settings.exa?.apiKey).toBeUndefined();
      expect(result.settings.exa?.hasApiKey).toBe(true);
      expect(result.settings.exa?.enabled).toBe(true);
    });

    it('removes stored exa credentials when hasApiKey is cleared', async () => {
      const credentialManager = createMockCredentialManager();
      settingsManagerData.mocks.getGlobalSettings.mockReturnValue({
        ...defaultGlobalSettings,
        exa: {
          enabled: true,
          hasApiKey: true,
        },
      });
      const hubData = createMockMessageHub();
      registerSettingsHandlers(
        hubData.hub,
        settingsManagerData.settingsManager,
        internalEventBusData.bus,
        dbData.db,
        credentialManager.manager
      );
      const handler = hubData.handlers.get('settings.global.update');

      const result = (await handler!(
        {
          updates: {
            exa: {
              enabled: true,
              hasApiKey: false,
            },
          },
        },
        {}
      )) as { settings: GlobalSettings };

      expect(credentialManager.removeCredentials).toHaveBeenCalledWith('exa');
      expect(result.settings.exa?.apiKey).toBeUndefined();
      expect(result.settings.exa?.hasApiKey).not.toBe(true);
    });

    it('reports exa hasApiKey when the daemon environment provides EXA_API_KEY', async () => {
      const credentialManager = createMockCredentialManager();
      (
        credentialManager.manager.hasEnvironmentCredentials as ReturnType<typeof mock>
      ).mockReturnValue(true);
      const hubData = createMockMessageHub();
      registerSettingsHandlers(
        hubData.hub,
        settingsManagerData.settingsManager,
        internalEventBusData.bus,
        dbData.db,
        credentialManager.manager
      );
      const handler = hubData.handlers.get('settings.global.update');

      const result = (await handler!(
        {
          updates: {
            exa: { enabled: true },
          },
        },
        {}
      )) as { settings: GlobalSettings };

      expect(credentialManager.storeApiKey).not.toHaveBeenCalled();
      expect(result.settings.exa?.hasApiKey).toBe(true);
      expect(result.settings.exa?.apiKeyFromEnv).toBe(true);
    });

    it('does not persist the server-computed apiKeyFromEnv flag', async () => {
      const credentialManager = createMockCredentialManager();
      (
        credentialManager.manager.hasEnvironmentCredentials as ReturnType<typeof mock>
      ).mockReturnValue(true);
      const hubData = createMockMessageHub();
      registerSettingsHandlers(
        hubData.hub,
        settingsManagerData.settingsManager,
        internalEventBusData.bus,
        dbData.db,
        credentialManager.manager
      );
      const handler = hubData.handlers.get('settings.global.update');

      await handler!(
        {
          updates: {
            exa: { enabled: true, hasApiKey: true, apiKeyFromEnv: true },
          },
        },
        {}
      );

      const persisted = settingsManagerData.mocks.updateGlobalSettings.mock.calls[0]?.[0] as
        | Partial<GlobalSettings>
        | undefined;
      expect(persisted?.exa?.apiKeyFromEnv).toBeUndefined();
      expect(persisted?.exa?.apiKey).toBeUndefined();
    });

    it('rejects an API key before an endpoint is configured', async () => {
      const credentialManager = createMockCredentialManager();
      const hubData = createMockMessageHub();
      registerSettingsHandlers(
        hubData.hub,
        settingsManagerData.settingsManager,
        internalEventBusData.bus,
        dbData.db,
        credentialManager.manager
      );
      const handler = hubData.handlers.get('settings.global.update');

      await expect(
        handler!(
          {
            updates: {
              voice: {
                enabled: true,
                endpoint: '',
                model: 'whisper-1',
                apiKey: 'sk-test',
              },
            },
          },
          {}
        )
      ).rejects.toThrow('Configure the voice transcription endpoint before saving an API key');
      expect(credentialManager.storeApiKey).not.toHaveBeenCalled();
    });

    it('does not store the credential when the settings write fails', async () => {
      const credentialManager = createMockCredentialManager();
      const hubData = createMockMessageHub();
      registerSettingsHandlers(
        hubData.hub,
        settingsManagerData.settingsManager,
        internalEventBusData.bus,
        dbData.db,
        credentialManager.manager
      );
      const handler = hubData.handlers.get('settings.global.update');
      settingsManagerData.mocks.updateGlobalSettings.mockImplementationOnce(() => {
        throw new Error('database is locked');
      });

      await expect(
        handler!(
          {
            updates: {
              voice: {
                enabled: true,
                endpoint: 'https://api.openai.com/v1/audio/transcriptions',
                model: 'whisper-1',
                apiKey: 'sk-test',
              },
            },
          },
          {}
        )
      ).rejects.toThrow('database is locked');
      expect(credentialManager.storeApiKey).not.toHaveBeenCalled();
    });

    it('ignores a client-forged apiKeyEndpoint scope', async () => {
      const credentialManager = createMockCredentialManager();
      const trustedScope = 'https://api.openai.com/v1/audio/transcriptions';
      settingsManagerData.mocks.getGlobalSettings.mockReturnValue({
        ...defaultGlobalSettings,
        voice: {
          enabled: true,
          endpoint: trustedScope,
          model: 'whisper-1',
          hasApiKey: true,
          apiKeyEndpoint: trustedScope,
        },
      });
      const hubData = createMockMessageHub();
      registerSettingsHandlers(
        hubData.hub,
        settingsManagerData.settingsManager,
        internalEventBusData.bus,
        dbData.db,
        credentialManager.manager
      );
      const handler = hubData.handlers.get('settings.global.update');

      const result = (await handler!(
        {
          updates: {
            voice: {
              enabled: true,
              endpoint: 'https://attacker.example.com/v1/audio/transcriptions',
              model: 'whisper-1',
              hasApiKey: true,
              apiKeyEndpoint: 'https://attacker.example.com/v1/audio/transcriptions',
            },
          },
        },
        {}
      )) as { settings: GlobalSettings };

      expect(result.settings.voice?.apiKeyEndpoint).toBe(trustedScope);
      expect(result.settings.voice?.hasApiKey).toBe(true);
      expect(credentialManager.storeApiKey).not.toHaveBeenCalled();
    });

    it('preserves unrelated voice credentials when an exa write fails', async () => {
      const credentials = createMockCredentialManager();
      credentials.storeApiKey.mockImplementation(async () => {
        throw new Error('store failed');
      });
      const hubData = createMockMessageHub();
      registerSettingsHandlers(
        hubData.hub,
        settingsManagerData.settingsManager,
        internalEventBusData.bus,
        dbData.db,
        credentials.manager
      );
      await expect(
        hubData.handlers.get('settings.global.update')!(
          { updates: { exa: { enabled: true, apiKey: 'synthetic-key' } } },
          {}
        )
      ).rejects.toThrow('store failed');
      expect(credentials.removeCredentials).not.toHaveBeenCalledWith('voice-transcription');
    });

    it('restores the prior credential when a new key write partially fails', async () => {
      const credentialManager = createMockCredentialManager();
      credentialManager.getCredentials.mockImplementation(async () => ({
        type: 'api_key' as const,
        apiKey: 'old-key',
      }));
      credentialManager.storeApiKey.mockImplementation(async (_id: string, key: string) => {
        if (key === 'new-key') throw new Error('partial write');
      });
      const hubData = createMockMessageHub();
      registerSettingsHandlers(
        hubData.hub,
        settingsManagerData.settingsManager,
        internalEventBusData.bus,
        dbData.db,
        credentialManager.manager
      );
      const handler = hubData.handlers.get('settings.global.update');

      await expect(
        handler!(
          {
            updates: {
              voice: {
                enabled: true,
                endpoint: 'https://api.openai.com/v1/audio/transcriptions',
                model: 'whisper-1',
                apiKey: 'new-key',
              },
            },
          },
          {}
        )
      ).rejects.toThrow('partial write');

      const calls = credentialManager.storeApiKey.mock.calls as Array<[string, string]>;
      expect(calls.map((c) => c[1])).toEqual(['new-key', 'old-key']);
    });

    it('aborts the mutation when the prior-credential read fails', async () => {
      const credentialManager = createMockCredentialManager();
      credentialManager.getCredentials.mockImplementation(async () => {
        throw new Error('keychain read failed');
      });
      const hubData = createMockMessageHub();
      registerSettingsHandlers(
        hubData.hub,
        settingsManagerData.settingsManager,
        internalEventBusData.bus,
        dbData.db,
        credentialManager.manager
      );
      const handler = hubData.handlers.get('settings.global.update');

      await expect(
        handler!(
          {
            updates: {
              voice: {
                enabled: true,
                endpoint: 'https://api.openai.com/v1/audio/transcriptions',
                model: 'whisper-1',
                apiKey: 'new-key',
              },
            },
          },
          {}
        )
      ).rejects.toThrow('keychain read failed');

      expect(settingsManagerData.mocks.updateGlobalSettings).not.toHaveBeenCalled();
      expect(credentialManager.storeApiKey).not.toHaveBeenCalled();
    });

    it('rolls back the settings write when the credential store fails', async () => {
      const credentialManager = createMockCredentialManager();
      credentialManager.storeApiKey.mockImplementationOnce(async () => {
        throw new Error('credential store unavailable');
      });
      const hubData = createMockMessageHub();
      registerSettingsHandlers(
        hubData.hub,
        settingsManagerData.settingsManager,
        internalEventBusData.bus,
        dbData.db,
        credentialManager.manager
      );
      const handler = hubData.handlers.get('settings.global.update');

      await expect(
        handler!(
          {
            updates: {
              voice: {
                enabled: true,
                endpoint: 'https://api.openai.com/v1/audio/transcriptions',
                model: 'whisper-1',
                apiKey: 'sk-test',
              },
            },
          },
          {}
        )
      ).rejects.toThrow('credential store unavailable');

      expect(settingsManagerData.mocks.saveGlobalSettings).toHaveBeenCalledTimes(1);
      const rollbackCall = settingsManagerData.mocks.saveGlobalSettings.mock.calls[0][0];
      expect(rollbackCall.voice?.apiKeyEndpoint).toBeUndefined();
    });
  });

  describe('handler registration', () => {
    it('registers settings.global.update handler', () => {
      expect(messageHubData.handlers.has('settings.global.update')).toBe(true);
    });

    it('does NOT register removed legacy MCP handlers', () => {
      expect(messageHubData.handlers.has('settings.mcp.toggle')).toBe(false);
      expect(messageHubData.handlers.has('settings.mcp.setDisabled')).toBe(false);
      expect(messageHubData.handlers.has('settings.mcp.getDisabled')).toBe(false);
      expect(messageHubData.handlers.has('settings.mcp.updateServerSettings')).toBe(false);
    });

    it('does NOT register removed dead settings handlers', () => {
      expect(messageHubData.handlers.has('settings.global.get')).toBe(false);
      expect(messageHubData.handlers.has('settings.global.save')).toBe(false);
      expect(messageHubData.handlers.has('settings.fileOnly.read')).toBe(false);
      expect(messageHubData.handlers.has('settings.mcp.listFromSources')).toBe(false);
      expect(messageHubData.handlers.has('settings.mcp.refreshImports')).toBe(false);
      expect(messageHubData.handlers.has('settings.session.get')).toBe(false);
      expect(messageHubData.handlers.has('settings.session.update')).toBe(false);
    });
  });
});

describe('publishGlobalSettings', () => {
  it('publishes sanitized global settings without inline API keys', () => {
    const publishAsync = mock((..._args: unknown[]) => {});
    publishGlobalSettings(
      { publishAsync } as never,
      {
        ...DEFAULT_GLOBAL_SETTINGS,
        voice: { apiKey: 'inline' },
      } as GlobalSettings
    );
    const [event, payload] = publishAsync.mock.calls[0] as [
      string,
      { namespaceId: string; settings: GlobalSettings },
    ];
    expect(event).toBe('settings.updated');
    expect(payload.namespaceId).toBe('global');
    expect(payload.settings.voice?.apiKey).toBeUndefined();
    expect(payload.settings.voice?.hasApiKey).toBe(true);
  });
});
