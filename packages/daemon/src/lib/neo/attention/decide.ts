import { neoDerivedId } from '../derived-id.ts';
import { coveredNeoAttention } from './coverage.ts';
import type { ScheduledWakeAdmission } from '../../../storage/repositories/session-schedule-repository.ts';
import { MAILBOX_FAILURE_ATTENTION, WORK_HANDOFF_ATTENTION } from '../../mailbox/entry.ts';

export const SCHEDULED_WAKE_ATTENTION = 'schedule.wake';

export type NeoAttentionEvent = {
  kind: string;
  subject: { type: string; id: string };
  since: number;
  reportedAt?: number;
  identityText?: string;
  targetSessionId?: string;
  legacyDelivery?: { sessionId: string; messageUuid: string };
  scheduledWake?: ScheduledWakeAdmission;
  facts: Record<string, unknown>;
};

export type NeoAttentionKnown = { covered: boolean; latestReportAt: number | null };

export type NeoAttentionLevel = 1 | 2 | 3 | 4;
type Verdict = NeoAttentionLevel | { drop: string };

export interface NeoAttentionKind {
  id: string;
  decide(event: NeoAttentionEvent, known: NeoAttentionKnown): Verdict;
  render(event: NeoAttentionEvent): string;
  sent?(event: NeoAttentionEvent): void;
  chore?: true;
  ladder?: readonly number[];
  latestOnly?(event: NeoAttentionEvent): boolean;
}

export type NeoAttentionDecision =
  | { value: { level: NeoAttentionLevel; step: number } }
  | { reason: string };

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const carried = (event: NeoAttentionEvent) => String(event.facts.text ?? '');
const always = (verdict: Verdict) => () => verdict;

export const NEO_ATTENTION_KINDS: readonly NeoAttentionKind[] = [
  {
    id: 'voice.key.saved',
    decide: always(2),
    render: ({ subject }) =>
      `A voice key was saved for ${subject.id}. Run the recorded, live and speech voice tests and report which parts work.`,
  },
  {
    id: 'turn.report',
    chore: true,
    latestOnly: ({ facts }) => typeof facts.status === 'string' && !facts.question,
    render: carried,
    decide: ({ facts }) =>
      ['failed', 'needs_you'].includes(String(facts.status)) ||
      facts.question ||
      facts.blocked ||
      (facts.todoState === 'blocked' && !facts.limitWait)
        ? 1
        : facts.focused
          ? { drop: 'status only, focused' }
          : 2,
  },
  {
    id: 'todo.done',
    render: carried,
    decide: always({ drop: 'a finished todo is told with its ask' }),
  },
  { id: 'todo.blocked', chore: true, render: carried, decide: always(3), ladder: [4 * HOUR, DAY] },
  {
    id: 'todo.unworked',
    chore: true,
    render: carried,
    ladder: [DAY],
    decide: ({ facts }) => (facts.reason === 'queue' ? { drop: 'daemon starts it' } : 3),
  },
  { id: 'plan.check_terminal', render: carried, decide: always(1) },
  { id: 'todo.wait_ended', chore: true, render: carried, decide: always(2) },
  {
    id: 'worker.report',
    chore: true,
    render: carried,
    decide: ({ facts }) => (facts.kind === 'done' ? 2 : 1),
  },
  {
    id: 'todo.input_failed',
    render: carried,
    decide: ({ facts }) => (facts.open ? 2 : { drop: 'its todo is finished' }),
  },
  { id: 'session.question', render: carried, decide: always(1) },
  { id: 'external.event', render: carried, decide: always(2) },
  { id: SCHEDULED_WAKE_ATTENTION, render: carried, decide: always(1) },
  { id: 'todo.worker_release', chore: true, render: carried, decide: always(2) },
  { id: 'turn.human_work', render: carried, decide: always(2) },
  { id: 'todo.line_moved', render: carried, decide: always(4) },
  { id: 'todo.stalled', chore: true, render: carried, decide: always(3), ladder: [4 * HOUR] },
  { id: 'ask.idle', render: carried, decide: always(3), ladder: [DAY] },
  { id: 'worker.session_error', render: carried, decide: always(1) },
  { id: 'request.reply_failed', render: carried, decide: always(1) },
  { id: MAILBOX_FAILURE_ATTENTION, render: carried, decide: always(1) },
  {
    id: WORK_HANDOFF_ATTENTION,
    render: ({ facts }) =>
      `Work handoff from ${facts.origin} (message ${facts.messageUuid})\n${facts.text}`,
    decide: always(2),
  },
  { id: 'driver.health', render: carried, decide: always(3), ladder: [DAY] },
  { id: 'work.cleanup', render: carried, decide: always(4) },
  {
    id: 'work.disk',
    render: carried,
    decide: ({ facts }) => (facts.level === 'floor' ? 1 : 4),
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
  if (coveredNeoAttention(event.kind, known.covered, event.facts.cardWaitProgress))
    return { reason: 'covered by card' };
  if (kind.latestOnly?.(event) && (known.latestReportAt ?? 0) > (event.reportedAt ?? event.since))
    return { reason: 'superseded by a newer report' };
  const verdict = kind.decide(event, known);
  return typeof verdict === 'number'
    ? { value: { level: verdict, step: neoAttentionStep(kind, event.since, now) } }
    : { reason: verdict.drop };
}

export function renderNeoAttention(
  event: NeoAttentionEvent,
  kinds: readonly NeoAttentionKind[]
): string {
  return kinds.find((item) => item.id === event.kind)?.render(event) ?? '';
}

export const neoAttentionUuid = (event: NeoAttentionEvent, step: number, text: string) =>
  event.legacyDelivery?.messageUuid ??
  neoDerivedId(
    JSON.stringify([
      'neo-attention',
      event.kind,
      event.subject.type,
      event.subject.id,
      event.since,
      step,
      event.identityText ?? text,
      ...(typeof event.facts.wakeKey === 'string' ? [event.facts.wakeKey] : []),
    ])
  );
