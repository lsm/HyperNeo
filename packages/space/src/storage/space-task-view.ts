import type { SpaceTask, SpaceWorkflowRun } from '@hyperneo/shared';
import { stampActiveAttemptList } from '../../../daemon/src/lib/tasks/direct-attempt-flag.ts';
import { defineDbOp } from '../../../daemon/src/storage/db-gateway/db-op.ts';
import type { Database } from '../../../daemon/src/storage/sqlite-compat.ts';
import { SpaceTaskRepository } from './space-task-repository.ts';
import { SpaceWorkflowRunRepository } from './space-workflow-run-repository.ts';

function pickCanonicalTaskForRun(tasks: SpaceTask[], runTitle?: string): SpaceTask {
  const normalizedRunTitle = runTitle?.trim().toLowerCase();
  if (normalizedRunTitle) {
    const exactTitleMatch = tasks.find(
      (task) => task.title.trim().toLowerCase() === normalizedRunTitle
    );
    if (exactTitleMatch) return exactTitleMatch;
  }

  return [...tasks].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return a.taskNumber - b.taskNumber;
  })[0];
}

function collapseToCanonicalTasks(
  tasks: SpaceTask[],
  workflowRuns: SpaceWorkflowRun[]
): SpaceTask[] {
  if (tasks.length === 0) return [];

  const runsById = new Map(workflowRuns.map((run) => [run.id, run]));
  const groupedByRun = new Map<string, SpaceTask[]>();
  const canonical: SpaceTask[] = [];

  for (const task of tasks) {
    if (!task.workflowRunId) {
      canonical.push(task);
      continue;
    }
    const existing = groupedByRun.get(task.workflowRunId) ?? [];
    existing.push(task);
    groupedByRun.set(task.workflowRunId, existing);
  }

  for (const [runId, runTasks] of groupedByRun) {
    const runTitle = runsById.get(runId)?.title;
    canonical.push(pickCanonicalTaskForRun(runTasks, runTitle));
  }

  return canonical.sort((a, b) => b.updatedAt - a.updatedAt);
}

type Request = { ids: string[]; overview: boolean };

export function readSpaceTaskViews(
  { ids, overview }: Request,
  tasks: Pick<SpaceTaskRepository, 'listBySpace' | 'countBySpace'>,
  runs: Pick<SpaceWorkflowRunRepository, 'listBySpace'>,
  stamp: (tasks: SpaceTask[]) => SpaceTask[]
) {
  return ids.map((id) => {
    const workflowRuns = runs.listBySpace(id);
    const canonical = collapseToCanonicalTasks(tasks.listBySpace(id), workflowRuns);
    return {
      tasks: stamp(
        overview
          ? canonical
          : canonical.filter((t) => t.status !== 'done' && t.status !== 'cancelled')
      ),
      workflowRuns: overview ? workflowRuns : [],
      archivedTaskCount: overview ? tasks.countBySpace(id, 'archived') : 0,
    };
  });
}

export const spaceTaskViews = defineDbOp({
  name: 'space.tasks.views',
  mode: 'read',
  run: (db: Database, request: Request) =>
    readSpaceTaskViews(
      request,
      new SpaceTaskRepository(db),
      new SpaceWorkflowRunRepository(db),
      (tasks) => stampActiveAttemptList(db, tasks)
    ),
});

export type LoadSpaceTaskViews = (
  request: Request
) => Promise<ReturnType<typeof readSpaceTaskViews>>;
