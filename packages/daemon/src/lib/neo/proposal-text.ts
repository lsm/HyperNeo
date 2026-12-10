import type { NeoSystemCard, NeoSystemCardCodes } from './pack-contract.ts';
import { neoStatusLine } from './status-codes.ts';

export const NEO_MATTER_PROPOSAL = 'matter-proposal';

const PROPOSAL_EN = {
  'question.proposalSourcePlan': '{request}\n\nSource plan: {plan}{apps}',
  'question.proposalNoSourcePlan': '{request}\n\nNo source plan.{apps}',
} as const;

const line = (params: Record<string, string>) =>
  neoStatusLine(PROPOSAL_EN, [
    { code: params.plan ? 'question.proposalSourcePlan' : 'question.proposalNoSourcePlan', params },
  ]);

export function neoProposalCard(request: string, plan: string | null, appsLine: string | null) {
  const params = {
    request,
    ...(plan ? { plan } : {}),
    apps: appsLine ? `\n\n${appsLine}` : '',
  };
  return { text: line(params).status, cause: NEO_MATTER_PROPOSAL, subject: { params } };
}

export const neoProposalCodes = ({ subject }: NeoSystemCard): NeoSystemCardCodes =>
  subject && 'params' in subject ? { textCodes: line(subject.params).statusCodes } : {};
