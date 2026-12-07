import type { NeoAskTodoRepository } from '../../storage/repositories/neo-ask-todo-repository.ts';

export class NeoGoalAskLink {
  constructor(
    private readonly asks: NeoAskTodoRepository,
    private readonly neoSession: (owner: string) => string | undefined = (owner) =>
      owner.startsWith('neo:') ? owner : undefined
  ) {}

  goalAskProblem(askId: string, owner: string): string | null {
    const ask = this.asks.getMatter(askId);
    if (!ask || ask.sessionId !== this.neoSession(owner))
      return 'ask_not_found: no such ask of this Neo.';
    if (ask.status !== 'open') return `ask_settled: this ask is ${ask.status}.`;
    return ask.goalId ? 'ask_has_goal: this ask already belongs to a goal.' : null;
  }

  linkAsk(askId: string, goalId: string, owner: string): void {
    if (this.goalAskProblem(askId, owner) || !this.asks.linkMatterGoal(askId, goalId, Date.now()))
      throw new Error('The ask changed before the goal was created');
  }
}
