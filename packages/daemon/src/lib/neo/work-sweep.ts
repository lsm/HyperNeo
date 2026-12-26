import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { WorkRef } from '../drivers/types.ts';
import { neoMatterTodosVersion } from '../../storage/repositories/neo-matter-settlement.ts';
import { neoAskPlanGap } from './todo-follow-up.ts';
import { sessionWorkerRef } from './worker-identity.ts';

type AttachedLink = { until: number } & (
  | { ref: WorkRef; publication: null }
  | { ref: null; publication: string }
);
type LinkHold = { daemon: string; id: string; until: number };
type TurnedAsk = { id: string; family: NeoTodo[] };

export interface NeoWorkSweep {
  isAttached(daemon: string): boolean;
  readAttachedLinks(): Promise<AttachedLink[]>;
  renewLinkHolds(holds: LinkHold[]): Promise<void>;
  deliverAnswers(): Promise<void>;
  refreshTodos(): Promise<void>;
  closeDesktopWork(): void;
  watchAsks(): Promise<void>;
}

export interface NeoAskWatch {
  readTurnedAsks(): Promise<TurnedAsk[]>;
  implementationKinds(
    asks: readonly TurnedAsk[]
  ): ReadonlySet<string> | Promise<ReadonlySet<string>>;
  settleAsks(versions: Record<string, string>): Promise<void>;
  wakeStalledAsks(): Promise<void>;
  watchSessions(): Promise<unknown>;
}

export function planLinkHolds(
  links: readonly AttachedLink[],
  isAttached: (daemon: string) => boolean
): LinkHold[] {
  const holds = new Map<string, LinkHold>();
  for (const { until, ...link } of links) {
    const ref = link.ref ?? sessionWorkerRef(link.publication, false);
    if (ref.adapter !== 'claude-desktop' || !ref.daemon || !isAttached(ref.daemon)) continue;
    const key = JSON.stringify([ref.daemon, ref.id]);
    if (until > (holds.get(key)?.until ?? 0))
      holds.set(key, { daemon: ref.daemon, id: ref.id, until });
  }
  return [...holds.values()];
}

export function planAskSettles(
  asks: readonly TurnedAsk[],
  implementationKinds: ReadonlySet<string>
): Record<string, string> {
  return Object.fromEntries(
    asks
      .filter(({ id, family }) => !neoAskPlanGap(id, family, { implementationKinds }))
      .map(({ id, family }) => [id, neoMatterTodosVersion(family)])
  );
}

export const sweepNeoWork = (superpipe({})('neo-work-sweep') as PipelineAPI)
  .input(['sweep'])
  .pipe((sweep: NeoWorkSweep) => sweep.readAttachedLinks(), 'sweep', 'links')
  .pipe(
    (links: AttachedLink[], sweep: NeoWorkSweep) => planLinkHolds(links, sweep.isAttached),
    ['links', 'sweep'],
    'holds'
  )
  .pipe((sweep: NeoWorkSweep, holds: LinkHold[]) => sweep.renewLinkHolds(holds), ['sweep', 'holds'])
  .pipe((sweep: NeoWorkSweep) => sweep.deliverAnswers(), 'sweep')
  .pipe((sweep: NeoWorkSweep) => sweep.refreshTodos(), 'sweep')
  .pipe((sweep: NeoWorkSweep) => sweep.closeDesktopWork(), 'sweep')
  .pipe((sweep: NeoWorkSweep) => sweep.watchAsks(), 'sweep')
  .endAsync() as (sweep: NeoWorkSweep) => Promise<unknown>;

export const watchNeoAsks = (superpipe({})('neo-ask-watch') as PipelineAPI)
  .input(['watch'])
  .pipe((watch: NeoAskWatch) => watch.readTurnedAsks(), 'watch', 'asks')
  .pipe(
    (watch: NeoAskWatch, asks: TurnedAsk[]) => watch.implementationKinds(asks),
    ['watch', 'asks'],
    'kinds'
  )
  .pipe(planAskSettles, ['asks', 'kinds'], 'versions')
  .pipe(
    (watch: NeoAskWatch, versions: Record<string, string>) => watch.settleAsks(versions),
    ['watch', 'versions']
  )
  .pipe((watch: NeoAskWatch) => watch.wakeStalledAsks(), 'watch')
  .pipe((watch: NeoAskWatch) => watch.watchSessions(), 'watch')
  .endAsync() as (watch: NeoAskWatch) => Promise<unknown>;
