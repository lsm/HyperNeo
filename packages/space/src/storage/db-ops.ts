import type { DbOp } from '../../../daemon/src/storage/db-gateway/db-op.ts';
import { toolRecoveryWrites } from './tool-continuation-recovery-repository.ts';
import { externalEventSweeps } from './space-external-event-sweep-repository.ts';
import { spaceTaskViews } from './space-task-view.ts';
import { spaceTaskWrites } from './space-task-repository.ts';
import { createStandaloneTask } from './create-task.ts';
import { transitionStandaloneTask } from './transition-task.ts';
import { editStandaloneTaskWithDependencies } from './set-task-dependencies.ts';
import { workflowRunPinWrites } from './workflow-run-pin-write.ts';
import { agentReminderDeleteWrites } from './agent-reminder-delete-write.ts';
import { workflowDeleteWrites } from './workflow-delete-write.ts';
import { taskSchedulePauseWrites } from './task-schedule-pause-write.ts';
import { taskScheduleDeleteWrites } from './task-schedule-delete-write.ts';
import { spaceListReads } from './space-repository.ts';
import { spaceAgentReminderReads } from './space-agent-reminder-repository.ts';
import { auditPageRead } from '../audit/list-audit-entries.ts';
import { agentMemoryPageRead } from './agent-memory-page-worker.ts';
import {
  agentMemoryConsolidationWrites,
  agentMemoryDuplicatePlans,
} from './agent-memory-repository.ts';
import { evolutionLogWrites } from './evolution-repository.ts';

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
    agentMemoryPageRead,
    agentMemoryConsolidationWrites,
    agentMemoryDuplicatePlans,
    evolutionLogWrites,
  ].map((op) => [op.name, op])
);
