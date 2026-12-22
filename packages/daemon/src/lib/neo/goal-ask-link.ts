import { proposalQuestionId, requireAcceptedAsk } from './proposal.ts';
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
    private readonly matters: Pick<
      NeoMatterRepository,
      'getMatter' | 'linkMatterGoal' | 'gateQuestions' | 'listTodos'
    >,
    private readonly neoSession: (owner: string) => string | undefined = (owner) =>
      owner.startsWith('neo:') ? owner : undefined
  ) {}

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
