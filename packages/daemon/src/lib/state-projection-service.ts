import type { ClientEventData } from './operations/client-event-schemas.ts';
import { configuredPublicUrl } from './system/public-url.ts';
import { workerIdentity } from '@hyperneo/shared/types/worker-identity';
import { homedir } from 'node:os';
import type { MessageHub, AgentProcessingState, IClientEventGateway } from '@hyperneo/shared';
import type { SessionManager } from './session-manager.ts';
import type { AuthManager } from './auth-manager.ts';
import type { SettingsManager } from './settings-manager.ts';
import type { ProviderCredentialManager } from './credentials/provider-credential-manager.ts';
import type { Config } from '../config.ts';
import type { Database } from '../storage/database.ts';
import type { ReactiveDatabase } from '../storage/reactive-database.ts';
import { Logger } from './logger.ts';
import type {
  SessionsState,
  SystemState,
  SettingsState,
  GlobalStateSnapshot,
  GlobalSnapshotRequest,
  GlobalSystemSnapshot,
  SessionState,
  SDKMessagesState,
} from '@hyperneo/shared';
import type { Session } from '@hyperneo/shared';
import { ClientEventGateway, STATE_CHANNELS } from '@hyperneo/shared';
import { historySnapshotReads } from '../storage/repositories/sdk-history-snapshot-read.ts';
import { healthSessionCountReads } from '../storage/repositories/health-session-count-read.ts';
import { sessionProjectionReads } from '../storage/repositories/session-projection-read.ts';
import type { DaemonInternalEventMap, InternalEventBus } from './internal-event-bus.ts';
import { sanitizeGlobalSettings } from './rpc-handlers/settings-handlers.ts';
import { BUILD_METADATA } from './build-metadata.ts';
import { getDataDir } from './data-dir.ts';
import { readDesktopAppHealth } from './desktop/app-build.ts';
import { readPersistedProcessingState } from './agent/processing-state-manager.ts';
import { getBuiltInCommandNames } from './built-in-commands.ts';

const startTime = Date.now();

function archivedSessionCommands(session: Session): string[] {
  if (session.config.toolProfile === 'desktop') return [];
  const stored = session.availableCommands;
  return Array.isArray(stored) && stored.length > 0 ? stored : getBuiltInCommandNames();
}

export class StateProjectionService {
  private channelVersions = new Map<string, number>();
  private sessionRevisions = new Map<string, number>();
  private readonly bootEpoch: string;
  private logger = new Logger('StateProjectionService');

  private clientEvents: IClientEventGateway;

  private apiConnectionState: import('@hyperneo/shared').ApiConnectionState = {
    status: 'connected',
    timestamp: Date.now(),
  };

  private sessionCache = new Map<string, Session>();
  private processingStateCache = new Map<string, AgentProcessingState>();
  private commandsCache = new Map<string, string[]>();
  private errorCache = new Map<
    string,
    { message: string; details?: unknown; occurredAt: number } | null
  >();

  constructor(
    private messageHub: MessageHub,
    private sessionManager: SessionManager,
    private authManager: AuthManager,
    private settingsManager: SettingsManager,
    private config: Config,
    private db?: Database,
    private internalEventBus?: InternalEventBus<DaemonInternalEventMap>,
    clientEvents?: IClientEventGateway,
    private credentialManager?: ProviderCredentialManager,
    private reactiveDb?: ReactiveDatabase
  ) {
    this.clientEvents = clientEvents ?? new ClientEventGateway({ hub: messageHub });
    this.bootEpoch = crypto.randomUUID();
    this.setupHandlers();
    this.setupEventBusSubscriptions();
  }

  getClientEventGateway(): IClientEventGateway {
    return this.clientEvents;
  }

  private setupEventBusSubscriptions(): void {
    if (!this.internalEventBus) {
      this.logger.warn(
        'No InternalEventBus provided; state projection will not receive cache updates'
      );
      return;
    }

    this.internalEventBus.subscribe(
      'api.connection',
      (data) => {
        this.apiConnectionState = data as import('@hyperneo/shared').ApiConnectionState;
      },
      { subscriberName: 'StateProjectionService.apiConnection' }
    );

    this.internalEventBus.subscribe(
      'session.created',
      (data) => {
        const { session } = data as unknown as { session: Session };
        this.sessionCache.set(session.id, session);
        if (!this.processingStateCache.has(session.id))
          this.processingStateCache.set(session.id, { status: 'idle' });
      },
      { subscriberName: 'StateProjectionService.sessionCreated' }
    );

    this.internalEventBus.subscribe(
      'session.updated',
      async (data) => {
        const { sessionId, session, processingState } = data as unknown as {
          sessionId: string;
          session?: Partial<Session>;
          processingState?: AgentProcessingState;
        };

        if (session) {
          const existing = this.sessionCache.get(sessionId);
          if (existing) {
            this.sessionCache.set(sessionId, { ...existing, ...session });
          }
        }
        if (processingState) {
          this.processingStateCache.set(sessionId, processingState);
        }

        await this.broadcastSessionUpdateFromCache(sessionId);
      },
      { subscriberName: 'StateProjectionService.sessionUpdated' }
    );

    this.internalEventBus.subscribe(
      'session.deleted',
      (data) => {
        const { sessionId } = data as unknown as { sessionId: string };

        this.sessionCache.delete(sessionId);
        this.processingStateCache.delete(sessionId);
        this.commandsCache.delete(sessionId);
        this.errorCache.delete(sessionId);

        this.channelVersions.delete(`${STATE_CHANNELS.SESSION}:${sessionId}`);
        this.channelVersions.delete(`${STATE_CHANNELS.SESSION_SDK_MESSAGES}:${sessionId}`);
        this.channelVersions.delete(`${STATE_CHANNELS.SESSION_SDK_MESSAGES}.delta:${sessionId}`);
        this.sessionRevisions.delete(sessionId);
      },
      { subscriberName: 'StateProjectionService.sessionDeleted' }
    );

    this.internalEventBus.subscribe(
      'settings.updated',
      async () => {
        await this.broadcastSettingsChange();
      },
      { subscriberName: 'StateProjectionService.settingsUpdated' }
    );

    this.internalEventBus.subscribe(
      'commands.updated',
      (data) => {
        const { sessionId, commands } = data as unknown as {
          sessionId: string;
          commands: string[];
        };
        this.commandsCache.set(sessionId, commands);
      },
      { subscriberName: 'StateProjectionService.commandsUpdated' }
    );

    this.internalEventBus.subscribe(
      'session.error',
      (data) => {
        const { sessionId, error, details } = data as unknown as {
          sessionId: string;
          error: string;
          details?: unknown;
        };
        this.errorCache.set(sessionId, {
          message: error,
          details,
          occurredAt: Date.now(),
        });
        return this.persistSessionError(sessionId, details);
      },
      { subscriberName: 'StateProjectionService.sessionError' }
    );

    this.internalEventBus.subscribe(
      'session.errorClear',
      (data) => {
        const { sessionId } = data as unknown as { sessionId: string };
        this.errorCache.set(sessionId, null);
        return this.persistSessionError(sessionId, null);
      },
      { subscriberName: 'StateProjectionService.sessionErrorClear' }
    );
  }

  private async persistSessionError(sessionId: string, details: unknown): Promise<void> {
    const db = this.db;
    if (!db) return;
    const persist = (lastError: string | null) =>
      db
        .setSessionLastError(sessionId, lastError)
        .catch((err) => this.logger.warn(`Failed to persist session error for ${sessionId}:`, err));
    if (!details) return persist(null);
    const err = details as {
      category?: unknown;
      userMessage?: unknown;
      message?: unknown;
      metadata?: Record<string, unknown> | undefined;
    };
    const category = typeof err.category === 'string' ? err.category : null;
    if (!category) return;
    const message =
      (typeof err.userMessage === 'string' && err.userMessage) ||
      (typeof err.message === 'string' && err.message) ||
      '';
    const providerIdRaw = err.metadata?.providerId;
    const snapshot: Record<string, unknown> = { category, message };
    if (typeof providerIdRaw === 'string') snapshot.providerId = providerIdRaw;
    return persist(JSON.stringify(snapshot));
  }

  private async broadcastSessionUpdateFromCache(sessionId: string): Promise<void> {
    try {
      await this.broadcastSessionStateChange(sessionId);
    } catch (error) {
      this.logger.warn(`Failed to broadcast session update for ${sessionId}:`, error);
    }
  }

  private incrementVersion(channel: string): number {
    const current = this.channelVersions.get(channel) || 0;
    const next = current + 1;
    this.channelVersions.set(channel, next);
    return next;
  }

  private nextSessionRevision(sessionId: string): number {
    const current = this.sessionRevisions.get(sessionId) || 0;
    const next = current + 1;
    this.sessionRevisions.set(sessionId, next);
    return next;
  }

  private setupHandlers(): void {
    this.messageHub.onRequest(STATE_CHANNELS.GLOBAL_SNAPSHOT, async (data) => {
      const request = data as GlobalSnapshotRequest | undefined;
      if (request?.includeSessions === false) return await this.getGlobalSystemSnapshot();
      return await this.getGlobalSnapshot();
    });

    this.messageHub.onRequest(STATE_CHANNELS.SESSION, async (data) => {
      const { sessionId } = data as { sessionId: string };
      return await this.getSessionState(sessionId);
    });

    this.messageHub.onRequest(STATE_CHANNELS.SESSION_SDK_MESSAGES, async (data) => {
      const { sessionId, since } = data as {
        sessionId: string;
        since?: number;
      };
      return await this.getSDKMessagesState(sessionId, since);
    });
  }

  async getGlobalSnapshot(): Promise<GlobalStateSnapshot> {
    const [sessions, system, settings] = await Promise.all([
      this.getSessionsState(),
      this.getSystemState(),
      this.getSettingsState(),
    ]);

    return { sessions, system, settings, meta: this.getGlobalMeta() };
  }

  async getGlobalSystemSnapshot(): Promise<GlobalSystemSnapshot> {
    const [system, settings] = await Promise.all([this.getSystemState(), this.getSettingsState()]);
    return { system, settings, meta: this.getGlobalMeta() };
  }

  private getGlobalMeta(): GlobalStateSnapshot['meta'] {
    return {
      channel: 'global',
      sessionId: 'global',
      lastUpdate: Date.now(),
      version: this.channelVersions.get('global') || 0,
    };
  }

  private async getSystemState(): Promise<SystemState> {
    const authStatus = await this.authManager.getAuthStatus();
    const publicUrl = configuredPublicUrl();

    return {
      version: BUILD_METADATA.version,
      claudeSDKVersion: BUILD_METADATA.claudeSdkVersion,
      commit: BUILD_METADATA.commit,

      defaultModel: this.config.defaultModel,
      maxSessions: this.config.maxSessions,
      storageLocation: this.config.dbPath,
      workspaceRoot: this.config.workspaceRoot,
      homeDirectory: homedir(),
      shareOrigin:
        publicUrl?.protocol === 'http:' || publicUrl?.protocol === 'https:'
          ? publicUrl.origin
          : null,
      speechFromEnv: !!process.env.HYPERNEO_SPEECH_URL,

      auth: authStatus,

      health: {
        dataMigration: this.db?.getDataMigrationStatus(),
        status: 'ok' as const,
        version: BUILD_METADATA.version,
        uptime: Date.now() - startTime,
        sessions: {
          active: this.sessionManager.getActiveSessions(),
          total: await this.sessionManager
            .getDatabase()
            .gateway.call(healthSessionCountReads, 'countHumanSessions'),
        },
        desktopApp: await readDesktopAppHealth(getDataDir(), BUILD_METADATA.commit),
      },

      apiConnection: this.apiConnectionState,

      credentialStore: this.credentialManager?.getCredentialStoreStatus() ?? {
        backend: 'database',
        keychainAvailable: false,
      },

      timestamp: Date.now(),
    };
  }

  private async getSettingsState(): Promise<SettingsState & ClientEventData<'state.settings'>> {
    const settings = sanitizeGlobalSettings(
      this.settingsManager.getGlobalSettings(),
      this.credentialManager
    );
    return {
      settings,
      timestamp: Date.now(),
    };
  }

  private async getSessionsState(): Promise<SessionsState> {
    const settings = this.settingsManager.getGlobalSettings();

    const { sessions, hasArchivedSessions } = await this.sessionManager
      .getDatabase()
      .gateway.call(sessionProjectionReads, 'snapshot', settings.showArchived);

    return {
      sessions,
      hasArchivedSessions,
      timestamp: Date.now(),
    };
  }

  private async getSessionState(
    sessionId: string
  ): Promise<SessionState & ClientEventData<'state.session'>> {
    const archived = this.sessionManager.getColdArchivedSession(sessionId);
    const agentSession = archived
      ? null
      : await this.sessionManager.getSessionForControl(sessionId);
    const sessionData = archived ?? agentSession?.getSessionData();
    if (!sessionData) {
      if (sessionId.startsWith('room:') || sessionId.startsWith('conv:')) {
        return {
          sessionInfo: null,
          agentState: { status: 'idle' },
          commandsData: { availableCommands: [] },
          error: null,
          timestamp: Date.now(),
          revision: this.nextSessionRevision(sessionId),
          daemonEpoch: this.bootEpoch,
        };
      }
      throw new Error('Session not found');
    }

    const revision = this.nextSessionRevision(sessionId);

    const agentState =
      this.processingStateCache.get(sessionId) ??
      agentSession?.getProcessingState() ??
      readPersistedProcessingState(sessionData.processingState, this.logger);
    const commands = agentSession
      ? await agentSession.getSlashCommands()
      : archivedSessionCommands(sessionData);

    const error = this.errorCache.get(sessionId) || null;

    return {
      worker: workerIdentity(
        { adapter: 'hyperneo', id: sessionData.id },
        agentSession && this.db
          ? (this.db.getSession(sessionData.id)?.title ?? null)
          : sessionData.title
      ),
      sessionInfo: sessionData,
      agentState: agentState,
      commandsData: {
        availableCommands: commands,
      },
      error: error,
      timestamp: Date.now(),
      revision,
      daemonEpoch: this.bootEpoch,
    };
  }

  private async getSDKMessagesState(sessionId: string, since?: number): Promise<SDKMessagesState> {
    const store = this.db ?? this.sessionManager.getDatabase();
    await store.waitForSdkMessageColumns(sessionId, false);
    const page = await store.gateway.call(
      historySnapshotReads,
      'read',
      sessionId,
      since,
      !((sessionId.startsWith('room:') || sessionId.startsWith('conv:')) && this.db)
    );
    return { ...page, timestamp: Date.now() };
  }

  async broadcastSystemChange(): Promise<void> {
    const version = this.incrementVersion(STATE_CHANNELS.GLOBAL_SYSTEM);
    try {
      const state = { ...(await this.getSystemState()), version };
      this.messageHub.event(STATE_CHANNELS.GLOBAL_SYSTEM, state, {
        channel: 'global',
      });
    } catch (error) {
      this.logger.warn(
        '[StateProjectionService] Failed to broadcast system state:',
        error instanceof Error ? error.message : error
      );
    }
  }

  async broadcastSettingsChange(): Promise<void> {
    const version = this.incrementVersion(STATE_CHANNELS.GLOBAL_SETTINGS);
    const state = { ...(await this.getSettingsState()), version };

    this.messageHub.event(STATE_CHANNELS.GLOBAL_SETTINGS, state, {
      channel: 'global',
    });
  }

  async broadcastSessionStateChange(sessionId: string): Promise<void> {
    if (!sessionId) {
      return;
    }

    const channel = `session:${sessionId}`;
    if (!this.messageHub.hasEventRecipients(STATE_CHANNELS.SESSION, channel)) return;
    const version = this.incrementVersion(`${STATE_CHANNELS.SESSION}:${sessionId}`);

    try {
      const state = { ...(await this.getSessionState(sessionId)), version };

      this.messageHub.event(STATE_CHANNELS.SESSION, state, {
        channel,
      });
    } catch (error) {
      this.logger.warn(
        `[StateProjectionService] Failed to broadcast session state for ${sessionId}:`,
        error instanceof Error ? error.message : error
      );

      const cachedProcessingState = this.processingStateCache.get(sessionId);
      const cachedSession = this.sessionCache.get(sessionId);
      if (cachedProcessingState && cachedSession) {
        try {
          const fallbackState = {
            worker: workerIdentity(
              { adapter: 'hyperneo', id: cachedSession.id },
              this.db?.getSession(cachedSession.id)?.title ?? null
            ),
            sessionInfo: cachedSession,
            agentState: cachedProcessingState,
            commandsData: { availableCommands: this.commandsCache.get(sessionId) || [] },
            error: this.errorCache.get(sessionId) ?? null,
            timestamp: Date.now(),
            version,
            revision: this.nextSessionRevision(sessionId),
            daemonEpoch: this.bootEpoch,
          };
          this.messageHub.event(STATE_CHANNELS.SESSION, fallbackState, {
            channel,
          });
        } catch (fallbackError) {
          this.logger.error(
            `[StateProjectionService] Fallback broadcast also failed for ${sessionId}:`,
            fallbackError instanceof Error ? fallbackError.message : fallbackError
          );
        }
      }
    }
  }
}
