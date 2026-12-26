import type { WorkflowDeliveryRecord } from '../external-events/delivery-types.ts';
import type { SDKUserMessage } from '@hyperneo/shared/sdk';
import type { PendingDigestOutcome } from '../../../daemon/src/lib/messaging/pending-digest.ts';
import type { ExternalEventEssenceEntry } from '../../../daemon/src/lib/external-events/deferred-event-digest.ts';
import type { ExternalEventRecord } from '../../../daemon/src/lib/external-events/types.ts';

export interface RenderPendingDigestTarget {
  workflowRunId: string;
  taskId: string;
  nodeId: string;
  agentName: string;
}

export interface RenderPendingDigestScope {
  workflowRunId: string;
  taskId?: string;
  nodeId: string;
  agentName: string;
}

export interface TurnEndExecutionRef {
  workflowRunId: string;
  workflowNodeId: string;
  agentName: string;
}

export type TurnEndDeliveryTerminalReason =
  'ttl_expired' | 'subscription_no_longer_active' | 'task_terminal';

export interface RenderPendingDigestLedgerMark {
  eventId: string;
  deliveryKey: string;
}

export interface RenderPendingDigestSavedDigest {
  dbId: string;
  replayed: boolean;
}

export interface RenderPendingDigestDeps {
  getExecutionByAgentSessionId(sessionId: string): TurnEndExecutionRef | null;
  listPendingDeliveries(scope: RenderPendingDigestScope): WorkflowDeliveryRecord[];
  ownsCurrentExecution(target: RenderPendingDigestTarget, sessionId: string): boolean;
  isSessionInterruptInProgress(sessionId: string): boolean;
  isTaskAdmissible(taskId: string): boolean;
  isTaskTerminal(taskId: string): boolean;
  isSpacePaused(workflowRunId: string): boolean;
  listUserMessagesByUuidPrefix(
    sessionId: string,
    prefix: string
  ): Array<SDKUserMessage & { sendStatus?: string | null }>;
  getDeliveryContent(sessionId: string, uuid: string): unknown;
  isDeliveryInFlight(deliveryKey: string): boolean;
  acquireDeliveryClaims(deliveryKeys: string[]): void;
  releaseDeliveryClaims(deliveryKeys: string[]): void;
  now(): number;
  queueTtlMs: number;
  isTargetStillSubscribed(target: RenderPendingDigestTarget, topic: string): boolean;
  failDeliveryTerminal(
    target: RenderPendingDigestTarget,
    eventId: string,
    deliveryKey: string,
    reason: TurnEndDeliveryTerminalReason
  ): void;
  getEventById(eventId: string): ExternalEventRecord | null;
  saveDigestMessageIfAbsent(
    sessionId: string,
    message: SDKUserMessage
  ): Promise<RenderPendingDigestSavedDigest>;
  reopenFailedDigest(sessionId: string, uuid: string): Promise<void>;
  deleteDigestMessage(sessionId: string, dbId: string): Promise<void>;
  appendDigest(sessionId: string, message: SDKUserMessage): Promise<boolean>;
  markDeliveriesDelivered(
    target: RenderPendingDigestTarget,
    marks: RenderPendingDigestLedgerMark[]
  ): void;
  digestMessageByteCap?: number;
}

export interface RenderPendingDigestInput {
  sessionId: string;
  taskId?: string;
}

export interface RenderPendingDigestCtx extends RenderPendingDigestInput {
  deps: RenderPendingDigestDeps;
  execution?: TurnEndExecutionRef;
  scopedRows?: WorkflowDeliveryRecord[];
  target?: RenderPendingDigestTarget;
  consumedDurableEventIds?: Set<string>;
  replayDigestMessage?: SDKUserMessage;
  replayEventIds?: Set<string>;
  digestMembershipEventIds?: Set<string>;
  replayable?: boolean;
  pendingRows?: WorkflowDeliveryRecord[];
  essences?: ExternalEventEssenceEntry[];
  digestText?: string;
  digestMessage?: SDKUserMessage;
  digestUuid?: string;
  digestDbId?: string;
  outcome?: PendingDigestOutcome;
}

export const TURN_END_DIGEST_PENDING_ROW_CAP = 200;

export const TURN_END_DIGEST_SCAN_ROW_CAP = TURN_END_DIGEST_PENDING_ROW_CAP * 4;

const PROVIDER_REQUEST_BODY_LIMIT_BYTES = 10 * 1024 * 1024;

const DIGEST_ENVELOPE_ALLOWANCE_BYTES = 1024 * 1024;

export const TURN_END_DIGEST_MESSAGE_BYTE_CAP =
  PROVIDER_REQUEST_BODY_LIMIT_BYTES - DIGEST_ENVELOPE_ALLOWANCE_BYTES;
