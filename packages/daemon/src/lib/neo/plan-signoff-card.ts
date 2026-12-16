import superpipe, { type PipelineAPI } from 'superpipe';
import { breakdownPolicy } from './plan-breakdown.ts';
import { neoCardPolicy } from './card-policy.ts';
import { openDaemonCard } from './daemon-card-write.ts';
import { NEO_PLAN_SIGNOFF, planNeoSignoffCard, signoffSubject } from './todo-follow-up.ts';
import type { NeoTodoRunnerDeps } from './todo-runner.ts';
import type { NeoPlanReadiness } from './pack-contract.ts';

export function createNeoPlanSignoffCard(
  { store, changed }: NeoTodoRunnerDeps,
  packs: NeoTodoRunnerDeps['packs']
) {
  return (superpipe({})('neo.plan.signoff-card') as PipelineAPI)
    .input(['todoId'])
    .pipe(
      async (todoId: string) => {
        const todo = store.getCheckable(todoId);
        const policy = todo && breakdownPolicy(todo, packs());
        return todo && policy && (await policy.consentNeeded(todo))
          ? policy.ready(todo, 'signoff')
          : null;
      },
      'todoId',
      'ready'
    )
    .pipe(
      async (todoId: string, ready: NeoPlanReadiness | null) => {
        if (!ready || !('ready' in ready) || ready.merged) return;
        const plan = store.getCheckable(todoId);
        if (!plan || plan.approvedAt === null || plan.blockedBy === 'failure') return;
        const subject = signoffSubject(store.planFacts(plan, store.listQuestions(plan.askId)));
        const preview =
          subject?.revision === ready.revision
            ? await ready.preview?.().catch(() => undefined)
            : undefined;
        const now = Date.now();
        const inserted = store.inTransaction(() => {
          const todo = store.getCheckable(todoId);
          if (!todo?.plan || todo.approvedAt === null || todo.blockedBy === 'failure') return false;
          const facts = store.planFacts(todo, store.listQuestions(todo.askId));
          if (!facts.managed || facts.subject?.revision !== ready.revision) return false;
          for (const card of facts.cards)
            if (card.cause === NEO_PLAN_SIGNOFF && card.state === 'open')
              store.prunePlanSignoff(card, now);
          const policy = neoCardPolicy(packs(), {
            kind: 'planSignoff',
            todo,
            revision: ready.revision,
          });
          if (policy?.kind !== 'planSignoff') return false;
          const draft = planNeoSignoffCard(facts, { ...policy, ...preview }, ready.manual === true);
          if (!draft) return false;
          openDaemonCard(store, crypto.randomUUID(), todo.askId, draft, now);
          return true;
        });
        if (inserted) changed();
      },
      ['todoId', 'ready'],
      'posted'
    )
    .endAsync('posted') as (todoId: string) => Promise<void>;
}
