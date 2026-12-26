import { MessageHub, WebSocketClientTransport } from '@hyperneo/shared';
import { followActivity } from './activity-store';
import type { ConnectionState } from './state';
import { ConnectionNotReadyError, ConnectionTimeoutError } from './errors';
import { createDeferred } from './timeout';
import { currentSessionIdSignal, slashCommandsSignal } from './signals';
import { reloadStaleWebBuild } from './web-build-reconnect';
import { runConnectionEvent } from './connection-event-pipeline';
import { runConnectionResume } from './connection-resume-pipeline';
import {
  decideConnectionWake,
  type ConnectionWakeEvent,
  type ConnectionWakeState,
} from './connection-wake';
import {
  createDefaultConnectionApplication,
  type ConnectionApplication,
} from './connection-application';

if (typeof window !== 'undefined') {
  (
    window as unknown as {
      currentSessionIdSignal?: typeof currentSessionIdSignal;
    }
  ).currentSessionIdSignal = currentSessionIdSignal;
  (window as unknown as { slashCommandsSignal?: typeof slashCommandsSignal }).slashCommandsSignal =
    slashCommandsSignal;
}

type ConnectionHandler = () => void;

export function getDaemonWsUrl(
  loc: { hostname: string; port: string; protocol: string } | undefined = typeof window !==
  'undefined'
    ? window.location
    : undefined
): string {
  if (!loc) {
    return 'ws://localhost:8283';
  }

  const hostname = loc.hostname;
  const port = loc.port;
  const protocol = loc.protocol === 'https:' ? 'wss:' : 'ws:';

  if (port) {
    return `${protocol}//${hostname}:${port}`;
  }

  return `${protocol}//${hostname}`;
}

const HIDDEN_GRACE_MS = 20_000;
const ONLINE_SETTLE_MS = 1_000;

export class ConnectionManager {
  private readonly application: ConnectionApplication;
  private messageHub: MessageHub | null = null;
  private transport: WebSocketClientTransport | null = null;
  private baseUrl: string;
  private connectionPromise: Promise<MessageHub> | null = null;
  private visibilityHandler: (() => void) | null = null;
  private hiddenTimer: ReturnType<typeof setTimeout> | null = null;
  private pageShowHandler: (() => void) | null = null;
  private resumeWait: (() => void) | null = null;
  private networkHandler: (() => void) | null = null;
  private onlineTimer: ReturnType<typeof setTimeout> | null = null;
  private pageHideHandler: (() => void) | null = null;

  private stateValidationInterval: ReturnType<typeof setInterval> | null = null;
  private readonly stateValidationPeriod: number = 60000;

  private connectionHandlers: Set<ConnectionHandler> = new Set();

  private _isResuming = false;

  constructor(
    baseUrl?: string,
    application: ConnectionApplication = createDefaultConnectionApplication()
  ) {
    this.application = application;
    this.baseUrl = baseUrl || getDaemonWsUrl();
    this.setupVisibilityHandlers();
  }

  private keyConnection = new AbortController();

  getKeyConnection() {
    const hub = this.getHubIfConnected();
    if (!hub || this.keyConnection.signal.aborted) return null;
    const { protocol, hostname } = new URL(this.baseUrl);
    const local =
      hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d+){3}$/.test(hostname);
    return protocol === 'wss:' || protocol === 'relay:' || (protocol === 'ws:' && local)
      ? { hub, signal: this.keyConnection.signal, local: local && protocol !== 'relay:' }
      : null;
  }

  getHubIfConnected(): MessageHub | null {
    if (this.messageHub && this.transport?.isReady()) {
      return this.messageHub;
    }
    return null;
  }

  getHubOrThrow(): MessageHub {
    const hub = this.getHubIfConnected();
    if (!hub) {
      throw new ConnectionNotReadyError('WebSocket not connected');
    }
    return hub;
  }

  onConnected(timeout: number = 10000): Promise<void> {
    if (this.isConnected()) {
      return Promise.resolve();
    }

    const { promise, resolve, reject } = createDeferred<void>();

    const timer = setTimeout(() => {
      this.connectionHandlers.delete(handler);
      reject(new ConnectionTimeoutError(timeout));
    }, timeout);

    const handler = () => {
      clearTimeout(timer);
      this.connectionHandlers.delete(handler);
      resolve();
    };

    this.connectionHandlers.add(handler);

    return promise;
  }

  onceConnected(callback: ConnectionHandler): () => void {
    if (this.isConnected()) {
      callback();
      return () => {};
    }

    const handler = () => {
      this.connectionHandlers.delete(handler);
      callback();
    };

    this.connectionHandlers.add(handler);

    return () => {
      this.connectionHandlers.delete(handler);
    };
  }

  async getHub(): Promise<MessageHub> {
    if (this.messageHub && this.transport?.isReady()) {
      return this.messageHub;
    }

    if (this.connectionPromise) {
      return this.connectionPromise;
    }

    this.connectionPromise = (async () => {
      try {
        const hub = await this.connect();
        return hub;
      } catch (error) {
        this.connectionPromise = null;
        throw error;
      }
    })();

    return this.connectionPromise;
  }

  private async connect(): Promise<MessageHub> {
    this.application.lifecycle.setState('connecting');

    this.messageHub = new MessageHub({
      defaultSessionId: 'global',
      debug: false,
    });

    const eventEffects = this.application.createEventEffects({
      closeTransport: () => {
        this.transport?.close();
      },
      notifyConnected: () => this.notifyConnectionHandlers(),
      getReconnectAttempts: () => this.transport?.getReconnectAttempts(),
    });
    this.messageHub.onConnection((state, error) => {
      this.keyConnection.abort();
      if (state === 'connected') this.keyConnection = new AbortController();
      runConnectionEvent(eventEffects, state, error, this._isResuming);
      if (state === 'connected' && typeof __WEB_BUILD_COMMIT__ === 'string')
        void reloadStaleWebBuild(this.messageHub!, __WEB_BUILD_COMMIT__, () =>
          window.location.reload()
        ).catch(() => {});
    });

    this.application.lifecycle.exposeHub(this.messageHub, this);

    this.transport = new WebSocketClientTransport({
      url: `${this.baseUrl}/ws`,
      autoReconnect: true,
      maxReconnectAttempts: Infinity,
      reconnectDelay: 500,
      maxReconnectDelay: 30_000,
      pingInterval: 15_000,
      pongTimeout: 10_000,
    });

    this.messageHub.registerTransport(this.transport);

    this.application.lifecycle.startAudio();
    this.application.lifecycle.startTranscripts();

    await this.transport.initialize();

    await this.waitForConnectionEventDriven(5000);

    this.messageHub.joinChannel('global');

    this.startPeriodicStateValidation();

    this.application.lifecycle.startActions();

    this.application.lifecycle.markHubReady();

    return this.messageHub;
  }

  private waitForConnectionEventDriven(timeout: number): Promise<void> {
    if (this.messageHub?.isConnected()) {
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        unsub();
        reject(new ConnectionTimeoutError(timeout, 'WebSocket connection timeout'));
      }, timeout);

      const unsub = this.messageHub!.onConnection((state) => {
        if (state === 'connected') {
          clearTimeout(timer);
          unsub();
          resolve();
        } else if (state === 'error') {
          clearTimeout(timer);
          unsub();
          reject(new ConnectionNotReadyError('WebSocket connection error'));
        }
      });
    });
  }

  private notifyConnectionHandlers(): void {
    const handlers = Array.from(this.connectionHandlers);
    for (const handler of handlers) {
      try {
        handler();
      } catch {}
    }
  }

  async disconnect(): Promise<void> {
    this.stopPeriodicStateValidation();

    this.application.lifecycle.stopActions();
    this.application.lifecycle.stopAudio();
    this.application.lifecycle.stopTranscripts();

    this.application.lifecycle.setState('disconnected');

    this.cleanupVisibilityHandlers();

    this.connectionHandlers.clear();

    if (this.transport) {
      this.transport.close();
      this.transport = null;
    }

    this.messageHub = null;
    this.connectionPromise = null;
  }

  isConnected(): boolean {
    return this.messageHub?.isConnected() || false;
  }

  getConnectionState(): ConnectionState {
    return this.application.lifecycle.getState();
  }

  private setupVisibilityHandlers(): void {
    if (typeof document === 'undefined') {
      return;
    }

    this.visibilityHandler = () => {
      if (this.hiddenTimer) {
        clearTimeout(this.hiddenTimer);
        this.hiddenTimer = null;
      }
      this.applyWake(document.hidden ? 'hidden' : 'visible');
    };

    document.addEventListener('visibilitychange', this.visibilityHandler);
    this.pageShowHandler = () => this.applyWake('pageshow');
    window.addEventListener('pageshow', this.pageShowHandler);
    this.networkHandler = () => {
      if (this.onlineTimer) {
        clearTimeout(this.onlineTimer);
        this.onlineTimer = null;
      }
      this.applyWake('network');
    };
    window.addEventListener('online', this.networkHandler);
    window.addEventListener('offline', this.networkHandler);
    this.pageHideHandler = () => {};
    document.addEventListener('pagehide', this.pageHideHandler);
  }

  private wakeState(): ConnectionWakeState {
    return {
      hidden: document.hidden,
      reachable: this.networkReachable(),
      hasTransport: !!this.transport,
      suspended: !!this.transport?.isSuspended(),
      ready: !!this.transport?.isReady(),
      resumeWaiting: !!this.resumeWait,
    };
  }

  private applyWake(event: ConnectionWakeEvent): void {
    switch (decideConnectionWake(event, this.wakeState())) {
      case 'schedule_suspend':
        this.cancelResumeWait();
        this.hiddenTimer = setTimeout(() => {
          this.hiddenTimer = null;
          this.applyWake('hidden_settled');
        }, HIDDEN_GRACE_MS);
        return;
      case 'suspend':
        this.transport?.suspend();
        return;
      case 'suspend_now':
        this.cancelResumeWait();
        this.transport?.suspend();
        return;
      case 'resume':
        this.resumeSuspended();
        return;
      case 'validate':
        this.transport?.resetReconnectState();
        this.validateConnectionOnResume();
        return;
      case 'schedule_online':
        this.onlineTimer = setTimeout(() => {
          this.onlineTimer = null;
          this.applyWake('online_settled');
        }, ONLINE_SETTLE_MS);
        return;
      case 'force_reconnect':
        this.transport?.forceReconnect();
        return;
      case 'none':
        return;
    }
  }

  private resumeSuspended(): void {
    this.cancelResumeWait();
    this.transport?.resume();
    const wait = this.onceConnected(() => {
      this.resumeWait = null;
      void this.validateConnectionOnResume();
    });
    if (!this.isConnected()) this.resumeWait = wait;
  }

  private networkReachable(): boolean {
    if (navigator.onLine) return true;
    try {
      const host = new URL(this.baseUrl).hostname;
      return ['localhost', '127.0.0.1', '[::1]'].includes(host) || host.endsWith('.localhost');
    } catch {
      return false;
    }
  }

  private cancelResumeWait(): void {
    this.resumeWait?.();
    this.resumeWait = null;
  }

  private async validateConnectionOnResume(): Promise<void> {
    this._isResuming = true;

    try {
      if (!this.messageHub || !this.transport) {
        this.application.markSessionsRecovering();
        await this.reconnect();
        return;
      }

      try {
        await runConnectionResume(
          this.application.createResumeEffects({
            checkHealth: () => this.messageHub!.request('system.health', {}, { timeout: 3000 }),
            joinChannel: (channel) => this.messageHub!.joinChannel(channel),
          })
        );
      } catch {
        this.application.markSessionsRecovering();
        if (this.transport) {
          this.transport.forceReconnect();
        }
      }
    } finally {
      this._isResuming = false;
      if (this.transport?.isReady()) {
        this.application.lifecycle.setState('connected');
        this.notifyConnectionHandlers();
      }
    }
  }

  private startPeriodicStateValidation(): void {
    if (this.stateValidationInterval) return;

    this.stateValidationInterval = setInterval(async () => {
      if (document.hidden) {
        return;
      }
      if (this.transport?.isSuspended()) {
        this.resumeSuspended();
        return;
      }
      if (this.isConnected()) {
        await this.validateConnectionState();
      }
    }, this.stateValidationPeriod);
  }

  private stopPeriodicStateValidation(): void {
    if (this.stateValidationInterval) {
      clearInterval(this.stateValidationInterval);
      this.stateValidationInterval = null;
    }
  }

  private async validateConnectionState(): Promise<boolean> {
    if (!this.messageHub || !this.transport) {
      return false;
    }

    try {
      await this.messageHub.request('system.health', {}, { timeout: 3000 });
      return true;
    } catch {
      this.transport.forceReconnect();
      return false;
    }
  }

  async reconnect(): Promise<void> {
    if (this.transport?.isSuspended()) {
      this.resumeSuspended();
      return;
    }
    if (this.transport) {
      this.transport.forceReconnect();
      return;
    }

    this.messageHub = null;
    this.connectionPromise = null;

    this.application.lifecycle.setState('connecting');

    try {
      await this.getHub();
    } catch {
      this.application.lifecycle.setState('failed');
    }
  }

  private cleanupVisibilityHandlers(): void {
    if (typeof document === 'undefined') {
      return;
    }

    if (this.visibilityHandler) {
      document.removeEventListener('visibilitychange', this.visibilityHandler);
      this.visibilityHandler = null;
    }
    if (this.hiddenTimer) {
      clearTimeout(this.hiddenTimer);
      this.hiddenTimer = null;
    }
    this.cancelResumeWait();

    if (this.pageShowHandler) {
      window.removeEventListener('pageshow', this.pageShowHandler);
      this.pageShowHandler = null;
    }

    if (this.networkHandler) {
      window.removeEventListener('online', this.networkHandler);
      window.removeEventListener('offline', this.networkHandler);
      this.networkHandler = null;
    }
    if (this.onlineTimer) {
      clearTimeout(this.onlineTimer);
      this.onlineTimer = null;
    }

    if (this.pageHideHandler) {
      document.removeEventListener('pagehide', this.pageHideHandler);
      this.pageHideHandler = null;
    }
  }

  simulateDisconnect(): void {
    if (this.transport) {
      this.transport.forceReconnect();
    }
  }

  simulatePermanentDisconnect(): void {
    if (this.transport) {
      this.transport.close();
    }
    this.application.lifecycle.setState('disconnected');
  }
}

export const connectionManager = new ConnectionManager(
  undefined,
  createDefaultConnectionApplication(followActivity)
);
