import type { NeoStatusCode } from '@hyperneo/shared/types/neo-ask';
import { neoStatusLine } from '../../status-codes.ts';
import type { CodingDaemonMergeFacts } from './daemon-merge-gates.ts';
import type { CodingMergePolicy } from './pr-ledger.ts';
import { codingReviewMatches } from './review.ts';
import { codingReviewerPolicy } from './stage-facts.ts';

const SIGNOFF_REVIEW_EN = {
  'question.planSignoffBotApproved': ' Review bot {bot} approved this commit{engine}',
  'question.planSignoffBotChanges': ' Review bot {bot} requested changes on this commit{engine}',
  'question.planSignoffBotNone': ' No review bot verdict on this commit',
  'question.planSignoffCrossPass': 'cross-model review by {by} passed',
  'question.planSignoffCrossFail': 'cross-model review by {by} failed',
  'question.planSignoffCrossInconclusive': 'cross-model review by {by} was inconclusive',
  'question.planSignoffUnknownPass': 'review by {by} passed, cross-model unknown',
  'question.planSignoffUnknownFail': 'review by {by} failed, cross-model unknown',
  'question.planSignoffUnknownInconclusive': 'review by {by} was inconclusive, cross-model unknown',
  'question.planSignoffCrossNone': 'no cross-model review on this commit',
  'question.planSignoffCiGreen': 'required checks pass ({checks}).',
  'question.planSignoffCiNotGreen': 'required checks are not green ({checks}).',
  'question.planSignoffCiNone': 'no required checks.',
} as const;

const CROSS = { pass: 'Pass', fail: 'Fail', inconclusive: 'Inconclusive' } as const;

const engine = (body = '') => {
  const match = /Engine `([^`\n]+)`(?: \(([^()\n]+)\))?/.exec(body);
  return match ? ` (${[match[1], match[2]].filter(Boolean).join(', ')})` : '';
};

export function codingSignoffReview(
  facts: Extract<CodingDaemonMergeFacts, { ok: true }>,
  policy: Pick<CodingMergePolicy, 'reviewBot'>
) {
  const bot = facts.reviews
    .filter(
      (review) =>
        review.head === facts.head &&
        codingReviewMatches(review, policy.reviewBot) &&
        !['COMMENTED', 'PENDING'].includes(review.state)
    )
    .at(-1);
  const recorded = (facts.stageFacts ?? []).flatMap((fact) => {
    if (fact.stage !== 'review' || fact.head !== facts.head || fact.actor.kind !== 'agent')
      return [];
    const { qualifies, reason } = codingReviewerPolicy(true, facts.body ?? '', fact.actor);
    return reason === 'same_model'
      ? []
      : [{ kind: qualifies ? 'Cross' : 'Unknown', verdict: fact.verdict, by: fact.actor.model }];
  });
  const cross = recorded.findLast(({ kind }) => kind === 'Cross') ?? recorded.at(-1);
  const { requiredCi } = facts;
  const codes: NeoStatusCode[] = [
    bot && ['APPROVED', 'CHANGES_REQUESTED'].includes(bot.state)
      ? {
          code: `question.planSignoffBot${bot.state === 'APPROVED' ? 'Approved' : 'Changes'}`,
          params: { bot: bot.login.replace(/\[bot\]$/i, ''), engine: engine(bot.body) },
        }
      : { code: 'question.planSignoffBotNone', params: {} },
    cross
      ? {
          code: `question.planSignoff${cross.kind}${CROSS[cross.verdict]}`,
          params: { by: cross.by },
        }
      : { code: 'question.planSignoffCrossNone', params: {} },
    requiredCi.head !== facts.head || !requiredCi.green
      ? { code: 'question.planSignoffCiNotGreen', params: { checks: String(requiredCi.count) } }
      : requiredCi.count
        ? { code: 'question.planSignoffCiGreen', params: { checks: String(requiredCi.count) } }
        : { code: 'question.planSignoffCiNone', params: {} },
  ];
  return neoStatusLine(SIGNOFF_REVIEW_EN, codes);
}
