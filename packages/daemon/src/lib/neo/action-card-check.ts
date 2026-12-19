import type { NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import {
  ACTION_CARD_LIFETIME_MS,
  type NeoMatterRepository,
} from '../../storage/repositories/neo-matter-repository.ts';
import { sameActionCard } from '../desktop/approval-snapshot.ts';
import { readWorkerActionSnapshot, type WorkerActionScope } from '../desktop/worker-action.ts';

type Plan = 'retire' | 'keep' | 'read';
type Read = Awaited<ReturnType<typeof readWorkerActionSnapshot>> | undefined;
type Store = Pick<NeoMatterRepository, 'inTransaction' | 'getQuestion' | 'retireActionCard'>;

const CHANGED = new Set(['target_changed', 'context_changed', 'target_unverified']);
const BY_LABEL = new Set(['step', 'account', 'delete']);

export function planCardCheck(card: NeoQuestion, now: number): Plan {
  if (now >= card.createdAt + ACTION_CARD_LIFETIME_MS) return 'retire';
  const { action, sourceSession, todoId, heldAt } = card;
  const stored = action?.snapshot;
  if (action?.call.tool !== 'click' || heldAt != null || !sourceSession || !todoId) return 'keep';
  return stored && 'window' in stored ? 'read' : 'keep';
}

export function cardVerdict(plan: Plan, card: NeoQuestion, read: Read): 'retire' | 'keep' {
  if (plan !== 'read') return plan;
  if (typeof read === 'string') return CHANGED.has(read) ? 'retire' : 'keep';
  const stored = card.action?.snapshot;
  if (!read || !('token' in read) || !card.action || !stored || !('window' in stored))
    return 'keep';
  if (!BY_LABEL.has(card.action.kind)) return 'keep';
  return sameActionCard(card.action.kind, stored, read.snapshot) ? 'keep' : 'retire';
}

export const checkActionCard = (superpipe({})('neo.question.checkActionCard') as PipelineAPI)
  .input(['card', 'now', 'store', 'readScope'])
  .pipe(planCardCheck, ['card', 'now'], 'plan')
  .pipe(
    async (
      plan: Plan,
      card: NeoQuestion,
      readScope: (card: NeoQuestion) => Promise<WorkerActionScope>
    ): Promise<Read> => {
      if (plan !== 'read' || !card.action) return undefined;
      const scope = { ...(await readScope(card)), onQueued: undefined };
      const { action } = card;
      return readWorkerActionSnapshot(
        action,
        scope,
        action.snapshot,
        performance.now() + 5000,
        BY_LABEL.has(action.kind)
      );
    },
    ['plan', 'card', 'readScope'],
    'read'
  )
  .pipe(cardVerdict, ['plan', 'card', 'read'], 'verdict')
  .pipe(
    (verdict: 'retire' | 'keep', plan: Plan, card: NeoQuestion, store: Store) =>
      verdict === 'retire' &&
      store.inTransaction(() => {
        const current = store.getQuestion(card.id);
        if (current?.state !== 'open' || (plan === 'read' && current.heldAt != null)) return false;
        return !!store.retireActionCard(current, Date.now());
      }),
    ['verdict', 'plan', 'card', 'store'],
    'retired'
  )
  .endAsync('verdict') as (
  card: NeoQuestion,
  now: number,
  store: Store,
  readScope: (card: NeoQuestion) => Promise<WorkerActionScope>
) => Promise<'retire' | 'keep'>;
