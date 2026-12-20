import type { JudgeInput } from '../../../src/lib/neo/packs/model-routing/judge.ts';

export const judgeMedium = async ({ ranking }: JudgeInput) => {
  const index = Math.max(
    ranking.ranked.findIndex((entry) => entry.line.effort === 'medium'),
    0
  );
  return {
    line: index + 1,
    reason: ranking.ranked[index]?.reason ?? 'Judged.',
    usage: { input: 0, output: 0 },
  };
};
