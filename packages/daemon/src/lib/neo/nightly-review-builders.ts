import { findSameModel, type ModelInfo } from '@hyperneo/shared';
import type { ProviderUsageResult } from '@hyperneo/shared/provider';
import type { NeoPublicationInput } from '@hyperneo/shared/types/neo-publication';
import { neoDerivedId } from './derived-id.ts';
import { memoryReviewDate, memoryReviewStart } from './memory-review.ts';

type Candidate = Pick<ModelInfo, 'id' | 'alias' | 'provider' | 'available'>;
type ProviderFacts = { healthy: boolean; limitedUntil?: number; usage?: ProviderUsageResult };
type ModelRef = { model: string; provider: string };

const modelReasons = {
  different_provider: 'different provider from Neo',
  different_model: 'different model from Neo',
  same_model: 'same model as Neo, the only eligible option',
};

function providerCanRun(facts: ProviderFacts | undefined, now: number): boolean {
  if (!facts?.healthy || (facts.limitedUntil ?? 0) > now) return false;
  const usage = facts.usage;
  return (
    !usage?.supported ||
    !usage.windows.some(
      (window) =>
        window.used >= window.limit &&
        (window.resetAt === null || !(Date.parse(window.resetAt) <= now))
    )
  );
}

export function selectNightlyModel(
  neo: ModelRef,
  configured: readonly Candidate[],
  providers: ReadonlyMap<string, ProviderFacts | undefined>,
  now: number
) {
  const eligible = configured.filter(
    (candidate) => candidate.available && providerCanRun(providers.get(candidate.provider), now)
  );
  const same = findSameModel(eligible, neo);
  const alternateProvider = eligible.find((model) => model.provider !== neo.provider);
  if (alternateProvider) {
    return {
      model: alternateProvider.id,
      provider: alternateProvider.provider,
      reason: 'different_provider' as const,
    };
  }
  const alternateModel = eligible.find((model) => model !== same);
  if (alternateModel) {
    return {
      model: alternateModel.id,
      provider: alternateModel.provider,
      reason: 'different_model' as const,
    };
  }
  return same ? { model: same.id, provider: same.provider, reason: 'same_model' as const } : null;
}

export function nightlyReviewWindow(now: Date) {
  const date = memoryReviewDate(now);
  const today = new Date(`${date}T00:00:00Z`);
  const yesterday = new Date(today);
  yesterday.setUTCDate(yesterday.getUTCDate() - 1);
  return { date, from: memoryReviewStart(yesterday), until: memoryReviewStart(today) };
}

const reportSections = {
  done: 'Done',
  moved: 'Stuck, then moved',
  couldNotMove: 'Couldn’t move',
  stillStuck: 'Still stuck',
  suspicious: 'Suspicious actions',
};

export function buildNightlyReport(
  conversationId: string,
  window: ReturnType<typeof nightlyReviewWindow>,
  selection: NonNullable<ReturnType<typeof selectNightlyModel>>,
  summaries: Partial<Record<keyof typeof reportSections, string>>,
  details: string
) {
  const title = `Morning review · ${window.date}`;
  const model = `Model: ${selection.provider} / ${selection.model} (${modelReasons[selection.reason]})`;
  const entries = Object.entries(reportSections).map(
    ([key, label]) =>
      `- ${label} — ${summaries[key as keyof typeof reportSections]?.trim() || 'None'}`
  );
  const summary = [title, model, '', ...entries].join('\n');
  const publication: NeoPublicationInput = {
    conversationId,
    publicationId: neoDerivedId(
      JSON.stringify(['neo.nightly.report', conversationId, window.date])
    ),
    shortText: summary,
    fullText: summary,
    links: [],
  };
  const range = `Window: ${memoryReviewDate(new Date(window.from))} at 03:00 to ${window.date} at 03:00 Eastern`;
  return {
    publication,
    filename: `${window.date}.md`,
    markdown: [`# ${title}`, '', range, model, '', ...entries, '', details.trim(), ''].join('\n'),
  };
}
