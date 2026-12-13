import type {
  NeoLine,
  NeoLineRanking,
  NeoLineScope,
  NeoPack,
  NeoPackBrief,
} from './pack-contract.ts';

export function neoEnabledPacks(
  settings: { packs?: string[] } | undefined,
  defaults: readonly string[]
): string[] {
  return [...(settings?.packs ?? defaults)];
}

export function neoPackBriefs(
  enabled: readonly string[],
  installed: readonly NeoPackBrief[]
): NeoPackBrief[] {
  const seen = new Set<string>();
  return installed.filter((brief) => {
    if (seen.has(brief.id) || (!brief.alwaysEnabled && !enabled.includes(brief.id))) return false;
    seen.add(brief.id);
    return true;
  });
}

export function neoPacks(input: {
  builtins: readonly NeoPack[];
  filePacks: readonly NeoPack[];
  enabled: readonly string[];
}): NeoPack[] {
  const seen = new Set<string>();
  return [...input.builtins, ...input.filePacks].filter((pack) => {
    if (seen.has(pack.id) || (!pack.alwaysEnabled && !input.enabled.includes(pack.id)))
      return false;
    seen.add(pack.id);
    return true;
  });
}

export function refuseSecondLineRanker(
  enabled: readonly string[],
  installed: readonly NeoPack[]
): string | null {
  const rankers = neoPacks({ builtins: installed, filePacks: [], enabled })
    .filter((pack) => pack.rankLines)
    .map((pack) => pack.id);
  return rankers.length > 1
    ? `Only one enabled pack may rank model lines, but ${rankers.join(' and ')} both do.`
    : null;
}

export async function chooseLine(
  packs: readonly NeoPack[],
  kind: string,
  candidates: readonly NeoLine[],
  scope: NeoLineScope
): Promise<NeoLineRanking> {
  const ranker = packs.find((pack) => pack.rankLines);
  if (ranker?.rankLines) return ranker.rankLines(kind, candidates, scope);
  return { ranked: candidates.map((line) => ({ line })), skipped: [], exhausted: false };
}

export const neoTodoRouting = (
  packs: readonly NeoPack[],
  input: Parameters<NonNullable<NeoPack['routingFor']>>[0]
) => packs.find((pack) => pack.routingFor)?.routingFor?.(input) ?? null;
