import superpipe, { type PipelineAPI } from 'superpipe';
import type { DriverHealth } from '@hyperneo/shared/types/settings';
import type { Rejected, WorkAdapter } from './types.ts';

export type DriverLimitGateDeps = {
  read(): Promise<Record<string, DriverHealth>>;
  now(): number;
};

const MODEL_VERBS = [
  'start',
  'send',
  'steer',
  'queue',
  'compact',
  'remoteControl',
  'archive',
  'unarchive',
] as const;

export function admitDriverLimit(
  health: DriverHealth | undefined,
  now: number
): (Rejected & { retryAt: number }) | null {
  const until = health?.limitedUntil;
  return until !== undefined && until > now
    ? { ok: false, reason: 'usage_limited', detail: health!.reason, retryAt: until }
    : null;
}

const runGated = (superpipe({})('driver-limit-gate') as PipelineAPI)
  .input(['id', 'run', 'deps'])
  .pipe((deps: DriverLimitGateDeps) => deps.read(), 'deps', 'health')
  .pipe(
    (health: Record<string, DriverHealth>, id: string, deps: DriverLimitGateDeps) => {
      const refused = admitDriverLimit(health[id], deps.now());
      return refused ? { reason: refused } : { value: true };
    },
    ['health', 'id', 'deps'],
    'result:outcome'
  )
  .pipe((run: () => Promise<unknown>) => run(), 'run', 'outcome')
  .endAsync('outcome') as (
  id: string,
  run: () => Promise<unknown>,
  deps: DriverLimitGateDeps
) => Promise<unknown>;

export function gateLimitedDriver(adapter: WorkAdapter, deps: DriverLimitGateDeps): WorkAdapter {
  const gated: Record<string, unknown> = {};
  for (const verb of MODEL_VERBS) {
    const call = adapter[verb] as ((...args: unknown[]) => Promise<unknown>) | undefined;
    if (call)
      gated[verb] = (...args: unknown[]) =>
        runGated(adapter.id, () => call.apply(adapter, args), deps);
  }
  return { ...adapter, ...gated };
}
