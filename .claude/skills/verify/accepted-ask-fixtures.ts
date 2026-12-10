import assert from 'node:assert/strict';
import { approveMatter } from '../../../packages/daemon/tests/unit/helpers/approved-matter.ts';
import type { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';

export function seedHistoricalAsk(
  store: NeoAskTodoRepository,
  sessionId: string,
  input: { title: string; request: string; goalId?: string | null; projectId?: string | null }
) {
  const prior = store.findMatter(sessionId, null, input.title, input.goalId ?? null);
  if (prior) return prior;
  return approveMatter(store, store.openMatter({ id: crypto.randomUUID(), sessionId, projectId: input.projectId ?? null, goalId: input.goalId ?? null, originMessageId: null, title: input.title, request: input.request, createdAt: Date.now() }));
}

export async function approveStandaloneProposal(
  store: NeoAskTodoRepository,
  receipt: { ok: boolean; proposal?: { questionId: string } },
  pressYes: (questionId: string) => Promise<{ ok: boolean; reason?: string }> = async (questionId) => {
    const question = store.getQuestion(questionId);
    assert(question, 'Expected an open proposal');
    const answered = store.answerQuestionWithPlanGuard(question, 'yes', 'button', Date.now());
    return typeof answered === 'string' ? { ok: false, reason: answered } : { ok: answered !== null };
  }
) {
  const questionId = receipt.proposal?.questionId;
  assert(receipt.ok && questionId, JSON.stringify(receipt));
  const answer = await pressYes(questionId);
  assert(answer.ok, JSON.stringify(answer));
  const matter = store.getMatter(store.matterProposals.getMatterProposal(questionId)?.matterId ?? undefined);
  assert(matter, 'Expected a matter after the proposal was approved');
  return matter;
}
