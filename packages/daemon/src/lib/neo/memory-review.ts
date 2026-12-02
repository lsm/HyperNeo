import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoConversationAsk } from '@hyperneo/shared/types/neo-conversation-ask';
import type { NeoMemory } from '../../storage/repositories/neo-memory-repository.ts';
import { neoInputText } from './plan-context.ts';

export type ReviewAsk = Pick<NeoConversationAsk, 'sequence' | 'content'>;
export type ReviewMemory = Pick<NeoMemory, 'key' | 'content'>;
export type ReviewWindow = { due: 'count' | 'nightly'; upTo: number };
export type NightlyReview = { hour: number; timeZone: string };
export type NeoMemoryReview = ReviewWindow & { message: string };

export const MEMORY_REVIEW_EVERY = 20;
export const MEMORY_REVIEW_NIGHTLY: NightlyReview = { hour: 3, timeZone: 'America/New_York' };
const ASK_CHARS = 1500;
const FULL_LIST_LIMIT = 200;

export function withoutReferences(text: string): string {
  return text.replace(/<reference\b[^>]*>[\s\S]*?<\/reference>/g, '').trim();
}

function localHour(now: Date, timeZone: string): number {
  const hour = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', hourCycle: 'h23' });
  return Number(hour.format(now));
}

export function selectReviewWindow(
  asks: readonly ReviewAsk[],
  cursor: number,
  n: number,
  now: Date,
  nightly: NightlyReview
): ReviewWindow | null {
  const waiting = asks.filter((ask) => ask.sequence > cursor);
  if (waiting.length === 0) return null;
  const upTo = Math.max(...waiting.map((ask) => ask.sequence));
  if (waiting.length >= n) return { due: 'count', upTo };
  return localHour(now, nightly.timeZone) === nightly.hour ? { due: 'nightly', upTo } : null;
}

function capped(text: string): string {
  const characters = Array.from(text);
  return characters.length > ASK_CHARS ? `${characters.slice(0, ASK_CHARS).join('')}…` : text;
}

export function buildMemoryReviewMessage(
  asks: readonly ReviewAsk[],
  memories: readonly ReviewMemory[],
  rules: string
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
  const messages = asks.flatMap((ask) => {
    const text = withoutReferences(neoInputText(ask));
    return text ? [`[${ask.sequence}] ${capped(text)}`] : [];
  });
  return [
    'Memory review: read the human messages below and keep what should guide later work.',
    '- Save only a durable preference, decision, constraint or lesson. Test: would it still guide a decision in 30 days on a different task?',
    '- Never save PR or issue numbers, todo progress, "done" or "merged", one-off dates or worker output.',
    '- If it matches an existing entry, memory.save under that same key with the merged text. If an entry is now wrong or withdrawn, memory.delete it.',
    "- Do not save a standing rule again as a memory. If a candidate is a lasting always-apply condition (a behavior or process rule), do not memory.save it; propose it with neo.rule.ask for the human's yes; preferences, environment facts and lessons go to memory.save.",
    '- If nothing qualifies, do nothing and reply in one line.',
    '',
    rules.trim() ? `Standing rules:\n${rules.trim()}` : 'Standing rules: none',
    '',
    ...existing,
    '',
    `Human messages since the last review (${messages.length}):`,
    ...messages,
  ].join('\n');
}

function admitReview(
  asks: readonly ReviewAsk[],
  cursor: number,
  now: Date
): { value: ReviewWindow } | { reason: 'not_due' } {
  const window = selectReviewWindow(asks, cursor, MEMORY_REVIEW_EVERY, now, MEMORY_REVIEW_NIGHTLY);
  return window ? { value: window } : { reason: 'not_due' };
}

export const buildNeoMemoryReview = (superpipe({})('memory.review.build') as PipelineAPI)
  .input(['asks', 'cursor', 'memories', 'rules', 'now'])
  .pipe(admitReview, ['asks', 'cursor', 'now'], 'result:review')
  .pipe(
    (
      review: ReviewWindow,
      asks: readonly ReviewAsk[],
      cursor: number,
      memories: ReviewMemory[],
      rules: string
    ) => ({
      value: {
        ...review,
        message: buildMemoryReviewMessage(
          asks.filter((ask) => ask.sequence > cursor),
          memories,
          rules
        ),
      },
    }),
    ['review', 'asks', 'cursor', 'memories', 'rules'],
    'result:review'
  )
  .end('review') as (
  asks: readonly ReviewAsk[],
  cursor: number,
  memories: readonly ReviewMemory[],
  rules: string,
  now: Date
) => NeoMemoryReview | 'not_due';
