import type { SessionTargetSession } from '../../../daemon/src/lib/session-resolution/target.ts';

export interface SessionTargetAgent {
  kind: 'agent';
  spaceId: string;
  agentId: string;
}

export interface SessionTargetWorker {
  kind: 'worker';
  taskId: string;
  agentName: string;
  workflowNodeId?: string;
  waitCapMs?: number;
  reopenReason?: string;
  reopenBy?: string;
}

export type SessionTarget = SessionTargetSession | SessionTargetAgent | SessionTargetWorker;

export type FindTarget = Exclude<SessionTarget, SessionTargetWorker>;
