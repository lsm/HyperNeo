import type { TaskCore } from '@hyperneo/shared/types/task-core';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { CreateStandaloneTaskInput } from '../../../daemon/src/storage/tasks/create-task.ts';
import {
  defineOperation,
  type OperationCaller,
  type OperationDefinition,
} from '../../../daemon/src/lib/operations/registry.ts';
import {
  TaskCoreSchema,
  TaskWithSpaceFieldsSchema,
} from '../../../daemon/src/lib/tasks/get-operation.ts';

export const StandaloneCreateTaskInputSchema = z
  .object({
    title: z.string().trim().min(1),
    description: z.string().optional(),
    priority: TaskCoreSchema.shape.priority.optional(),
    labels: z.array(z.string()).optional(),
  })
  .strict();

const STANDALONE_CREATE_TASK_DESCRIPTION =
  'Create an independent task in this daemon. Creates a work record without starting agent execution or attaching it to a Space.';

const CreateTaskRejectionSchema = z
  .object({ accepted: z.literal(false), reason: z.string() })
  .strict();

const CreateTaskResultSchema = z.union([
  CreateTaskRejectionSchema,
  TaskWithSpaceFieldsSchema.extend({ standalone: z.literal(true) }),
  TaskWithSpaceFieldsSchema,
]);

export type CreateTaskRejection = z.infer<typeof CreateTaskRejectionSchema>;
export type CreatedTask = TaskCore | (TaskCore & { standalone: true });
type CreateTaskOutput = CreatedTask | CreateTaskRejection;

export interface CreateTaskOperationOptions<Input> {
  inputSchema?: z.ZodType<Input>;
  description?: string;
}

type CreateTaskFn<Input> = (
  input: Input,
  creatorSessionId: string | undefined,
  caller: OperationCaller
) => CreateTaskOutput | Promise<CreateTaskOutput>;

export function createCreateTaskOperation<Input>(
  createTask: CreateTaskFn<Input>,
  options: { inputSchema: z.ZodType<Input>; description?: string }
): OperationDefinition;
export function createCreateTaskOperation(
  createTask: CreateTaskFn<CreateStandaloneTaskInput>,
  options?: { description?: string }
): OperationDefinition;
export function createCreateTaskOperation<Input = CreateStandaloneTaskInput>(
  createTask: CreateTaskFn<Input>,
  options: CreateTaskOperationOptions<Input> = {}
) {
  const create = (superpipe({})('task.create') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (input: Input, caller: OperationCaller) => createTask(input, caller.sessionId, caller),
      ['input', 'caller'],
      'result'
    )
    .endAsync('result') as (input: Input, caller: OperationCaller) => Promise<CreateTaskOutput>;
  return defineOperation({
    name: 'task.create',
    description: options.description ?? STANDALONE_CREATE_TASK_DESCRIPTION,
    inputSchema:
      options.inputSchema ?? (StandaloneCreateTaskInputSchema as unknown as z.ZodType<Input>),
    resultSchema: CreateTaskResultSchema,
    execute: (input, caller) => create(input, caller),
  });
}
