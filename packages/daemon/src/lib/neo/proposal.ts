import type { NeoAsk, NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { neoDerivedId } from './derived-id.ts';
import type { NeoPack } from './pack-contract.ts';

export const proposalQuestionId = (askId: string) => neoDerivedId(`neo-proposal:${askId}`);

export const isHumanWorkDecision = (question: NeoQuestion) =>
  (question.askId !== undefined && question.id === proposalQuestionId(question.askId)) ||
  question.cause === 'relay-session-proposal';

export const hasPendingTodoDecision = (questions: readonly NeoQuestion[], todoId: string) =>
  questions.some(
    (question) =>
      question.state === 'open' && question.todoId === todoId && isHumanWorkDecision(question)
  );

export function requireAcceptedAsk(
  ask: NeoAsk,
  proposal: NeoQuestion | null,
  questions: readonly NeoQuestion[],
  todos: readonly NeoTodo[]
): { value: NeoAsk } | { reason: { ok: false; reason: string } } {
  const pendingProposal =
    proposal &&
    (proposal.state !== 'answered' ||
      proposal.answer !== 'yes' ||
      proposal.answeredBy !== 'button');
  const pendingSessionQuestion =
    ask.originMessageId?.endsWith(':relay-pending') ||
    questions.some(
      (question) =>
        question.cause === 'relay-session-proposal' &&
        (question.state !== 'answered' || question.answeredBy !== 'button')
    );
  const sessionRequest = todos.some((todo) => typeof todo.named?.requestFrom === 'string');
  if (!(pendingProposal || pendingSessionQuestion || sessionRequest)) return { value: ask };
  return { reason: { ok: false, reason: notAcceptedReason(pendingProposal ? proposal : null) } };
}

export function requireNeoTodoAddAsk(
  ask: NeoAsk | null,
  byAskId = false
): { value: NeoAsk } | { reason: { ok: false; reason: string } } {
  if (!ask) return { reason: { ok: false, reason: 'not_found: no such ask.' } };
  if (ask.status !== 'open')
    return {
      reason: {
        ok: false,
        reason: `ask_settled: this ask is ${ask.status}; the todo was not added. ${byAskId ? 'Pass the human message input without askId to open a new ask, or use' : 'Use'} neo.matter.propose with a new title.`,
      },
    };
  return { value: ask };
}

export function notAcceptedReason(proposal: NeoQuestion | null): string {
  return proposal?.state === 'open'
    ? `ask_not_accepted: the human has not said yes on this ask's card (question ${proposal.id}). Wait for that answer; do not open another card asking for approval.`
    : 'ask_not_accepted: human approval is required before starting work.';
}

export const proposalCardRecord = (questionId: string) =>
  `proposal_card: the human now sees a yes/no card for this proposal (question ${questionId}). Add todos after the human answers yes; do not open another card asking for approval.`;

export type NeoMatterProposalDraft = Pick<
  NeoAsk,
  'projectId' | 'title' | 'topic' | 'request' | 'desktopApps'
> & { goalId: string | null; sourcePlan: string | null };

export type NeoMatterKey = (
  draft: Pick<NeoAsk, 'title' | 'request' | 'projectId'>
) => string | null;

export function neoMatterKey(packs: readonly Pick<NeoPack, 'matterKey'>[]): NeoMatterKey {
  const keys = packs.flatMap((pack) => (pack.matterKey ? [pack.matterKey()] : []));
  return (draft) => keys.map((key) => key(draft)).find(Boolean) ?? null;
}

export function findNeoMatterByKey<
  T extends Pick<NeoAsk, 'title' | 'request' | 'projectId' | 'createdAt'>,
>(
  draft: Pick<NeoAsk, 'title' | 'request' | 'projectId'>,
  open: readonly T[],
  packs: readonly Pick<NeoPack, 'matterKey'>[]
): { matter: T; key: string } | null {
  const matterKey = neoMatterKey(packs);
  const key = matterKey(draft);
  const [matter] = key
    ? open
        .filter((candidate) => matterKey(candidate) === key)
        .sort((left, right) => left.createdAt - right.createdAt)
    : [];
  return key && matter ? { matter, key } : null;
}

type ProposalCandidate = {
  id: string;
  title: string;
  goalId: string | null;
  key: string | null;
  originMessageId?: string | null;
};

export function planNeoProposalYes(
  facts: {
    projectExists: boolean;
    goalExists: boolean;
    matterKey: string | null;
    openMatters: readonly ProposalCandidate[];
    pendingProposals: readonly ProposalCandidate[];
  },
  draft: NeoMatterProposalDraft & { questionId: string; sessionId: string }
) {
  const {
    questionId,
    sessionId,
    projectId,
    goalId,
    title,
    topic,
    request,
    sourcePlan,
    desktopApps,
  } = draft;
  if (projectId && !facts.projectExists)
    return { reason: `proposal_stale: unknown_project: no project ${projectId}.` };
  if (goalId && !facts.goalExists)
    return { reason: `proposal_stale: goal_not_found: no goal ${goalId}.` };
  const conflicts = (candidate: ProposalCandidate) =>
    (candidate.originMessageId == null &&
      candidate.title === title &&
      candidate.goalId === goalId) ||
    (facts.matterKey !== null && candidate.key === facts.matterKey);
  const conflict =
    facts.openMatters.find(conflicts) ??
    facts.pendingProposals.find((candidate) => candidate.id !== questionId && conflicts(candidate));
  if (conflict)
    return {
      reason: `proposal_stale: ask_open: "${conflict.title}" (${conflict.id}) is already open.`,
    };
  return {
    value: {
      sessionId,
      projectId,
      goalId,
      title,
      topic,
      request,
      sourcePlan,
      ...(desktopApps ? { desktopApps } : {}),
      originMessageId: null,
    },
  };
}
