import {
  goalMandateProblem,
  withGoalMandate,
  type ReadGoalMandate,
} from '../../lib/neo/goal-ask-link.ts';
import { neoImplementationKinds } from '../../lib/neo/todo-work.ts';
import type { ArtifactProjection } from '@hyperneo/shared/types/artifact-file';
import type { NeoStatusLine } from '../../lib/neo/status-codes.ts';
import { HUMAN_QUESTION_DECLINE, neoCardPolicy } from '../../lib/neo/card-policy.ts';
import { openDaemonCard } from '../../lib/neo/daemon-card-write.ts';
import {
  hasPlanSubject,
  neoPlanConsent,
  neoPlanFrozen,
  signoffReviewOutdated,
} from '../../lib/neo/todo-follow-up.ts';
import { previewNeoAnsweredCard } from '../../lib/neo/answered-cards.ts';
import {
  decodeRecentAnswerRow,
  readNeoConversationMatterIds,
  readNeoRecentAnswerRows,
} from './neo-answered-card-read.ts';
import { neoSourcePlanRefusal } from '../../lib/neo/source-plan.ts';
import { neoPlanStepLoss, neoTodosAfterWrites } from '../../lib/neo/todo-removal.ts';
import {
  NEO_PLAN_DESIGN_SCOPE,
  planNeoDesignScopeAnswer,
} from '../../lib/neo/plan-design-scope.ts';
import {
  planNeoProposalYes,
  proposalQuestionId,
  type NeoMatterKey,
} from '../../lib/neo/proposal.ts';
import { queueNeoRequestReply, queueNeoRequestSettledReply } from '../../lib/neo/request-todo.ts';
import type {
  NeoAnswerProvenance,
  NeoAsk,
  NeoDesktopApp,
  NeoQuestion,
  NeoQuestionAnswer,
  NeoTodo,
  NeoTodoCheck,
  NeoTodoHold,
  NeoTodoWait,
} from '@hyperneo/shared/types/neo-ask';
import type { LanguageSetting } from '@hyperneo/shared/types/settings';
import superpipe, { type PipelineAPI } from 'superpipe';
import { renderAddress } from '../../lib/mailbox/address.ts';
import { enqueueMailboxEntry } from '../../lib/mailbox/enqueue.ts';
import { createMailboxEntry } from '../../lib/mailbox/entry.ts';
import { decideNeoMatterLifecycle } from '../../lib/neo/matter-lifecycle.ts';
import { neoDerivedId } from '../../lib/neo/derived-id.ts';
import { neoTodoRepository, type NeoTodoJudgement } from '../../lib/neo/pack-contract.ts';
import { TodoEstimate } from '../../lib/neo/todo-work.ts';
import { neoBreakdownHead, neoTodoPolicies } from '../../lib/neo/packs/todo-policies.ts';
import {
  NEO_PLAN_SIGNOFF,
  planNeoSignoffCard,
  neoPlanSubject,
  neoRecordedPlanFacts,
  signoffSubject,
} from '../../lib/neo/todo-follow-up.ts';
import { neoSystemCardPacks } from '../../lib/neo/packs/system-cards.ts';
import { neoTodoStorage } from '../../lib/neo/packs/todo-storage.ts';
import {
  type NeoQuestionPrune,
  neoTodosAwaitingNeoDecision,
  planNeoQuestionPrune,
} from '../../lib/neo/todo-start-gate.ts';
import {
  isNeoCardWait,
  neoAskQuestionHolds,
  neoTodoCovered,
  recomputeTodoState,
  recomputeTodoStateAsync,
  type TodoStateFacts,
} from '../../lib/neo/todo-state.ts';
import { gatewayFor } from '../db-gateway/db-gateway.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { ReactiveDatabase } from '../reactive-database.ts';
import { neoInputText, type NeoUnansweredInput } from '../../lib/neo/plan-context.ts';
import type { Database } from '../sqlite-compat.ts';
import { JobQueueRepository } from './job-queue-repository.ts';
import {
  NEO_ADVISORY_QUESTION,
  readOpenMatterLifecycleFacts,
} from './neo-matter-lifecycle-facts.ts';
import {
  mergeMatterDesktopApps,
  type NeoMatterInputClaim,
  neoMatterInputReads,
  neoMatterInputWrites,
} from './neo-matter-input-worker.ts';
import {
  readNeoMatterTopics,
  readNeoTopicCounts,
  rewriteNeoTopicPick,
} from './neo-matter-topic-read.ts';
import { NeoPublicationRepository } from './neo-publication-repository.ts';
import {
  NeoQuestionAnswerRepository,
  neoStoredSessionSource,
} from './neo-question-answer-repository.ts';
import { cardAskId } from '../../lib/neo/card-ask.ts';
import {
  neoGoalStepId,
  queueHeldGoalStepSubmits,
  queueNeoGoalAnswer,
  queueNeoGoalStepReport,
  queueRetiredGoalCards,
} from '../../lib/neo/goal-sink.ts';
import { applyNeoRuleAnswer } from './neo-rule-answer.ts';
import type { neoTodoAddWrites } from './neo-todo-add-write.ts';
import {
  decideNeoTodoPlacement,
  type NeoTodoPlacementWrite,
  placeNeoTodo,
} from './neo-todo-placement.ts';
import { NeoTodoSessionRepository, neoWorkerKey } from './neo-todo-session-repository.ts';
import { breakdownId, needsPlanBreakdown, restartBreakdown } from '../../lib/neo/plan-breakdown.ts';
import { neoLeftoversMessage, type NeoWorkerFolder } from '../../lib/neo/todo-completion.ts';
import type { WorkRef } from '../../lib/drivers/types.ts';
import { applyPackPreferenceAnswer } from './pack-preference-answer.ts';
import { NeoRepository } from './neo-repository.ts';
import { SDKMessageRepository } from './sdk-message-repository.ts';
import { GoalStepRows } from './goal-step-worker.ts';
import { SessionGoalRepository } from './session-goal-repository.ts';
import { neoMatterProposalReads } from './neo-matter-proposal-worker.ts';
import {
  type DesktopInputs,
  NEO_DESKTOP_SITE,
  SITE_LISTED,
  withAddedSite,
  withDesktopInputs,
} from '../../lib/desktop/app-scope.ts';
import { NeoWakeQueueRepository } from './neo-wake-queue-repository.ts';

export type NeoTodoDraft = Pick<NeoTodo, 'title' | 'doneWhen' | 'check' | 'instruction' | 'named'> &
  Partial<Pick<NeoTodo, 'priority' | 'dependsOn' | 'approvedAt' | 'estimate'>> & {
    producesFollowUp?: boolean;
    plan?: boolean;
    deliveryScope?: NeoTodo['deliveryScope'];
    breakdown?: NeoTodo['breakdown'];
    desktopScope?: NeoDesktopApp[];
  };

export type NeoTodoInsert = (
  id: string,
  askId: string,
  draft: NeoTodoDraft,
  now: number,
  repo?: string | null
) => NeoTodo;

export type NeoTodoCommit = (
  id: string,
  askId: string,
  draft: NeoTodoDraft,
  now: number
) => NeoTodo;

export interface NeoTodoStorageBoundary {
  insert(commit: NeoTodoCommit, args: Parameters<NeoTodoInsert>): NeoTodo;
}

export type NeoTodoPatch = Partial<
  Pick<
    NeoTodo,
    | 'title'
    | 'check'
    | 'doneWhen'
    | 'state'
    | 'reason'
    | 'replacedBy'
    | 'report'
    | 'evidence'
    | 'artifacts'
    | 'startedAt'
    | 'finishedAt'
    | 'blockedReason'
    | 'nextAction'
    | 'blockedBy'
    | 'hold'
    | 'wait'
    | 'priority'
    | 'dependsOn'
    | 'instruction'
    | 'named'
    | 'approvedAt'
    | 'approvalQuestionId'
    | 'producesFollowUp'
    | 'deliveryScope'
  >
>;

const TODO_COLUMNS: Record<keyof NeoTodoPatch, string> = {
  approvedAt: 'approved_at',
  approvalQuestionId: 'approval_question_id',
  title: 'title',
  check: 'check_json',
  doneWhen: 'done_when',
  state: 'state',
  reason: 'reason',
  replacedBy: 'replaced_by',
  report: 'report',
  evidence: 'evidence',
  artifacts: 'artifacts_json',
  startedAt: 'started_at',
  finishedAt: 'finished_at',
  blockedReason: 'blocked_reason',
  nextAction: 'next_action',
  blockedBy: 'blocked_by',
  hold: 'hold_json',
  wait: 'wait_json',
  priority: 'priority',
  dependsOn: 'depends_on',
  instruction: 'instruction',
  named: 'named',
  producesFollowUp: 'produces_follow_up',
  deliveryScope: 'delivery_scope',
};

const ASK_COLUMNS = `id, goal_id AS goalId, project_id AS projectId, parent_id AS parentId, session_id AS sessionId,
  origin_message_id AS originMessageId, title, topic, request, status, outcome, focused_session_json AS focusedSessionJson,
  desktop_apps AS desktopAppsJson, source_plan AS sourcePlan, done_when AS doneWhen, created_at AS createdAt, updated_at AS updatedAt, settled_at AS settledAt`;
type MatterEditColumn = 'topic' | 'done_when';
const ASK_SELECT = `SELECT ${ASK_COLUMNS} FROM neo_matters`;

const ASK_ATTENTION = `SELECT id FROM neo_matters WHERE status = 'open'
  UNION SELECT matter_id FROM neo_todos WHERE state NOT IN ('done', 'removed')
  UNION SELECT matter_id FROM neo_questions WHERE state = 'open' AND matter_id IS NOT NULL`;

type AskRow = Omit<NeoAsk, 'focusedSession' | 'desktopApps'> & {
  focusedSessionJson: string | null;
  desktopAppsJson: string | null;
};
const readStoredSource = (json: string) => neoStoredSessionSource(JSON.parse(json));

const toAsk = ({ focusedSessionJson, desktopAppsJson, ...row }: AskRow): NeoAsk => ({
  ...row,
  ...(desktopAppsJson ? { desktopApps: JSON.parse(desktopAppsJson) as NeoDesktopApp[] } : {}),
  ...(focusedSessionJson ? { focusedSession: readStoredSource(focusedSessionJson) } : {}),
});
const foundAsk = (row: AskRow | null): NeoAsk | null => (row ? toAsk(row) : null);

const TODO_SELECT = `SELECT id, matter_id AS askId, position, title, done_when AS doneWhen,
  check_json AS checkJson, instruction, named, state, reason, blocked_reason AS blockedReason,
  next_action AS nextAction, blocked_by AS blockedBy, replaced_by AS replacedBy,
  added_after_start AS addedAfterStart, report, evidence, artifacts_json AS artifactsJson, priority, depends_on AS dependsOnJson, created_at AS createdAt,
  updated_at AS updatedAt, started_at AS startedAt, finished_at AS finishedAt,
  approved_at AS approvedAt, approval_question_id AS approvalQuestionId, hold_json AS holdJson, wait_json AS waitJson,
  produces_follow_up AS producesFollowUp, desktop_apps AS desktopAppsJson,
  plan, delivery_scope AS deliveryScope, plan_check_json AS planCheckJson,
  breakdown_json AS breakdownJson FROM neo_todos`;

type BreakdownIdentity = { provider: string; model: string; effort: string };
type ReportedPlanSteps = readonly (Pick<
  NeoTodoDraft,
  'title' | 'instruction' | 'doneWhen' | 'check' | 'named' | 'dependsOn'
> & { id: string })[];

export type NeoQuestionDraft = Pick<
  NeoQuestion,
  | 'text'
  | 'retireWhen'
  | 'subject'
  | 'kind'
  | 'options'
  | 'optionDetails'
  | 'recommended'
  | 'multiple'
  | 'noLabel'
  | 'yesLabel'
  | 'confirm'
  | 'archive'
  | 'action'
  | 'document'
  | 'replyTo'
  | 'todoId'
  | 'artifacts'
  | 'sourceSession'
> &
  Pick<NeoQuestion, 'cause'> & {
    todos?: readonly string[];
    inputMessageId?: string;
  };

export const ACTION_CARD_LIFETIME_MS = 10 * 60_000;
const ACTION_CARD_EXPIRED = `approval expired after ${ACTION_CARD_LIFETIME_MS / 60_000} minutes`;
export const actionCardExpired = ({ createdAt }: Pick<NeoQuestion, 'createdAt'>, now: number) =>
  now >= createdAt + ACTION_CARD_LIFETIME_MS;

const QUESTION_SELECT = `SELECT id, matter_id AS askId, session_id AS sessionId, input_message_id AS inputMessageId, todo_id AS todoId, text, kind, options, option_details_json AS optionDetailsJson, recommended, multiple, no_label AS noLabel,
  yes_label AS yesLabel, todos, state, answer, answered_by AS answeredBy,
  answer_provenance_json AS answerProvenanceJson, answered_at AS answeredAt, retired_reason AS retiredReason, replaced_by AS replacedBy,
  subject_json AS subjectJson, retire_when_json AS retireWhenJson, confirm_json AS confirmJson, archive_json AS archiveJson, action_json AS actionJson, reply_to_json AS replyToJson, artifacts_json AS artifactsJson, source_session_json AS sourceSessionJson, document, cause, actions_applied_at AS actionsAppliedAt, held_at AS heldAt, hold_requests AS holdRequests, created_at AS createdAt FROM neo_questions`;

type AttachedQuestion = Extract<NeoQuestion, { askId: string }>;
type StandaloneQuestion = Extract<NeoQuestion, { sessionId: string }>;
type QuestionOwner = string | Pick<StandaloneQuestion, 'sessionId'>;

function requireAttachedQuestion(question: NeoQuestion | null): AttachedQuestion {
  if (question?.askId === undefined) throw new Error('Expected a question attached to an ask.');
  return question;
}

type QuestionRow = Omit<
  NeoQuestion,
  | 'askId'
  | 'sessionId'
  | 'kind'
  | 'options'
  | 'optionDetails'
  | 'recommended'
  | 'multiple'
  | 'todos'
  | 'answer'
  | 'confirm'
  | 'archive'
  | 'action'
  | 'replyTo'
  | 'artifacts'
  | 'sourceSession'
  | 'retireWhen'
> & {
  askId: string | null;
  sessionId: string | null;
  inputMessageId: string | null;
  kind: NeoQuestion['kind'] | 'start';
  holdRequests: string | null;
  answerProvenanceJson: string | null;
  retireWhenJson: string | null;
  subjectJson: string | null;
  artifactsJson: string | null;
  sourceSessionJson: string | null;
  confirmJson: string | null;
  archiveJson: string | null;
  actionJson: string | null;
  replyToJson: string | null;
  options: string | null;
  optionDetailsJson: string | null;
  recommended: string | null;
  multiple: number;
  todos: string;
  answer: string | null;
};

const parsed = <T>(json: string | null): T | null => (json ? (JSON.parse(json) as T) : null);

const toQuestion = ({
  askId,
  sessionId,
  inputMessageId: _inputMessageId,
  answerProvenanceJson,
  retireWhenJson,
  subjectJson,
  confirmJson,
  archiveJson,
  actionJson,
  replyToJson,
  artifactsJson,
  sourceSessionJson,
  todoId,
  cause,
  actionsAppliedAt,
  heldAt,
  holdRequests: _holdRequests,
  optionDetailsJson,
  recommended,
  ...row
}: QuestionRow): NeoQuestion => ({
  ...(optionDetailsJson
    ? { optionDetails: JSON.parse(optionDetailsJson) as Record<string, string> }
    : {}),
  ...(recommended ? { recommended } : {}),
  ...(cause ? { cause } : {}),
  ...(actionsAppliedAt ? { actionsAppliedAt } : {}),
  ...(heldAt && row.state === 'open' ? { heldAt } : {}),
  ...(answerProvenanceJson
    ? { answerProvenance: JSON.parse(answerProvenanceJson) as NeoAnswerProvenance }
    : {}),
  ...(subjectJson ? { subject: JSON.parse(subjectJson) as NeoQuestion['subject'] } : {}),
  ...(retireWhenJson ? { retireWhen: JSON.parse(retireWhenJson) as NeoTodoCheck } : {}),
  ...row,
  ...(askId === null ? { sessionId: sessionId! } : { askId }),
  ...(sourceSessionJson ? { sourceSession: readStoredSource(sourceSessionJson) } : {}),
  ...(artifactsJson ? { artifacts: JSON.parse(artifactsJson) as NeoQuestion['artifacts'] } : {}),
  ...(todoId ? { todoId } : {}),
  ...(replyToJson ? { replyTo: JSON.parse(replyToJson) as string[] } : {}),
  confirm: parsed<NonNullable<NeoQuestion['confirm']>>(confirmJson),
  ...(archiveJson ? { archive: JSON.parse(archiveJson) as NeoQuestion['archive'] } : {}),
  ...(actionJson ? { action: JSON.parse(actionJson) as NeoQuestion['action'] } : {}),
  ...(row.kind === 'start'
    ? { kind: 'choice' as const, options: JSON.parse(row.todos) as string[], multiple: true }
    : { kind: row.kind, options: parsed<string[]>(row.options), multiple: row.multiple === 1 }),
  todos: JSON.parse(row.todos) as string[],
  answer: parsed<NeoQuestionAnswer>(row.answer),
});

type TodoRow = Omit<
  NeoTodo,
  | 'check'
  | 'named'
  | 'addedAfterStart'
  | 'artifacts'
  | 'dependsOn'
  | 'producesFollowUp'
  | 'plan'
  | 'deliveryScope'
  | 'desktopApps'
  | 'hold'
  | 'wait'
> & {
  holdJson: string | null;
  waitJson: string | null;
  desktopAppsJson: string | null;
  checkJson: string | null;
  producesFollowUp: number;
  plan: number;
  deliveryScope: NeoTodo['deliveryScope'] | null;
  planCheckJson: string | null;
  breakdownJson: string | null;
  dependsOnJson: string | null;
  artifactsJson: string | null;
  named: string | null;
  addedAfterStart: number;
};

const toTodo = ({
  checkJson,
  artifactsJson,
  dependsOnJson,
  named,
  addedAfterStart,
  producesFollowUp,
  plan,
  deliveryScope,
  planCheckJson,
  breakdownJson,
  desktopAppsJson,
  holdJson,
  waitJson,
  ...row
}: TodoRow): NeoTodo => {
  const metadata = parsed<Record<string, unknown>>(named);
  const { workEstimate, ...namedFacts } = metadata ?? {};
  const estimate = workEstimate !== undefined && TodoEstimate.safeParse(workEstimate);
  return {
    ...row,
    ...(holdJson ? { hold: { heldAt: (JSON.parse(holdJson) as NeoTodoHold).heldAt } } : {}),
    ...(waitJson ? { wait: JSON.parse(waitJson) as NeoTodoWait } : {}),
    ...(desktopAppsJson ? { desktopApps: JSON.parse(desktopAppsJson) as NeoDesktopApp[] } : {}),
    ...(plan === 1
      ? { plan: true as const, deliveryScope: deliveryScope ?? 'implementation' }
      : {}),
    ...(planCheckJson ? { planCheck: JSON.parse(planCheckJson) as NeoTodo['planCheck'] } : {}),
    ...(breakdownJson ? { breakdown: JSON.parse(breakdownJson) as NeoTodo['breakdown'] } : {}),
    ...(producesFollowUp === 1 ? { producesFollowUp: true as const } : {}),
    dependsOn: parsed<string[]>(dependsOnJson),
    ...(artifactsJson ? { artifacts: JSON.parse(artifactsJson) as NeoTodo['artifacts'] } : {}),
    check: parsed<NeoTodoCheck>(checkJson),
    named: metadata ? namedFacts : null,
    ...(estimate && estimate.success ? { estimate: estimate.data } : {}),
    addedAfterStart: addedAfterStart === 1,
  };
};

export interface NeoCardReplyContext {
  conversationId: string;
  sourceMessageIds: readonly string[];
  language?: LanguageSetting;
}

export const NEO_ANSWER_NOTE = { button: 'neo-question:', relay: 'neo-relay-answer:' } as const;

type FocusedMatter = Pick<NeoAsk, 'id' | 'sessionId' | 'focusedSession'>;

type CommittedTodo = { todo: NeoTodo | null; startNext: string | null; leftovers?: string };

export class NeoMatterRepository {
  get matterProposals() {
    return new neoMatterProposalReads.Repository(this.db);
  }

  hasCardApprovalProposal(questionId: string, standalone: boolean): boolean {
    if (standalone && this.matterProposals.getMatterProposal(questionId)) return true;
    return !!this.db
      .prepare(
        'SELECT 1 FROM neo_rule_proposals WHERE question_id = ? UNION ALL SELECT 1 FROM neo_pack_preference_proposals WHERE question_id = ? LIMIT 1'
      )
      .get(questionId, questionId);
  }

  async commitAdd(input: Parameters<typeof neoTodoAddWrites.run>[1]) {
    const gateway = gatewayFor(this.db);
    const write = gateway.run.bind(gateway);
    const { neoTodoAddWrites: op } = await import('./neo-todo-add-write.ts');
    const receipt = await write(op, input);
    return receipt;
  }

  placeTodo(write: NeoTodoPlacementWrite, packs: Parameters<typeof placeNeoTodo>[3], now: number) {
    return placeNeoTodo(this.db, this, write, packs, now);
  }

  planTodoPlacement(request: NeoTodoPlacementWrite['request'], now: number) {
    return decideNeoTodoPlacement(this.db, this, request, neoTodoPolicies(this.db), now);
  }

  async writerAddPacks(): Promise<readonly string[]> {
    const { neoTodoPolicies } = await import('../../lib/neo/packs/todo-policies.ts');
    return neoTodoPolicies(this.db).map((policy) => policy.id);
  }

  get questionAnswers() {
    return new NeoQuestionAnswerRepository(
      this.db,
      (id, routes) => {
        this.changeQuestion(id, { worker_answers_json: routes });
      },
      (work) => this.db.transaction(work, 'immediate')()
    );
  }

  read<K extends (typeof neoTodoReads.methods)[number]>(
    method: K,
    ...args: Parameters<NeoMatterRepository[K]>
  ): Promise<ReturnType<NeoMatterRepository[K]>> {
    return gatewayFor(this.db).call(neoTodoReads, method, ...(args as never)) as Promise<
      ReturnType<NeoMatterRepository[K]>
    >;
  }

  write<K extends (typeof neoTodoWrites.methods)[number]>(
    method: K,
    ...args: Parameters<NeoMatterRepository[K]>
  ): Promise<ReturnType<NeoMatterRepository[K]>> {
    return gatewayFor(this.db).call(neoTodoWrites, method, ...(args as never)) as Promise<
      ReturnType<NeoMatterRepository[K]>
    >;
  }

  snapshot(
    projectId: string | null | undefined,
    limit: number,
    work = false,
    before?: { updatedAt: number; id: string },
    queueIds: readonly string[] = [],
    conversation?: { id: string | null; readAnswers: boolean }
  ) {
    const listed = this.listMatters(projectId, limit, work, before);
    const listedIds = new Set(listed.map((matter) => matter.id));
    const queueMatters = new Set(queueIds);
    const extra = queueIds.filter((id) => !listedIds.has(id));
    const resolved = this.withMatterTopics([
      ...listed,
      ...(extra.length ? this.getMatters(extra) : []),
    ]);
    const matters = resolved.slice(0, listed.length);
    const ids = matters.map((matter) => matter.id);
    const todos = this.listTodosForMatters(ids);
    const questions = this.listQuestionsForMatters(ids);
    const attention = new Set([
      ...todos
        .filter((todo) => !['done', 'removed'].includes(todo.state))
        .map((todo) => todo.askId),
      ...questions
        .filter((question) => question.state === 'open')
        .map((question) => question.askId),
    ]);
    const last = matters
      .filter((matter) => matter.status !== 'open' && !attention.has(matter.id))
      .at(-1);
    const unlisted = this.countMatters(projectId) - matters.length;
    const root = conversation?.id ? `neo:${conversation.id}` : null;
    return {
      matters,
      inConversation: conversation ? readNeoConversationMatterIds(this.db, root, ids) : undefined,
      answeredCards: conversation?.readAnswers ? this.recentAnswers(root) : undefined,
      queueTopics: Object.fromEntries(
        resolved
          .filter(({ id }) => queueMatters.has(id))
          .map(({ id, topic, topicKey, topicSource }) => [id, { topic, topicKey, topicSource }])
      ),
      unlisted,
      openWork: this.openWorkFacts(),
      historyCursor:
        work && unlisted > 0 && last ? { updatedAt: last.updatedAt, id: last.id } : null,
      facts: {
        todos,
        questions,
        links: new NeoTodoSessionRepository(this.db).readLinksForTodos(
          todos.map((todo) => todo.id)
        ),
      },
    };
  }

  private recentAnswers(root: string | null) {
    const rows = readNeoRecentAnswerRows(this.db, root);
    const questions = rows.reverse().map(decodeRecentAnswerRow);
    const todoIds = [
      ...new Set(
        questions.flatMap((question) => [
          ...question.todos,
          ...(question.todoId ? [question.todoId] : []),
        ])
      ),
    ];
    const todos = todoIds.length ? this.getTodos(todoIds) : [];
    return questions.map((question) => previewNeoAnsweredCard(question, todos, neoSystemCardPacks));
  }

  planContext(withUnanswered = false) {
    const asks = this.listOpenMatters();
    const families = [...new Set(asks.map((ask) => ask.parentId ?? ask.id))];
    const todos = families.flatMap((id) => this.listFamilyTodos(id));
    return {
      asks,
      todos: [...new Map(todos.map((todo) => [todo.id, todo])).values()],
      questions: this.listQuestionsForMatters(asks.map((ask) => ask.id)),
      topics: readNeoTopicCounts(this.db, Date.now() - 30 * 24 * 60 * 60 * 1000),
      ...(withUnanswered ? { unanswered: this.listUnansweredInputs() } : {}),
    };
  }

  listUnansweredInputs(): NeoUnansweredInput[] {
    const rows = this.db
      .prepare(`WITH answered(id) AS (
          SELECT value FROM neo_publications p,
            json_each(json_extract(p.payload_json, '$.replyTo'))
            WHERE json_extract(p.payload_json, '$.replyTo') IS NOT NULL
              AND json_extract(p.payload_json, '$.publishedBy') IS NOT 'front'
              AND json_extract(p.payload_json, '$.workOn') IS NOT 1
          UNION SELECT value FROM neo_publications p,
            json_each(json_extract(p.payload_json, '$.cardReply.sourceMessageIds'))
            WHERE json_extract(p.payload_json, '$.cardReply.sourceMessageIds') IS NOT NULL
              AND json_extract(p.payload_json, '$.publishedBy') IS NOT 'front')
        SELECT a.request_id AS id, a.payload_json AS payload
        FROM neo_front_inputs f
        JOIN neo_conversation_asks a ON a.conversation_id = f.conversation_id
          AND a.request_id = f.message_id
        WHERE (f.owner = 'neo' OR (f.eligible = 0 AND f.owner IS NULL))
          AND NOT EXISTS (SELECT 1 FROM answered WHERE answered.id = f.message_id)
        ORDER BY a.sequence DESC`)
      .all() as { id: string; payload: string }[];
    return rows.map((row) => ({
      id: row.id,
      text: neoInputText(JSON.parse(row.payload) as { content?: unknown }) || '(non-text message)',
    }));
  }

  openWorkFacts() {
    const todos = this.db
      .prepare(
        `SELECT t.id, t.matter_id AS askId, t.state, t.blocked_by AS blockedBy, t.started_at AS startedAt
         FROM neo_todos t JOIN neo_matters a ON a.id = t.matter_id
         WHERE t.state IN ('todo', 'doing', 'blocked') AND a.status = 'open'`
      )
      .all() as Pick<NeoTodo, 'id' | 'askId' | 'state' | 'blockedBy' | 'startedAt'>[];
    const questions = (
      this.db
        .prepare(
          `SELECT q.matter_id AS askId, q.state, q.todos, q.held_at AS heldAt
           FROM neo_questions q JOIN neo_matters a ON a.id = q.matter_id
           WHERE q.state = 'open' AND a.status = 'open'`
        )
        .all() as (Pick<NeoQuestion, 'askId' | 'state' | 'heldAt'> & { todos: string })[]
    ).map((row) => ({ ...row, todos: JSON.parse(row.todos) as string[] }));
    return { todos, questions, awaitingNeo: this.listAwaitingNeoDecision() };
  }

  matterFacts(input: { matterId?: string; todoId?: string; questionId?: string }) {
    const matterId =
      input.matterId ??
      (input.todoId ? this.getTodo(input.todoId)?.askId : undefined) ??
      (input.questionId ? this.getQuestion(input.questionId)?.askId : undefined) ??
      '';
    const facts = this.doneTodoFacts(matterId);
    return { ...facts, questions: facts.matter ? this.gateQuestions(facts.matter) : [] };
  }

  doneTodoFacts(matterId: string) {
    const todos = this.listTodos(matterId);
    const matter = this.getMatter(matterId);
    return {
      matter: matter && this.withMatterTopics([matter])[0]!,
      todos,
      links: new NeoTodoSessionRepository(this.db).readLinksForTodos(todos.map((todo) => todo.id)),
    };
  }

  followedRefs() {
    const sessions = new NeoTodoSessionRepository(this.db);
    return this.listCheckable().flatMap((todo) => sessions.readRef(todo.id) ?? []);
  }

  todoLinks(ids: readonly string[]) {
    return new NeoTodoSessionRepository(this.db).readLinksForTodos(ids);
  }

  constructor(
    private readonly db: Database,
    private readonly changed: () => void = () => {},
    private readonly settingsChanged: (setting: 'rules' | 'preferences') => void = () => {},
    private readonly questionsPruned?: () => void,
    private readonly changes?: Pick<ReactiveDatabase, 'notifyChange'>,
    private readonly storage: NeoTodoStorageBoundary = neoTodoStorage(db, changes)
  ) {}

  cardReplyQuestion(conversationId: string, mutationId: string): NeoQuestion | null {
    const row = this.db
      .prepare(`SELECT json_extract(payload_json, '$.cardReply.questionId') AS id
      FROM neo_publications INDEXED BY idx_neo_publications_card_replies
      WHERE json_extract(payload_json, '$.cardReply.sourceMessageIds') IS NOT NULL
      AND conversation_id = ? AND
      (json_extract(payload_json, '$.cardReply.mutationId') = ? OR EXISTS
        (SELECT 1 FROM json_each(payload_json, '$.revisions') r WHERE json_extract(r.value, '$.revisionId') = ?)) LIMIT 1`)
      .get(conversationId, mutationId, mutationId) as { id: string } | null;
    return row ? this.getQuestion(row.id) : null;
  }

  inTransaction<T>(work: () => T): T {
    return this.db.transaction(work, 'immediate')();
  }

  writeCardReply(
    context: NeoCardReplyContext | null,
    mutationId: string,
    write: () => NeoQuestion | null
  ): NeoQuestion | null {
    return this.db.transaction(() => {
      const prior = context ? this.cardReplyQuestion(context.conversationId, mutationId) : null;
      if (prior) return prior;
      const question = write();
      if (question && context) {
        const zh =
          context.language === 'zh-Hans' ||
          ((!context.language || context.language === 'system') &&
            Intl.DateTimeFormat().resolvedOptions().locale.startsWith('zh'));
        const shortText = `${zh ? '我给你回了 · 查看卡片' : 'I replied · View card'} · ${question.text.slice(0, 120)}`;
        const result = new NeoPublicationRepository(this.db).append({
          conversationId: context.conversationId,
          publicationId: neoDerivedId(`card-reply:${context.conversationId}:${mutationId}`),
          shortText,
          fullText: shortText,
          links: [],
          cardReply: {
            sourceMessageIds: [...new Set(context.sourceMessageIds)].sort(),
            ...(question.askId === undefined ? {} : { askId: question.askId }),
            questionId: question.id,
            mutationId,
          },
        });
        if (!result.accepted) throw new Error('Card reply publication rejected');
      }
      return question;
    }, 'immediate')();
  }

  openMatter(
    matter: Omit<NeoAsk, 'parentId' | 'topic' | 'status' | 'outcome' | 'updatedAt' | 'settledAt'> &
      Partial<Pick<NeoAsk, 'parentId' | 'topic'>>
  ): NeoAsk {
    this.db
      .prepare(
        `INSERT INTO neo_matters (id, goal_id, project_id, parent_id, session_id, origin_message_id, title, topic, request, created_at, updated_at, desktop_apps, source_plan)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        matter.id,
        matter.goalId ?? null,
        matter.projectId,
        matter.parentId ?? null,
        matter.sessionId,
        matter.originMessageId,
        matter.title,
        matter.topic ?? null,
        matter.request,
        matter.createdAt,
        matter.createdAt,
        matter.desktopApps ? JSON.stringify(mergeMatterDesktopApps([], matter.desktopApps)) : null,
        matter.sourcePlan ?? null
      );
    this.changed();
    return this.getMatter(matter.id)!;
  }

  withCommittedHomeDocument?: ReadGoalMandate;

  goalForStep(check: NeoTodo['check']) {
    const id = neoGoalStepId({ check });
    const step = id ? new GoalStepRows(this.db).get(id) : null;
    return step && new SessionGoalRepository(this.db).get(step.goalId);
  }

  withStepMandate<T>(check: NeoTodo['check'], write: (saved: string | null) => T | Promise<T>) {
    return withGoalMandate(this.goalForStep(check), this.withCommittedHomeDocument, write);
  }

  stepMandateProblem(check: NeoTodo['check'], matter: NeoAsk, saved: string | null) {
    const goal = this.goalForStep(check);
    if (!goal) return null;
    const changed = new GoalStepRows(this.db).mandateChanged(neoGoalStepId({ check })!);
    if (changed) return 'goal_preview_changed';
    return goalMandateProblem(this, goal, saved, matter);
  }

  goalStepStartHold(todo: Pick<NeoTodo, 'check'>): string | null {
    const goal = this.goalForStep(todo.check);
    return goal && goal.status !== 'active'
      ? 'goal_inactive: this goal is paused or closed.'
      : null;
  }

  linkedGoalStatus(goalId: string) {
    return new SessionGoalRepository(this.db).get(goalId)?.status ?? null;
  }

  holdInactiveGoalStep(check: NeoTodo['check'], now: number): string | null {
    const id = neoGoalStepId({ check });
    if (!id) return null;
    const held = this.goalStepStartHold({ check });
    if (held) new GoalStepRows(this.db).applyReceipt(id, { held }, now);
    return held;
  }

  linkMatterGoal(id: string, goalId: string, now: number): boolean {
    return this.setOpenMatter(id, 'goal_id', goalId, now);
  }

  focusMatter(id: string, source: NonNullable<NeoAsk['focusedSession']>, now: number): void {
    this.setOpenMatter(id, 'focused_session_json', JSON.stringify(source), now);
  }

  private setOpenMatter(
    id: string,
    column: 'goal_id' | 'focused_session_json' | 'desktop_apps',
    value: string,
    now: number
  ): boolean {
    const { changes } = this.db
      .prepare(
        `UPDATE neo_matters SET ${column} = ?, updated_at = ? WHERE id = ? AND status = 'open'`
      )
      .run(value, now, id);
    this.changed();
    return changes > 0;
  }

  findMatter(
    sessionId: string,
    originMessageId: string | null,
    title: string | null,
    goalId: string | null = null
  ): NeoAsk | null {
    return foundAsk(
      (this.db
        .prepare(
          `${ASK_SELECT} WHERE session_id = ?1 AND origin_message_id IS ?2 AND (?3 IS NULL OR title = ?3) AND (?3 IS NOT NULL OR parent_id IS NULL) AND (?3 IS NULL OR goal_id IS ?4)
           AND (status = 'open' OR (status = 'done'
             AND EXISTS (SELECT 1 FROM neo_matters c WHERE c.parent_id = neo_matters.id)))
           ORDER BY goal_id IS NOT NULL`
        )
        .get(sessionId, originMessageId, title, goalId) as AskRow | null) ?? null
    );
  }

  proposalTodos(id: string): NeoTodo[] {
    const ids = [id, ...this.listChildMatters(id).map((child) => child.id)];
    const byMatter = Map.groupBy(this.listTodosForMatters(ids), (todo) => todo.askId);
    return ids.flatMap((matterId) => byMatter.get(matterId) ?? []);
  }

  proposalReceipt(id: string) {
    const card = this.getQuestion(proposalQuestionId(id));
    return {
      ask: this.getMatter(id),
      todos: this.proposalTodos(id),
      hasQuestion: Boolean(card),
      cardId: card?.state === 'open' ? card.id : null,
    };
  }

  proposalTodoMatter(sessionId: string, title: string, goalId: string | null): NeoAsk | null {
    const matter = this.findMatter(sessionId, null, title, goalId);
    if (matter?.status === 'open' && this.getQuestion(proposalQuestionId(matter.id))) return null;
    return matter;
  }

  findInputMatter(sessionId: string, messageId: string): Promise<string | null> {
    return gatewayFor(this.db).call(neoMatterInputReads, 'matterOwner', sessionId, messageId);
  }

  findMatterByOrigin(sessionId: string, originMessageId: string): Promise<NeoAsk | null> {
    return gatewayFor(this.db).call(
      neoMatterInputReads,
      'findMatterByOrigin',
      sessionId,
      originMessageId
    );
  }

  async claimNeoInputMatter(input: NeoMatterInputClaim): Promise<string | { reason: string }> {
    const owner = await gatewayFor(this.db).call(
      neoMatterInputWrites,
      'claimNeoInputMatter',
      input
    );
    if (typeof owner === 'string') this.changed();
    return owner;
  }

  listChildMatters(parentId: string): NeoAsk[] {
    return this.listChildMattersOf([parentId]);
  }

  listChildMattersOf(parentIds: readonly string[]): NeoAsk[] {
    return (
      this.db
        .prepare(
          `${ASK_SELECT} WHERE parent_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, rowid`
        )
        .all(JSON.stringify(parentIds)) as AskRow[]
    ).map(toAsk);
  }

  listGoalMatters(goalId: string): NeoAsk[] {
    return (
      this.db
        .prepare(`${ASK_SELECT} WHERE goal_id = ? ORDER BY created_at, id`)
        .all(goalId) as AskRow[]
    ).map(toAsk);
  }

  async addMatterDesktopApps(
    id: string,
    apps: readonly NeoDesktopApp[],
    now: number
  ): Promise<NeoAsk | null> {
    const saved = await gatewayFor(this.db).call(
      neoMatterInputWrites,
      'addMatterDesktopApps',
      id,
      apps,
      now
    );
    if (!saved) return null;
    this.changed();
    return this.getMatter(id);
  }

  async editMatter(
    { id, sessionId }: Pick<NeoAsk, 'id' | 'sessionId'>,
    column: MatterEditColumn,
    value: string | null,
    now: number
  ) {
    const receipt = await this.write('commitMatterEdit', id, sessionId, column, value, now);
    if (receipt) this.changed();
    return receipt;
  }

  readonly commitMatterEdit = (superpipe({})('neo.db.edit-matter') as PipelineAPI)
    .input(['id', 'owner', 'column', 'value', 'now'])
    .pipe(
      (id: string, owner: string, column: MatterEditColumn, value: string | null, now: number) => {
        const row = this.db
          .prepare(
            `UPDATE neo_matters SET ${column} = ?, updated_at = ?
             WHERE id = ? AND session_id = ? AND status = 'open' RETURNING ${ASK_COLUMNS}`
          )
          .get(value, now, id, owner) as AskRow | null;
        return foundAsk(row);
      },
      ['id', 'owner', 'column', 'value', 'now'],
      'ask'
    )
    .pipe(
      (ask: NeoAsk | null) => (ask ? { ask, todos: this.listTodos(ask.id) } : null),
      'ask',
      'receipt'
    )
    .end('receipt') as (
    id: string,
    owner: string,
    column: MatterEditColumn,
    value: string | null,
    now: number
  ) => { ask: NeoAsk; todos: NeoTodo[] } | null;

  commitTopicMerge(from: string, to: string): number {
    return rewriteNeoTopicPick(this.db, from, to);
  }

  async mergeTopic(from: string, to: string) {
    const merged = await this.write('commitTopicMerge', from, to);
    this.changed();
    return merged;
  }

  lastNeoHumanPromptAt(): number | null {
    const root = new NeoRepository(this.db).defaultBinding()?.sessionId;
    return root ? new SDKMessageRepository(this.db).lastHumanPromptAt(root) : null;
  }

  pickedTopics() {
    return readNeoTopicCounts(this.db, 0);
  }

  async saveFocusedOutcome(matter: NeoAsk, outcome: string, now: number) {
    const { id, sessionId, focusedSession } = matter;
    const receipt = await this.write(
      'commitFocusedOutcome',
      { id, sessionId, focusedSession },
      outcome,
      now
    );
    if (receipt) this.changed();
    return receipt;
  }

  readonly commitFocusedOutcome = (superpipe({})('neo.db.record-focused-outcome') as PipelineAPI)
    .input(['expected', 'outcome', 'now'])
    .pipe((expected: FocusedMatter) => this.getMatter(expected.id), 'expected', 'current')
    .pipe(
      (expected: FocusedMatter, current: NeoAsk | null) =>
        current?.status === 'open' &&
        current.sessionId === expected.sessionId &&
        current.focusedSession &&
        current.focusedSession.id === expected.focusedSession?.id &&
        current.focusedSession.adapter === expected.focusedSession.adapter
          ? { value: current.id }
          : { reason: null },
      ['expected', 'current'],
      'result:receipt'
    )
    .pipe(
      (id: string, outcome: string, now: number) => {
        const row = this.db
          .prepare(
            `UPDATE neo_matters SET outcome = ?, updated_at = ? WHERE id = ? AND status = 'open' RETURNING ${ASK_COLUMNS}`
          )
          .get(outcome, now, id) as AskRow | null;
        return row ? { ask: toAsk(row), todos: this.listTodos(id) } : null;
      },
      ['receipt', 'outcome', 'now'],
      'receipt'
    )
    .end('receipt') as (
    expected: FocusedMatter,
    outcome: string,
    now: number
  ) => { ask: NeoAsk; todos: NeoTodo[] } | null;

  settleMatter(matter: NeoAsk, status: 'done' | 'dropped', outcome: string, now: number): NeoAsk {
    this.db
      .prepare(
        "UPDATE neo_matters SET status = ?, outcome = ?, settled_at = ?, updated_at = ? WHERE id = ? AND status = 'open'"
      )
      .run(status, outcome, now, now, matter.id);
    queueHeldGoalStepSubmits(new JobQueueRepository(this.db), this.db, matter);
    for (const todo of this.listTodos(matter.id))
      if (['todo', 'doing', 'blocked'].includes(todo.state))
        queueNeoRequestReply(
          this.db,
          todo,
          this.updateTodo(
            todo,
            { state: 'removed', reason: `The ask was settled ${status}.`, finishedAt: now },
            now
          ),
          outcome,
          matter.sessionId
        );
    queueNeoRequestSettledReply(this.db, matter.id, matter.sessionId);
    const retired = this.retireQuestions(matter.id, now);
    queueRetiredGoalCards(
      new JobQueueRepository(this.db),
      this.db,
      retired.map((question) => question.id)
    );
    return this.getMatter(matter.id)!;
  }

  private withMatterTopics(matters: readonly NeoAsk[]) {
    return readNeoMatterTopics(
      this.db,
      matters,
      this.getMatters(matters.flatMap((matter) => matter.parentId ?? []))
    );
  }

  contextOwnerSession(context: { kind: 'todo' | 'ask'; id: string }): string | null {
    const id = context.kind === 'todo' ? this.getTodo(context.id)?.askId : context.id;
    return this.getMatter(id)?.sessionId ?? null;
  }

  getMatter(id: string | undefined): NeoAsk | null {
    if (id === undefined) return null;
    return foundAsk(this.db.prepare(`${ASK_SELECT} WHERE id = ?`).get(id) as AskRow | null);
  }

  listMatters(
    projectId: string | null | undefined,
    limit: number,
    work = false,
    before?: { updatedAt: number; id: string }
  ): NeoAsk[] {
    const window = work
      ? `id IN (WITH attention(id) AS MATERIALIZED (${ASK_ATTENTION})
          SELECT id FROM attention WHERE ?6 = 1
          UNION ALL SELECT id FROM (SELECT id FROM neo_matters
            WHERE (?1 = 0 OR project_id IS ?2) AND id NOT IN (SELECT id FROM attention)
              AND (?4 IS NULL OR (updated_at, id) < (?4, ?5))
            ORDER BY updated_at DESC, id DESC LIMIT ?3))`
      : `id IN (SELECT id FROM neo_matters WHERE (?1 = 0 OR project_id IS ?2)
          ORDER BY status = 'open' DESC, updated_at DESC LIMIT ?3)`;
    return (
      this.db
        .prepare(
          `${ASK_SELECT} WHERE (?1 = 0 OR project_id IS ?2) AND (${window})
          ORDER BY status = 'open' DESC, updated_at DESC, id DESC`
        )
        .all(
          projectId === undefined ? 0 : 1,
          projectId ?? null,
          limit,
          ...(work ? [before?.updatedAt ?? null, before?.id ?? null, before ? 0 : 1] : [])
        ) as AskRow[]
    ).map(toAsk);
  }

  countMatters(projectId: string | null | undefined): number {
    return (
      this.db
        .prepare('SELECT COUNT(*) AS count FROM neo_matters WHERE (?1 = 0 OR project_id IS ?2)')
        .get(projectId === undefined ? 0 : 1, projectId ?? null) as { count: number }
    ).count;
  }

  listOpenMatters(): NeoAsk[] {
    return (
      this.db.prepare(`${ASK_SELECT} WHERE status = 'open' ORDER BY rowid`).all() as AskRow[]
    ).map(toAsk);
  }

  listStalledMatters(
    before: number | null,
    includeBlocked = true,
    kind: 'any' | 'idle' | 'finished' = 'any'
  ): {
    id: string;
    sessionId: string;
    title: string;
    doneWhen: string | null;
    since: number;
    updatedAt: number;
  }[] {
    const scan = { before, includeBlocked, kind };
    return readOpenMatterLifecycleFacts(this.db, kind === 'finished').flatMap((facts) => {
      if (!decideNeoMatterLifecycle(facts, scan).stalled) return [];
      const { id, sessionId, title, doneWhen, since, updatedAt } = facts;
      return [{ id, sessionId, title, doneWhen, since, updatedAt }];
    });
  }

  getTodo(id: string): NeoTodo | null {
    const row = this.db.prepare(`${TODO_SELECT} WHERE id = ?`).get(id) as TodoRow | null;
    return row ? toTodo(row) : null;
  }

  getTodos(ids: readonly string[]): NeoTodo[] {
    return (
      this.db
        .prepare(`${TODO_SELECT} WHERE id IN (SELECT value FROM json_each(?))`)
        .all(JSON.stringify(ids)) as TodoRow[]
    ).map((row) => toTodo(row));
  }

  getMatters(ids: readonly string[]): NeoAsk[] {
    return (
      this.db
        .prepare(`${ASK_SELECT} WHERE id IN (SELECT value FROM json_each(?))`)
        .all(JSON.stringify(ids)) as AskRow[]
    ).map(toAsk);
  }

  listTodos(askId: string): NeoTodo[] {
    return (
      this.db
        .prepare(`${TODO_SELECT} WHERE matter_id = ? ORDER BY position, created_at`)
        .all(askId) as TodoRow[]
    ).map((row) => toTodo(row));
  }

  listFamilyTodos(matterId: string): NeoTodo[] {
    const root = this.getMatter(matterId)?.parentId ?? matterId;
    return this.listTodosForMatters([
      root,
      ...this.listChildMatters(root).map((matter) => matter.id),
    ]);
  }

  listTodosForMatters(matterIds: readonly string[]): NeoTodo[] {
    return (
      this.db
        .prepare(`${TODO_SELECT} WHERE matter_id IN (SELECT value FROM json_each(?))
          ORDER BY matter_id, position, created_at`)
        .all(JSON.stringify(matterIds)) as TodoRow[]
    ).map((row) => toTodo(row));
  }

  addTodo(...args: Parameters<NeoTodoInsert>): NeoTodo {
    const storage = this.storage;
    const todo = this.inTransaction(() =>
      storage.insert((id, askId, draft, now) => this.insertTodo(id, askId, draft, now, false), args)
    );
    this.changed();
    return todo;
  }

  readonly queueBreakdown = (superpipe({})('neo.plan.queue-breakdown') as PipelineAPI)
    .input(['planId', 'revision', 'expectedAt', 'instruction', 'identity', 'now'])
    .pipe(
      (
        planId: string,
        revision: string,
        expectedAt: number,
        instruction: string,
        identity: BreakdownIdentity,
        now: number
      ) =>
        this.inTransaction(() => {
          const plan = this.getCheckable(planId);
          if (!plan || plan.updatedAt !== expectedAt) return false;
          const family = this.listFamilyTodos(plan.askId);
          const id = breakdownId(planId, revision);
          const previous = this.getTodo(id);
          if (
            !needsPlanBreakdown(plan, family) ||
            (previous && previous.state !== 'removed') ||
            family.some(
              (todo) =>
                todo.breakdown?.planId === planId && !['done', 'removed'].includes(todo.state)
            )
          )
            return false;
          if (previous) {
            this.writeTodo(
              previous,
              { state: 'todo', reason: null, startedAt: null, finishedAt: null },
              now
            );
          } else
            this.addTodo(
              id,
              plan.askId,
              {
                title: 'Draft implementation steps',
                instruction,
                doneWhen: 'The daemon records implementation steps for this design revision.',
                named: null,
                check: null,
                approvedAt: now,
                breakdown: { planId, revision },
              },
              now
            );
          new NeoTodoSessionRepository(this.db).create(
            id,
            { verb: 'start', adapter: 'hyperneo', ...identity },
            false,
            !!previous
          );
          return true;
        }),
      ['planId', 'revision', 'expectedAt', 'instruction', 'identity', 'now'],
      'queued'
    )
    .pipe((queued: boolean) => this.notifyBreakdownChanges(queued, true), 'queued', 'changed')
    .end('changed') as (
    planId: string,
    revision: string,
    expectedAt: number,
    instruction: string,
    identity: BreakdownIdentity,
    now: number
  ) => boolean;

  readonly restartBreakdown = (superpipe({})('neo.plan.restart-breakdown') as PipelineAPI)
    .input(['jobId', 'expectedAt', 'line', 'now'])
    .pipe(
      (jobId: string, expectedAt: number, line: BreakdownIdentity, now: number) =>
        this.inTransaction(() => {
          const job = this.getTodo(jobId);
          const sessions = new NeoTodoSessionRepository(this.db);
          if (
            !job?.breakdown ||
            job.updatedAt !== expectedAt ||
            !restartBreakdown(job, sessions.readCard(jobId), line)
          )
            return false;
          sessions.create(jobId, { verb: 'start', adapter: 'hyperneo', ...line }, true);
          sessions.recordRetry(jobId);
          this.writeTodo(
            job,
            { state: 'todo', reason: null, startedAt: null, finishedAt: null },
            now
          );
          return true;
        }),
      ['jobId', 'expectedAt', 'line', 'now'],
      'restarted'
    )
    .pipe(
      (restarted: boolean) => this.notifyBreakdownChanges(restarted, true),
      'restarted',
      'changed'
    )
    .end('changed') as (
    jobId: string,
    expectedAt: number,
    line: BreakdownIdentity,
    now: number
  ) => boolean;

  recordBreakdown = (superpipe({})('neo.db.record-plan-breakdown') as PipelineAPI)
    .input(['jobId', 'expectedPlanAt', 'sender', 'steps', 'identity', 'now', 'folder'])
    .pipe(
      (
        jobId: string,
        expectedPlanAt: number,
        sender: WorkRef,
        steps: ReportedPlanSteps,
        identity: BreakdownIdentity,
        now: number,
        folder: NeoWorkerFolder | null
      ) => {
        if (!steps.length) return null;
        return this.inTransaction(() => {
          const job = this.getCheckable(jobId);
          const plan = job?.breakdown && this.getCheckable(job.breakdown.planId);
          const sessions = new NeoTodoSessionRepository(this.db);
          if (
            !job?.breakdown ||
            !plan ||
            plan.updatedAt !== expectedPlanAt ||
            neoBreakdownHead(this.db, plan) !== job.breakdown.revision ||
            neoWorkerKey(sessions.readRef(jobId)) !== neoWorkerKey(sender) ||
            !needsPlanBreakdown(plan, this.listFamilyTodos(plan.askId))
          )
            return null;
          const policies = neoTodoPolicies(this.db);
          const scope = { ask: { id: plan.askId } };
          const planTarget = sessions.get(plan.id);
          const place = planTarget?.verb === 'start' && planTarget.place;
          for (const { id, title, instruction, doneWhen, check, named, dependsOn } of steps) {
            this.addTodo(
              id,
              plan.askId,
              { title, instruction, doneWhen, check, named, dependsOn, approvedAt: now },
              now,
              neoTodoRepository({ check, named }, policies, scope)
            );
            sessions.create(
              id,
              { verb: 'start', adapter: 'hyperneo', ...identity, ...(place ? { place } : {}) },
              false
            );
          }
          return this.commitState(
            job.id,
            { state: 'done', finishedAt: now, evidence: 'Implementation steps recorded.' },
            now,
            { state: 'no_opinion' },
            true,
            folder
          );
        });
      },
      ['jobId', 'expectedPlanAt', 'sender', 'steps', 'identity', 'now', 'folder'],
      'recorded'
    )
    .pipe(
      (recorded: CommittedTodo | null) => {
        this.notifyBreakdownChanges(!!recorded, true);
        return recorded;
      },
      'recorded',
      'recorded'
    )
    .end('recorded') as (
    jobId: string,
    expectedPlanAt: number,
    sender: WorkRef,
    steps: ReportedPlanSteps,
    identity: BreakdownIdentity,
    now: number,
    folder: NeoWorkerFolder | null
  ) => CommittedTodo | null;

  private notifyBreakdownChanges(written: boolean, targetChanged: boolean): boolean {
    if (!written) return false;
    this.changes?.notifyChange('neo_matters');
    this.changes?.notifyChange('neo_todos');
    if (targetChanged) this.changes?.notifyChange('neo_todo_sessions');
    return true;
  }

  private insertTodo(
    id: string,
    askId: string,
    draft: NeoTodoDraft,
    now: number,
    notify = true
  ): NeoTodo {
    this.db
      .prepare(
        `INSERT INTO neo_todos (id, matter_id, position, title, done_when, check_json, instruction, named,
           added_after_start, priority, depends_on, approved_at, produces_follow_up, plan, delivery_scope, desktop_apps, created_at, updated_at, breakdown_json)
         VALUES (?, ?, (SELECT COALESCE(MAX(position) + 1, 0) FROM neo_todos WHERE matter_id = ?), ?, ?, ?, ?, ?,
           EXISTS (SELECT 1 FROM neo_todos WHERE matter_id = ? AND started_at IS NOT NULL), ?,
           ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        askId,
        askId,
        draft.title,
        draft.doneWhen,
        draft.check ? JSON.stringify(draft.check) : null,
        draft.instruction,
        draft.named || draft.estimate
          ? JSON.stringify({
              ...draft.named,
              desktopControl: undefined,
              workEstimate: draft.estimate,
            })
          : null,
        askId,
        draft.priority ?? 'normal',
        JSON.stringify(draft.dependsOn ?? []),
        draft.approvedAt ?? null,
        draft.producesFollowUp || draft.plan ? 1 : 0,
        draft.plan ? 1 : 0,
        draft.plan ? (draft.deliveryScope ?? 'implementation') : null,
        draft.desktopScope?.length ? JSON.stringify(draft.desktopScope) : null,
        now,
        now,
        draft.breakdown ? JSON.stringify(draft.breakdown) : null
      );
    if (draft.dependsOn?.length) this.pruneQuestions(askId, now);
    this.touchMatter(askId, now, notify);
    const todo = this.getTodo(id)!;
    this.queueGoalStepReport(null, todo, 1);
    return todo;
  }

  private queueGoalStepReport(before: NeoTodo | null, after: NeoTodo, revision: number): void {
    if (neoGoalStepId(after)) queueNeoGoalStepReport(this.db, before, after, revision);
  }

  private stateFacts(
    todo: NeoTodo,
    change: NeoTodoPatch,
    judgement: NeoTodoJudgement,
    folder: NeoWorkerFolder | null = null
  ): TodoStateFacts {
    const live = this.db
      .prepare('SELECT ref, live_status AS status FROM neo_todo_sessions WHERE todo_id = ?')
      .get(todo.id) as { ref: string | null; status: string | null } | null;
    const cards = this.todoCards(todo);
    return {
      todo,
      change,
      judgement,
      matterOpen: this.getMatter(todo.askId)?.status === 'open',
      order: this.db
        .prepare(
          `SELECT id, state, started_at AS startedAt FROM neo_todos
             WHERE matter_id = ? ORDER BY position, created_at`
        )
        .all(todo.askId) as Pick<NeoTodo, 'id' | 'state' | 'startedAt'>[],
      cardOpen: neoTodoCovered(todo, cards),
      approvalOpen: neoTodoCovered(
        todo,
        cards.filter((card) => card.action)
      ),
      dispatched: !!live?.ref || todo.startedAt !== null,
      live: live?.status ?? null,
      folder,
    };
  }

  restoreTodo(todo: NeoTodo, change: NeoTodoPatch, now: number): NeoTodo | null {
    return this.writeTodo(todo, change, now);
  }

  updateTodo(todo: NeoTodo, change: NeoTodoPatch, now: number): NeoTodo {
    this.pruneQuestions(todo.askId, now);
    const current = this.getTodo(todo.id)!;
    return recomputeTodoState(
      () => this.stateFacts(current, change, { state: 'no_opinion' }),
      (decision) => this.writeTodo(current, decision.patch, now)!,
      now
    );
  }

  async recompute(
    todo: NeoTodo,
    change: NeoTodoPatch,
    now: number,
    judgement: NeoTodoJudgement,
    advance: (id: string) => Promise<unknown>
  ): Promise<NeoTodo> {
    this.pruneQuestions(todo.askId, now);
    const current = this.getTodo(todo.id)!;
    if (current.state === 'removed') return current;
    return recomputeTodoStateAsync(
      () => this.stateFacts(current, change, judgement),
      async (plan) => {
        const written = this.writeTodo(current, plan.patch, now)!;
        if (plan.startNext) await advance(plan.startNext);
        return written;
      },
      now
    );
  }

  commitState(
    todoId: string,
    change: NeoTodoPatch,
    now: number,
    judgement: NeoTodoJudgement,
    prune = true,
    folder: NeoWorkerFolder | null = null
  ): CommittedTodo {
    let current = this.getTodo(todoId);
    if (!current) return { todo: null, startNext: null };
    if (prune) {
      this.pruneQuestions(current.askId, now);
      current = this.getTodo(todoId)!;
    }
    if (current.state === 'removed') return { todo: current, startNext: null };
    return recomputeTodoState(
      () => this.stateFacts(current, change, judgement, folder),
      (plan) => {
        const todo = this.writeTodo(current, plan.patch, now, false, prune)!;
        return {
          todo,
          startNext: plan.startNext,
          leftovers: neoLeftoversMessage(current, todo),
        };
      },
      now
    );
  }

  private writeTodo(
    todo: NeoTodo,
    change: NeoTodoPatch,
    now: number,
    claim = false,
    prune = true
  ): NeoTodo | null {
    if (!Object.keys(change).length) return this.getTodo(todo.id);
    const patch: NeoTodoPatch =
      change.state && change.state !== 'blocked'
        ? { ...change, blockedReason: null, nextAction: null, blockedBy: null }
        : change;
    if (todo.hold && patch.blockedBy !== undefined && patch.blockedBy !== 'held')
      patch.hold = undefined;
    if (todo.wait && patch.blockedBy !== undefined && patch.blockedBy !== 'waiting')
      patch.wait = undefined;
    const keys = Object.keys(patch) as (keyof NeoTodoPatch)[];
    const written = this.db.transaction(() => {
      const before = neoGoalStepId(todo) || patch.check ? this.getTodo(todo.id) : null;
      const row = this.db
        .prepare(
          `UPDATE neo_todos SET ${keys.map((key) => `${TODO_COLUMNS[key]} = ?`).join(', ')}${
            keys.length ? ', ' : ''
          }revision = revision + 1, updated_at = ? WHERE id = ?${claim ? " AND state = 'todo'" : ''} RETURNING revision`
        )
        .get(
          ...keys.map((key) =>
            key === 'named'
              ? JSON.stringify(
                  todo.estimate
                    ? { ...patch.named, workEstimate: todo.estimate }
                    : (patch.named ?? null)
                )
              : key === 'check' || key === 'artifacts' || key === 'dependsOn'
                ? JSON.stringify(patch[key] ?? null)
                : (key === 'hold' || key === 'wait') && patch[key]
                  ? JSON.stringify(patch[key])
                  : key === 'producesFollowUp'
                    ? Number(patch[key] === true)
                    : (patch[key] ?? null)
          ),
          Math.max(
            now,
            patch.hold?.heldAt ??
              patch.wait?.since ??
              todo.hold?.heldAt ??
              todo.wait?.since ??
              todo.updatedAt
          ),
          todo.id
        ) as { revision: number } | null;
      if (!row) return null;
      if (patch.state === 'doing' && isNeoCardWait(todo)) {
        const sessions = new NeoTodoSessionRepository(this.db);
        sessions.recordNudge(todo.id, { ...sessions.readNudge(todo.id), since: now, nudges: 0 });
      }
      if (
        prune &&
        (patch.state ||
          'title' in patch ||
          'instruction' in patch ||
          'doneWhen' in patch ||
          'dependsOn' in patch ||
          'check' in patch)
      )
        this.pruneQuestions(todo.askId, now);
      const after = this.getTodo(todo.id)!;
      this.queueGoalStepReport(before, after, row.revision);
      return after;
    })();
    if (!written) return null;
    this.touchMatter(todo.askId, now);
    return this.getTodo(todo.id)!;
  }

  claimStart(todo: NeoTodo, now: number): NeoTodo | null {
    this.pruneQuestions(todo.askId, now);
    const current = this.getTodo(todo.id)!;
    return recomputeTodoState(
      () => this.stateFacts(current, { state: 'doing', startedAt: now }, { state: 'no_opinion' }),
      (decision) =>
        decision.patch.state === 'doing'
          ? this.writeTodo(current, decision.patch, now, true)
          : null,
      now
    );
  }

  listCheckable(stalledBefore?: number, queuedBefore?: number, breakdownOnly = false): NeoTodo[] {
    return (
      this.db
        .prepare(
          `${TODO_SELECT} WHERE state IN ('todo', 'doing', 'blocked')
             AND matter_id IN (SELECT id FROM neo_matters WHERE status = 'open')
             AND ((?3 AND breakdown_json IS NOT NULL) OR (NOT ?3
             AND (?1 IS NULL OR (((state = 'blocked' AND blocked_by IN ('stalled', 'environment') AND updated_at <= ?1)
               OR (state = 'todo' AND created_at <= ?2 AND check_json IS NOT NULL AND COALESCE(TRIM(instruction), '') = ''))
               AND matter_id IN (SELECT a.id FROM neo_matters a JOIN sessions s ON s.id = a.session_id WHERE s.status = 'active')))))`
        )
        .all(stalledBefore ?? null, queuedBefore ?? null, Number(breakdownOnly)) as TodoRow[]
    ).map((row) => toTodo(row));
  }

  getCheckable(id: string): NeoTodo | null {
    const row = this.db
      .prepare(
        `${TODO_SELECT} WHERE id = ? AND state IN ('todo', 'doing', 'blocked')
           AND matter_id IN (SELECT id FROM neo_matters WHERE status = 'open')`
      )
      .get(id) as TodoRow | null;
    return row ? toTodo(row) : null;
  }

  breakdownPlan(planId: string): NeoTodo | null {
    const plan = this.getCheckable(planId);
    return plan && needsPlanBreakdown(plan, this.listFamilyTodos(plan.askId)) ? plan : null;
  }

  listLiveBreakdowns(): NeoTodo[] {
    return this.listCheckable(undefined, undefined, true);
  }

  implementationKinds() {
    return neoImplementationKinds(neoTodoPolicies(this.db));
  }

  planFreeze(
    family: readonly NeoTodo[],
    after: Parameters<typeof neoPlanFrozen>[1]
  ): string | null {
    return neoPlanFrozen(
      family,
      after,
      this.listQuestionsForMatters([...new Set(family.map(({ askId }) => askId))]).filter(
        (card) => card.retireWhen != null
      ),
      this.implementationKinds()
    );
  }

  planConsent(todo: NeoTodo, revision: string): boolean {
    return (
      this.getCheckable(todo.id) !== null &&
      neoPlanConsent(this.planFacts(todo, this.listQuestions(todo.askId)), revision)
    );
  }

  postPlanSignoff(input: {
    todoId: string;
    revision: string;
    manual: boolean;
    preview?: ArtifactProjection;
    review?: NeoStatusLine;
    packIds: string[];
    now: number;
  }): boolean {
    const { todoId, revision, manual, preview, review, packIds, now } = input;
    return this.inTransaction(() => {
      const todo = this.getCheckable(todoId);
      if (!todo?.plan || todo.approvedAt === null || todo.blockedBy === 'failure') return false;
      const facts = this.planFacts(todo, this.listQuestions(todo.askId));
      if (!facts.managed || facts.subject?.revision !== revision) return false;
      let pruned = false;
      for (const card of facts.cards)
        if (card.cause === NEO_PLAN_SIGNOFF && card.state === 'open')
          pruned = this.prunePlanSignoff(card, now) || pruned;
      const policy = neoCardPolicy(
        neoTodoPolicies(this.db).filter(({ id }) => packIds.includes(id)),
        { kind: 'planSignoff', todo, revision }
      );
      if (policy?.kind !== 'planSignoff') return pruned;
      const draft = planNeoSignoffCard(facts, { ...policy, ...preview }, manual, review);
      if (!draft) return pruned;
      this.retireOutdatedSignoff(todoId, review, now);
      openDaemonCard(this, crypto.randomUUID(), todo.askId, draft, now);
      return true;
    });
  }

  retireOutdatedSignoff(
    todoId: string,
    review: NeoStatusLine | null | undefined,
    now: number
  ): boolean {
    const todo = this.getCheckable(todoId);
    if (!todo) return false;
    return this.listQuestions(todo.askId)
      .filter((card) => card.todoId === todoId && signoffReviewOutdated(card, review))
      .map((card) => this.retireQuestion(card, 'The review or checks changed', null, now))
      .some(Boolean);
  }

  planSignoffPreview(todoId: string, review?: NeoStatusLine) {
    const plan = this.getCheckable(todoId);
    if (!plan || plan.approvedAt === null || plan.blockedBy === 'failure') return null;
    const subject = signoffSubject(this.planFacts(plan, this.listQuestions(plan.askId)), review);
    return { revision: subject?.revision ?? null };
  }

  planCheckFacts(todoId: string, sessionId?: string) {
    const todo = this.getCheckable(todoId);
    if (
      !todo?.plan ||
      todo.approvedAt === null ||
      todo.blockedBy === 'failure' ||
      todo.deliveryScope === 'design'
    )
      return null;
    const ask = this.getMatter(todo.askId);
    if (!ask || (sessionId !== undefined && ask.sessionId !== sessionId)) return null;
    return { ...this.planFacts(todo), ask };
  }

  planFacts(
    todo: NeoTodo,
    cards: readonly NeoQuestion[] = [],
    family: readonly NeoTodo[] = this.listFamilyTodos(todo.askId)
  ) {
    const facts = neoRecordedPlanFacts(todo, family, cards);
    const policy = facts.plan
      ? neoTodoPolicies(this.db).find(({ id }) => id === todo.check?.pack)?.todos
      : undefined;
    const { revision, merged } = policy?.planRevision?.(todo) ?? { revision: '', merged: false };
    const subject = facts.plan ? neoPlanSubject(todo, facts.steps, revision) : null;
    const current = { ...facts, merged, subject };
    return {
      ...current,
      managed:
        policy?.planConsentNeeded?.(todo) &&
        (!merged ||
          !facts.steps.length ||
          todo.deliveryScope === 'design' ||
          (subject !== null && neoPlanConsent(current, subject.revision))),
    };
  }

  openActionCards() {
    return this.actionQuestions("state = 'open' AND action_json IS NOT NULL");
  }

  private actionQuestions(condition: string) {
    return (this.db.prepare(`${QUESTION_SELECT} WHERE ${condition}`).all() as QuestionRow[]).map(
      toQuestion
    );
  }

  retireActionCard(card: NeoQuestion, now: number) {
    const reason = actionCardExpired(card, now) ? ACTION_CARD_EXPIRED : 'page changed';
    return this.inTransaction(() =>
      this.retireQuestionAndNotify(
        card,
        `${reason}, the worker will ask again`,
        now,
        `Desktop approval ${card.id} closed: ${reason}. No input was sent. Have the worker read the page and request one fresh approval if still needed.`,
        new NeoRepository(this.db).defaultBinding()?.sessionId
      )
    );
  }

  openQuestionChecks() {
    const attached = this.listQuestionsForMatters(this.listOpenMatters().map((ask) => ask.id));
    const standalone = this.readAskQuestions(
      null,
      "AND state = 'open' AND (input_message_id IS NOT NULL OR retire_when_json IS NOT NULL)"
    ).map(toQuestion);
    return [...attached, ...standalone]
      .filter((question) => question.state === 'open')
      .map((question) => ({
        question,
        todo: question.todoId ? this.getTodo(question.todoId) : null,
      }));
  }

  retireCheckedQuestion(
    question: NeoQuestion,
    check: NeoTodoCheck | null,
    evidence: string,
    now: number
  ): NeoQuestion | null {
    return this.inTransaction(() => {
      const current = this.getQuestion(question.id);
      const ask = current ? this.getMatter(current.askId) : null;
      if (
        current?.state !== 'open' ||
        (current.askId !== undefined && ask?.status !== 'open') ||
        JSON.stringify(
          current.retireWhen ?? (current.todoId ? this.getTodo(current.todoId)?.check : null)
        ) !== JSON.stringify(check)
      )
        return null;
      return this.retireQuestionAndNotify(
        current,
        evidence,
        now,
        `Retired question ${current.id}: ${evidence}`,
        new NeoRepository(this.db).defaultBinding()?.sessionId
      );
    });
  }

  discardQuestion(question: NeoQuestion, reason: string, now: number): NeoQuestion | null {
    const evidence = `${HUMAN_QUESTION_DECLINE}${reason}`;
    return this.inTransaction(() =>
      this.retireQuestionAndNotify(
        question,
        evidence,
        now,
        `The human declined to answer question ${question.id}. No decision was made. Leave the work unresolved.`
      )
    );
  }

  private retireQuestionAndNotify(
    current: NeoQuestion,
    evidence: string,
    now: number,
    notice: string,
    roundTarget?: string
  ): NeoQuestion | null {
    const owner = this.questionOwner(current);
    if (!owner) return null;
    const retired = this.retireQuestion(current, evidence, null, now);
    if (!retired) return null;
    const to = { kind: 'session' as const, sessionId: owner };
    const entry = createMailboxEntry({
      to,
      origin: renderAddress(to),
      messageUuid: `neo-question-retired:${current.id}`,
      message: {
        type: 'user',
        parent_tool_use_id: null,
        inputKind: 'system',
        neoWakeEvent: true,
        message: {
          role: 'user',
          content: notice.replace(/\s+/g, ' '),
        },
      },
    });
    if (owner === roundTarget) {
      new NeoWakeQueueRepository(this.db).holdOnce(
        entry,
        `question.retired:${current.id}`,
        {
          kind: 'question.retired',
          subject: { type: 'question', id: current.id },
          since: now,
          level: 4,
          latestOnly: false,
        },
        undefined,
        owner
      );
      return retired;
    }
    const queued = enqueueMailboxEntry(new JobQueueRepository(this.db), entry);
    if (queued.kind === 'rejected') throw new Error(queued.reason);
    return retired;
  }

  getQuestion(id: string): (NeoQuestion & { inputMessageId?: string }) | null {
    const row = this.questionRow(id);
    if (!row) return null;
    const question = toQuestion(row);
    return row.inputMessageId ? { ...question, inputMessageId: row.inputMessageId } : question;
  }

  questionWithMatterOwner(id: string) {
    const question = this.getQuestion(id);
    if (!question?.askId) return null;
    return { question, sessionId: this.getMatter(question.askId)?.sessionId ?? null };
  }

  reopenChatApproval(question: NeoQuestion, options: readonly string[], now: number): void {
    this.inTransaction(() => {
      const current = this.getQuestion(question.id);
      if (current?.state !== 'answered' || current.answeredBy !== 'chat') return;
      this.changeQuestion(current.id, {
        state: 'open',
        options: JSON.stringify(options),
        answer: null,
        answered_by: null,
        answered_at: null,
        answer_provenance_json: null,
      });
      this.touchMatter(current.askId, now);
    });
  }

  private questionRow(id: string): QuestionRow | null {
    return this.db.prepare(`${QUESTION_SELECT} WHERE id = ?`).get(id) as QuestionRow | null;
  }

  holdQuestion(id: string, held: boolean, requestId: string, now: number): NeoQuestion | null {
    const changed = this.db.transaction(() => {
      const row = this.questionRow(id);
      if (row?.state !== 'open') return null;
      const requests = JSON.parse(row.holdRequests ?? '[]') as string[];
      if (requests.includes(requestId)) return false;
      const heldAt = held ? (row.heldAt ?? now) : null;
      this.changeQuestion(id, {
        held_at: heldAt,
        hold_requests: JSON.stringify([...requests, requestId]),
      });
      return heldAt !== row.heldAt;
    })();
    if (changed === null) return null;
    const question = this.getQuestion(id);
    if (changed && question) this.touchMatter(question.askId, now);
    return question;
  }

  markCardActionsApplied(id: string, now: number): void {
    this.changeQuestion(id, { actions_applied_at: now }, 'answered');
  }

  listBlockingQuestions(askId: string): AttachedQuestion[] {
    return this.listQuestions(askId, true);
  }

  listQuestions(askId: string, blockingOnly = false): AttachedQuestion[] {
    const advisory = blockingOnly ? `AND NOT ${NEO_ADVISORY_QUESTION('neo_questions')}` : '';
    return this.readAskQuestions(askId, advisory).map((row) =>
      requireAttachedQuestion(toQuestion(row))
    );
  }

  private readAskQuestions(askId: string | null, condition: string): QuestionRow[] {
    return this.db
      .prepare(`${QUESTION_SELECT} WHERE matter_id IS ? ${condition} ORDER BY created_at, rowid`)
      .all(askId) as QuestionRow[];
  }

  listQuestionsForMatters(matterIds: readonly string[]): AttachedQuestion[] {
    return (
      this.db
        .prepare(`${QUESTION_SELECT} WHERE matter_id IN (SELECT value FROM json_each(?))
          ORDER BY matter_id, created_at, rowid`)
        .all(JSON.stringify(matterIds)) as QuestionRow[]
    ).map((row) => requireAttachedQuestion(toQuestion(row)));
  }

  questionOwner(question: NeoQuestion): string | null {
    return question.sessionId ?? this.getMatter(question.askId)?.sessionId ?? null;
  }

  openSessionQuestions(sessionId: string): NeoQuestion[] {
    const owned = this.listOpenMatters().filter((ask) => ask.sessionId === sessionId);
    return [
      ...this.listQuestionsForMatters(owned.map((ask) => ask.id)),
      ...this.standaloneQuestions().filter((question) => question.sessionId === sessionId),
    ].filter((question) => question.state === 'open');
  }

  standaloneQuestions(): StandaloneQuestion[] {
    return this.readAskQuestions(null, "AND state = 'open'")
      .map(toQuestion)
      .filter((question) => question.sessionId !== undefined);
  }

  askQuestion(id: string, askId: string, draft: NeoQuestionDraft, now: number): AttachedQuestion;
  askQuestion(
    id: string,
    owner: Pick<StandaloneQuestion, 'sessionId'>,
    draft: NeoQuestionDraft,
    now: number
  ): StandaloneQuestion;
  askQuestion(id: string, owner: QuestionOwner, draft: NeoQuestionDraft, now: number): NeoQuestion;
  askQuestion(id: string, owner: QuestionOwner, draft: NeoQuestionDraft, now: number): NeoQuestion {
    return this.inTransaction(() => {
      const card = this.insertQuestion(id, owner, draft, now);
      this.recomputeCardSteps(card.todos, now);
      return card;
    });
  }

  private recomputeCardSteps(ids: readonly string[], now: number): void {
    for (const id of ids) this.commitState(id, {}, now, { state: 'no_opinion' }, false);
  }

  private insertQuestion(
    id: string,
    owner: QuestionOwner,
    draft: NeoQuestionDraft,
    now: number
  ): NeoQuestion {
    const askId = typeof owner === 'string' ? owner : undefined;
    const sessionId = typeof owner === 'string' ? null : owner.sessionId;
    if (askId === undefined && (draft.todoId != null || draft.todos?.length))
      throw new Error('A standalone question cannot link todos.');
    const linked = draft.todos ?? (draft.todoId ? [draft.todoId] : undefined);
    const held =
      linked ??
      (askId === undefined
        ? []
        : neoAskQuestionHolds(
            [askId, ...this.listChildMatters(askId).map((ask) => ask.id)].flatMap((id) =>
              this.listTodos(id)
            )
          ));
    this.db
      .prepare(
        `INSERT INTO neo_questions (id, matter_id, session_id, input_message_id, text, kind, options, option_details_json, recommended, multiple, no_label, yes_label,
           todos, confirm_json, archive_json, action_json, document, reply_to_json, todo_id, artifacts_json, source_session_json, retire_when_json, subject_json, cause, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        askId ?? null,
        sessionId,
        askId === undefined ? (draft.inputMessageId ?? null) : null,
        draft.text,
        draft.kind,
        draft.options ? JSON.stringify(draft.options) : null,
        draft.optionDetails ? JSON.stringify(draft.optionDetails) : null,
        draft.recommended ?? null,
        draft.multiple ? 1 : 0,
        draft.noLabel,
        draft.yesLabel,
        JSON.stringify(held),
        draft.confirm ? JSON.stringify(draft.confirm) : null,
        draft.archive ? JSON.stringify(draft.archive) : null,
        draft.action ? JSON.stringify(draft.action) : null,
        draft.document ?? null,
        draft.replyTo ? JSON.stringify(draft.replyTo) : null,
        draft.todoId ?? null,
        draft.artifacts ? JSON.stringify(draft.artifacts) : null,
        draft.sourceSession ? JSON.stringify(draft.sourceSession) : null,
        draft.retireWhen ? JSON.stringify(draft.retireWhen) : null,
        draft.subject ? JSON.stringify(draft.subject) : null,
        draft.cause ?? null,
        now
      );
    this.touchMatter(askId, now, true, draft.cause === 'relay-session-proposal');
    const question = this.getQuestion(id);
    if (askId !== undefined) return requireAttachedQuestion(question);
    if (question?.sessionId === undefined) throw new Error('Expected a standalone question.');
    return question;
  }

  answerQuestionWithPlanGuard(
    question: NeoQuestion,
    answer: NeoQuestionAnswer,
    by: 'button' | 'chat',
    now: number,
    provenance?: NeoAnswerProvenance,
    requireUnheld = false,
    matterKey?: NeoMatterKey,
    desktopInputs?: DesktopInputs
  ): NeoQuestion | null | string {
    if (
      question.askId === undefined ||
      (!hasPlanSubject(question) && question.cause !== NEO_PLAN_DESIGN_SCOPE)
    )
      return this.writeQuestionAnswer(
        question,
        answer,
        by,
        now,
        undefined,
        provenance,
        [],
        requireUnheld,
        matterKey,
        desktopInputs
      );
    return this.inTransaction(() => {
      const current = this.getQuestion(question.id);
      if (!current?.askId || current.state !== 'open' || (requireUnheld && current.heldAt != null))
        return null;
      const family = this.listFamilyTodos(current.askId);
      if (hasPlanSubject(current)) {
        if (by !== 'button') return 'button_required: the human must use the card button.';
        const plan = current.todoId && this.getCheckable(current.todoId);
        if (!plan || plan.blockedBy === 'failure') return 'question_closed: the plan ended.';
        if (this.prunePlanSignoff(current, now)) return 'question_closed: the plan changed.';
      }
      const effects = planNeoDesignScopeAnswer(current, family, answer, by);
      return (
        this.planFreeze(family, neoTodosAfterWrites(family, effects)) ??
        neoPlanStepLoss(
          family,
          effects,
          this.listQuestionsForMatters([...new Set(family.map(({ askId }) => askId))])
        ) ??
        neoSourcePlanRefusal(
          this.getMatter(current.askId) ?? {},
          neoTodosAfterWrites(family, effects).filter((todo) => todo.askId === current.askId)
        ) ??
        this.answerQuestion(current, answer, by, now, undefined, provenance, effects, requireUnheld)
      );
    });
  }

  answerQuestion(
    ...args: Parameters<NeoMatterRepository['writeQuestionAnswer']>
  ): NeoQuestion | null {
    const result = this.writeQuestionAnswer(...args);
    return typeof result === 'string' ? null : result;
  }

  private writeQuestionAnswer(
    question: NeoQuestion,
    answer: NeoQuestionAnswer,
    by: 'button' | 'chat',
    now: number,
    approval?: { sessionId: string; messageId: string },
    provenance?: NeoAnswerProvenance,
    effects: readonly { todo: NeoTodo; patch: NeoTodoPatch }[] = [],
    requireUnheld = false,
    matterKey: NeoMatterKey = () => null,
    desktopInputs?: DesktopInputs
  ): NeoQuestion | null | string {
    if (question.action && actionCardExpired(question, now)) {
      this.retireActionCard(question, now);
      return `question_closed: ${ACTION_CARD_EXPIRED}, the worker will ask again`;
    }
    let settingsChanged: 'rules' | 'preferences' | undefined;
    const changed = this.db.transaction(() => {
      const proposal = question.sessionId && this.matterProposals.getMatterProposal(question.id);
      if (proposal && by !== 'button')
        return 'button_required: the human must use the card button.';
      const site =
        question.cause === NEO_DESKTOP_SITE && question.subject && 'site' in question.subject
          ? question.subject
          : null;
      if (site && by !== 'button') return 'button_required: the human must use the card button.';
      const sites =
        site && question.askId && [answer].flat()[0] === question.options?.[0]
          ? withAddedSite(
              this.getMatter(question.askId)?.desktopApps ?? [],
              site,
              (question.todoId && this.getTodo(question.todoId)?.desktopApps) || []
            )
          : null;
      if (sites && 'reason' in sites && sites.reason !== SITE_LISTED) return sites.reason;
      const toOpen =
        proposal && answer === 'yes' && this.getQuestion(question.id)?.state === 'open'
          ? this.planProposalApproval(proposal, matterKey)
          : null;
      if (toOpen && 'reason' in toOpen) return toOpen.reason;
      const answered = this.changeQuestion(
        question.id,
        {
          state: 'answered',
          answer: JSON.stringify(answer),
          answered_by: by,
          answered_at: now,
          answer_provenance_json: provenance ? JSON.stringify(provenance) : null,
        },
        'open',
        requireUnheld
      );
      if (proposal) {
        if (answered && toOpen) {
          const { desktopApps } = toOpen.value;
          const matter = this.openMatter({
            ...toOpen.value,
            ...(desktopApps && {
              desktopApps: withDesktopInputs(
                desktopApps,
                by === 'button' ? desktopInputs : undefined
              ),
            }),
            id: crypto.randomUUID(),
            createdAt: now,
          });
          if (
            !this.matterProposals.writeMatterProposal({
              questionId: question.id,
              matterId: matter.id,
            })
          )
            throw new Error('Expected to link the accepted proposal.');
          queueHeldGoalStepSubmits(new JobQueueRepository(this.db), this.db, matter);
        }
        return answered;
      }
      if (answered) {
        if (sites && 'value' in sites && question.askId)
          this.setOpenMatter(question.askId, 'desktop_apps', JSON.stringify(sites.value), now);
        const isProposal =
          question.askId !== undefined && question.id === proposalQuestionId(question.askId);
        if (isProposal && answer === 'no') {
          const ask = this.getMatter(question.askId);
          if (ask?.status === 'open')
            this.settleMatter(ask, 'dropped', 'The human declined the proposal.', now);
        }
        if (isProposal && answer !== 'no')
          queueHeldGoalStepSubmits(
            new JobQueueRepository(this.db),
            this.db,
            this.getMatter(question.askId)
          );
        for (const { todo, patch } of effects)
          this.commitState(todo.id, patch, now, { state: 'no_opinion' }, false);
        this.recomputeCardSteps(this.getQuestion(question.id)!.todos, now);
        queueNeoGoalAnswer(new JobQueueRepository(this.db), this.db, question.id, answer, by);
        if (question.askId !== undefined) this.pruneQuestions(question.askId, now);
        const preferences = applyPackPreferenceAnswer(this.db, question.id);
        if (preferences.ok && preferences.applied) settingsChanged = 'preferences';
        const rules = applyNeoRuleAnswer(this.db, question.id, approval);
        if (rules.ok && rules.changed) settingsChanged = 'rules';
        const kept = [answer].flat().join('\n') === question.options?.at(-1);
        if (question.askId !== undefined && (preferences.ok || rules.ok || kept))
          this.settleCardAsk(question.id, preferences.ok || rules.ok, now);
      }
      return answered;
    })();
    if (typeof changed === 'string') return changed;
    if (!changed) return null;
    this.touchMatter(question.askId, now);
    if (settingsChanged) this.settingsChanged(settingsChanged);
    return this.getQuestion(question.id);
  }

  private planProposalApproval(
    proposal: NonNullable<ReturnType<NeoMatterRepository['matterProposals']['getMatterProposal']>>,
    matterKey: NeoMatterKey
  ) {
    const candidate = <T extends Parameters<NeoMatterKey>[0]>(draft: T) => ({
      ...draft,
      key: matterKey(draft),
    });
    return planNeoProposalYes(
      {
        projectExists:
          !proposal.projectId || !!new NeoRepository(this.db).getProject(proposal.projectId),
        goalExists: !proposal.goalId || !!new SessionGoalRepository(this.db).get(proposal.goalId),
        matterKey: matterKey(proposal),
        openMatters: this.listOpenMatters()
          .filter(({ sessionId }) => sessionId === proposal.sessionId)
          .map((matter) => ({ ...candidate(matter), goalId: matter.goalId ?? null })),
        pendingProposals: this.matterProposals
          .listPendingMatterProposals(proposal.sessionId)
          .map((pending) => ({ ...candidate(pending), id: pending.questionId })),
      },
      proposal
    );
  }

  settleCardAsk(questionId: string, applied: boolean, now: number): void {
    const ask = this.getMatter(cardAskId(questionId));
    if (
      ask?.status !== 'open' ||
      this.listTodos(ask.id).some((todo) => ['todo', 'doing', 'blocked'].includes(todo.state)) ||
      this.listQuestions(ask.id).some((question) => question.state === 'open') ||
      this.listChildMatters(ask.id).some((child) => child.status === 'open')
    )
      return;
    this.settleMatter(
      ask,
      applied ? 'done' : 'dropped',
      applied ? 'The human applied the change.' : 'The human kept the current values.',
      now
    );
  }

  retireQuestion(
    question: NeoQuestion,
    reason: string,
    replacedBy: string | null,
    now: number,
    unheld = false
  ): NeoQuestion | null {
    const changed = this.db.transaction(() => {
      const retired = this.changeQuestion(
        question.id,
        { state: 'retired', retired_reason: reason, replaced_by: replacedBy },
        'open',
        unheld
      );
      if (retired) {
        this.recomputeCardSteps(this.getQuestion(question.id)!.todos, now);
        if (question.askId !== undefined) this.pruneQuestions(question.askId, now);
      }
      return retired;
    })();
    if (!changed) return null;
    this.touchMatter(question.askId, now);
    return this.getQuestion(question.id);
  }

  reopenRetiredQuestion(
    retired: NeoQuestion,
    id: string,
    askId: string,
    draft: NeoQuestionDraft,
    now: number
  ): NeoQuestion | null {
    if (!this.changeQuestion(retired.id, { replaced_by: id }, 'retired')) return null;
    return this.askQuestion(id, askId, draft, now);
  }

  unappliedArchiveCards(): NeoQuestion[] {
    return this.actionQuestions(
      "archive_json IS NOT NULL AND state = 'answered' AND actions_applied_at IS NULL"
    );
  }

  replaceQuestion(
    old: NeoQuestion,
    id: string,
    draft: NeoQuestionDraft,
    now: number
  ): NeoQuestion | null {
    return this.db.transaction(() => {
      if (!this.retireQuestion(old, 'replaced by the new question', id, now)) return null;
      return this.askQuestion(id, old.askId ?? { sessionId: old.sessionId }, draft, now);
    })();
  }

  retireQuestions(askId: string, now: number): NeoQuestion[] {
    return this.inTransaction(() => {
      const open = this.listQuestions(askId).filter((question) => question.state === 'open');
      this.db
        .prepare(
          "UPDATE neo_questions SET state = 'retired' WHERE matter_id = ? AND state = 'open'"
        )
        .run(askId);
      this.recomputeCardSteps([...new Set(open.flatMap((card) => card.todos))], now);
      this.touchMatter(askId, now);
      return open;
    });
  }

  gateQuestions(ask: NeoAsk): AttachedQuestion[] {
    return this.listQuestionsForMatters(ask.parentId ? [ask.parentId, ask.id] : [ask.id]);
  }

  hasOpenQuestion(id: string): boolean {
    const todo = this.getTodo(id);
    return !!todo && neoTodoCovered(todo, this.todoCards(todo));
  }

  todoCards(todo: Pick<NeoTodo, 'askId'>): AttachedQuestion[] {
    const ask = this.getMatter(todo.askId);
    return ask ? this.gateQuestions(ask) : [];
  }

  private pruneQuestions(askId: string, now: number): void {
    const root = this.getMatter(askId)?.parentId ?? askId;
    for (const id of [root, ...this.listChildMatters(root).map((ask) => ask.id)])
      NeoMatterRepository.pruneAskQuestions(this, id, now);
  }

  prunePlanSignoff(question: NeoQuestion, now: number): boolean {
    const current = this.getQuestion(question.id);
    if (!current || !hasPlanSubject(current) || current.state !== 'open') return false;
    NeoMatterRepository.pruneOpenQuestion(this, current, now);
    return this.getQuestion(current.id)?.state === 'retired';
  }

  private static readonly pruneOpenQuestion = (
    superpipe({})('neo.question.prune-open') as PipelineAPI
  )
    .input(['store', 'question', 'now'])
    .pipe(
      (store: NeoMatterRepository, question: NeoQuestion) =>
        question.askId === undefined ? [] : store.listFamilyTodos(question.askId),
      ['store', 'question'],
      'family'
    )
    .pipe(
      (store: NeoMatterRepository, question: NeoQuestion, family: readonly NeoTodo[]) => {
        const todo = hasPlanSubject(question) && family.find(({ id }) => id === question.todoId);
        return planNeoQuestionPrune(
          question,
          family,
          todo ? store.planFacts(todo, [], family).subject : null,
          store.implementationKinds()
        );
      },
      ['store', 'question', 'family'],
      'result:plan'
    )
    .pipe(
      (store: NeoMatterRepository, question: NeoQuestion, plan: NeoQuestionPrune, now: number) => {
        const changed = store.retireQuestion(question, plan.retire, null, now);
        if (changed) store.questionsPruned?.();
      },
      ['store', 'question', 'plan', 'now'],
      'pruned'
    )
    .end('pruned') as (store: NeoMatterRepository, question: NeoQuestion, now: number) => void;

  private static readonly pruneAskQuestions = (
    superpipe({})('neo.question.prune-ask') as PipelineAPI
  )
    .input(['store', 'askId', 'now'])
    .pipe(
      (store: NeoMatterRepository, askId: string, now: number) => {
        for (const question of store.listQuestions(askId))
          if (question.state === 'open')
            NeoMatterRepository.pruneOpenQuestion(store, question, now);
      },
      ['store', 'askId', 'now'],
      'pruned'
    )
    .end('pruned') as (store: NeoMatterRepository, askId: string, now: number) => void;

  listAwaitingNeoDecision(): NeoTodo[] {
    const candidates = this.db
      .prepare(`SELECT a.id FROM neo_matters a WHERE a.status = 'open'
        AND EXISTS (SELECT 1 FROM neo_todos waiting WHERE waiting.matter_id = a.id
          AND waiting.started_at IS NULL AND waiting.state IN ('todo', 'blocked'))
        AND COALESCE(a.parent_id, a.id) IN (
          SELECT COALESCE(home.parent_id, home.id)
          FROM neo_todos gone JOIN neo_matters home ON home.id = gone.matter_id
          WHERE gone.state = 'removed'
        )`)
      .all() as { id: string }[];
    return candidates.flatMap(({ id }) =>
      neoTodosAwaitingNeoDecision(this.listFamilyTodos(id), this.getMatter(id))
    );
  }

  attachQuestionFiles(
    id: string,
    askId: string,
    files: NonNullable<NeoQuestion['artifacts']>,
    now: number
  ) {
    if (!this.changeQuestion(id, { artifacts_json: JSON.stringify(files) }, 'open')) return false;
    this.touchMatter(askId, now);
    return true;
  }

  private changeQuestion(
    id: string,
    patch: Record<string, string | number | null>,
    state?: NeoQuestion['state'],
    unheld = false
  ): number {
    return this.db
      .prepare(`UPDATE neo_questions SET ${Object.keys(patch)
        .map((key) => `${key} = ?`)
        .join(', ')}
      WHERE id = ?${state ? ' AND state = ?' : ''}${unheld ? ' AND held_at IS NULL' : ''}`)
      .run(...Object.values(patch), id, ...(state ? [state] : [])).changes;
  }

  private touchMatter(
    askId: string | undefined,
    now: number,
    notify = true,
    relayCreated = false
  ): void {
    if (askId !== undefined)
      this.db
        .prepare(`UPDATE neo_matters SET updated_at = ?, origin_message_id = CASE
      WHEN ? AND origin_message_id LIKE '%:relay-pending' THEN substr(origin_message_id, 1, length(origin_message_id) - 14)
      ELSE origin_message_id END WHERE id = ?`)
        .run(now, relayCreated ? 1 : 0, askId);
    if (notify) this.changed();
  }
}

export const neoTodoReads = defineRepositoryOp(
  'neo.todoReads',
  'read',
  class extends NeoMatterRepository {
    constructor(db: Database) {
      super(db);
    }
  },
  [
    'getQuestion',
    'questionWithMatterOwner',
    'hasCardApprovalProposal',
    'standaloneQuestions',
    'getTodo',
    'getTodos',
    'getCheckable',
    'contextOwnerSession',
    'lastNeoHumanPromptAt',
    'pickedTopics',
    'getMatter',
    'findMatter',
    'proposalTodoMatter',
    'proposalReceipt',
    'proposalTodos',
    'openQuestionChecks',
    'openActionCards',
    'hasOpenQuestion',
    'snapshot',
    'planContext',
    'planCheckFacts',
    'planSignoffPreview',
    'doneTodoFacts',
    'matterFacts',
    'planTodoPlacement',
    'listCheckable',
    'listLiveBreakdowns',
    'breakdownPlan',
    'listAwaitingNeoDecision',
    'listOpenMatters',
    'listTodosForMatters',
    'listFamilyTodos',
    'followedRefs',
    'listStalledMatters',
    'listGoalMatters',
    'todoLinks',
  ]
);

export const neoTodoWrites = defineRepositoryOp(
  'neo.todoWrites',
  'write',
  class extends NeoMatterRepository {
    constructor(db: Database, changes?: ReactiveDatabase) {
      super(db, undefined, undefined, undefined, changes);
    }
  },
  [
    'commitState',
    'commitFocusedOutcome',
    'commitMatterEdit',
    'commitTopicMerge',
    'retireCheckedQuestion',
    'queueBreakdown',
    'restartBreakdown',
    'recordBreakdown',
    'postPlanSignoff',
    'retireOutdatedSignoff',
  ]
);
