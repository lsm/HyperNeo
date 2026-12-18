import superpipe, { type PipelineAPI } from 'superpipe';
import type { DesktopSweepReply } from './close-ended.ts';

export const NIGHTLY_SWEEP_WAIT_MS = 60_000;

const SKIPS: Record<string, string> = {
  desktop_busy: 'Desktop was busy',
  desktop_app_not_connected: 'Desktop was offline',
};

const count = (value: number | undefined) => Math.max(0, Math.trunc(value ?? 0));

export function nightlySweepLine(reply: DesktopSweepReply | null): string {
  if (!reply)
    return 'Desktop window cleanup outcome is unknown: Desktop had not finished in time and may still complete it.';
  if (!reply.ok || !reply.result)
    return `Desktop window cleanup was skipped: ${SKIPS[reply.error ?? ''] ?? 'Desktop could not run it'}.`;
  const { browsers = {}, closed, seen } = reply.result;
  const perBrowser = Object.entries(browsers).map(
    ([name, row]) => `${name} ${count(row.seen)} open, ${count(row.skipped)} left alone`
  );
  return `Desktop window cleanup: ${count(seen)} windows open, ${count(closed)} recorded tabs closed${perBrowser.length ? `; ${perBrowser.join('; ')}` : ''}.`;
}

function awaitBounded(
  sweep: () => Promise<DesktopSweepReply>,
  waitMs: number
): Promise<DesktopSweepReply | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), waitMs);
  });
  return Promise.race([sweep(), late]).finally(() => clearTimeout(timer));
}

export const nightlySweep = (superpipe({})('neo.nightly.desktop.sweep') as PipelineAPI)
  .input(['sweep', 'waitMs'])
  .pipe(awaitBounded, ['sweep', 'waitMs'], 'reply')
  .pipe(nightlySweepLine, 'reply', 'line')
  .endAsync('line') as (sweep: () => Promise<DesktopSweepReply>, waitMs: number) => Promise<string>;
