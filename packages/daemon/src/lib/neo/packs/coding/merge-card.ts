import type { NeoQuestion, NeoTodoCheck } from '@hyperneo/shared/types/neo-ask';
import { NEO_BUTTON_ONLY } from '../../button-only-card.ts';
import { codingPrKey } from './pr-key.ts';
import type { CodingTodoPrRepository } from './todo-prs.ts';

const isMergeCheck = (check?: NeoTodoCheck) =>
  check?.pack === 'coding' && check.kind === 'pr_merged';

export const isCodingMergeCard = (question: NeoQuestion) =>
  question.kind === 'choice' &&
  question.cause === NEO_BUTTON_ONLY &&
  !question.confirm &&
  !question.archive &&
  !question.action &&
  isMergeCheck(question.retireWhen);

type Scope = { askId: string; todoId: string };

function uniqueScope(scopes: readonly Scope[]): Scope | { reason: string } {
  if (!scopes.length)
    return {
      reason:
        'merge_card_untracked: no open matter tracks this pull request at this head. Add its URL to the correct coding todo with neo.todo.edit addUrls, then wait for tracking to record the current head before reissuing.',
    };
  if (new Set(scopes.map(({ askId }) => askId)).size !== 1)
    return {
      reason: 'merge_card_ambiguous: multiple open matters track this pull request at this head.',
    };
  return scopes[0];
}

const fullHead = /^[a-f0-9]{40}$/;

function cardIdentity(check: NeoTodoCheck) {
  const { urls, head } = check.params;
  const url =
    Array.isArray(urls) && urls.length === 1 && typeof urls[0] === 'string'
      ? codingPrKey(urls[0])
      : null;
  return url && typeof head === 'string' && fullHead.test(head) ? { url, head } : null;
}

export function codingMergeCardScope(
  receipts: Pick<CodingTodoPrRepository, 'mergeCardReceipts'>,
  check: NeoTodoCheck
) {
  if (!isMergeCheck(check)) return null;
  const identity = cardIdentity(check);
  return identity
    ? uniqueScope(receipts.mergeCardReceipts(identity.url, identity.head))
    : {
        reason:
          'merge_card_identity: supply one pull request URL and its full head SHA in retireWhen.params.',
      };
}

export function codingSupersededCard(
  tracking: Pick<CodingTodoPrRepository, 'stageFacts'>,
  question: NeoQuestion
) {
  const identity =
    question.retireWhen && isCodingMergeCard(question) && cardIdentity(question.retireWhen);
  if (!identity) return null;
  const current = tracking.stageFacts.readHead(identity.url)?.head;
  return current && fullHead.test(current) && current !== identity.head
    ? 'The pull request head changed. Ask for a fresh approval at the current head.'
    : null;
}
