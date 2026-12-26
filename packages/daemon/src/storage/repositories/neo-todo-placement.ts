import { neoImplementationKinds } from '../../lib/neo/todo-work.ts';
import { isDeepStrictEqual } from 'node:util';
import type { NeoAsk } from '@hyperneo/shared/types/neo-ask';
import type { NeoPack } from '../../lib/neo/pack-contract.ts';
import { findNeoMatterByKey } from '../../lib/neo/proposal.ts';
import {
  neoFollowUpMatter,
  neoFollowUpOrigin,
  type NeoTodoPlacement,
  type NeoTodoPlacementFacts,
  type NeoTodoPlacementRequest,
  planNeoTodoPlacement,
  requireNeoPlacementGoal,
} from '../../lib/neo/todo-placement.ts';
import type { Database } from '../sqlite-compat.ts';
import { NeoHumanInputRepository } from './neo-human-input-worker.ts';
import { neoMatterInputReads } from './neo-matter-input-worker.ts';
import type { NeoMatterRepository } from './neo-matter-repository.ts';
import { NeoTodoSessionRepository } from './neo-todo-session-repository.ts';

export type NeoTodoPlacementWrite = {
  request: NeoTodoPlacementRequest;
  planned: Exclude<NeoTodoPlacement, { kind: 'refuse' }>;
};

type Packs = readonly Pick<NeoPack, 'matterKey' | 'workKinds'>[];

function placementFacts(
  db: Database,
  store: NeoMatterRepository,
  matterIds: readonly string[],
  implementationKinds: ReadonlySet<string>
): NeoTodoPlacementFacts {
  const asks = store.getMatters([...new Set(matterIds)]);
  const todos = [
    ...new Map(
      asks.flatMap((ask) => store.listFamilyTodos(ask.id)).map((todo) => [todo.id, todo])
    ).values(),
  ];
  const inputs = new NeoHumanInputRepository(db);
  return {
    matters: asks.map((ask) => ({
      ask,
      questions: store.gateQuestions(ask),
      consumedHumanOrigin:
        ask.originMessageId !== null &&
        inputs.received(ask.sessionId, [ask.originMessageId])[0] !== null,
      standaloneProposal: store.matterProposals.proposalAnswer(ask.id) ?? undefined,
    })),
    todos,
    implementationKinds,
    targetedTodos: new Set(
      new NeoTodoSessionRepository(db).readMany(todos.map(({ id }) => id)).keys()
    ),
  };
}

function matchNeoTodoPlacement(
  db: Database,
  store: NeoMatterRepository,
  request: NeoTodoPlacementRequest,
  packs: Packs,
  now: number
): NeoTodoPlacement {
  const { askId, sessionId, after = [], desktopApps, ...rest } = request;
  const origin = after.length
    ? new neoMatterInputReads.Repository(db).findMatterByOrigin(sessionId, neoFollowUpOrigin(after))
    : null;
  const ids = [
    ...(askId === undefined ? [] : [askId]),
    ...store.getTodos(after).map((todo) => todo.askId),
    ...(origin ? [origin.id] : []),
  ];
  const implementationKinds = neoImplementationKinds(packs);
  const facts = placementFacts(db, store, ids, implementationKinds);
  const unkeyed = planNeoTodoPlacement({ ...rest, askId, sessionId, after }, facts, now);
  if (unkeyed.kind !== 'open') return unkeyed;
  const own = store.listOpenMatters().filter((ask) => ask.sessionId === sessionId);
  const match = findNeoMatterByKey(unkeyed.matter, own, packs)?.matter.id;
  if (match === undefined && !desktopApps?.length) return unkeyed;
  return planNeoTodoPlacement(
    request,
    match === undefined
      ? facts
      : {
          ...placementFacts(db, store, [...ids, match], implementationKinds),
          matterKeyMatchId: match,
        },
    now
  );
}

export function decideNeoTodoPlacement(
  db: Database,
  store: NeoMatterRepository,
  request: NeoTodoPlacementRequest,
  packs: Packs,
  now: number
): NeoTodoPlacement {
  return requireNeoPlacementGoal(
    matchNeoTodoPlacement(db, store, request, packs, now),
    request.goal
  );
}

export function placeNeoTodo(
  db: Database,
  store: NeoMatterRepository,
  { request, planned }: NeoTodoPlacementWrite,
  packs: Packs,
  now: number
):
  | { value: { ask: NeoAsk; after: string[]; opens: boolean } }
  | { reason: { ok: false; reason: string } } {
  const placement = decideNeoTodoPlacement(db, store, request, packs, now);
  if (placement.kind === 'refuse' || !isDeepStrictEqual(placement, planned))
    return {
      reason: {
        ok: false,
        reason:
          'placement_changed: the matter this todo belongs to changed before it was written; nothing was added. Read the matter and add it again.',
      },
    };
  if (placement.kind === 'join')
    return {
      value: { ask: store.getMatter(placement.matterId)!, after: placement.after, opens: false },
    };
  return {
    value: {
      ask: neoFollowUpMatter(placement.matter, now),
      after: placement.after,
      opens: true,
    },
  };
}
