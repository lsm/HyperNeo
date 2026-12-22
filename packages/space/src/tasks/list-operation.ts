import { z } from 'zod';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { ListTasksInput, TaskListPage } from '../../../daemon/src/storage/tasks/list-tasks.ts';
import {
  defineOperation,
  type OperationCaller,
} from '../../../daemon/src/lib/operations/registry.ts';
import {
  BlockReasonSchema,
  TaskCoreSchema,
  TaskWithSpaceFieldsSchema,
} from '../../../daemon/src/lib/tasks/get-operation.ts';
import type { TaskListDenial } from './scoped-task-reads.ts';

const cursorSchema = z.object({ createdAt: z.number(), id: z.string().min(1) }).strict();

const scopeSchema = z.union([
  z.object({ spaceId: z.string().min(1) }).strict(),
  z.object({ standalone: z.literal(true) }).strict(),
]);

type TaskListScope = z.infer<typeof scopeSchema>;

function resolveListScope(
  requestedSpaceId: string | undefined,
  caller: OperationCaller
): TaskListScope {
  const spaceId = requestedSpaceId ?? caller.spaceId;
  return spaceId === undefined ? { standalone: true } : { spaceId };
}

function scopedInput(input: ListTasksInput, scope: TaskListScope): ListTasksInput {
  return 'spaceId' in scope ? { ...input, spaceId: scope.spaceId } : input;
}

export function createListTasksOperation(
  listTasks: (
    input: ListTasksInput,
    caller: OperationCaller
  ) => TaskListPage | TaskListDenial | Promise<TaskListPage | TaskListDenial>
) {
  const list = (superpipe({})('task.list') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      async (input: ListTasksInput, caller: OperationCaller) => {
        const scope = resolveListScope(input.spaceId, caller);
        const page = await listTasks(scopedInput(input, scope), caller);
        return 'accepted' in page ? page : { ...page, scope };
      },
      ['input', 'caller'],
      'page'
    )
    .endAsync('page') as (
    input: ListTasksInput,
    caller: OperationCaller
  ) => Promise<TaskListPage | TaskListDenial>;
  return defineOperation({
    name: 'task.list',
    description:
      'List task data, newest first, excluding archived tasks. With no spaceId a caller that belongs to a Space lists that Space; a caller outside every Space lists standalone tasks. scope on the result names the scope that answered, either { spaceId } or { standalone: true }. Supply spaceId to list tasks owned by a Space, status to filter, and before with nextCursor to continue. Default limit is 50; maximum is 100. total is the count of every task matching the filters, ignoring all pagination (limit, offset and before). Ordering is newest-first by creation time; pass orderBy updatedAt for most-recently-touched first, which pages by offset only and always returns nextCursor null. Prefer before with nextCursor for sequential paging; offset exists for random-access page jumps and skips that many matches. blockReason narrows to tasks blocked for that reason, or to tasks with no reason recorded when null; blockReasonNotIn excludes the listed reasons and keeps tasks with no reason. Both require status blocked, and the two are mutually exclusive. Listing a Space the caller does not belong to rejects with task_list_denied. A Space-owned task includes its Space fields (ownership, workflow, approval, and pending-completion state); a standalone task returns only core fields.',
    inputSchema: z
      .object({
        spaceId: z.string().min(1).optional(),
        status: TaskCoreSchema.shape.status.optional(),
        workflowRunId: z.string().min(1).optional(),
        search: z.string().optional(),
        blockReason: BlockReasonSchema.nullable().optional(),
        blockReasonNotIn: BlockReasonSchema.array().optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
        orderBy: z.enum(['createdAt', 'updatedAt']).optional(),
        before: cursorSchema.optional(),
      })
      .strict()
      .refine((input) => input.blockReason === undefined || input.blockReasonNotIn === undefined, {
        message: 'blockReason and blockReasonNotIn are mutually exclusive',
        path: ['blockReasonNotIn'],
      })
      .refine((input) => input.orderBy !== 'updatedAt' || input.before === undefined, {
        message:
          'before cursors key on createdAt and cannot page an updatedAt ordering; use offset',
        path: ['before'],
      })
      .refine(
        (input) =>
          (input.blockReason === undefined && input.blockReasonNotIn === undefined) ||
          input.status === 'blocked',
        {
          message: "blockReason and blockReasonNotIn require status === 'blocked'",
          path: ['status'],
        }
      )
      .default({}),
    resultSchema: z.union([
      z.object({ accepted: z.literal(false), reason: z.literal('task_list_denied') }).strict(),
      z.object({
        tasks: z.array(TaskWithSpaceFieldsSchema),
        total: z.number().int().min(0),
        nextCursor: cursorSchema.nullable(),
        scope: scopeSchema,
      }),
    ]),
    execute: (input, caller) => list(input, caller),
  });
}
