import { neoStatusLine } from '../../status-codes.ts';
import type { NeoSystemCard, NeoSystemCardCodes } from '../../pack-contract.ts';

export const CODING_MERGE_SIGNOFF = 'coding-merge-signoff';
export const CODING_MERGE_PRESS = 'Merge';

const MERGE_SIGNOFF_EN = {
  'question.mergeSignoff':
    'Merge {url}?\n- Required checks pass on head {head} ({checks}).\n- Press Merge and the daemon merges this head. A new push replaces this card.',
  'question.mergeSignoffReviewed':
    'Merge {url}?\n- Required checks pass on head {head} ({checks}).\n- Review approved and every thread resolved.\n- Press Merge and the daemon merges this head. A new push replaces this card.',
} as const;

export const codingMergeSignoffLine = (reviewed: boolean, params: Record<string, string>) =>
  neoStatusLine(MERGE_SIGNOFF_EN, [
    { code: reviewed ? 'question.mergeSignoffReviewed' : 'question.mergeSignoff', params },
  ]);

export function codingMergeSignoffCodes({
  subject,
  text,
  options,
}: NeoSystemCard): NeoSystemCardCodes {
  const line =
    subject && 'params' in subject
      ? [true, false]
          .map((reviewed) => codingMergeSignoffLine(reviewed, subject.params))
          .find(({ status }) => status === text)
      : null;
  return {
    ...(line ? { textCodes: line.statusCodes } : {}),
    ...(options?.join('\n') === CODING_MERGE_PRESS
      ? { optionCodes: [{ code: 'question.mergePress', params: {} }] }
      : {}),
  };
}
