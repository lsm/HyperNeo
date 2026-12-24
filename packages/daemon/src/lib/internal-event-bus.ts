import type { GlobalSettings } from '@hyperneo/shared';
import type { SpaceClientEvents, SpaceEvents } from '../../../space/src/internal-events.ts';
import type { ExternalEventPublishedPayload } from './external-events/external-event-service.ts';

export interface HandlerFailure {
  subscriberName: string;

  event: string;

  error: Error;
}

export interface PublishResult {
  delivered: number;

  failures: HandlerFailure[];
}

export class InternalEventBusPublishError extends Error {
  constructor(
    public readonly event: string,
    public readonly result: PublishResult
  ) {
    super(
      `Publish of '${event}' failed with ${result.failures.length} handler failure(s) ` +
        `(${result.delivered} succeeded)`
    );
    this.name = 'InternalEventBusPublishError';
  }
}

export interface InternalEventPayload {
  sessionId?: string;
  namespaceId?: string;

  [key: string]: unknown;
}

export interface SubscribeOptions {
  subscriberName: string;

  sessionId?: string;
  namespaceId?: string;
}

export type InternalEventHandler<TPayload> = (data: TPayload) => void | Promise<void>;

interface RegisteredHandler {
  subscriberName: string;
  handler: (data: unknown) => void | Promise<void>;
}

const GLOBAL_SESSION_KEY = '__global__';

export class InternalEventBus<TEventMap extends object = Record<string, InternalEventPayload>> {
  private handlers = new Map<string, Map<string, Set<RegisteredHandler>>>();

  subscribe<K extends keyof TEventMap & string>(
    event: K,
    handler: InternalEventHandler<TEventMap[K] & InternalEventPayload>,
    options: SubscribeOptions
  ): () => void {
    const eventKey = event;
    const sessionKey = options.sessionId ?? options.namespaceId ?? GLOBAL_SESSION_KEY;

    if ((options.sessionId ?? options.namespaceId) === GLOBAL_SESSION_KEY) {
      throw new Error(
        `'${GLOBAL_SESSION_KEY}' is a reserved session key and cannot be used as an explicit sessionId`
      );
    }

    if (!options.subscriberName || options.subscriberName.trim().length === 0) {
      throw new Error('InternalEventBus.subscribe requires a non-empty subscriberName');
    }

    let sessionMap = this.handlers.get(eventKey);
    if (!sessionMap) {
      sessionMap = new Map();
      this.handlers.set(eventKey, sessionMap);
    }

    let handlerSet = sessionMap.get(sessionKey);
    if (!handlerSet) {
      handlerSet = new Set();
      sessionMap.set(sessionKey, handlerSet);
    }

    const registered: RegisteredHandler = {
      subscriberName: options.subscriberName,
      handler: handler as (data: unknown) => void | Promise<void>,
    };

    handlerSet.add(registered);

    return () => {
      const map = this.handlers.get(eventKey);
      if (!map) return;
      const set = map.get(sessionKey);
      if (!set) return;
      set.delete(registered);
      if (set.size === 0) map.delete(sessionKey);
      if (map.size === 0) this.handlers.delete(eventKey);
    };
  }

  async publish<K extends keyof TEventMap & string>(
    event: K,
    data: TEventMap[K] & InternalEventPayload
  ): Promise<PublishResult> {
    const eventKey = event;
    const sessionMap = this.handlers.get(eventKey);

    if (!sessionMap || sessionMap.size === 0) {
      return { delivered: 0, failures: [] };
    }

    const sessionId = data.sessionId ?? data.namespaceId ?? GLOBAL_SESSION_KEY;
    const failures: HandlerFailure[] = [];
    let delivered = 0;

    const targets: RegisteredHandler[] = [];

    const scoped = sessionMap.get(sessionId);
    if (scoped) {
      for (const h of scoped) targets.push(h);
    }

    if (sessionId !== GLOBAL_SESSION_KEY) {
      const global = sessionMap.get(GLOBAL_SESSION_KEY);
      if (global) {
        for (const h of global) targets.push(h);
      }
    }

    if (targets.length === 0) {
      return { delivered: 0, failures: [] };
    }

    await Promise.all(
      targets.map(async (registered) => {
        try {
          await registered.handler(data);
          delivered++;
        } catch (raw) {
          const error = raw instanceof Error ? raw : new Error(String(raw));
          failures.push({
            subscriberName: registered.subscriberName,
            event: eventKey,
            error,
          });
        }
      })
    );

    const result: PublishResult = { delivered, failures };

    if (failures.length > 0) {
      throw new InternalEventBusPublishError(eventKey, result);
    }

    return result;
  }

  publishAsync<K extends keyof TEventMap & string>(
    event: K,
    data: TEventMap[K] & InternalEventPayload
  ): void {
    queueMicrotask(() => {
      this.publish(event, data).catch(() => {});
    });
  }

  off<K extends keyof TEventMap & string>(event: K): void {
    this.handlers.delete(event);
  }

  clear(): void {
    this.handlers.clear();
  }

  getHandlerCount<K extends keyof TEventMap & string>(event: K): number {
    const sessionMap = this.handlers.get(event);
    if (!sessionMap) return 0;
    let total = 0;
    for (const set of sessionMap.values()) {
      total += set.size;
    }
    return total;
  }

  getHandlerCountForSession<K extends keyof TEventMap & string>(
    event: K,
    sessionId: string
  ): number {
    const sessionMap = this.handlers.get(event);
    if (!sessionMap) return 0;
    return sessionMap.get(sessionId)?.size ?? 0;
  }

  getHandlerCountForNamespace<K extends keyof TEventMap & string>(
    event: K,
    namespaceId: string
  ): number {
    return this.getHandlerCountForSession(event, namespaceId);
  }
}

export interface SettingsUpdatedEvent {
  sessionId?: string;
  namespaceId?: string;
  settings: GlobalSettings;
}

export interface SettingsEvents {
  'settings.updated': SettingsUpdatedEvent;
}

export interface ExternalEventEvents {
  'externalEvent.published': ExternalEventPublishedPayload;
}

export interface SessionEvents {
  'sdk.toolUse.created': {
    sessionId: string;
    toolUseId: string;
    toolName: string;
    timestamp: number;
  };
  'sdk.toolUse.consumed': {
    sessionId: string;
    toolUseId: string;
    timestamp: number;
  };
  'session.created': { sessionId: string; session: import('@hyperneo/shared').Session };
  'session.updated': {
    sessionId: string;
    source?: string;
    session?: Partial<import('@hyperneo/shared').Session>;
    processingState?: import('@hyperneo/shared').AgentProcessingState;
  };
  'session.deleted': { sessionId: string };
  'commands.updated': { sessionId: string; commands: string[] };
  'session.error': { sessionId: string; error: string; details?: unknown };
  'session.errorObserved': { sessionId: string; details: unknown };
  'session.errorClear': { sessionId: string };
  'session.rate_limit_pause': {
    sessionId: string;
    kind: 'rate_limit' | 'usage_limit';
    resetAt?: number;
    reason: string;
  };
  'session.rate_limit_resume': { sessionId: string };
}

export interface ApiConnectionEvents {
  'api.connection': { sessionId: string } & import('@hyperneo/shared').ApiConnectionState;
}

type InternalEventBusPayload = { sessionId?: string; namespaceId?: string } & Record<
  string,
  unknown
>;

interface AgentControlEvents {
  'model.switchRequest': { sessionId: string; model: string; provider: string };
  'model.switched': { sessionId: string; success: boolean; model: string; error?: string };
  'agent.interruptRequest': { sessionId: string };
  'agent.interrupted': { sessionId: string };
  'agent.resetRequest': { sessionId: string; restartQuery?: boolean };
  'agent.reset': { sessionId: string; success: boolean; error?: string };
  'session.compacted': { sessionId: string };
  'message.persisted': {
    sessionId: string;
    messageId: string;
    messageContent: string | import('@hyperneo/shared').MessageContent[];
    userMessageText: string;
    needsWorkspaceInit: boolean;
    hasDraftToClear: boolean;
    voicePendingSent?: string;
    sendStatus: 'deferred' | 'enqueued' | 'consumed';
    deliveryMode: import('@hyperneo/shared').MessageDeliveryMode;
    skipQueryStart?: boolean;
  };
  'query.trigger': { sessionId: string };
  'context.updated': { sessionId: string; contextInfo: import('@hyperneo/shared').ContextInfo };
}

interface ClientForwardingEvents {
  'auth.changed': {
    sessionId: string;
    method: import('@hyperneo/shared').AuthMethod;
    isAuthenticated: boolean;
  };
  'providers.changed': { sessionId: string };
}

export type DaemonInternalEventMap = Record<string, InternalEventBusPayload> &
  AgentControlEvents &
  ClientForwardingEvents &
  SettingsEvents &
  ExternalEventEvents &
  SessionEvents &
  ApiConnectionEvents &
  SpaceEvents &
  SpaceClientEvents;

export function createDaemonInternalEventBus(): InternalEventBus<DaemonInternalEventMap> {
  return new InternalEventBus<DaemonInternalEventMap>();
}
