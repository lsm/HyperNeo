import { neoToolDescription } from '@hyperneo/prompts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { RunDbOp } from '../../storage/db-gateway/db-op.ts';
import { neoAttentionRecordHelperReport } from '../../storage/repositories/neo-attention-round-write.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import type { admitNeoCaller, Rejection } from './admission.ts';
import type { NeoCloneRecord } from './attention/round-plan.ts';
import type { createNeoMatterHolds } from './matter-holds.ts';

const inputSchema = z.object({
  todoId: z.string().min(1),
  outcome: z.enum(['handled', 'needs_neo']),
  sentence: z.string().trim().min(1).max(500),
});
type Input = z.infer<typeof inputSchema>;
type Todo = { title: string; askId: string };
type Item = { helperId: string; neoId: string; given: NeoCloneRecord; todo: Todo };

const REFUSALS = {
  helper_only: 'helper_only: only the running helper reports the items it was given.',
  not_given: 'not_given: you were not given an item about this todo.',
  already_reported: 'already_reported: Neo already has your sentence about this todo.',
};
const refuse = (reason: keyof typeof REFUSALS) => ({
  reason: { ok: false, reason: REFUSALS[reason] } satisfies Rejection,
});

const reportText = ({ outcome, sentence }: Input, { title }: Todo) =>
  `${outcome === 'handled' ? 'Helper' : 'Helper, for you to decide'}: "${title}": ${sentence}`;

export function createNeoHelperReportOperation(deps: {
  admit(caller: OperationCaller): ReturnType<typeof admitNeoCaller>;
  given(sessionId: string): NeoCloneRecord | undefined;
  todo(id: string): Todo | null;
  runDbOp: RunDbOp;
  holds: Pick<ReturnType<typeof createNeoMatterHolds>, 'letGo'>;
}) {
  const report = (superpipe({})('neo.helper.report') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(deps.admit, 'caller', 'result:outcome')
    .pipe(
      ({ todoId }: Input, { cloneSessionId: helperId, sessionId: neoId }: OperationCaller) => {
        const given = helperId && deps.given(helperId);
        if (!given || !neoId) return refuse('helper_only');
        const todo = deps.todo(todoId);
        return todo ? { value: { helperId, neoId, given, todo } } : refuse('not_given');
      },
      ['input', 'caller'],
      'result:outcome'
    )
    .pipe((item: Item) => item, 'outcome', 'item')
    .pipe(
      async (input: Input, { given, helperId, neoId, todo }: Item) => {
        const stored = await deps.runDbOp(neoAttentionRecordHelperReport, {
          ...given,
          helperId,
          neoId,
          todoId: input.todoId,
          needsNeo: input.outcome === 'needs_neo',
          text: reportText(input, todo),
          now: Date.now(),
        });
        return 'reason' in stored ? refuse(stored.reason) : { value: stored.open };
      },
      ['input', 'item'],
      'result:outcome'
    )
    .pipe(
      (open: string[], { helperId, todo: { askId } }: Item) => {
        if (!open.some((id) => deps.todo(id)?.askId === askId)) deps.holds.letGo(helperId, [askId]);
        return { ok: true };
      },
      ['outcome', 'item'],
      'outcome'
    )
    .endAsync('outcome') as (
    input: Input,
    caller: OperationCaller
  ) => Promise<{ ok: true } | Rejection>;
  return defineOperation({
    name: 'neo.helper.report',
    description: neoToolDescription('neo.helper.report'),
    inputSchema,
    resultSchema: z.union([
      z.object({ ok: z.literal(true) }),
      z.object({ ok: z.literal(false), reason: z.string() }),
    ]),
    policy: { safetyClass: 'mutate', roles: ['neo'] },
    execute: report,
  });
}
