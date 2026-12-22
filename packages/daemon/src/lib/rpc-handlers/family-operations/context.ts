import type { NeoWorkerNameSource } from '../../neo/worker-name.ts';
import type { NeoAttentionEvent } from '../../neo/attention/decide.ts';
import type { NeoAttentionOutcome } from '../../neo/attention/tell.ts';
import type { createClaudeInboxDriver } from '../../drivers/claude-inbox-driver.ts';
import type { createClaudeDesktopModsDriver } from '../../drivers/claude-desktop-mods-driver.ts';
import type { WorkExecutionPreparation } from '../../drivers/start-preparation.ts';
import type { RPCHandlerDependencies } from '../index.ts';
import type { SessionScheduler } from '../../scheduler/session-schedules.ts';
import type { NeoPack } from '../../neo/pack-contract.ts';
import type { DriverCheck, WorkAdapter, WorkRef } from '../../drivers/types.ts';
import type { DaemonAdapterHost } from '../../extensions/contract.ts';
import type { Session, Space } from '@hyperneo/shared';
import type { RemoteControlState } from '@hyperneo/shared/types/remote-control';
import type { AgentSession } from '../../agent/agent-session.ts';
import type { OperationCallerRole } from '../../operations/registry.ts';

export interface SessionSpacePort {
  sessionSpaceId(session: Session): string | undefined;
  resolveRole(session: Session): OperationCallerRole;
  getSpace(spaceId: string): Promise<Space | null>;
  addSession(spaceId: string, sessionId: string): Promise<unknown>;
  attachTools(sessionId: string): Promise<void>;
  liveSession(sessionId: string): AgentSession | undefined;
  isRuntimeSettingsPreparing(sessionId: string): boolean;
}

export interface FamilyOperationContext {
  readonly neoAttention?: (event: NeoAttentionEvent) => Promise<NeoAttentionOutcome>;
  readonly workCleanupAttention?: (event: NeoAttentionEvent) => Promise<NeoAttentionOutcome>;
  readonly workerNameSource?: (read: NeoWorkerNameSource) => void;
  readonly workAdapters?: (read: () => readonly WorkAdapter[]) => void;
  readonly driverCleanup?: (() => Promise<void>)[];
  readonly driverChecks?: DriverCheck[];
  readonly sessionScheduler: SessionScheduler;
  readonly startupTasks?: Promise<void>[];
  readonly withCommittedHomeDocument?: <T>(
    path: string,
    revision: string,
    use: (content: string | null) => T | Promise<T>
  ) => Promise<T>;
  readonly defaultNeoSession?: () => string | undefined;
  readonly desktopQueued?: (todoId: string, occupied: number) => Promise<void>;
  readonly neoChanged?: () => void;
  readonly wakeGoalQueue?: (goalId: string, resume: boolean) => void;
  readonly neoSessionLinkChanged?: (ref: WorkRef, state: RemoteControlState) => void;
  readonly ensureNeo?: () => Promise<string>;
  readonly neoPacks: () => readonly NeoPack[];
  readonly extensionAdapters?: (host: DaemonAdapterHost) => readonly WorkAdapter[];
  readonly claudeInbox?: ReturnType<typeof createClaudeInboxDriver>;
  readonly claudeDesktopMods?: ReturnType<typeof createClaudeDesktopModsDriver>;
  readonly executionPreparations?: () => readonly {
    id: string;
    prepareExecution?: WorkExecutionPreparation;
  }[];
  readonly deps: RPCHandlerDependencies;
  readonly sessionSpace?: SessionSpacePort;
}
