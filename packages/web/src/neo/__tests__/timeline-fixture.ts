import type { NeoAnsweredCard } from '@hyperneo/shared/types/neo-answered-card';
import { projectNeoPublicConversation } from '../public-conversation.ts';
import type { NeoAskState, NeoPublicationState, NeoTimelineRow } from '../useNeoTimeline.ts';

export function fixtureRows(
  asks: NeoAskState,
  publications: NeoPublicationState,
  answers: readonly NeoAnsweredCard[] = []
) {
  const key = (kind: string, id: string) => JSON.stringify([asks.conversationId, kind, id]);
  const rows: NeoTimelineRow[] = [
    ...asks.items.map((ask) => ({
      kind: 'human' as const,
      ask: ask as Extract<NeoTimelineRow, { kind: 'human' }>['ask'],
      timeMs: Date.parse(ask.createdAt),
      stableId: ask.sequence,
      key: key('ask', ask.requestId),
    })),
    ...publications.items.map((publication) => ({
      kind: 'publication' as const,
      publication,
      replyPreview: null,
      sourceKey: null,
      timeMs: Date.parse(publication.createdAt),
      stableId: publication.sequence,
      key: key('publication', publication.publicationId),
    })),
    ...answers.map((answer) => ({
      kind: 'answer' as const,
      answer,
      timeMs: answer.answeredAt,
      stableId: answer.questionId,
      key: key('answer', answer.questionId),
    })),
  ];
  const rank = { human: 0, publication: 1, answer: 5 };
  return rows.sort(
    (a, b) =>
      a.timeMs - b.timeMs ||
      rank[a.kind] - rank[b.kind] ||
      (a.stableId < b.stableId ? -1 : a.stableId > b.stableId ? 1 : 0)
  );
}
type Inputs = Parameters<typeof projectNeoPublicConversation>;
export function projectFixture(
  root: Inputs[0],
  asks: NeoAskState,
  publications: NeoPublicationState,
  notices?: Inputs[4],
  wakes?: Inputs[5],
  cards?: Inputs[6],
  answers?: readonly NeoAnsweredCard[],
  standalone?: Inputs[7]
) {
  return projectNeoPublicConversation(
    root,
    asks,
    publications,
    fixtureRows(asks, publications, answers),
    notices,
    wakes,
    cards,
    standalone
  );
}
