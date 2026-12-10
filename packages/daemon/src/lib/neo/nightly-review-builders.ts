import { findSameModel, type ModelInfo } from '@hyperneo/shared';
import type { ProviderUsageResult } from '@hyperneo/shared/provider';
import {
  NEO_REPLY_CHAR_LIMIT,
  NEO_REPLY_FIELD_LIMIT,
  neoCharCount,
  type NeoPublicationInput,
} from '@hyperneo/shared/types/neo-publication';
import { neoDerivedId } from './derived-id.ts';
import { memoryReviewDate, memoryReviewStart } from './memory-review.ts';
import type { CardLocale } from './preference-value-text.ts';
import { neoStatusLine } from './status-codes.ts';

type Candidate = Pick<ModelInfo, 'id' | 'alias' | 'provider' | 'available'>;
type ProviderFacts = { healthy: boolean; limitedUntil?: number; usage?: ProviderUsageResult };
type ModelRef = { model: string; provider: string };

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

const REPORT_SECTIONS = ['done', 'moved', 'couldNotMove', 'stillStuck', 'suspicious'] as const;
type Summaries = Partial<Record<(typeof REPORT_SECTIONS)[number], string>>;

const REPORT_TEXT: Record<CardLocale, Readonly<Record<string, string>>> = {
  en: {
    title: 'Morning review · {date}',
    section: '- {label}: {text}',
    empty: 'Nothing for',
    separator: '; ',
    done: 'Done',
    moved: 'Was stuck, now moving',
    couldNotMove: 'Could not move',
    stillStuck: 'Still stuck',
    suspicious: 'Suspicious',
    different_provider: 'Model: {provider} / {model} (a different provider from Neo)',
    different_model: 'Model: {provider} / {model} (a different model from Neo)',
    same_model: 'Model: {provider} / {model} (the same model as Neo; no other was available)',
    window: 'Covers {from} 03:00 to {until} 03:00 Eastern.',
    earlier: 'Also covers {from} 03:00 to {until} 03:00 Eastern, which no earlier review finished.',
  },
  'zh-Hans': {
    title: '早间回顾 · {date}',
    section: '- {label}：{text}',
    empty: '这些没有内容',
    separator: '、',
    done: '做完了',
    moved: '卡住后推进了',
    couldNotMove: '没能推进',
    stillStuck: '还卡着',
    suspicious: '可疑',
    different_provider: '模型：{provider} / {model}（和 Neo 用的不是同一家）',
    different_model: '模型：{provider} / {model}（和 Neo 用的不是同一个模型）',
    same_model: '模型：{provider} / {model}（和 Neo 用的是同一个模型，没有别的可用）',
    window: '回顾的时间：美东时间 {from} 03:00 到 {until} 03:00。',
    earlier: '也补上了之前没回顾完的：美东时间 {from} 03:00 到 {until} 03:00。',
  },
};

export function admitNightlySummaries(
  summaries: Summaries
):
  | { value: Summaries }
  | { reason: { accepted: false; reason: 'report_too_long'; detail: string } } {
  const length = neoCharCount(Object.values(summaries).join(''));
  return length > NEO_REPLY_CHAR_LIMIT
    ? {
        reason: {
          accepted: false,
          reason: 'report_too_long',
          detail: `The summaries total ${length} characters; keep them within ${NEO_REPLY_CHAR_LIMIT} together. Write one or two plain sentences for each category, move the rest to details and call memory.review.done again.`,
        },
      }
    : { value: summaries };
}

export function buildNightlyReport(
  conversationId: string,
  {
    window,
    selection,
    earlierFrom,
  }: {
    window: ReturnType<typeof nightlyReviewWindow>;
    selection: NonNullable<ReturnType<typeof selectNightlyModel>>;
    earlierFrom?: number;
  },
  summaries: Summaries,
  details: string,
  locale: CardLocale
) {
  const say = (code: string, params: Record<string, string> = {}) =>
    neoStatusLine(REPORT_TEXT[locale], [{ code, params }]).status;
  const range = (code: string, from: number, until: number) =>
    say(code, {
      from: memoryReviewDate(new Date(from)),
      until: memoryReviewDate(new Date(until)),
    });
  const textOf = (key: (typeof REPORT_SECTIONS)[number]) =>
    summaries[key]?.trim().replace(/\s+/g, ' ');
  const empty = REPORT_SECTIONS.filter((key) => !textOf(key));
  const sections = [
    ...REPORT_SECTIONS.flatMap((key) => {
      const text = textOf(key);
      return text ? [say('section', { label: say(key), text })] : [];
    }),
    ...(empty.length
      ? [
          say('section', {
            label: say('empty'),
            text: empty.map((key) => say(key)).join(say('separator')),
          }),
        ]
      : []),
  ].join('\n');
  const title = say('title', { date: window.date });
  const model = say(selection.reason, { provider: selection.provider, model: selection.model });
  const shortText = [title, sections, model].join('\n\n');
  const findings = [
    range('window', window.from, window.until),
    ...(earlierFrom === undefined ? [] : [range('earlier', earlierFrom, window.from)]),
    ...(details.trim() ? [details.trim()] : []),
  ].join('\n\n');
  const fullText = details.trim() ? findings : shortText;
  const publication: NeoPublicationInput = {
    conversationId,
    publicationId: neoDerivedId(
      JSON.stringify(['neo.nightly.report', conversationId, window.date])
    ),
    shortText,
    fullText,
    ...(fullText.length > NEO_REPLY_FIELD_LIMIT ? { deliverable: true as const } : {}),
    links: [],
  };
  return {
    publication,
    filename: `${window.date}.md`,
    markdown: `${[`# ${title}`, sections, model, findings].join('\n\n')}\n`,
  };
}
