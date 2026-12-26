export const PENDING_DIGEST_UUID_PREFIX = 'digest-';

export type PendingDigestSkipReason =
  | 'no_target'
  | 'no_pending_events'
  | 'session_not_current'
  | 'session_interrupted'
  | 'task_not_admissible'
  | 'paused'
  | 'no_claimable_events'
  | 'no_renderable_events';

export interface PendingDigestSkip {
  action: 'skip';
  reason: PendingDigestSkipReason;
  heldDigestInFlight?: boolean;
}

export interface PendingDigestHeld {
  action: 'held';
  reason: 'mailbox_rejected' | 'append_error';
  uuid: string;
  dbId: string;
  error?: unknown;
}

export interface PendingDigestFailed {
  action: 'failed';
  stage: string;
  error: unknown;
}

export interface PendingDigestDelivered {
  action: 'delivered';
  uuid: string;
  dbId: string;
  text: string;
  eventIds: string[];
  deliveryKeys: string[];
  replayed: boolean;
  taskId: string;
}

export type PendingDigestOutcome =
  PendingDigestSkip | PendingDigestHeld | PendingDigestFailed | PendingDigestDelivered;
