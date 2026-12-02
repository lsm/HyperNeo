import superpipe, { type PipelineAPI } from 'superpipe';
import { assessLimitError, type LimitErrorAssessment } from '@hyperneo/shared/provider/limit-error';
import type { DriverHealth } from '@hyperneo/shared/types/settings';

export type DriverLimitAssessment = LimitErrorAssessment & { text: string };
export type DriverLimitText = { text: string; at: number };
export type DriverLimitRecorder = (said: DriverLimitText) => Promise<void>;

export function usageLimitReset(text: string, at: number): number | null {
  const assessment = assessLimitError({ rawText: text }, at);
  return assessment.isLimit ? assessment.resetAtMs : null;
}

export function planDriverLimit(
  health: DriverHealth | undefined,
  assessment: DriverLimitAssessment,
  now: number
): DriverHealth | null {
  const until = assessment.isLimit ? assessment.resetAtMs : null;
  if (until === null || until <= now || (health?.limitedUntil ?? 0) >= until) return null;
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
  saveAll(health: Record<string, DriverHealth>): Promise<void>;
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
        return Object.fromEntries(
          deps.ids.flatMap((id) => {
            const planned = planDriverLimit(health[id], assessment, now);
            return planned ? [[id, planned] as const] : [];
          })
        );
      },
      'assessment',
      'planned'
    )
    .pipe(
      async (planned: Record<string, DriverHealth>) => {
        if (Object.keys(planned).length) await deps.saveAll(planned);
      },
      'planned',
      'saved'
    )
    .endAsync() as DriverLimitRecorder;
}
