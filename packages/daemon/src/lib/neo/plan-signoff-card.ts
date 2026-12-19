import superpipe, { type PipelineAPI } from 'superpipe';
import { breakdownPolicy } from './plan-breakdown.ts';
import type { NeoTodoRunnerDeps } from './todo-runner.ts';
import type { NeoPlanReadiness } from './pack-contract.ts';

export function createNeoPlanSignoffCard(
  { store, changed }: Pick<NeoTodoRunnerDeps, 'store' | 'changed'>,
  packs: NeoTodoRunnerDeps['packs']
) {
  return (superpipe({})('neo.plan.signoff-card') as PipelineAPI)
    .input(['todoId'])
    .pipe(
      async (todoId: string) => {
        const todo = await store.read('getCheckable', todoId);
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
        if (!ready) return;
        if (!('ready' in ready)) {
          if (
            ready.review !== undefined &&
            (await store.write('retireOutdatedSignoff', todoId, ready.review, Date.now()))
          )
            changed();
          return;
        }
        if (ready.merged) return;
        const eligibility = await store.read('planSignoffPreview', todoId, ready.review);
        if (!eligibility) return;
        const preview =
          eligibility.revision === ready.revision
            ? await ready.preview?.().catch(() => undefined)
            : undefined;
        const updated = await store.write('postPlanSignoff', {
          todoId,
          revision: ready.revision,
          manual: ready.manual === true,
          preview,
          review: ready.review,
          packIds: packs()
            .filter((pack) => pack.cardPolicy)
            .map((pack) => pack.id),
          now: Date.now(),
        });
        if (updated) changed();
      },
      ['todoId', 'ready'],
      'posted'
    )
    .endAsync('posted') as (todoId: string) => Promise<void>;
}
