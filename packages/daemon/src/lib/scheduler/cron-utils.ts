import { Cron, CronPattern } from 'croner';

export function isValidCronExpression(expr: string): boolean {
  try {
    new Cron(expr, { timezone: 'UTC', startAt: new Date(0), stopAt: new Date(0) });
    return true;
  } catch {
    return false;
  }
}

export function hasSingleReminderTime(expr: string, timezone: string) {
  try {
    const pattern = new CronPattern(expr, timezone, { mode: '5-part' });
    return pattern.minute.filter(Boolean).length === 1 && pattern.hour.filter(Boolean).length === 1;
  } catch {
    return false;
  }
}

function reminderCalendar(expr: string, timezone: string) {
  const pattern = new CronPattern(expr, timezone, { mode: '5-part' });
  const values = (field: number[]) =>
    field.flatMap((enabled, index) => (enabled ? [index] : [])).join(',');
  const date = expr.trim().split(/\s+/).slice(2);
  const clock = [values(pattern.minute), values(pattern.hour), ...date].join(' ');
  return new Cron(clock, { timezone, paused: true, fixedTimeRule: 'no-wildcard' });
}

export function getNextRunAt(
  expr: string,
  tz = 'UTC',
  afterMs?: number,
  calendar = false
): number | null {
  const after = afterMs !== undefined ? new Date(afterMs) : new Date();
  try {
    const job = calendar
      ? reminderCalendar(expr, tz)
      : new Cron(expr, { timezone: tz, startAt: after });
    const next = job.nextRun(after);
    return next ? next.getTime() : null;
  } catch {
    return null;
  }
}

export function latestCronAt(expr: string, timezone: string, now: number): number | null {
  try {
    const job = reminderCalendar(expr, timezone);
    return job.previousRuns(1, new Date(now + 1))[0]?.getTime() ?? null;
  } catch {
    return null;
  }
}

export function missedCalendarSlots(expr: string, timezone: string, due: number, period: number) {
  const calendar = reminderCalendar(expr, timezone);
  let cursor = due;
  for (let count = 1; count <= 100; count++) {
    const next = calendar.nextRun(new Date(cursor))?.getTime();
    if (next === undefined || next <= cursor || next > period) return null;
    if (next === period) return { count, atLeast: false };
    cursor = next;
  }
  return { count: 100, atLeast: true };
}
