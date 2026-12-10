import { isDeepStrictEqual } from 'node:util';
import type { NeoAsk } from '@hyperneo/shared/types/neo-ask';
import { receivedNeoHumanInput } from '../../lib/neo/human-input.ts';
import type { NeoPack } from '../../lib/neo/pack-contract.ts';
import { findNeoMatterByKey } from '../../lib/neo/proposal.ts';
import {
  neoFollowUpOrigin,
  type NeoTodoPlacement,
  type NeoTodoPlacementFacts,
  type NeoTodoPlacementRequest,
  planNeoTodoPlacement,
} from '../../lib/neo/todo-placement.ts';
import type { Database } from '../sqlite-compat.ts';
import { NeoConversationAskRepository } from './neo-conversation-ask-repository.ts';
import { neoMatterInputReads } from './neo-matter-input-worker.ts';
import type { NeoMatterRepository } from './neo-matter-repository.ts';
import { NeoRepository } from './neo-repository.ts';
import { NeoTodoSessionRepository } from './neo-todo-session-repository.ts';
import { SDKMessageRepository } from './sdk-message-repository.ts';

export type NeoTodoPlacementWrite = {
  request: NeoTodoPlacementRequest;
  planned: Exclude<NeoTodoPlacement, { kind: 'refuse' }>;
};

type Packs = readonly Pick<NeoPack, 'matterKey'>[];

function placementFacts(
  db: Database,
  store: NeoMatterRepository,
  matterIds: readonly string[]
): NeoTodoPlacementFacts {
  const asks = store.getMatters([...new Set(matterIds)]);
  const todos = [
    ...new Map(
      asks.flatMap((ask) => store.listFamilyTodos(ask.id)).map((todo) => [todo.id, todo])
    ).values(),
  ];
  const repo = new NeoRepository(db);
  const inputs = {
    repo: {
      conversationId: () => repo.readConversationId(),
      defaultBinding: () => repo.defaultBinding(),
    },
    asks: new NeoConversationAskRepository(db),
    db: { getSDKMessageRepo: () => new SDKMessageRepository(db) },
  };
  return {
    matters: asks.map((ask) => ({
      ask,
      questions: store.gateQuestions(ask),
      consumedHumanOrigin:
        ask.originMessageId !== null &&
        receivedNeoHumanInput(inputs, ask.sessionId, ask.originMessageId) !== null,
      standaloneProposal: store.matterProposals.proposalAnswer(ask.id) ?? undefined,
    })),
    todos,
    targetedTodos: new Set(
      new NeoTodoSessionRepository(db).readMany(todos.map(({ id }) => id)).keys()
    ),
  };
}

function decideNeoTodoPlacement(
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
  const facts = placementFacts(db, store, ids);
  const unkeyed = planNeoTodoPlacement({ ...rest, askId, sessionId, after }, facts, now);
  if (unkeyed.kind !== 'open') return unkeyed;
  const own = store.listOpenMatters().filter((ask) => ask.sessionId === sessionId);
  const match = findNeoMatterByKey(unkeyed.matter, own, packs)?.matter.id;
  if (match === undefined && !desktopApps?.length) return unkeyed;
  return planNeoTodoPlacement(
    request,
    match === undefined
      ? facts
      : { ...placementFacts(db, store, [...ids, match]), matterKeyMatchId: match },
    now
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
      ask: {
        ...placement.matter,
        id: crypto.randomUUID(),
        parentId: null,
        status: 'open',
        outcome: null,
        createdAt: now,
        updatedAt: now,
        settledAt: null,
      },
      after: placement.after,
      opens: true,
    },
  };
}
