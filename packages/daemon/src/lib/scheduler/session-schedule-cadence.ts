import type { SessionScheduleCadence } from '../../storage/repositories/session-schedule-repository.ts';
import { getNextRunAt } from './cron-utils.ts';

export const MIN_EVERY_MS = 60_000;

export function nextScheduleRun(cadence: SessionScheduleCadence, after: number): number | null {
  if (cadence.kind === 'once') return Math.max(cadence.at, after);
  return cadence.kind === 'every'
    ? after + cadence.everyMs
    : getNextRunAt(cadence.cron, cadence.timezone, after);
}

export function requireNextRun(cadence: SessionScheduleCadence, after: number): number {
  const next = nextScheduleRun(cadence, after);
  if (next === null) throw new Error('invalid_cadence: the cadence has no next run.');
  return next;
}
