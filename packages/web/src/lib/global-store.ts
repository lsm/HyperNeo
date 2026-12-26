import { signal, computed } from '@preact/signals';
import type {
  Session,
  AuthStatus,
  HealthStatus,
  SystemState,
  SettingsState,
  CredentialStoreStatus,
  GlobalSystemSnapshot,
} from '@hyperneo/shared';
import type { LiveQueryDeltaEvent, LiveQuerySnapshotEvent } from '@hyperneo/shared';
import { GLOBAL_SYSTEM_SNAPSHOT_REQUEST, STATE_CHANNELS } from '@hyperneo/shared';
import type { GlobalSettings } from '@hyperneo/shared/types/settings';
import { connectionManager } from './connection-manager';
import { adoptInstallPalette } from './theme.ts';

const SESSIONS_SUBSCRIPTION_ID = 'sessions-list';

export class GlobalStore {
  readonly sessions = signal<Session[]>([]);

  readonly projectArchivedVisibility = signal(new Map<string, boolean>());

  readonly visibleSessions = computed(() =>
    this.settings.value?.showArchived
      ? this.sessions.value
      : this.sessions.value.filter((session) => session.status !== 'archived')
  );

  readonly sessionsTotalCount = signal<number>(0);

  readonly archivedSessionCount = signal<number>(0);

  readonly hasArchivedSessions = computed<boolean>(
    () =>
      this.archivedSessionCount.value > 0 ||
      this.sessionsTotalCount.value > this.visibleSessions.value.length
  );

  readonly systemState = signal<SystemState | null>(null);

  readonly settings = signal<GlobalSettings | null>(null);

  readonly authStatus = computed<AuthStatus | null>(() => this.systemState.value?.auth || null);

  readonly healthStatus = computed<HealthStatus | null>(
    () => this.systemState.value?.health || null
  );

  readonly sessionCount = computed<number>(() => this.visibleSessions.value.length);

  readonly recentSessions = computed<Session[]>(() => {
    return [...this.visibleSessions.value]
      .sort((a, b) => new Date(b.lastActiveAt).getTime() - new Date(a.lastActiveAt).getTime())
      .slice(0, 5);
  });

  readonly activeSessions = computed<Session[]>(() => {
    return this.sessions.value.filter((s) => s.status === 'active');
  });

  readonly apiConnectionStatus = computed<'connected' | 'degraded' | 'disconnected'>(
    () => this.systemState.value?.apiConnection?.status || 'connected'
  );

  readonly credentialStoreStatus = computed<CredentialStoreStatus | null>(
    () => this.systemState.value?.credentialStore || null
  );

  readonly initializationError = signal<Error | null>(null);

  private cleanupFunctions: Array<() => void> = [];

  private initState: 'idle' | 'initializing' | 'ready' | 'failed' = 'idle';

  private initPromise: Promise<void> | null = null;

  private initEpoch = 0;

  get initialized(): boolean {
    return this.initState === 'ready';
  }

  async initialize(): Promise<void> {
    if (this.initState === 'ready') {
      return;
    }

    if (this.initPromise) {
      return this.initPromise;
    }

    const epoch = this.initEpoch;
    this.initState = 'initializing';
    this.initializationError.value = null;
    const promise = this.runInitialize(epoch);
    this.initPromise = promise;

    try {
      await promise;
    } finally {
      if (this.initPromise === promise) {
        this.initPromise = null;
      }
    }
  }

  private async runInitialize(epoch: number): Promise<void> {
    let hub: Awaited<ReturnType<typeof connectionManager.getHub>>;
    try {
      hub = await connectionManager.getHub();
    } catch (error) {
      if (this.initEpoch === epoch) {
        this.recordInitFailure(error);
      }
      throw error;
    }

    if (this.initEpoch !== epoch) {
      return;
    }

    const checkSessionListSetting = this.subscribeSessions(hub);

    const unsubSystem = hub.onEvent<SystemState>(STATE_CHANNELS.GLOBAL_SYSTEM, (state) => {
      this.systemState.value = state;
    });
    this.cleanupFunctions.push(unsubSystem);

    const unsubSettings = hub.onEvent<SettingsState>(STATE_CHANNELS.GLOBAL_SETTINGS, (state) => {
      this.settings.value = state.settings || null;
    });
    this.cleanupFunctions.push(unsubSettings);

    let snapshot: GlobalSystemSnapshot | null;
    try {
      snapshot = await hub.request<GlobalSystemSnapshot>(
        STATE_CHANNELS.GLOBAL_SNAPSHOT,
        GLOBAL_SYSTEM_SNAPSHOT_REQUEST
      );
    } catch (error) {
      if (this.initEpoch !== epoch) {
        return;
      }
      this.teardownResources(hub);
      this.recordInitFailure(error);
      throw error;
    }

    if (this.initEpoch !== epoch) {
      return;
    }

    if (snapshot) {
      this.systemState.value = snapshot.system || null;
      this.settings.value = snapshot.settings?.settings || null;
      checkSessionListSetting();
    }

    this.initState = 'ready';
  }

  private recordInitFailure(error: unknown): void {
    this.initState = 'failed';
    this.initializationError.value = error instanceof Error ? error : new Error(String(error));
  }

  private teardownResources(
    hub: Awaited<ReturnType<typeof connectionManager.getHub>> | null
  ): void {
    if (hub) {
      hub
        .request('liveQuery.unsubscribe', {
          subscriptionId: SESSIONS_SUBSCRIPTION_ID,
        })
        .catch(() => {});
    }

    for (const cleanup of this.cleanupFunctions) {
      try {
        cleanup();
      } catch {}
    }
    this.cleanupFunctions = [];
  }

  private includeArchivedSessions(): boolean {
    return (
      Boolean(this.settings.value?.showArchived) ||
      [...this.projectArchivedVisibility.value.values()].includes(true)
    );
  }

  private subscribeSessions(hub: Awaited<ReturnType<typeof connectionManager.getHub>>): () => void {
    const doSubscribe = (): void => {
      hub
        .request('liveQuery.subscribe', {
          queryName: 'sessions.list',
          params: [this.includeArchivedSessions() ? 1 : 0],
          subscriptionId: SESSIONS_SUBSCRIPTION_ID,
        })
        .catch(() => {});
    };

    const unsubSnapshot = hub.onEvent<LiveQuerySnapshotEvent>('liveQuery.snapshot', (event) => {
      if (event.subscriptionId !== SESSIONS_SUBSCRIPTION_ID) return;
      this.sessions.value = (event.rows as Session[]) ?? [];
      if (event.metadata?.totalCount != null) {
        this.sessionsTotalCount.value = event.metadata.totalCount as number;
      }
      if (event.metadata?.archivedCount != null) {
        this.archivedSessionCount.value = event.metadata.archivedCount as number;
      }
    });
    this.cleanupFunctions.push(unsubSnapshot);

    const unsubDelta = hub.onEvent<LiveQueryDeltaEvent>('liveQuery.delta', (event) => {
      if (event.subscriptionId !== SESSIONS_SUBSCRIPTION_ID) return;
      this.applySessionsDelta(event);
      if (event.metadata?.totalCount != null) {
        this.sessionsTotalCount.value = event.metadata.totalCount as number;
      }
      if (event.metadata?.archivedCount != null) {
        this.archivedSessionCount.value = event.metadata.archivedCount as number;
      }
    });
    this.cleanupFunctions.push(unsubDelta);

    const unsubReconnect = hub.onConnection((state) => {
      if (state !== 'connected') return;
      doSubscribe();
    });
    this.cleanupFunctions.push(unsubReconnect);

    let prevShowArchived = this.includeArchivedSessions();
    const checkSetting = (): void => {
      const current = this.includeArchivedSessions();
      if (current !== prevShowArchived) {
        prevShowArchived = current;
        doSubscribe();
      }
    };

    const unsubSettings = hub.onEvent<SettingsState>(STATE_CHANNELS.GLOBAL_SETTINGS, () => {
      queueMicrotask(checkSetting);
    });
    this.cleanupFunctions.push(
      unsubSettings,
      this.projectArchivedVisibility.subscribe(checkSetting)
    );

    doSubscribe();
    return checkSetting;
  }

  private applySessionsDelta(event: LiveQueryDeltaEvent): void {
    if (!event.removed?.length && !event.updated?.length && !event.added?.length) return;
    const next = new Map(this.sessions.value.map((s) => [s.id, s]));

    for (const row of (event.removed ?? []) as Session[]) next.delete(row.id);
    for (const row of (event.updated ?? []) as Session[]) next.set(row.id, row);
    for (const row of (event.added ?? []) as Session[]) next.set(row.id, row);

    this.sessions.value = [...next.values()];
  }

  async refresh(): Promise<void> {
    if (this.initState === 'failed') {
      await this.initialize().catch(() => {});
      return;
    }

    if (!this.initialized) {
      return;
    }

    const hub = await connectionManager.getHub();

    hub
      .request('liveQuery.subscribe', {
        queryName: 'sessions.list',
        params: [this.includeArchivedSessions() ? 1 : 0],
        subscriptionId: SESSIONS_SUBSCRIPTION_ID,
      })
      .catch(() => {});

    const snapshot = await hub.request<GlobalSystemSnapshot>(
      STATE_CHANNELS.GLOBAL_SNAPSHOT,
      GLOBAL_SYSTEM_SNAPSHOT_REQUEST
    );

    if (snapshot) {
      this.systemState.value = snapshot.system || null;
      this.settings.value = snapshot.settings?.settings || null;
    }
  }

  destroy(): void {
    this.initEpoch++;
    this.initPromise = null;
    this.initState = 'idle';
    this.initializationError.value = null;

    this.teardownResources(connectionManager.getHubIfConnected());
  }

  getSession(sessionId: string): Session | undefined {
    return this.visibleSessions.value.find((s) => s.id === sessionId);
  }

  updateSession(sessionId: string, updates: Partial<Session>): void {
    this.sessions.value = this.sessions.value.map((s) =>
      s.id === sessionId ? { ...s, ...updates } : s
    );
  }

  removeSession(sessionId: string): void {
    this.sessions.value = this.sessions.value.filter((s) => s.id !== sessionId);
  }

  addSession(session: Session): void {
    this.sessions.value = [...this.sessions.value, session];
  }
}

export const globalStore = new GlobalStore();
globalStore.settings.subscribe(adoptInstallPalette);
