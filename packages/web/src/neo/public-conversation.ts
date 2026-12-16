import type { NeoAnsweredCard } from '@hyperneo/shared/types/neo-answered-card';
import type { NeoAskEntry, NeoQuestionEntry } from '@hyperneo/shared/types/neo-ask';
import type {
  NeoCardReply,
  NeoPublication,
  NeoPublicationCard,
} from '@hyperneo/shared/types/neo-publication';
import type { NeoSessionNoticeGroup } from '@hyperneo/shared/types/neo-snapshot';
import type { NeoConversationWake } from '@hyperneo/shared/types/neo-wake';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoAskItem } from './conversation-ask-client.ts';
import type { SearchQuestion } from './standalone-search-question.ts';
import { neoQuestionText } from './todo-status.ts';
import type { NeoAskState } from './useNeoConversationAsks.ts';
import { type NeoPublicationState, publicationConversationId } from './useNeoPublications.ts';

export type NeoPublicEntry =
  | { kind: 'ask'; key: string; ask: NeoAskItem }
  | {
      kind: 'publication';
      key: string;
      publication: NeoPublication;
      replyTo: NeoAskItem | null;
    }
  | { kind: 'notices'; key: string; group: NeoSessionNoticeGroup }
  | { kind: 'wake'; key: string; wake: NeoConversationWake }
  | { kind: 'answer'; key: string; answer: NeoAnsweredCard }
  | { kind: 'question'; key: string; at: number; entry?: NeoAskEntry; question: NeoQuestionEntry };
export type NeoPublicConversation = {
  conversationId: string | null;
  status: 'loading' | 'ready' | 'unavailable';
  entries: readonly NeoPublicEntry[];
  hasEarlier: boolean;
  hasMore: boolean;
};
type Sources = {
  asks: NeoAskState;
  publications: NeoPublicationState;
  noticeGroups?: readonly NeoSessionNoticeGroup[];
  wakes?: readonly NeoConversationWake[];
  cards?: readonly NeoAskEntry[];
  answeredCards?: readonly NeoAnsweredCard[];
  standaloneQuestions?: readonly NeoQuestionEntry[];
};
type Gate = { value: Sources } | { reason: NeoPublicConversation };

function empty(conversationId: string | null): NeoPublicConversation {
  return {
    conversationId,
    status: 'unavailable',
    entries: [],
    hasEarlier: false,
    hasMore: false,
  };
}

export function admitNeoPublicSources(
  rootSessionId: string | null,
  asks: NeoAskState,
  publications: NeoPublicationState,
  noticeGroups?: readonly NeoSessionNoticeGroup[],
  wakes?: readonly NeoConversationWake[],
  cards?: readonly NeoAskEntry[],
  answeredCards?: readonly NeoAnsweredCard[],
  standaloneQuestions?: readonly NeoQuestionEntry[]
): Gate {
  const id = publicationConversationId(rootSessionId);
  return id && asks.conversationId === id && publications.conversationId === id
    ? {
        value: {
          asks,
          publications,
          noticeGroups,
          wakes,
          cards,
          answeredCards,
          standaloneQuestions,
        },
      }
    : { reason: empty(id) };
}

export function requireNeoPublicIdentities(sources: Sources): Gate {
  const id = sources.asks.conversationId;
  const valid = <T extends { conversationId: string; sequence: number; createdAt: string }>(
    items: readonly T[],
    identity: (item: T) => string
  ) => {
    const ids = new Set<string>();
    const sequences = new Set<number>();
    return (
      items.length <= 500 &&
      items.every((item) => {
        const key = identity(item);
        if (
          !key ||
          item.conversationId !== id ||
          !Number.isSafeInteger(item.sequence) ||
          item.sequence < 1 ||
          !Number.isFinite(Date.parse(item.createdAt)) ||
          ids.has(key) ||
          sequences.has(item.sequence)
        )
          return false;
        ids.add(key);
        sequences.add(item.sequence);
        return true;
      })
    );
  };
  return valid(sources.asks.items, (ask) =>
    ask.requestId === ask.askOrigin.messageId ? ask.requestId : ''
  ) && valid(sources.publications.items, (publication) => publication.publicationId)
    ? { value: sources }
    : { reason: empty(id) };
}

export function presentNeoPublicConversation({
  asks,
  publications,
  noticeGroups = [],
  wakes = [],
  cards = [],
  answeredCards = [],
  standaloneQuestions = [],
}: Sources): NeoPublicConversation {
  const originKey = (origin: NeoAskItem['askOrigin']) =>
    JSON.stringify([origin.sessionId, origin.messageId]);
  const origins = new Map(asks.items.map((ask) => [originKey(ask.askOrigin), ask]));
  const entries: NeoPublicEntry[] = [
    ...asks.items.map(
      (ask): NeoPublicEntry => ({
        kind: 'ask',
        key: JSON.stringify([ask.conversationId, 'ask', ask.requestId]),
        ask,
      })
    ),
    ...publications.items.map(
      (publication): NeoPublicEntry => ({
        kind: 'publication',
        key: JSON.stringify([publication.conversationId, 'publication', publication.publicationId]),
        publication,
        replyTo: publication.askOrigin
          ? (origins.get(originKey(publication.askOrigin)) ?? null)
          : null,
      })
    ),
  ];
  const at = (entry: NeoPublicEntry) => {
    switch (entry.kind) {
      case 'question':
        return entry.at;
      case 'answer':
        return entry.answer.answeredAt;
      case 'wake':
        return entry.wake.firedAt;
      case 'notices':
        return entry.group.at;
      case 'ask':
        return Date.parse(entry.ask.createdAt);
      case 'publication':
        return Date.parse(entry.publication.createdAt);
    }
  };
  const sequence = (entry: NeoPublicEntry) =>
    entry.kind === 'ask'
      ? entry.ask.sequence
      : entry.kind === 'publication'
        ? entry.publication.sequence
        : 0;
  const from =
    asks.hasEarlier || publications.hasEarlier ? Math.min(...entries.map(at)) : -Infinity;
  const answered = new Set(answeredCards.map((answer) => answer.questionId));
  const questionRows = (questions: readonly NeoQuestionEntry[], entry?: NeoAskEntry) =>
    questions
      .filter(
        (question) => question.state === 'open' && !question.heldAt && !answered.has(question.id)
      )
      .map(
        (question): NeoPublicEntry => ({
          kind: 'question',
          key: JSON.stringify([asks.conversationId, 'question', question.id]),
          at: entry ? Math.max(question.createdAt, from - 0.001) : question.createdAt,
          entry,
          question,
        })
      );
  entries.push(
    ...wakes
      .filter((wake) => wake.firedAt >= from)
      .map(
        (wake): NeoPublicEntry => ({
          kind: 'wake',
          key: JSON.stringify([asks.conversationId, 'wake', wake.scheduleId, wake.firedAt]),
          wake,
        })
      ),
    ...noticeGroups
      .filter((group) => group.at >= from)
      .map(
        (group): NeoPublicEntry => ({
          kind: 'notices',
          key: JSON.stringify([asks.conversationId, 'notices', group.id]),
          group,
        })
      ),
    ...answeredCards
      .filter((answer) => answer.answeredAt >= from)
      .map(
        (answer): NeoPublicEntry => ({
          kind: 'answer',
          key: JSON.stringify([asks.conversationId, 'answer', answer.questionId]),
          answer,
        })
      ),
    ...cards
      .filter((entry) => entry.inConversation)
      .flatMap((entry) => questionRows(entry.questions, entry)),
    ...questionRows(
      standaloneQuestions.filter(
        ({ sessionId }) =>
          !sessionId?.startsWith('neo:') || sessionId === `neo:${asks.conversationId}`
      )
    )
  );
  const rank = { ask: 0, publication: 1, notices: 2, wake: 3, question: 4, answer: 5 };
  const sortId = (entry: NeoPublicEntry) =>
    entry.kind === 'answer' ? entry.answer.questionId : entry.key;
  const standalone = (entry: NeoPublicEntry) => entry.kind === 'question' && !entry.entry;
  entries.sort(
    (a, b) =>
      Number(standalone(a)) - Number(standalone(b)) ||
      at(a) - at(b) ||
      (a.kind === b.kind ? sequence(a) - sequence(b) : rank[a.kind] - rank[b.kind]) ||
      (sortId(a) < sortId(b) ? -1 : sortId(a) > sortId(b) ? 1 : 0)
  );
  return {
    conversationId: asks.conversationId,
    status:
      asks.status === 'unavailable' || publications.status === 'unavailable'
        ? 'unavailable'
        : asks.status === 'ready' && publications.status === 'ready'
          ? 'ready'
          : 'loading',
    entries,
    hasEarlier: asks.hasEarlier || publications.hasEarlier,
    hasMore: asks.hasMore || publications.hasMore,
  };
}

export const projectNeoPublicConversation = (
  superpipe({})('neo-public-conversation') as PipelineAPI
)
  .input([
    'rootSessionId',
    'asks',
    'publications',
    'noticeGroups',
    'wakes',
    'cards',
    'answeredCards',
    'standaloneQuestions',
  ])
  .pipe(
    admitNeoPublicSources,
    [
      'rootSessionId',
      'asks',
      'publications',
      'noticeGroups',
      'wakes',
      'cards',
      'answeredCards',
      'standaloneQuestions',
    ],
    'result:conversation'
  )
  .pipe(requireNeoPublicIdentities, 'conversation', 'result:conversation')
  .pipe(presentNeoPublicConversation, 'conversation', 'conversation')
  .end('conversation') as (
  rootSessionId: string | null,
  asks: NeoAskState,
  publications: NeoPublicationState,
  noticeGroups?: readonly NeoSessionNoticeGroup[],
  wakes?: readonly NeoConversationWake[],
  cards?: readonly NeoAskEntry[],
  answeredCards?: readonly NeoAnsweredCard[],
  standaloneQuestions?: readonly NeoQuestionEntry[]
) => NeoPublicConversation;

export function neoCardReplyTitle(publication: NeoPublication, title?: string): string {
  return (
    title ??
    (publication.shortText ?? publication.fullText).replace(
      /^(?:I replied · View card|我给你回了 · 查看卡片)\s*·?\s*/,
      ''
    )
  )
    .split('\n')[0]
    .slice(0, 120);
}

export const resolveNeoCardReply = (superpipe({})('neo-card-reply-target') as PipelineAPI)
  .input(['reply', 'entries'])
  .pipe(
    (reply: Pick<NeoCardReply, 'askId' | 'questionId'>, entries: readonly NeoAskEntry[]) => {
      const entry = entries.find((entry) => entry.ask.id === reply.askId);
      const questions = entry?.summary?.questionRefs ?? entry?.questions;
      let question = questions?.find((question) => question.id === reply.questionId);
      const seen = new Set<string>();
      while (question?.replacedBy && !seen.has(question.id)) {
        seen.add(question.id);
        question = questions?.find((next) => next.id === question!.replacedBy);
      }
      return question && !seen.has(question.id)
        ? { value: { askId: reply.askId, questionId: question.id } }
        : { reason: 'unavailable' };
    },
    ['reply', 'entries'],
    'result:target'
  )
  .end('target') as (
  reply: Pick<NeoCardReply, 'askId' | 'questionId'>,
  entries: readonly NeoAskEntry[]
) => { askId: string; questionId: string } | 'unavailable';

type CardReplyCache = {
  open: readonly NeoQuestionEntry[];
  read: ReadonlyMap<string, SearchQuestion>;
};

export type NeoCardReplyLine = {
  title: string;
  outcome: 'answered' | 'held' | 'withdrawn' | null;
  question: SearchQuestion | null;
  todos: NeoAskEntry['todos'];
};

function currentCardQuestion(
  reply: Pick<NeoCardReply, 'questionId'>,
  open: NeoAskEntry | undefined,
  read: NeoAskEntry | undefined
): string {
  const next = new Map<string, string | null>();
  for (const question of read?.questions ?? []) next.set(question.id, question.replacedBy);
  for (const question of [...(open?.summary?.questionRefs ?? []), ...(open?.questions ?? [])])
    next.set(question.id, question.replacedBy);
  let id = reply.questionId;
  const seen = new Set<string>();
  while (next.get(id) && !seen.has(id)) {
    seen.add(id);
    id = next.get(id)!;
  }
  return id;
}

export function neoPublicationCardReference(publication: NeoPublication) {
  return publication.card ?? publication.cardReply;
}

function standaloneReplyTarget(id: string, { open, read }: CardReplyCache) {
  const seen = new Set<string>();
  for (;;) {
    const live = open.find((question) => question.id === id);
    if (live) return { id, live, stored: undefined };
    const stored = read.get(id);
    if (!stored?.replacedBy || stored.state === 'open' || seen.has(id)) return { id, live, stored };
    seen.add(id);
    id = stored.replacedBy;
  }
}

function cardReplyTarget(
  reference: NeoPublicationCard | NeoCardReply,
  open: readonly NeoAskEntry[],
  read: ReadonlyMap<string, NeoAskEntry>,
  standalone: CardReplyCache
) {
  if (reference.askId === undefined) {
    return {
      ...standaloneReplyTarget(reference.questionId, standalone),
      snapshot: undefined,
      cached: undefined,
    };
  }
  const snapshot = open.find(
    (item) =>
      item.ask.id === reference.askId && (item.inConversation || 'sourceMessageIds' in reference)
  );
  const cached = read.get(reference.askId);
  const id = currentCardQuestion(reference, snapshot, cached);
  return {
    id,
    snapshot,
    cached,
    live: snapshot?.questions.find((question) => question.id === id),
    stored: cached?.questions.find((question) => question.id === id),
  };
}

export type NeoPublicationCardDisplay =
  | { display: 'buttons' | 'chip'; title: string; question: NeoQuestionEntry }
  | {
      display: 'result';
      line: NeoCardReplyLine & { question: NonNullable<NeoCardReplyLine['question']> };
    };

export type NeoPublicationCardLine = NeoCardReplyLine | NeoPublicationCardDisplay;

export function neoCardReplyLines(
  entries: readonly NeoPublicEntry[],
  open: readonly NeoAskEntry[],
  read: ReadonlyMap<string, NeoAskEntry>,
  standalone: CardReplyCache = { open: [], read: new Map() }
): Map<string, NeoPublicationCardLine | null> {
  const lines = new Map<string, NeoPublicationCardLine | null>();
  const shown = new Set<string>();
  const questionRows = new Map<string, 'answer' | 'question'>();
  for (const entry of entries) {
    if (entry.kind === 'answer') questionRows.set(entry.answer.questionId, entry.kind);
    if (entry.kind === 'question') questionRows.set(entry.question.id, entry.kind);
  }
  const references = entries
    .flatMap((entry) => {
      if (entry.kind !== 'publication') return [];
      const reference = neoPublicationCardReference(entry.publication);
      return reference ? [{ publication: entry.publication, reference }] : [];
    })
    .sort((a, b) => b.publication.sequence - a.publication.sequence);
  for (const { publication, reference } of references) {
    const { publicationId, card } = publication;
    const target = cardReplyTarget(reference, open, read, standalone);
    const row = questionRows.get(target.id);
    const older = shown.has(target.id);
    shown.add(target.id);
    lines.set(publicationId, null);
    if (
      (card || reference.askId === undefined) &&
      target.live?.state === 'open' &&
      !target.live.heldAt &&
      row !== 'answer'
    ) {
      lines.set(publicationId, {
        display: older ? 'chip' : 'buttons',
        title: target.snapshot?.ask.title ?? target.live.text,
        question: target.live,
      });
      continue;
    }
    if (older || row === 'question') continue;
    const question = target.live ?? target.stored ?? null;
    const outcome =
      question?.state === 'open' && question.heldAt
        ? 'held'
        : question?.answer != null
          ? 'answered'
          : question?.state === 'retired'
            ? 'withdrawn'
            : null;
    if (row === 'answer' && (outcome === 'answered' || outcome === null)) continue;
    const todos = (target.live ? target.snapshot : target.cached)?.todos ?? [];
    if (!card) {
      lines.set(publicationId, {
        title: question ? neoQuestionText(question) : neoCardReplyTitle(publication),
        outcome,
        question,
        todos,
      });
    } else if (question && outcome) {
      lines.set(publicationId, {
        display: 'result',
        line: { title: neoQuestionText(question), outcome, question, todos },
      });
    }
  }
  return lines;
}

export function neoCardReplyReads(
  entries: readonly NeoPublicEntry[],
  open: readonly NeoAskEntry[],
  read: ReadonlyMap<string, NeoAskEntry>,
  standalone: CardReplyCache
) {
  const asks = new Set<string>();
  const questions = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== 'publication') continue;
    const reference = neoPublicationCardReference(entry.publication);
    if (!reference) continue;
    const target = cardReplyTarget(reference, open, read, standalone);
    if (target.live) continue;
    if (reference.askId === undefined) {
      if (!target.stored) questions.add(target.id);
    } else if (!target.cached) asks.add(reference.askId);
  }
  return { asks, questions };
}

export function neoCardAsksLeftOpen(
  before: readonly NeoAskEntry[],
  after: readonly NeoAskEntry[]
): string[] {
  return before.flatMap((entry) => {
    const now = after.find((item) => item.ask.id === entry.ask.id);
    return entry.questions.some(
      (question) =>
        question.state === 'open' &&
        !now?.questions.some((next) => next.id === question.id && next.state === 'open')
    )
      ? [entry.ask.id]
      : [];
  });
}
