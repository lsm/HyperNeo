import type { NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { neoDerivedId } from '../../derived-id.ts';
import { choiceCard } from '../../human-card.ts';
import { type CodingDaemonMergeFacts, decideCodingDaemonMerge } from './daemon-merge-gates.ts';
import type { CodingMergePolicy } from './pr-ledger.ts';
import { codingPrKey } from './pr-key.ts';

export const CODING_MERGE_SIGNOFF = 'coding-merge-signoff';
const MERGE = 'Merge';

export const codingMergeSignoffId = (url: string, head: string) =>
  neoDerivedId(`${CODING_MERGE_SIGNOFF}:${url}:${head}`);

export const codingMergeNeedsOnlySignoff = (
  facts: CodingDaemonMergeFacts,
  policy: CodingMergePolicy
) =>
  facts.ok &&
  facts.planConsent === undefined &&
  decideCodingDaemonMerge(facts, policy).kind === 'needs_human_signoff' &&
  decideCodingDaemonMerge({ ...facts, planConsent: true }, policy).kind === 'merge';

export function codingMergeSignoffCard(
  url: string,
  facts: Extract<CodingDaemonMergeFacts, { ok: true }>,
  scope: { todoId: string },
  policy: Pick<CodingMergePolicy, 'mergePolicy'>
) {
  return {
    ...choiceCard(
      [
        `Merge ${url}?`,
        `- Required checks pass on head ${facts.head.slice(0, 12)} (${facts.requiredCi.count}).`,
        ...(policy.mergePolicy === 'review_bot'
          ? ['- Review approved and every thread resolved.']
          : []),
        `- Press ${MERGE} and the daemon merges this head. A new push replaces this card.`,
      ].join('\n'),
      [MERGE]
    ),
    cause: CODING_MERGE_SIGNOFF,
    todoId: scope.todoId,
    todos: [],
    document: facts.body ?? null,
    retireWhen: {
      pack: 'coding',
      kind: 'pr_merged',
      params: { urls: [url], head: facts.head },
    },
  };
}

export const codingMergeSigned = (
  card: Pick<NeoQuestion, 'cause' | 'state' | 'answeredBy' | 'answer'> | null
) =>
  card?.cause === CODING_MERGE_SIGNOFF &&
  card.state === 'answered' &&
  card.answeredBy === 'button' &&
  [card.answer].flat().join() === MERGE;

export const codingMergeSignoffWaiting = (
  card: Pick<NeoQuestion, 'cause' | 'state' | 'answeredBy' | 'answer'>
) => card.state === 'open' || codingMergeSigned(card);

const asksAbout = (card: Pick<NeoQuestion, 'retireWhen'>, url: string) => {
  const urls = card.retireWhen?.pack === 'coding' ? card.retireWhen.params.urls : undefined;
  return (
    Array.isArray(urls) &&
    urls.some((item) => typeof item === 'string' && (codingPrKey(item) ?? item) === url)
  );
};

export const planCodingMergeSignoff = (
  existing: Pick<NeoQuestion, 'cause' | 'state' | 'answeredBy' | 'answer'> | null,
  heldBack: () => boolean
): 'waiting' | 'held' | 'open' =>
  existing
    ? codingMergeSignoffWaiting(existing)
      ? 'waiting'
      : 'held'
    : heldBack()
      ? 'held'
      : 'open';

export const codingMergeSignoffHeldBack = (
  url: string,
  todos: readonly Pick<NeoTodo, 'id' | 'state' | 'blockedBy' | 'wait'>[],
  cards: readonly Pick<NeoQuestion, 'cause' | 'state' | 'todoId' | 'todos' | 'retireWhen'>[]
) =>
  todos.some(
    (todo) =>
      todo.wait != null ||
      (todo.state === 'blocked' && (todo.blockedBy === 'waiting' || todo.blockedBy === 'held'))
  ) ||
  cards.some(
    (card) =>
      card.state === 'open' &&
      card.cause !== CODING_MERGE_SIGNOFF &&
      (asksAbout(card, url) ||
        todos.some((todo) => card.todoId === todo.id || card.todos.includes(todo.id)))
  );
