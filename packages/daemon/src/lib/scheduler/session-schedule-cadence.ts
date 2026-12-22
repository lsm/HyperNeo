import type {
  SessionSchedule,
  SessionScheduleCadence,
} from '../../storage/repositories/session-schedule-repository.ts';
import {
  getNextRunAt,
  hasSingleReminderTime,
  latestCronAt,
  missedCalendarSlots,
} from './cron-utils.ts';

export function ownerOnlySchedule(kind: string) {
  return kind === 'direct_reminder' || kind === 'goal_journal_check';
}

export const MIN_EVERY_MS = 60_000;

type Timing = Pick<SessionSchedule, 'cadence' | 'sourceKind' | 'nextRunAt'>;

export function latestIntervalAt({ cadence, nextRunAt }: Timing, now: number) {
  if (cadence.kind !== 'every' || nextRunAt === null || now < nextRunAt) return null;
  return now - ((now - nextRunAt) % cadence.everyMs);
}

export function scheduleRunPeriod(schedule: Timing, now: number) {
  if (schedule.cadence.kind === 'once') return schedule.cadence.at;
  const { sourceKind, cadence, nextRunAt } = schedule;
  if (!ownerOnlySchedule(sourceKind) || nextRunAt === null) return null;
  if (nextRunAt > now) return nextRunAt;
  if (cadence.kind !== 'cron') return latestIntervalAt(schedule, now);
  if (now - nextRunAt < MIN_EVERY_MS) return nextRunAt;
  const latest = latestCronAt(cadence.cron, cadence.timezone, now);
  return latest !== null && latest >= nextRunAt && latest <= now ? latest : nextRunAt;
}

export function nextScheduleRun(
  cadence: SessionScheduleCadence,
  after: number,
  sourceKind?: string
): number | null {
  if (cadence.kind === 'once') return Math.max(cadence.at, after);
  return cadence.kind === 'every'
    ? after + cadence.everyMs
    : getNextRunAt(
        cadence.cron,
        cadence.timezone,
        after,
        sourceKind !== undefined && ownerOnlySchedule(sourceKind)
      );
}

export function afterSettledPeriod(
  cadence: SessionScheduleCadence,
  after: number,
  settled?: number | null
) {
  if (settled == null) return after;
  const anchor = Math.max(after, settled);
  if (cadence.kind !== 'cron' || !hasSingleReminderTime(cadence.cron, cadence.timezone))
    return anchor;
  const day = new Intl.DateTimeFormat('en', { timeZone: cadence.timezone });
  const first = nextScheduleRun(cadence, anchor, 'direct_reminder');
  return first !== null && day.format(first) === day.format(settled) ? first : anchor;
}

export function requireNextRun(
  cadence: SessionScheduleCadence,
  after: number,
  sourceKind?: string
): number {
  const next = nextScheduleRun(cadence, after, sourceKind);
  if (next === null) throw new Error('invalid_cadence: the cadence has no next run.');
  return next;
}

export function missedReminderSlots(
  { sourceKind, nextRunAt, cadence }: Timing,
  period: number | null
) {
  if (
    !ownerOnlySchedule(sourceKind) ||
    nextRunAt === null ||
    period === null ||
    period <= nextRunAt ||
    cadence.kind === 'once'
  )
    return null;
  if (cadence.kind === 'every')
    return { count: (period - nextRunAt) / cadence.everyMs, atLeast: false };
  return missedCalendarSlots(cadence.cron, cadence.timezone, nextRunAt, period);
}
