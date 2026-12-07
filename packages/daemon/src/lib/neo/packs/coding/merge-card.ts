import type { NeoQuestion, NeoTodoCheck } from '@hyperneo/shared/types/neo-ask';
import { NEO_BUTTON_ONLY, NEO_CARD_BUTTON_ONLY } from '../../button-only-card.ts';
import type { NeoCardPolicyDecision, NeoCardPolicyRequest } from '../../pack-contract.ts';
import { codingPrKey } from './pr-key.ts';
import type { CodingTodoPrRepository } from './todo-prs.ts';

const isMergeCheck = (check?: NeoTodoCheck): check is NeoTodoCheck =>
  check?.pack === 'coding' && check.kind === 'pr_merged';

function mergeUrl(check: NeoTodoCheck) {
  const urls = check.params.urls;
  return Array.isArray(urls) && urls.length === 1 && typeof urls[0] === 'string'
    ? codingPrKey(urls[0])
    : null;
}

function mergeCardCheck(question: NeoQuestion) {
  const check = question.retireWhen;
  if (
    question.kind !== 'choice' ||
    question.confirm ||
    question.archive ||
    question.action ||
    !isMergeCheck(check)
  )
    return undefined;

  const exactHead =
    (question.cause === NEO_CARD_BUTTON_ONLY || question.cause === NEO_BUTTON_ONLY) &&
    Object.hasOwn(check.params, 'head');
  const legacyApproval =
    question.cause === NEO_BUTTON_ONLY &&
    question.askId !== undefined &&
    !question.todoId &&
    !question.multiple &&
    question.options?.length === 1 &&
    mergeUrl(check);
  return exactHead || legacyApproval ? check : undefined;
}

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
  const { head } = check.params;
  const url = mergeUrl(check);
  return url && typeof head === 'string' && fullHead.test(head) ? { url, head } : null;
}

const missingIdentity = reject(
  'merge_card_identity: supply one pull request URL and its full head SHA in retireWhen.params.'
);
export function codingMergeCardPolicy(
  tracking: Pick<CodingTodoPrRepository, 'mergeCardReceipts' | 'stageFacts'>,
  request: NeoCardPolicyRequest
): NeoCardPolicyDecision | null {
  if (request.kind === 'open') {
    const { proposal } = request;
    const { intent, retireWhen } = proposal;
    if (!intent)
      return isMergeCheck(retireWhen) && Object.hasOwn(retireWhen.params, 'head')
        ? reject(
            'merge_card_intent: use intent {pack: "coding", kind: "merge_approval"} to request approval.'
          )
        : null;
    if (intent.pack !== 'coding' || intent.kind !== 'merge_approval') return null;
    if (proposal.kind !== 'choice' || !proposal.buttonOnly || proposal.confirm || proposal.archive)
      return reject('button_required: a pull request approval needs a plain button-only choice.');
    const identity = isMergeCheck(retireWhen) && mergeConfirmation(retireWhen);
    return identity
      ? uniqueScope(tracking.mergeCardReceipts(identity.url, identity.head))
      : missingIdentity;
  }

  const { question } = request;
  const check = mergeCardCheck(question);
  if (!check) return null;
  if (request.kind === 'discard') return { kind: 'discard' };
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
