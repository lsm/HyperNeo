import type {
  SessionSchedule,
  SessionScheduleCadence,
} from '../../storage/repositories/session-schedule-repository.ts';
import { getNextRunAt } from './cron-utils.ts';

export const MIN_EVERY_MS = 60_000;

type Timing = Pick<SessionSchedule, 'cadence' | 'sourceKind' | 'nextRunAt'>;

export function latestIntervalAt({ cadence, nextRunAt }: Timing, now: number) {
  if (cadence.kind !== 'every' || nextRunAt === null || now < nextRunAt) return null;
  return now - ((now - nextRunAt) % cadence.everyMs);
}

export function scheduleRunPeriod(schedule: Timing, now: number) {
  if (schedule.cadence.kind === 'once') return schedule.cadence.at;
  return schedule.sourceKind === 'direct_reminder' ? latestIntervalAt(schedule, now) : null;
}

export function nextScheduleRun(
  cadence: SessionScheduleCadence,
  after: number,
  sourceKind?: string
): number | null {
  if (cadence.kind === 'once') return Math.max(cadence.at, after);
  return cadence.kind === 'every'
    ? after + cadence.everyMs
    : getNextRunAt(cadence.cron, cadence.timezone, after, sourceKind === 'direct_reminder');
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
