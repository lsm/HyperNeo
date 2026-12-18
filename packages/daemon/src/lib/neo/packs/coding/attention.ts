import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoAttentionEvent, NeoAttentionKind } from '../../attention/decide.ts';
import type { NeoPack } from '../../pack-contract.ts';
import { STATE_TEXT } from './pr-sweep.ts';
import type { CodingTodoPrRepository } from './todo-prs.ts';

export type CodingAttend = (event: NeoAttentionEvent) => Promise<boolean>;

const told = {
  decide: () => 1 as const,
  render: ({ facts }: NeoAttentionEvent) => String(facts.text),
};

export const CODING_ATTENTION_KINDS: readonly NeoAttentionKind[] = [
  { id: 'coding.merge_held', ...told },
  { id: 'coding.plan_consent_unavailable', ...told },
  { id: 'coding.merge_failing', ...told, ladder: [4 * 3_600_000] },
  { id: 'coding.merge_confirmed', ...told, decide: () => 2 },
  { id: 'coding.github_budget', ...told },
  { id: 'coding.read_checkout_size', ...told, decide: () => 3 },
  { id: 'coding.pr_adrift', ...told, decide: () => 2 },
  { id: 'coding.issue_unclaimed', ...told, decide: () => 2 },
  { id: 'coding.pr_sweep', ...told, decide: () => 3 },
  { id: 'coding.review_after_approval', ...told, decide: () => 2 },
  {
    id: 'coding.idle_with_open_pr',
    chore: true,
    decide: () => 3,
    render: told.render,
    ladder: [4 * 3_600_000],
  },
  {
    id: 'coding.github_health',
    decide: () => 3,
    render: told.render,
    ladder: [24 * 3_600_000],
  },
];

type Waiting = Parameters<NonNullable<NonNullable<NeoPack['attention']>['scan']>>[1];
type OpenPrs = Awaited<ReturnType<CodingTodoPrRepository['readOpenLedger']>>;

function planIdlePrNotices(idle: Waiting, prs: OpenPrs): NeoAttentionEvent[] {
  return idle.flatMap(({ todo, facts }) => {
    const open = prs.filter(
      ({ todoId, state }) =>
        todoId === todo.id &&
        (state === 'changes_requested' || state === 'dirty' || state === 'failing')
    );
    if (!open.length) return [];
    const list = open
      .map((pr) => `${pr.url} (${(pr.state && STATE_TEXT[pr.state]) ?? pr.state ?? 'open'})`)
      .join(', ');
    const one = open.length === 1;
    return [
      {
        kind: 'coding.idle_with_open_pr',
        subject: { type: 'todo', id: todo.id },
        since: Math.max(facts.worker?.since ?? 0, ...open.map((pr) => pr.since ?? 0)),
        facts: {
          text: `Todo "${todo.title}" (${todo.id}) has an idle worker and ${one ? 'an open pull request' : 'open pull requests'}: ${list}. Continue its worker if ${one ? 'the pull request needs' : 'one needs'} work; otherwise it waits on review, CI or the merge.`,
        },
      },
    ];
  });
}

export const scanCodingIdleOpenPrs = (repo: Pick<CodingTodoPrRepository, 'readOpenLedger'>) =>
  (superpipe({ repo })('coding.scan-idle-open-prs') as PipelineAPI)
    .input(['now', 'waiting'])
    .pipe(
      (waiting: Waiting) => waiting.filter(({ facts }) => facts.worker?.status === 'idle'),
      'waiting',
      'idle'
    )
    .pipe(
      (repo: Pick<CodingTodoPrRepository, 'readOpenLedger'>, idle: Waiting) =>
        repo.readOpenLedger(idle.map(({ todo }) => todo.id)),
      ['repo', 'idle'],
      'prs'
    )
    .pipe(planIdlePrNotices, ['idle', 'prs'], 'notices')
    .endAsync('notices') as (now: number, waiting: Waiting) => Promise<NeoAttentionEvent[]>;

export const codingPrHeadEvent = (
  kind: string,
  pr: { url: string; head: string },
  since: number,
  text: string
): NeoAttentionEvent => ({
  kind,
  subject: { type: 'pr_head', id: `${pr.url}@${pr.head}` },
  since,
  facts: { text },
});
