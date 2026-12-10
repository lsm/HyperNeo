import type { MessageHub } from '@hyperneo/shared';
import type { NeoQuestionEntry } from '@hyperneo/shared/types/neo-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import { invokeOperation } from '../lib/operations.ts';

export type SearchQuestion = Pick<
  NeoQuestionEntry,
  | 'id'
  | 'text'
  | 'textCodes'
  | 'kind'
  | 'state'
  | 'answer'
  | 'answerProvenance'
  | 'retiredReason'
  | 'document'
  | 'replacedBy'
  | 'options'
  | 'optionDetails'
  | 'optionCodes'
  | 'multiple'
  | 'yesLabel'
  | 'noLabel'
  | 'heldAt'
>;
type ReadResult = { ok: true; question: SearchQuestion } | { ok: false; reason: string };

export const readSearchQuestion = (superpipe({})('neo.work.searchQuestion') as PipelineAPI)
  .input(['questionId', 'hub'])
  .pipe(
    (questionId: string, hub: MessageHub) =>
      invokeOperation<ReadResult>(hub, 'neo.question.get', { questionId }),
    ['questionId', 'hub'],
    'receipt'
  )
  .pipe((read: ReadResult) => (read.ok ? read.question : null), 'receipt', 'question')
  .endAsync('question') as (questionId: string, hub: MessageHub) => Promise<SearchQuestion | null>;
