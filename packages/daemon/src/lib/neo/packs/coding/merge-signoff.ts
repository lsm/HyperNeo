import { missingScreenshots } from './ui-screenshots.ts';
import { signoffComparison, signoffSummary } from './merge-preview.ts';
import type { NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { humanDismissed } from '../../card-policy.ts';
import { neoDerivedId } from '../../derived-id.ts';
import { choiceCard } from '../../human-card.ts';
import { type CodingDaemonMergeFacts, decideCodingDaemonMerge } from './daemon-merge-gates.ts';
import {
  CODING_MERGE_PRESS,
  CODING_MERGE_SIGNOFF,
  codingMergeSignoffLine,
} from './merge-signoff-text.ts';
import type { CodingMergePolicy } from './pr-ledger.ts';
import { codingPrKey } from './pr-key.ts';

export const codingMergeSignoffId = (url: string, head: string) =>
  neoDerivedId(`${CODING_MERGE_SIGNOFF}:${url}:${head}`);

export function currentMergeSignoff(
  store: { getQuestion(id: string): NeoQuestion | null },
  url: string,
  head: string,
  comparison?: string | false
) {
  let id = codingMergeSignoffId(url, head);
  let card = store.getQuestion(id);
  while (card?.cause === CODING_MERGE_SIGNOFF && !humanDismissed(card)) {
    const signed = codingMergeSigned(card);
    if (card.state !== 'retired' && !signed) break;
    const next = neoDerivedId(`${CODING_MERGE_SIGNOFF}:${id}`);
    const replacement = store.getQuestion(next);
    if (
      signed &&
      !replacement &&
      (comparison === undefined || comparison === (card.retireWhen?.params.comparison ?? false))
    )
      break;
    id = next;
    card = replacement;
  }
  return { id, card };
}

export function comparisonKey(url: string, body?: string) {
  const images = signoffComparison(url, body);
  return images.length ? neoDerivedId(JSON.stringify(images)) : '';
}

export const mergeComparison = (
  url: string,
  facts: Extract<CodingDaemonMergeFacts, { ok: true }>
) =>
  missingScreenshots({ files: facts.files, labels: facts.labels, composeUi: facts.composeUi }) &&
  comparisonKey(url, facts.body);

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
  const params = {
    url,
    head: facts.head.slice(0, 12),
    checks: String(facts.requiredCi.count),
    reviewed: policy.mergePolicy === 'review_bot' ? 'yes' : 'no',
  };
  return {
    ...choiceCard(codingMergeSignoffLine(params).status, [CODING_MERGE_PRESS]),
    cause: CODING_MERGE_SIGNOFF,
    subject: { params },
    todoId: scope.todoId,
    todos: [],
    document: signoffSummary(facts.body ?? ''),
    retireWhen: {
      pack: 'coding',
      kind: 'pr_merged',
      params: {
        urls: [url],
        head: facts.head,
        comparison: mergeComparison(url, facts),
      },
    },
  };
}

export function incompleteMergePreview(card: NeoQuestion, required?: string | false) {
  if (card.cause !== CODING_MERGE_SIGNOFF || card.state !== 'open') return false;
  const stored = card.retireWhen?.params.comparison;
  if (required !== undefined && required !== stored) return true;
  if (stored === false) return false;
  if (typeof stored !== 'string' || !stored) return true;
  return !['Before', 'After'].every((label) =>
    card.artifacts?.some(
      (file) => 'kind' in file && file.kind === 'image' && file.title.startsWith(label + ' — ')
    )
  );
}

export const codingMergeSigned = (
  card: Pick<NeoQuestion, 'cause' | 'state' | 'answeredBy' | 'answer'> | null
) =>
  card?.cause === CODING_MERGE_SIGNOFF &&
  card.state === 'answered' &&
  card.answeredBy === 'button' &&
  [card.answer].flat().join() === CODING_MERGE_PRESS;

export const codingMergeSignoffWaiting = (
  card: Pick<NeoQuestion, 'cause' | 'state' | 'answeredBy' | 'answer'>
) => card.state === 'open' || codingMergeSigned(card);

export const codingAsksAbout = (card: Pick<NeoQuestion, 'retireWhen'>, url: string) => {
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
      (todo.state === 'blocked' && todo.blockedBy === 'held') ||
      (!(
        todo.wait?.until?.pack === 'coding' &&
        todo.wait.until.kind === 'pr_merged' &&
        Array.isArray(todo.wait.until.params.urls) &&
        todo.wait.until.params.urls.length > 0 &&
        todo.wait.until.params.urls.every(
          (item) => typeof item === 'string' && (codingPrKey(item) ?? item) === url
        )
      ) &&
        (todo.wait != null || (todo.state === 'blocked' && todo.blockedBy === 'waiting')))
  ) ||
  cards.some(
    (card) =>
      card.state === 'open' &&
      card.cause !== CODING_MERGE_SIGNOFF &&
      (codingAsksAbout(card, url) ||
        todos.some((todo) => card.todoId === todo.id || card.todos.includes(todo.id)))
  );
