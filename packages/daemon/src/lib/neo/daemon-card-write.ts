import type { NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import type {
  NeoAskTodoRepository,
  NeoQuestionDraft,
} from '../../storage/repositories/neo-ask-todo-repository.ts';
import { openHumanCard } from './human-card.ts';
import { neoSystemCardKind } from './system-cards.ts';

type Packs = Parameters<typeof neoSystemCardKind>[1];

export function requireDaemonCard(draft: NeoQuestionDraft, packs?: Packs): NeoQuestionDraft {
  if (neoSystemCardKind(draft.cause, packs)) return draft;
  throw new Error(`Daemon card kind "${draft.cause ?? ''}" is not in the system card table.`);
}

export function openDaemonCard(
  store: NeoAskTodoRepository,
  id: string,
  owner: string | { sessionId: string },
  draft: NeoQuestionDraft,
  now: number,
  packs?: Packs
): NeoQuestion {
  return openHumanCard(store, id, owner, requireDaemonCard(draft, packs), now);
}
