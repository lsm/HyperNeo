import type {
  ExternalEventDeliveryState,
  ExternalEventState,
} from '../../../daemon/src/lib/external-events/types.ts';

export const TERMINAL_EVENT_STATES: ReadonlySet<ExternalEventState> = new Set<ExternalEventState>([
  'delivered',
  'failed',
  'ignored',
]);

export const TERMINAL_DELIVERY_STATES: ReadonlySet<ExternalEventDeliveryState> =
  new Set<ExternalEventDeliveryState>(['delivered', 'failed']);

export interface DeliveryTarget {
  workflowRunId: string;
  taskId: string;
  nodeId: string;
  agentName: string;
}

export interface DeliveryFailure {
  terminal: boolean;
  reason: string;
}
