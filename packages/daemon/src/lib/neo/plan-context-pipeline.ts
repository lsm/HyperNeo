import type { NeoAsk, NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { CardAfterMessage } from './stale-card-decision.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import {
  fitNeoPlanLines,
  neoPlanLines,
  planNeoPlanContext,
  type NeoPlanLine,
  type NeoTopicCount,
  type NeoUnansweredInput,
} from './plan-context.ts';

export type NeoPlanFacts = {
  asks: NeoAsk[];
  todos: NeoTodo[];
  questions: NeoQuestion[];
  topics?: NeoTopicCount[];
  unanswered?: NeoUnansweredInput[];
};

export type NeoTurnContext = {
  now(): number;
  missedReplies(now: number): Promise<string[]>;
  cardsAfterMessages(sessionId: string, humanIds: readonly string[]): Promise<CardAfterMessage[]>;
};

export function createNeoPlanContext(
  readFacts: (withUnanswered?: boolean) => Promise<NeoPlanFacts>,
  budget = 12_000,
  turns?: NeoTurnContext
) {
  let previous: NeoPlanLine[] | null = null;
  return (superpipe({})('neo.plan.context') as PipelineAPI)
    .input(['source'])
    .pipe(
      (source: Parameters<typeof planNeoPlanContext>[2]) => readFacts(source === 'compact'),
      'source',
      'facts'
    )
    .pipe(
      (facts: NeoPlanFacts) =>
        fitNeoPlanLines(
          neoPlanLines(facts.asks, facts.todos, facts.questions, facts.topics),
          budget
        ),
      'facts',
      'lines'
    )
    .pipe(
      (
        lines: NeoPlanLine[],
        source: Parameters<typeof planNeoPlanContext>[2],
        facts: NeoPlanFacts
      ) =>
        planNeoPlanContext(previous, lines, source, source === 'compact' ? facts.unanswered : []),
      ['lines', 'source', 'facts'],
      'context'
    )
    .pipe(
      async (source: Parameters<typeof planNeoPlanContext>[2], context: string) => {
        if (source !== 'prompt' || !turns) return context;
        const ids = await turns.missedReplies(turns.now());
        return ids.length
          ? [`Human messages left without a reply: ${ids.join(', ')}`, context]
              .filter(Boolean)
              .join('\n\n')
          : context;
      },
      ['source', 'context'],
      'context'
    )
    .pipe(
      (lines: NeoPlanLine[], context: string) => {
        previous = lines;
        return context;
      },
      ['lines', 'context'],
      'context'
    )
    .endAsync('context') as (source: Parameters<typeof planNeoPlanContext>[2]) => Promise<string>;
}
