import type { NeoConversationAsk } from '@hyperneo/shared/types/neo-conversation-ask';
import { NEO_REPLY_CHAR_LIMIT } from '@hyperneo/shared/types/neo-publication';
import type { NeoMemory } from '../../storage/repositories/neo-memory-repository.ts';
import { neoInputText } from './plan-context.ts';
import type { CardLocale } from './preference-value-text.ts';

export type ReviewAsk = Pick<NeoConversationAsk, 'sequence' | 'content'> &
  Partial<Pick<NeoConversationAsk, 'createdAt'>>;
export type ReviewTodo = { title: string; endState: string; finishedAt: number };
export type ReviewCard = { question: string; answer: string; answeredAt: number };
export type ReviewMemory = Pick<NeoMemory, 'key' | 'content'>;
type Activity = { todos: readonly ReviewTodo[]; cards: readonly ReviewCard[] };

const NIGHTLY_HOUR = 3;
const EASTERN = 'America/New_York';
const easternHourFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: EASTERN,
  hour: 'numeric',
  hourCycle: 'h23',
});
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

export function renderReviewActivity(
  asks: readonly ReviewAsk[],
  activity: Activity,
  scope: string
): string {
  const messages = reviewMessages(asks);
  return [
    `Human messages ${scope} (${messages.length}):`,
    ...messages,
    '',
    `Finished todos ${scope} (${activity.todos.length}):`,
    ...activity.todos.map((todo) => `- ${todo.title} (${todo.endState})`),
    '',
    `Answered cards ${scope} (${activity.cards.length}):`,
    ...activity.cards.map(
      (card) =>
        `- [${memoryReviewDate(new Date(card.answeredAt))}] ${card.question} — ${card.answer}`
    ),
  ].join('\n');
}

export function buildNeoMemoryReview(
  asks: readonly ReviewAsk[],
  memories: readonly ReviewMemory[],
  rules: string,
  nightly: Activity,
  locale: CardLocale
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
    'After the backstop, tidy memories and review standing rules using the inputs below.',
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
    renderReviewActivity(asks, nightly, 'in the review window'),
    '',
    'Call memory.review.done with summaries and full details to file this review.',
    `- The human reads the summaries first. Write them and the details ${locale === 'zh-Hans' ? 'in Simplified Chinese' : 'in English'}. The daemon adds the title, headings and model line, so do not repeat them.`,
    `- Address the reader directly as ${locale === 'zh-Hans' ? '"你", never "人类"' : '"you", never "the human"'}.`,
    `- Give each category one or two plain sentences, ${NEO_REPLY_CHAR_LIMIT} characters for all summaries together. A longer report is refused.`,
    '- Say what happened to which piece of work, in everyday words someone who never saw the work would follow: no refusal codes, internal step names, ids or bare numbers such as a pull request number, and no process terms such as false wait, cross-model review, sign-off card or message numbering. Put those, with the evidence, in details.',
    "- Suspicious holds only what the reader should know or act on. Put items already fixed and limits of the review's own data in details.",
    '- Leave empty categories out.',
  ].join('\n');
}
