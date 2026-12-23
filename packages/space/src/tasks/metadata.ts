import type { Session, SpaceTask } from '@hyperneo/shared';
import type { RunDbOp } from '../../../daemon/src/storage/db-gateway/db-op.ts';
import type { Database } from '../../../daemon/src/storage/sqlite-compat.ts';
import { editStandaloneTaskWithDependencies } from '../../../daemon/src/storage/tasks/set-task-dependencies.ts';
import type { OperationCaller } from '../../../daemon/src/lib/operations/registry.ts';
import { createTaskMetadataEditor, type TaskMetadataOwner } from './metadata-editor.ts';
import { Logger } from '../../../daemon/src/lib/logger.ts';
import type { SpaceTaskManager } from './task-manager.ts';
import { resolveSessionSpaceId } from '../../../daemon/src/lib/session-resolution/space-caller-scope.ts';
import type { SpaceMcpSessionPolicyContext } from '../../../daemon/src/lib/session-resolution/space-mcp-session-policy.ts';
import { createSpaceTaskFieldUpdater, type SpaceTaskFieldEffects } from './field-effects.ts';

const log = new Logger('SpaceTaskMetadata');

export interface SpaceTaskMetadataDependencies extends SpaceMcpSessionPolicyContext {
  db: Database;
  getSession: (sessionId: string) => Session | null;
  getTaskManager: (
    spaceId: string
  ) => Pick<SpaceTaskManager, 'getTask' | 'updateTask' | 'submitTaskForReview'>;
  runOp: RunDbOp;
  emitTaskUpdated: (spaceId: string, task: SpaceTask) => Promise<void>;
  blockExecution?: SpaceTaskFieldEffects['blockExecution'];
}

export function requireMetadataCallerScope(
  owner: TaskMetadataOwner,
  caller: OperationCaller,
  callerSpaceId: string | undefined
): { value: true } | { reason: string } {
  return owner.kind === 'standalone' ||
    caller.source === 'rpc' ||
    caller.source === 'internal' ||
    owner.spaceId === callerSpaceId
    ? { value: true }
    : { reason: 'Task metadata updates require a session in the owning Space' };
}

export function resolveMetadataSessionSpace(
  session: Session | null,
  context: SpaceMcpSessionPolicyContext
): string | undefined {
  return resolveSessionSpaceId(session, context);
}

export function isActiveSessionInSpace(
  session: Session | null | undefined,
  spaceId: string,
  context: SpaceMcpSessionPolicyContext
): boolean {
  return session?.status === 'active' && resolveMetadataSessionSpace(session, context) === spaceId;
}

export function resolveSpaceTaskOwner(db: Database, taskId: string): TaskMetadataOwner | null {
  const row = db.prepare('SELECT space_id FROM space_tasks WHERE id = ?').get(taskId) as {
    space_id: string | null;
  } | null;
  return !row
    ? null
    : row.space_id === null
      ? { kind: 'standalone' }
      : { kind: 'space', spaceId: row.space_id };
}

export type TaskCallerAdmissionDependencies = Pick<SpaceTaskMetadataDependencies, 'getSession'> &
  SpaceMcpSessionPolicyContext;

function resolveAdmittedSession(
  owner: TaskMetadataOwner,
  caller: OperationCaller,
  deps: TaskCallerAdmissionDependencies
): Session | null {
  return owner.kind === 'space' && caller.source === 'mcp' && caller.sessionId
    ? deps.getSession(caller.sessionId)
    : null;
}

export function requireActiveMetadataCallerSession(
  owner: TaskMetadataOwner,
  caller: OperationCaller,
  session: Session | null
): { value: true } | { reason: string } {
  return owner.kind === 'standalone' || caller.source !== 'mcp' || session?.status === 'active'
    ? { value: true }
    : { reason: 'Task mutations require an active session in the owning Space' };
}

export function admitSpaceTaskCaller(
  owner: TaskMetadataOwner,
  caller: OperationCaller,
  deps: TaskCallerAdmissionDependencies
): { value: true } | { reason: string } {
  const session = resolveAdmittedSession(owner, caller, deps);
  return requireMetadataCallerScope(owner, caller, resolveMetadataSessionSpace(session, deps));
}

export function admitSpaceTaskMutation(
  owner: TaskMetadataOwner,
  caller: OperationCaller,
  deps: TaskCallerAdmissionDependencies
): { value: true } | { reason: string } {
  const session = resolveAdmittedSession(owner, caller, deps);
  const scope = requireMetadataCallerScope(
    owner,
    caller,
    resolveMetadataSessionSpace(session, deps)
  );
  return 'reason' in scope ? scope : requireActiveMetadataCallerSession(owner, caller, session);
}

export function createSpaceTaskMetadataEditor(dependencies: SpaceTaskMetadataDependencies) {
  const { db, runOp, emitTaskUpdated } = dependencies;
  const updateSpaceFields = createSpaceTaskFieldUpdater(dependencies);
  return createTaskMetadataEditor({
    resolveOwner: (taskId) => resolveSpaceTaskOwner(db, taskId),
    admit: (owner, caller) => {
      const scope = admitSpaceTaskMutation(owner, caller, dependencies);
      if ('reason' in scope) return { accepted: false, reason: 'task_update_denied' };
    },
    editStandalone: (input) => runOp(editStandaloneTaskWithDependencies, input),
    editSpace: (spaceId, { taskId, ...fields }) => updateSpaceFields(spaceId, taskId, fields),
    afterEdit: async (owner, task, _input, handledByRuntime) => {
      if (owner.kind === 'space' && !handledByRuntime) {
        await emitTaskUpdated(owner.spaceId, task as SpaceTask).catch((error: unknown) => {
          log.warn('Failed to emit space.task.updated:', error);
        });
      }
    },
  });
}
