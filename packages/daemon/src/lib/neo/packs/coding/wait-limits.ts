import type { Database } from '../../../../storage/sqlite-compat.ts';
import type { NeoPackPreferenceDeclaration } from '../../pack-contract.ts';
import type { CodingPrState } from './pr-ledger.ts';
import { codingRepoValue } from './stage-preferences.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const WAITS = {
  ci: { en: 'Waiting for CI', zh: '等待 CI', value: 45, unit: MINUTE },
  review: { en: 'Waiting for the review bot', zh: '等待审查机器人', value: 2, unit: HOUR },
  crossReview: {
    en: 'Waiting for a cross-model review',
    zh: '等待跨模型审查',
    value: 1,
    unit: HOUR,
  },
  human: {
    en: 'Waiting for human review or sign-off',
    zh: '等待人工审查或批准',
    value: 24,
    unit: HOUR,
  },
  author: {
    en: "The author's turn: requested changes, failing CI or conflicts",
    zh: '轮到作者：要求修改、CI 失败或有冲突',
    value: 20,
    unit: MINUTE,
  },
  draft: { en: 'A draft without a push', zh: '草稿没有新推送', value: 24, unit: HOUR },
} as const;

type CodingWait = keyof typeof WAITS;
export type CodingWaitLimits = Record<CodingWait, number>;

const STATE_WAITS: Partial<Record<CodingPrState, CodingWait>> = {
  draft: 'draft',
  waiting_ci: 'ci',
  approved_pending: 'ci',
  waiting_review: 'review',
  waiting_cross_review: 'crossReview',
  waiting_human: 'human',
  changes_requested: 'author',
  failing: 'author',
  dirty: 'author',
  approved_green: 'author',
};

export const codingPrWait = (
  state: CodingPrState | null,
  mergeBy?: 'owner' | 'daemon'
): CodingWait | null =>
  state === null || (state === 'approved_green' && mergeBy === 'daemon')
    ? null
    : (STATE_WAITS[state] ?? null);

export const CODING_WAIT_PREFERENCES: Record<string, NeoPackPreferenceDeclaration> =
  Object.fromEntries(
    Object.entries(WAITS).map(([wait, { en, zh, value, unit }]) => {
      const units = unit === HOUR ? { en: 'hours', zh: '小时' } : { en: 'minutes', zh: '分钟' };
      return [
        `wait.${wait}`,
        {
          label: { en: `${en} (${units.en})`, 'zh-Hans': `${zh}（${units.zh}）` },
          valueLabels: {},
          scope: 'repo',
          type: { kind: 'number', min: 1, max: 720 },
          default: value,
          question: {
            en: `${en}: how many ${units.en} before a reminder?`,
            'zh-Hans': `${zh}：多少${units.zh}后提醒？`,
          },
          ask: `${en}: after how many ${units.en} should a reminder go out?`,
        },
      ];
    })
  );

export const readCodingWaitLimits = (db: Database, repo: string): CodingWaitLimits =>
  Object.fromEntries(
    Object.entries(WAITS).map(([wait, { value, unit }]) => {
      const saved = codingRepoValue(db, repo, `wait.${wait}`);
      return [wait, (typeof saved === 'number' ? saved : value) * unit];
    })
  ) as CodingWaitLimits;

export function codingWaited(ms: number): string {
  const hours = Math.floor(ms / HOUR);
  if (hours >= 24) return `${Math.floor(hours / 24)} d ${hours % 24} h`;
  return hours ? `${hours} h` : `${Math.floor(ms / MINUTE)} min`;
}
