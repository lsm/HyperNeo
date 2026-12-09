import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoConversationAsk } from '@hyperneo/shared/types/neo-conversation-ask';
import type { NeoMemory } from '../../storage/repositories/neo-memory-repository.ts';
import { neoInputText } from './plan-context.ts';

export type ReviewAsk = Pick<NeoConversationAsk, 'sequence' | 'content'> &
  Partial<Pick<NeoConversationAsk, 'createdAt'>>;
export type ReviewTodo = { title: string; endState: string; finishedAt: number };
export type ReviewCard = { question: string; answer: string; answeredAt: number };
export type NightlyReviewInputs = {
  lastRunAt: number | null;
  lastTryOn: string | null;
  todos: readonly ReviewTodo[];
  cards: readonly ReviewCard[];
};
export type ReviewMemory = Pick<NeoMemory, 'key' | 'content'>;
type ReviewWindow = { due: 'nightly'; upTo: number };
type NeoMemoryReview = ReviewWindow & { message: string };

const NIGHTLY_HOUR = 3;
const EASTERN = 'America/New_York';
const easternHourFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: EASTERN,
  hour: 'numeric',
  hourCycle: 'h23',
});
const NIGHTLY_INPUT_MINIMUM = 5;
const easternDateFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: EASTERN,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const ASK_CHARS = 1500;
const FULL_LIST_LIMIT = 200;

export function withoutReferences(text: string): string {
  return text.replace(/<reference\b[^>]*>[\s\S]*?<\/reference>/g, '').trim();
}

export function isMemoryReviewHour(now: Date): boolean {
  return Number(easternHourFormat.format(now)) === NIGHTLY_HOUR;
}

export function memoryReviewStart(utcDate: Date): number {
  const noon = new Date(utcDate);
  noon.setUTCHours(12, 0, 0, 0);
  const localNoonHour = Number(easternHourFormat.format(noon));
  return noon.getTime() + (NIGHTLY_HOUR - localNoonHour) * 3_600_000;
}

export function memoryReviewDate(now: Date): string {
  const parts = easternDateFormat.formatToParts(now);
  const year = parts.find((part) => part.type === 'year')?.value;
  const month = parts.find((part) => part.type === 'month')?.value;
  const day = parts.find((part) => part.type === 'day')?.value;
  return `${year}-${month}-${day}`;
}

function capped(text: string): string {
  const characters = Array.from(text);
  return characters.length > ASK_CHARS ? `${characters.slice(0, ASK_CHARS).join('')}…` : text;
}

function reviewMessages(asks: readonly ReviewAsk[]): string[] {
  return asks.flatMap((ask) => {
    const text = withoutReferences(neoInputText(ask));
    if (!text) return [];
    const date = ask.createdAt ? ` ${memoryReviewDate(new Date(ask.createdAt))}` : '';
    return [`[${ask.sequence}]${date} ${capped(text)}`];
  });
}

type AdmittedReview = {
  window: ReviewWindow;
  messages: string[];
  nightly: { todos: readonly ReviewTodo[]; cards: readonly ReviewCard[] };
};

function renderReviewMessage(
  messages: readonly string[],
  memories: readonly ReviewMemory[],
  rules: string,
  nightly: AdmittedReview['nightly']
): string {
  const existing =
    memories.length <= FULL_LIST_LIMIT
      ? [
          `Existing memories (${memories.length}):`,
          ...memories.map((memory) => `- ${memory.key}: ${memory.content}`),
        ]
      : [
          `There are ${memories.length} memories. Run memory.search for each candidate before saving.`,
        ];
  return [
    'Nightly review: tidy memories and review standing rules using the inputs below.',
    '- Merge duplicate memories under one key. Condense long entries, correct or delete stale entries with memory.delete, and save new durable lessons with memory.save.',
    '- Save only a durable preference, decision, constraint or lesson. Test: would it still guide a decision in 30 days on a different task?',
    '- Never save PR or issue numbers, todo progress, one-off dates or worker output. Do not save a standing rule again as a memory.',
    '- Review every standing rule against the day. Leave rules alone when no change is needed.',
    '- Promote a repeated pattern only when a human message or card answer in the inputs below matches one from an earlier day. Use dated human messages or card answers as evidence. Find earlier answers with neo.matter.search and earlier messages with neo.conversation.asks.read, or use a memory that points to that evidence.',
    '- Keep the memory until the human applies the proposed rule. Remove the duplicate in a later review once the rule exists.',
    '- Standing rules are capped at 20. Merge a new rule into an existing one or replace a stale rule. Put all additions and removals in a single neo.rule.ask call. Skip the card if no rules need changing.',
    '',
    rules.trim() ? `Standing rules:\n${rules.trim()}` : 'Standing rules: none',
    '',
    ...existing,
    '',
    `Human messages since the last review (${messages.length}):`,
    ...messages,
    '',
    `Finished todos since the last review (${nightly.todos.length}):`,
    ...nightly.todos.map((todo) => `- ${todo.title} (${todo.endState})`),
    '',
    `Answered cards since the last review (${nightly.cards.length}):`,
    ...nightly.cards.map(
      (card) =>
        `- [${memoryReviewDate(new Date(card.answeredAt))}] ${card.question} — ${card.answer}`
    ),
    '',
    'Call memory.review.done with no input when the review is complete.',
  ].join('\n');
}

function admitReview(
  asks: readonly ReviewAsk[],
  cursor: number,
  now: Date,
  nightly: NightlyReviewInputs
): { value: AdmittedReview } | { reason: 'not_due' } {
  if (!isMemoryReviewHour(now) || nightly.lastTryOn === memoryReviewDate(now)) {
    return { reason: 'not_due' };
  }
  const waiting = asks.filter((ask) => ask.sequence > cursor);
  const cutoff = nightly.lastRunAt ?? Number.NEGATIVE_INFINITY;
  const todos = nightly.todos.filter((todo) => todo.finishedAt > cutoff);
  const cards = nightly.cards.filter((card) => card.answeredAt > cutoff);
  const messages = reviewMessages(waiting);
  if (messages.length + todos.length + cards.length < NIGHTLY_INPUT_MINIMUM) {
    return { reason: 'not_due' };
  }
  const upTo = waiting.reduce((latest, ask) => Math.max(latest, ask.sequence), cursor);
  return { value: { window: { due: 'nightly', upTo }, messages, nightly: { todos, cards } } };
}

export const buildNeoMemoryReview = (superpipe({})('memory.review.build') as PipelineAPI)
  .input(['asks', 'cursor', 'memories', 'rules', 'now', 'nightly'])
  .pipe(admitReview, ['asks', 'cursor', 'now', 'nightly'], 'result:review')
  .pipe(
    (review: AdmittedReview, memories: readonly ReviewMemory[], rules: string) => ({
      value: {
        ...review.window,
        message: renderReviewMessage(review.messages, memories, rules, review.nightly),
      },
    }),
    ['review', 'memories', 'rules'],
    'result:review'
  )
  .end('review') as (
  asks: readonly ReviewAsk[],
  cursor: number,
  memories: readonly ReviewMemory[],
  rules: string,
  now: Date,
  nightly: NightlyReviewInputs
) => NeoMemoryReview | 'not_due';
