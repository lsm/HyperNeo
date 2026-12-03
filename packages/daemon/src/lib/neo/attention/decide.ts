import { neoDerivedId } from '../derived-id.ts';

export type NeoAttentionEvent = {
  kind: string;
  subject: { type: string; id: string };
  since: number;
  facts: Record<string, unknown>;
};

export type NeoAttentionKnown = { covered: boolean; latestReportAt: number | null };

type Verdict = 'wake' | 'digest' | { drop: string };

export interface NeoAttentionKind {
  id: string;
  decide(event: NeoAttentionEvent, known: NeoAttentionKnown): Verdict;
  render(event: NeoAttentionEvent): string;
  sent?(event: NeoAttentionEvent): void;
  ladder?: readonly number[];
  latestOnly?: true;
}

export type NeoAttentionDecision =
  | { value: { action: 'wake' | 'digest'; step: number } }
  | { reason: string };

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const carried = (event: NeoAttentionEvent) => String(event.facts.text ?? '');
const always = (verdict: Verdict) => () => verdict;

export const NEO_ATTENTION_KINDS: readonly NeoAttentionKind[] = [
  {
    id: 'voice.key.saved',
    decide: always('wake'),
    render: ({ subject }) =>
      `A voice key was saved for ${subject.id}. Run the recorded, live and speech voice tests and report which parts work.`,
  },
  {
    id: 'turn.report',
    latestOnly: true,
    render: carried,
    decide: ({ facts }) =>
      ['failed', 'needs_you'].includes(String(facts.status)) ||
      facts.question ||
      facts.blocked ||
      (facts.todoState === 'blocked' && !facts.limitWait)
        ? 'wake'
        : facts.focused
          ? { drop: 'status only, focused' }
          : 'digest',
  },
  {
    id: 'todo.done',
    render: carried,
    decide: always({ drop: 'a finished todo is told with its ask' }),
  },
  { id: 'ask.finished', render: carried, decide: always('wake'), ladder: [DAY] },
  { id: 'todo.blocked', render: carried, decide: always('digest'), ladder: [4 * HOUR, DAY] },
  {
    id: 'todo.unworked',
    render: carried,
    ladder: [DAY],
    decide: ({ facts }) => (facts.reason === 'queue' ? { drop: 'daemon starts it' } : 'digest'),
  },
  { id: 'neo.turn_list', render: carried, decide: always('wake') },
  { id: 'todo.wait_ended', render: carried, decide: always('digest') },
  { id: 'todo.line_moved', render: carried, decide: always('digest') },
  { id: 'todo.stalled', render: carried, decide: always('wake'), ladder: [4 * HOUR] },
  { id: 'ask.idle', render: carried, decide: always('digest'), ladder: [DAY] },
  { id: 'worker.session_error', render: carried, decide: always('wake') },
  { id: 'request.reply_failed', render: carried, decide: always('wake') },
  { id: 'driver.health', render: carried, decide: always('digest'), ladder: [DAY] },
  { id: 'work.cleanup', render: carried, decide: always('digest') },
  {
    id: 'work.disk',
    render: carried,
    decide: ({ facts }) => (facts.level === 'floor' ? 'wake' : 'digest'),
  },
  {
    id: 'todo.follow_up_missing',
    decide: always('wake'),
    ladder: [HOUR, 4 * HOUR, DAY],
    render: ({ subject, facts }) =>
      typeof facts.reason === 'string' && facts.reason.startsWith('plan_steps_missing:')
        ? `Plan "${facts.title}" (${facts.todoId}) in ask "${facts.askTitle}" (${subject.id}) has no live steps. Add them with neo.todo.add after:["${facts.todoId}"] before settling done.`
        : `Todo "${facts.title}" (${facts.todoId}) in ask "${facts.askTitle}" (${subject.id}) finished and produces follow-up work, but no todo follows it. Add the follow-up todos it calls for with neo.todo.add after:["${facts.todoId}"]; the ask cannot settle done until one exists.`,
  },
];

function neoAttentionStep(kind: NeoAttentionKind, since: number, now: number): number {
  const age = now - since;
  return (kind.ladder ?? []).filter((rung) => age >= rung).length;
}

export function decideNeoAttention(
  event: NeoAttentionEvent,
  known: NeoAttentionKnown,
  now: number,
  kinds: readonly NeoAttentionKind[]
): NeoAttentionDecision {
  const kind = kinds.find((item) => item.id === event.kind);
  if (!kind) return { reason: `unknown kind ${event.kind}` };
  if (known.covered && !(kind.id === 'turn.report' && event.facts.cardWaitProgress === true))
    return { reason: 'covered by card' };
  if (kind.latestOnly && (known.latestReportAt ?? 0) > event.since)
    return { reason: 'superseded by a newer report' };
  const verdict = kind.decide(event, known);
  return typeof verdict === 'string'
    ? { value: { action: verdict, step: neoAttentionStep(kind, event.since, now) } }
    : { reason: verdict.drop };
}

export function renderNeoAttention(
  event: NeoAttentionEvent,
  kinds: readonly NeoAttentionKind[]
): string {
  return kinds.find((item) => item.id === event.kind)?.render(event) ?? '';
}

export function neoAttentionUuids(
  event: NeoAttentionEvent,
  kinds: readonly NeoAttentionKind[]
): string[] {
  const text = renderNeoAttention(event, kinds);
  const rungs = kinds.find((item) => item.id === event.kind)?.ladder?.length ?? 0;
  return Array.from({ length: rungs + 1 }, (_, step) => neoAttentionUuid(event, step, text));
}

export const neoAttentionUuid = (event: NeoAttentionEvent, step: number, text: string) =>
  neoDerivedId(
    JSON.stringify([
      'neo-attention',
      event.kind,
      event.subject.type,
      event.subject.id,
      event.since,
      step,
      text,
    ])
  );
