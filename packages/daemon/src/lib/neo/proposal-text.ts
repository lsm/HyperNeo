import type { NeoSystemCard, NeoSystemCardCodes } from './pack-contract.ts';
import { neoStatusLine } from './status-codes.ts';

export const NEO_MATTER_PROPOSAL = 'matter-proposal';

const PROPOSAL_EN = {
  'question.proposalSourcePlan': '{request}\n\nSource plan: {plan}{apps}',
  'question.proposalNoSourcePlan': '{request}\n\nNo source plan.{apps}',
  'question.proposalSourcePlanApps':
    '{request}\n\nSource plan: {plan}\n\n🖥 {appNames}. The worker and its model will see everything these apps show, on every page.',
  'question.proposalNoSourcePlanApps':
    '{request}\n\nNo source plan.\n\n🖥 {appNames}. The worker and its model will see everything these apps show, on every page.',
} as const;

const line = (params: Record<string, string>) =>
  neoStatusLine(PROPOSAL_EN, [
    {
      code: `question.${params.plan ? 'proposalSourcePlan' : 'proposalNoSourcePlan'}${params.appNames ? 'Apps' : ''}`,
      params,
    },
  ]);

export function neoProposalCard(request: string, plan: string | null, appNames: string | null) {
  const params = {
    request,
    ...(plan ? { plan } : {}),
    ...(appNames ? { appNames } : { apps: '' }),
  };
  return { text: line(params).status, cause: NEO_MATTER_PROPOSAL, subject: { params } };
}

export const neoProposalCodes = ({ subject }: NeoSystemCard): NeoSystemCardCodes =>
  subject && 'params' in subject ? { textCodes: line(subject.params).statusCodes } : {};
