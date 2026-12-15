import { neoToolDescription } from '@hyperneo/prompts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { defineOperation } from '../../../operations/registry.ts';
import { WorkRefSchema } from '../../../drivers/types.ts';
import { CodingStageFact } from './stage-facts.ts';
import type { CodingAssignmentsRepository } from './assignments.ts';

const Input = z.object({
  todoId: z.string().min(1),
  ref: WorkRefSchema,
  fact: CodingStageFact.extend({
    stage: z
      .enum(['review', 'verify', 'qa'])
      .transform((stage) => (stage === 'verify' ? 'qa' : stage)),
  }),
});
type Input = z.infer<typeof Input>;
export function createCodingResultOperation(assignments: CodingAssignmentsRepository) {
  const record = (superpipe({})('neo.coding.result') as PipelineAPI)
    .input(['input'])
    .pipe(
      ({ todoId, ref, fact }: Input) => assignments.recordResultLater(todoId, { ...fact, ref }),
      'input',
      'result'
    )
    .endAsync('result');
  return {
    ...defineOperation({
      name: 'neo.coding.result',
      description: neoToolDescription('neo.coding.result'),
      inputSchema: Input,
      resultSchema: z.object({ ok: z.boolean(), reason: z.string().optional() }),
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: (input) => record(input),
    }),
    pipelineRunner: record,
  };
}
