import type { NeoQuestion, NeoTodoCheck } from '@hyperneo/shared/types/neo-ask';
import { NEO_BUTTON_ONLY } from '../../button-only-card.ts';
import type { NeoCardPolicyDecision, NeoCardPolicyRequest } from '../../pack-contract.ts';
import { codingPrKey } from './pr-key.ts';
import type { CodingTodoPrRepository } from './todo-prs.ts';

const isMergeCheck = (check?: NeoTodoCheck | null) =>
  check?.pack === 'coding' && check.kind === 'pr_merged';

const mergeCardCheck = (question: NeoQuestion) =>
  question.kind === 'choice' &&
  question.cause === NEO_BUTTON_ONLY &&
  !question.confirm &&
  !question.archive &&
  !question.action &&
  isMergeCheck(question.retireWhen)
    ? question.retireWhen
    : undefined;

type Scope = { askId: string; todoId: string };
type Rejection = Extract<NeoCardPolicyDecision, { kind: 'reject' }>;
const reject = (reason: string): Rejection => ({ kind: 'reject', reason });

function uniqueScope(
  scopes: readonly Scope[]
): Extract<NeoCardPolicyDecision, { kind: 'scope' }> | Rejection {
  if (!scopes.length)
    return reject(
      'merge_card_untracked: no open matter tracks this pull request at this head. Add its URL to the correct coding todo with neo.todo.edit addUrls, then wait for tracking to record the current head before reissuing.'
    );
  if (new Set(scopes.map(({ askId }) => askId)).size !== 1)
    return reject(
      'merge_card_ambiguous: multiple open matters track this pull request at this head.'
    );
  return { kind: 'scope', ...scopes[0] };
}

const fullHead = /^[a-f0-9]{40}$/;
type MergeConfirmation = { url: string; head: string };

function mergeConfirmation(check: NeoTodoCheck): MergeConfirmation | null {
  const { urls, head } = check.params;
  const url =
    Array.isArray(urls) && urls.length === 1 && typeof urls[0] === 'string'
      ? codingPrKey(urls[0])
      : null;
  return url && typeof head === 'string' && fullHead.test(head) ? { url, head } : null;
}

const missingIdentity = reject(
  'merge_card_identity: supply one pull request URL and its full head SHA in retireWhen.params.'
);
const discardAction = {
  label: 'Discard misplaced card',
  message:
    'Neo will be asked to reissue this card. The pull request will still require its normal approvals.',
};

export function codingMergeCardPolicy(
  tracking: Pick<CodingTodoPrRepository, 'mergeCardReceipts' | 'stageFacts'>,
  request: NeoCardPolicyRequest
): NeoCardPolicyDecision | null {
  if (request.kind === 'open') {
    const { proposal, linkedCheck } = request;
    const check = proposal.retireWhen ?? (proposal.buttonOnly ? linkedCheck : null);
    if (proposal.kind !== 'choice' || proposal.confirm || proposal.archive || !isMergeCheck(check))
      return null;
    if (!proposal.buttonOnly)
      return reject('button_required: a pull request approval needs a button-only choice.');
    const identity = proposal.retireWhen && mergeConfirmation(proposal.retireWhen);
    return identity
      ? uniqueScope(tracking.mergeCardReceipts(identity.url, identity.head))
      : missingIdentity;
  }

  const { question } = request;
  const check = mergeCardCheck(question);
  if (!check) return null;
  if (request.kind === 'discard') return { kind: 'discard', action: discardAction };
  const identity = mergeConfirmation(check);
  if (!identity) return request.kind === 'answer' ? missingIdentity : null;
  const current = tracking.stageFacts.readHead(identity.url)?.head;
  if (current && fullHead.test(current) && current !== identity.head)
    return {
      kind: 'reject',
      retire: true,
      reason:
        'question_superseded: the pull request head changed. Ask for a fresh approval at the current head.',
    };
  if (request.kind === 'sweep') return null;
  const scope = uniqueScope(tracking.mergeCardReceipts(identity.url, identity.head));
  if (scope.kind === 'reject') return scope;
  return scope.askId === question.askId
    ? null
    : reject(
        'merge_card_scope_conflict: this approval belongs to another matter. Discard and reissue it.'
      );
}
