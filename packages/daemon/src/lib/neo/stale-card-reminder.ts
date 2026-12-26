import superpipe, { type PipelineAPI } from 'superpipe';
import type { CardAfterMessage } from './stale-card-decision.ts';

const HEADER = [
  'Review these open questions against the listed human messages.',
  'Use neo.question.recordReply only for a clear answer sent as a reply to that card.',
  'For ordinary questions, use replaces if the question changed. If an answer or redirect makes it unnecessary, use neo.question.retire with messageId and quote the human in reason.',
  'For a button-only card, never record chat as consent. Retire only when policy allows a direct reply requesting changes, with messageId and a quote. Otherwise leave it open.',
];

export function staleCardReminderText(cards: readonly CardAfterMessage[]): string | null {
  return cards.length
    ? [
        ...HEADER,
        ...cards.map(
          ({ cardId, messageIds, question }) =>
            `Card ${cardId} | messages ${messageIds.join(', ')} | ${question}`
        ),
      ].join('\n')
    : null;
}

export function createStaleCardReminder(
  read: (sessionId: string, humanIds: readonly string[]) => Promise<CardAfterMessage[]>
) {
  return (superpipe({})('neo.stale-card.reminder') as PipelineAPI)
    .input(['stopActive', 'sessionId', 'humanIds'])
    .pipe(
      (stopActive: boolean, humanIds: readonly string[]) => stopActive || humanIds.length === 0,
      ['stopActive', 'humanIds'],
      'skip'
    )
    .pipe(
      (skip: boolean, sessionId: string, humanIds: readonly string[]) =>
        skip ? [] : read(sessionId, humanIds),
      ['skip', 'sessionId', 'humanIds'],
      'cards'
    )
    .pipe(staleCardReminderText, 'cards', 'reminder')
    .endAsync('reminder') as (
    stopActive: boolean,
    sessionId: string,
    humanIds: readonly string[]
  ) => Promise<string | null>;
}
