import { neoStatusLine } from '../../status-codes.ts';
import type { NeoSystemCard, NeoSystemCardCodes } from '../../pack-contract.ts';

export const CODING_MERGE_SIGNOFF = 'coding-merge-signoff';
export const CODING_MERGE_PRESS = 'Merge';

const MERGE_SIGNOFF_EN = {
  'question.mergeSignoff':
    'Merge {url}?\n- Required checks pass on head {head} ({checks}).\n- Press Merge and the daemon merges this head. A new push replaces this question.',
  'question.mergeSignoffReviewed':
    'Merge {url}?\n- Required checks pass on head {head} ({checks}).\n- Review approved and every thread resolved.\n- Press Merge and the daemon merges this head. A new push replaces this question.',
} as const;

export const codingMergeSignoffLine = ({ reviewed, ...params }: Record<string, string>) =>
  neoStatusLine(MERGE_SIGNOFF_EN, [
    {
      code: reviewed === 'yes' ? 'question.mergeSignoffReviewed' : 'question.mergeSignoff',
      params,
    },
  ]);

export function codingMergeSignoffCodes({ subject, options }: NeoSystemCard): NeoSystemCardCodes {
  return {
    ...(subject && 'params' in subject && subject.params.reviewed
      ? { textCodes: codingMergeSignoffLine(subject.params).statusCodes }
      : {}),
    ...(options?.join('\n') === CODING_MERGE_PRESS
      ? { optionCodes: [{ code: 'question.mergePress', params: {} }] }
      : {}),
  };
}
