import type { DbOp } from '../../../daemon/src/storage/db-gateway/db-op.ts';
import { toolRecoveryWrites } from '../../../daemon/src/storage/repositories/tool-continuation-recovery-repository.ts';
import { externalEventSweeps } from '../../../daemon/src/storage/repositories/space-external-event-sweep-repository.ts';
import { spaceTaskViews } from '../../../daemon/src/storage/repositories/space-task-view.ts';
import { spaceTaskWrites } from '../../../daemon/src/storage/repositories/space-task-repository.ts';
import { createStandaloneTask } from '../../../daemon/src/storage/tasks/create-task.ts';
import { transitionStandaloneTask } from '../../../daemon/src/storage/tasks/transition-task.ts';
import { editStandaloneTaskWithDependencies } from '../../../daemon/src/storage/tasks/set-task-dependencies.ts';
import { workflowRunPinWrites } from '../../../daemon/src/storage/repositories/workflow-run-pin-write.ts';
import { agentReminderDeleteWrites } from '../../../daemon/src/storage/repositories/agent-reminder-delete-write.ts';
import { workflowDeleteWrites } from '../../../daemon/src/storage/repositories/workflow-delete-write.ts';
import { taskSchedulePauseWrites } from '../../../daemon/src/storage/repositories/task-schedule-pause-write.ts';
import { taskScheduleDeleteWrites } from '../../../daemon/src/storage/repositories/task-schedule-delete-write.ts';
import { spaceListReads } from '../../../daemon/src/storage/repositories/space-repository.ts';
import { spaceAgentReminderReads } from '../../../daemon/src/storage/repositories/space-agent-reminder-repository.ts';
import { auditPageRead } from '../../../daemon/src/lib/audit/list-audit-entries.ts';

export const SPACE_DB_OPS: ReadonlyMap<string, DbOp<never, unknown>> = new Map(
  [
    toolRecoveryWrites,
    externalEventSweeps,
    spaceTaskViews,
    spaceTaskWrites,
    createStandaloneTask,
    transitionStandaloneTask,
    editStandaloneTaskWithDependencies,
    workflowRunPinWrites,
    agentReminderDeleteWrites,
    workflowDeleteWrites,
    taskSchedulePauseWrites,
    taskScheduleDeleteWrites,
    spaceListReads,
    spaceAgentReminderReads,
    auditPageRead,
  ].map((op) => [op.name, op])
);
