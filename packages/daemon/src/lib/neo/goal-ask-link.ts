import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { NeoAsk, NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import { homeConfirmationOption } from './home/confirmation.ts';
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

type GoalOutcome = Pick<SessionGoalDraft, 'title' | 'doneTest' | 'mandateRef' | 'mandateRev'> &
  Pick<SessionGoal, 'stepLimit'>;

const preview = z.object({
  destination: z.object({ kind: z.literal('existing'), matterId: z.string() }),
  fields: z.object({
    title: z.string().trim().min(1),
    doneTest: z.string().trim().min(1),
    evidence: z.string().trim().min(1),
    firstAction: z.string().trim().min(1),
    resources: z.string().trim().min(1),
    limits: z.string().trim().min(1),
    stepLimit: z.int().nonnegative().optional(),
    stopConditions: z.string().trim().min(1),
    reporting: z.string().trim().min(1),
  }),
});

function latestApproval(askId: string, questions: readonly NeoQuestion[], requestedPath?: string) {
  const path = `goals/${askId}/mandate.md`;
  return questions
    .filter(
      (q) =>
        q.askId === askId &&
        q.state === 'answered' &&
        q.answeredBy === 'button' &&
        q.answeredAt !== null &&
        q.confirm &&
        (q.confirm.path === path || q.confirm.path === requestedPath) &&
        homeConfirmationOption(q) === [q.answer].flat().join('\n')
    )
    .sort((a, b) => a.answeredAt! - b.answeredAt!)
    .at(-1);
}

function readPreview(document: string) {
  try {
    return preview.safeParse(JSON.parse(document)).data;
  } catch {
    return undefined;
  }
}

function approvedOutcome(
  askId: string,
  questions: readonly NeoQuestion[],
  draft: GoalOutcome,
  saved?: string | null
): { fields: z.infer<typeof preview>['fields'] } | { reason: string } | null {
  const path = `goals/${askId}/mandate.md`;
  const requestedPath = draft.mandateRef?.split('#')[0];
  const latest = latestApproval(askId, questions, requestedPath);
  if (!latest) return requestedPath === path ? { reason: 'goal_preview_invalid' } : null;
  const invalid = { reason: 'goal_preview_invalid' };
  if (!latest.document || latest.confirm?.path !== path) return invalid;
  const parsed = readPreview(latest.document);
  if (!parsed) return invalid;
  const { destination, fields } = parsed;
  const confirmedBytes =
    saved === undefined ||
    (saved !== null &&
      saved.trim() === latest.document &&
      createHash('sha256').update(saved).digest('hex') === latest.confirm.sha256);
  return confirmedBytes &&
    requestedPath === path &&
    draft.mandateRev?.trim() &&
    destination.matterId === askId &&
    fields.title === draft.title &&
    (fields.stepLimit ?? draft.stepLimit) === draft.stepLimit &&
    fields.doneTest === draft.doneTest
    ? { fields }
    : { reason: 'goal_preview_changed' };
}

export type ReadGoalMandate = <T>(
  path: string,
  revision: string,
  use: (content: string | null) => T | Promise<T>
) => Promise<T>;

function goalDocument(goal: SessionGoal) {
  const path = goal.mandateRef?.split('#')[0];
  const matterId = path && /^goals\/([^/]+)\/mandate\.md$/.exec(path)?.[1];
  return path && matterId ? { path, matterId } : null;
}

export function withGoalMandate<T>(
  goal: SessionGoal | null,
  read: ReadGoalMandate | undefined,
  write: (saved: string | null) => T | Promise<T>
) {
  const document = goal && goalDocument(goal);
  return document && goal?.mandateRev && read
    ? read(document.path, goal.mandateRev, write)
    : write(null);
}

export function goalMandateProblem(
  store: NeoMatterRepository,
  goal: SessionGoal,
  saved: string | null,
  target?: NeoAsk
) {
  const document = goalDocument(goal);
  if (!document) {
    const matters = target ? [target] : store.listGoalMatters(goal.id);
    return matters.some((matter) => approvedOutcome(matter.id, store.gateQuestions(matter), goal))
      ? 'goal_preview_changed'
      : null;
  }
  const matter = target ?? store.getMatter(document.matterId);
  if (
    !matter ||
    matter.id !== document.matterId ||
    matter.goalId !== goal.id ||
    matter.status !== 'open'
  )
    return 'goal_preview_changed';
  const approval = approvedOutcome(matter.id, store.gateQuestions(matter), goal, saved);
  return approval && 'fields' in approval ? null : 'goal_preview_changed';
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

  approvedStepLimit(askId: string, mandateRef?: string | null) {
    const ask = this.matters.getMatter(askId);
    const approval =
      ask && latestApproval(askId, this.matters.gateQuestions(ask), mandateRef?.split('#')[0]);
    return readPreview(approval?.document ?? '')?.fields.stepLimit;
  }

  goalAskProblem(
    askId: string,
    owner: string,
    draft: GoalOutcome,
    saved?: string | null
  ): { reason: string; goalId?: string } | null {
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
    if ('reason' in approval) return { reason: approval.reason.reason };
    const outcome = approvedOutcome(askId, questions, draft, saved);
    return outcome && 'reason' in outcome ? outcome : null;
  }

  async roundContext(
    goal: SessionGoal,
    read?: <T>(path: string, revision: string, use: (content: string | null) => T) => Promise<T>
  ): Promise<string[]> {
    const document = goalDocument(goal);
    if (!document) return [];
    const { path: mandateRef, matterId } = document;
    const { mandateRev } = goal;
    const unavailable = ['Confirmed preview unavailable. Request review before taking action.'];
    if (!mandateRev || !read) return unavailable;
    return read(mandateRef, mandateRev, (saved) => {
      const ask = this.matters.getMatter(matterId);
      if (
        !ask ||
        ask.goalId !== goal.id ||
        ask.status !== 'open' ||
        ask.sessionId !== this.neoSession(goal.ownerSessionId)
      )
        return unavailable;
      const result = approvedOutcome(ask.id, this.matters.gateQuestions(ask), goal, saved);
      if (!result || 'reason' in result) return unavailable;
      const { title: _title, doneTest: _doneTest, ...context } = result.fields;
      return ['Confirmed preview (context only):', JSON.stringify(context)];
    });
  }

  linkAsk(
    askId: string,
    goalId: string,
    owner: string,
    draft: GoalOutcome,
    saved: string | null
  ): void {
    if (
      this.goalAskProblem(askId, owner, draft, saved) ||
      !this.matters.linkMatterGoal(askId, goalId, Date.now())
    )
      throw new Error('The ask changed before the goal was created');
  }
}
