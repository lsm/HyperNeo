import superpipe, { type PipelineAPI } from 'superpipe';
import { assessLimitError, type LimitErrorAssessment } from '@hyperneo/shared/provider/limit-error';
import type { DriverHealth } from '@hyperneo/shared/types/settings';

export type DriverLimitAssessment = LimitErrorAssessment & { text: string };
/** Provider text that may say a usage limit, and when the provider said it. */
export type DriverLimitText = { text: string; at: number };
export type DriverLimitRecorder = (said: DriverLimitText) => Promise<void>;

/** The reset instant a provider's limit text names, or null when it is not a limit with a reset. */
export function usageLimitReset(text: string, at: number): number | null {
  const assessment = assessLimitError({ rawText: text }, at);
  return assessment.isLimit ? assessment.resetAtMs : null;
}

/** New health for a driver whose provider refused on a usage limit; null leaves it unchanged. */
export function planDriverLimit(
  health: DriverHealth | undefined,
  assessment: DriverLimitAssessment,
  now: number
): DriverHealth | null {
  const until = assessment.isLimit ? assessment.resetAtMs : null;
  if (until === null || until <= now || health?.limitedUntil === until) return null;
  return {
    clientVersions: {},
    unverifiedVersion: false,
    ...health,
    checkedAt: health?.checkedAt ?? now,
    status: 'unavailable',
    reason: assessment.text.trim(),
    limitedUntil: until,
    since: health?.limitedUntil !== undefined && health.limitedUntil > now ? health.since : now,
  };
}

export function createDriverLimitRecorder(deps: {
  ids: readonly string[];
  now(): number;
  read(): Promise<Record<string, DriverHealth>>;
  save(id: string, health: DriverHealth): Promise<void>;
}): DriverLimitRecorder {
  return (superpipe({})('record-driver-limit') as PipelineAPI)
    .input('said')
    .pipe(
      (said: DriverLimitText) => ({
        ...assessLimitError({ rawText: said.text }, said.at),
        ...said,
      }),
      'said',
      'assessment'
    )
    .pipe(
      async (assessment: DriverLimitAssessment) => {
        const health = await deps.read();
        const now = deps.now();
        return deps.ids.flatMap((id) => {
          const planned = planDriverLimit(health[id], assessment, now);
          return planned ? [[id, planned] as const] : [];
        });
      },
      'assessment',
      'planned'
    )
    .pipe(
      async (planned: (readonly [string, DriverHealth])[]) => {
        for (const [id, health] of planned) await deps.save(id, health);
      },
      'planned',
      'saved'
    )
    .endAsync() as DriverLimitRecorder;
}
