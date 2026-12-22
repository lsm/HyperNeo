import { matterText } from './matter-operation.ts';
import { findNeoMatterByKey, proposalQuestionId, requireAcceptedAsk } from './proposal.ts';
import type { NeoPack } from './pack-contract.ts';
import type { SessionGoal, SessionGoalDraft } from '@hyperneo/shared/types/session-goal';
import type { NeoMatterRepository } from '../../storage/repositories/neo-matter-repository.ts';

const settling = new Map<string, string | null>();
export const MATTER_SETTLING =
  'matter_settling: this matter is being settled. Read it again before retrying.';

export const goalIsSettling = (goalId: string) => Array.from(settling.values()).includes(goalId);

export async function withMatterSettlement<T>(
  store: NeoMatterRepository,
  matterId: string,
  settle: () => Promise<T>
): Promise<T | { ok: false; reason: string }> {
  if (settling.has(matterId)) return { ok: false, reason: MATTER_SETTLING };
  settling.set(matterId, null);
  try {
    const matter = await store.read('getMatter', matterId);
    settling.set(matterId, matter?.goalId ?? null);
    return await settle();
  } finally {
    settling.delete(matterId);
  }
}

export class NeoGoalAskLink {
  constructor(
    private readonly matters: NeoMatterRepository,
    private readonly neoSession: (owner: string) => string | undefined = (owner) =>
      owner.startsWith('neo:') ? owner : undefined,
    private readonly packs: () => readonly Pick<NeoPack, 'matterKey'>[] = () => []
  ) {}

  newMatterProblem(
    id: string,
    owner: string,
    draft: Pick<SessionGoalDraft, 'title' | 'doneTest'>
  ): { reason: string; goalId?: string } | null {
    if (owner !== this.neoSession(owner)) return { reason: 'neo_owner_required' };
    const matter = this.matters.getMatter(id);
    if (matter)
      return {
        reason: 'matter_taken: choose a new matter or open the existing goal.',
        goalId: matter.sessionId === owner ? (matter.goalId ?? undefined) : undefined,
      };
    const text = matterText.safeParse({ title: draft.title, request: draft.doneTest });
    if (!text.success)
      return {
        reason:
          'invalid_matter: provide a title of up to 200 characters and a done test of up to 4000.',
      };
    const existing = findNeoMatterByKey(
      { ...text.data, projectId: null },
      [
        ...this.matters.listOpenMatters().filter((item) => item.sessionId === owner),
        ...this.matters.matterProposals.listPendingMatterProposals(owner),
      ],
      this.packs()
    );
    return existing
      ? { reason: `ask_open: "${existing.matter.title}" already covers this work.` }
      : null;
  }

  openGoalMatter(id: string, goal: SessionGoal) {
    const { ownerSessionId: sessionId, id: goalId, title, doneTest: request, createdAt } = goal;
    if (this.newMatterProblem(id, sessionId, goal)) throw new Error('The goal destination changed');
    this.matters.openMatter({
      id,
      sessionId,
      goalId,
      ...matterText.parse({ title, request }),
      createdAt,
      projectId: null,
      originMessageId: null,
    });
  }

  goalAskProblem(askId: string, owner: string): { reason: string; goalId?: string } | null {
    const ask = this.matters.getMatter(askId);
    if (!ask || ask.sessionId !== this.neoSession(owner))
      return { reason: 'ask_not_found: no such ask of this Neo.' };
    if (ask.status !== 'open') return { reason: `ask_settled: this ask is ${ask.status}.` };
    if (settling.has(askId)) return { reason: MATTER_SETTLING };
    if (ask.goalId)
      return { reason: 'ask_has_goal: this ask already belongs to a goal.', goalId: ask.goalId };
    const questions = this.matters.gateQuestions(ask);
    const approval = requireAcceptedAsk(
      ask,
      questions.find((question) => question.id === proposalQuestionId(ask.id)) ?? null,
      questions,
      this.matters.listTodos(ask.id)
    );
    return 'reason' in approval ? { reason: approval.reason.reason } : null;
  }

  linkAsk(askId: string, goalId: string, owner: string): void {
    if (
      this.goalAskProblem(askId, owner) ||
      !this.matters.linkMatterGoal(askId, goalId, Date.now())
    )
      throw new Error('The ask changed before the goal was created');
  }
}
