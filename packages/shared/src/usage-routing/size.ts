import type { ModelInfo } from '../models.ts';
import { boundedEffort, type RankInput } from './rank.ts';

export type ModelTier = { provider: string; model: string; tier: NonNullable<ModelInfo['tier']> };
type Model = Pick<ModelInfo, 'provider' | 'id' | 'tier' | 'effortLevels' | 'codexReasoning'> & {
  alias?: string;
  daemon?: string;
  external?: boolean;
  selector?: string;
};
export type Choice = RankInput & {
  models: readonly Model[];
  tiers?: readonly (ModelTier & { id?: string })[];
  checks?: ReadonlyMap<string, boolean>;
  retainAlternatives?: boolean;
};
export function fitCandidate(line: Choice['candidates'][number], input: Choice) {
  const rules = input.prefs.rules;
  if (!rules.some((rule) => rule.minEffort || rule.maxEffort)) return line;
  const model = input.models.find(
    (m) => m.provider === line.provider && m.id === line.model && m.daemon === line.daemon
  );
  const effort = boundedEffort(line, rules, model?.effortLevels ?? model?.codexReasoning?.levels);
  return { ...line, effort };
}
