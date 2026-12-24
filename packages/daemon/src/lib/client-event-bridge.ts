import type { IClientEventGateway, EventChannel } from '@hyperneo/shared';
import { Channels } from '@hyperneo/shared';
import type { DaemonInternalEventMap, InternalEventBus } from './internal-event-bus.ts';
import { Logger } from './logger.ts';

type ClientBridgeEventName = keyof DaemonInternalEventMap & string;
type ClientBridgePayload = DaemonInternalEventMap[keyof DaemonInternalEventMap];

export interface BridgeMapping {
  event: ClientBridgeEventName;
  clientEvent: string;
  channel: (payload: ClientBridgePayload) => EventChannel;
  transform?: (payload: ClientBridgePayload) => unknown;
}

export interface StateBroadcasts {
  broadcastSystemChange(): Promise<void>;
  broadcastSessionStateChange(sessionId: string): Promise<void>;
}

const SESSION_BRIDGE_MAPPINGS: BridgeMapping[] = [
  {
    event: 'session.deleted',
    clientEvent: 'session.deleted',
    channel: () => Channels.global(),
    transform: (payload) => {
      const p = payload as DaemonInternalEventMap['session.deleted'];
      return { sessionId: p.sessionId };
    },
  },
  {
    event: 'context.updated',
    clientEvent: 'context.updated',
    channel: (payload) => {
      const p = payload as DaemonInternalEventMap['context.updated'];
      return Channels.session(p.sessionId);
    },
    transform: (payload) => {
      const p = payload as DaemonInternalEventMap['context.updated'];
      return p.contextInfo;
    },
  },
  {
    event: 'providers.changed',
    clientEvent: 'providers.changed',
    channel: () => Channels.global(),
  },
  {
    event: 'messages.statusChanged',
    clientEvent: 'messages.statusChanged',
    channel: () => Channels.global(),
    transform: (payload) => {
      const p = payload as DaemonInternalEventMap['messages.statusChanged'];
      return { sessionId: p.sessionId };
    },
  },
];

export class ClientEventBridge {
  private unsubscribers: (() => void)[] = [];
  private logger = new Logger('ClientEventBridge');

  constructor(
    private internalEventBus: InternalEventBus<DaemonInternalEventMap>,
    private gateway: IClientEventGateway,
    private broadcasts?: StateBroadcasts,
    private extensionMappings: readonly BridgeMapping[] = []
  ) {}

  start(): void {
    if (this.unsubscribers.length > 0) {
      return;
    }

    for (const mapping of this.extensionMappings) {
      this.subscribeMapping(mapping);
    }

    for (const mapping of SESSION_BRIDGE_MAPPINGS) {
      this.subscribeMapping(mapping);
    }
    this.subscribeBroadcast('context.updated', (data) =>
      this.broadcasts?.broadcastSessionStateChange(data.sessionId)
    );

    this.subscribeBroadcast('api.connection', () => this.broadcasts?.broadcastSystemChange());
    this.subscribeBroadcast('auth.changed', () => this.broadcasts?.broadcastSystemChange());

    this.subscribeBroadcast('commands.updated', (data) =>
      this.broadcasts?.broadcastSessionStateChange(data.sessionId)
    );

    this.subscribeBroadcast('session.error', (data) =>
      this.broadcasts?.broadcastSessionStateChange(data.sessionId)
    );
    this.subscribeBroadcast('session.errorClear', (data) =>
      this.broadcasts?.broadcastSessionStateChange(data.sessionId)
    );
  }

  stop(): void {
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers = [];
  }

  private subscribeMapping(mapping: BridgeMapping): void {
    const unsub = this.internalEventBus.subscribe(
      mapping.event,
      (data: ClientBridgePayload) => {
        const payload = mapping.transform ? mapping.transform(data) : data;
        this.gateway.publish(mapping.clientEvent, payload, mapping.channel(data));
      },
      { subscriberName: `ClientEventBridge.${mapping.event}` }
    );
    this.unsubscribers.push(unsub);
  }

  private subscribeBroadcast<K extends ClientBridgeEventName>(
    event: K,
    broadcast: (data: DaemonInternalEventMap[K]) => Promise<void> | undefined
  ): void {
    const unsub = this.internalEventBus.subscribe(
      event,
      (data: DaemonInternalEventMap[K]) => {
        const promise = broadcast(data);
        if (promise) {
          return promise.catch((err) => {
            this.logger.warn(`Broadcast failed for ${event}:`, err);
          });
        }
      },
      { subscriberName: `ClientEventBridge.${event}.broadcast` }
    );
    this.unsubscribers.push(unsub);
  }
}

export function createClientEventBridge(
  internalEventBus: InternalEventBus<DaemonInternalEventMap>,
  gateway: IClientEventGateway,
  broadcasts?: StateBroadcasts,
  extensionMappings?: readonly BridgeMapping[]
): ClientEventBridge {
  return new ClientEventBridge(internalEventBus, gateway, broadcasts, extensionMappings);
}
