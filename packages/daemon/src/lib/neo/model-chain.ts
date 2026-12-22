import type { NeoModelPreference } from '@hyperneo/shared/types/settings';

type ModelPair = { model: string; provider: string };
type Fallback = NonNullable<NeoModelPreference['fallbacks']>[number];

const sameModel = (a: ModelPair, b: ModelPair) => a.model === b.model && a.provider === b.provider;

function withoutRepeats(primary: ModelPair, fallbacks: readonly Fallback[]): Fallback[] {
  const seen: ModelPair[] = [primary];
  return fallbacks.filter((entry) => {
    if (seen.some((at) => sameModel(at, entry))) return false;
    seen.push(entry);
    return true;
  });
}

export function planNeoModelChain(
  saved: NeoModelPreference | undefined,
  write: NeoModelPreference
): NeoModelPreference {
  const { fallbacks: given, ...primary } = write;
  if (given !== undefined) return { ...primary, fallbacks: withoutRepeats(primary, given) };
  if (!saved?.fallbacks) return primary;
  const { fallbacks: kept, ...previous } = saved;
  const swapped = kept.map((entry) => (sameModel(entry, primary) ? previous : entry));
  return { ...primary, fallbacks: withoutRepeats(primary, swapped) };
}
