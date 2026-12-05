import type { NeoAsk, NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import {
  neoTurnListDue,
  planNeoTurnList,
  renderNeoTurnList,
  type NeoTurnEntry,
} from './attention/turn-list.ts';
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
  missedReplies?(now: number): Promise<string[]>;
  read(now: number): Promise<NeoTurnEntry[]>;
  lastShownAt(): Promise<number | null>;
  markShown(at: number): Promise<void>;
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
        if (!turns || (source !== 'compact' && source !== 'prompt')) return context;
        const now = turns.now();
        const shown = source === 'compact' ? null : await turns.lastShownAt();
        if (!neoTurnListDue(shown, now, source)) return context;
        const list = await turns.read(now);
        if (planNeoTurnList(list, shown, now, source) === 'none') return context;
        const text = renderNeoTurnList(list, now);
        await turns.markShown(now);
        return [context, text].filter(Boolean).join('\n\n');
      },
      ['source', 'context'],
      'context'
    )
    .pipe(
      async (source: Parameters<typeof planNeoPlanContext>[2], context: string) => {
        if (source !== 'prompt' || !turns?.missedReplies) return context;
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
