import type { NeoAsk, NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { NEO_GOAL_REQUIRED, NEO_GOAL_UNUSED } from './matter-goal.ts';
import { proposalQuestionId, requireAcceptedAsk, requireNeoTodoAddAsk } from './proposal.ts';
import { neoSourcePlanAfter } from './source-plan.ts';
import { neoTodoAfterRefusal } from './todo-dependencies.ts';
import { neoAskPlanGap } from './todo-follow-up.ts';

const LIVE_WINDOW_MS = 24 * 60 * 60 * 1000;

type MatterFacts = {
  ask: NeoAsk;
  questions: readonly NeoQuestion[];
  consumedHumanOrigin?: boolean;
  standaloneProposal?: Pick<NeoQuestion, 'state' | 'answer' | 'answeredBy'>;
};

export type NeoTodoPlacementFacts = {
  matters: readonly MatterFacts[];
  todos: readonly NeoTodo[];
  targetedTodos: ReadonlySet<string>;
  matterKeyMatchId?: string;
  implementationKinds?: ReadonlySet<string>;
};

export type NeoTodoPlacementRequest = {
  sessionId: string;
  title: string;
  askId?: string;
  after?: readonly string[];
  desktopApps?: readonly string[];
  goal?: string | false;
};

type OpenMatter = Pick<
  NeoAsk,
  'sessionId' | 'originMessageId' | 'projectId' | 'topic' | 'title' | 'request' | 'doneWhen'
>;
export type NeoTodoPlacement =
  | { kind: 'join'; matterId: string; after: string[] }
  | { kind: 'open'; matter: OpenMatter; after: [] }
  | { kind: 'refuse'; reason: string };

export const neoFollowUpOrigin = (after: readonly string[]) => `todo:${after.toSorted()[0]}`;

export const neoFollowUpMatter = (matter: OpenMatter, now: number): NeoAsk => ({
  ...matter,
  id: crypto.randomUUID(),
  parentId: null,
  status: 'open',
  outcome: null,
  createdAt: now,
  updatedAt: now,
  settledAt: null,
});

const refuse = (reason: string): NeoTodoPlacement => ({ kind: 'refuse', reason });
const notAuthorized = () =>
  refuse('not_authorized: the human has not agreed to this work. Use neo.matter.propose.');

function agreed(facts: MatterFacts, todos: readonly NeoTodo[]): boolean {
  const { ask, questions, standaloneProposal } = facts;
  const legacy = questions.find((question) => question.id === proposalQuestionId(ask.id)) ?? null;
  if (ask.status === 'dropped' || 'reason' in requireAcceptedAsk(ask, legacy, questions, todos))
    return false;

  const origin = ask.originMessageId;
  return (
    facts.consumedHumanOrigin === true ||
    legacy !== null ||
    (standaloneProposal?.state === 'answered' &&
      standaloneProposal.answer === 'yes' &&
      standaloneProposal.answeredBy === 'button') ||
    origin?.startsWith('todo:') === true ||
    (origin?.startsWith('neo-track:') === true &&
      !origin.endsWith(':relay-pending') &&
      !questions.some((question) => question.cause === 'relay-session-proposal'))
  );
}

function isLive(
  todo: NeoTodo,
  ask: NeoAsk,
  ownTodos: readonly NeoTodo[],
  allTodos: readonly NeoTodo[],
  now: number,
  implementationKinds: ReadonlySet<string> | undefined
): boolean {
  if (ask.status !== 'open') return false;
  if (
    ask.doneWhen ||
    todo.state !== 'done' ||
    (todo.finishedAt !== null && now - todo.finishedAt <= LIVE_WINDOW_MS)
  )
    return true;
  return (
    !!neoAskPlanGap(ask.id, allTodos, { todoId: todo.id, implementationKinds }) ||
    (!!ask.sourcePlan && neoSourcePlanAfter(ownTodos).includes(todo.id))
  );
}

export function planNeoTodoPlacement(
  request: NeoTodoPlacementRequest,
  facts: NeoTodoPlacementFacts,
  now: number
): NeoTodoPlacement {
  const { askId, sessionId, after = [] } = request;
  const invalid = neoTodoAfterRefusal(facts.todos, null, after);
  if (invalid) return refuse(invalid);

  const matters = new Map(facts.matters.map((entry) => [entry.ask.id, entry]));
  const todos = new Map(facts.todos.map((todo) => [todo.id, todo]));
  const prerequisites = after.map((id) => todos.get(id)!);
  const named = askId === undefined ? undefined : matters.get(askId);
  if (
    (named && named.ask.sessionId !== sessionId) ||
    prerequisites.some(
      (todo) => matters.get(todo.askId)?.ask.sessionId !== sessionId && matters.has(todo.askId)
    )
  )
    return refuse('not_owned: this matter belongs to another session.');

  if (askId !== undefined && !named) return refuse('not_found: no such ask.');
  if (prerequisites.some((todo) => !matters.has(todo.askId))) return notAuthorized();

  const matterTodos = (id: string) => facts.todos.filter((todo) => todo.askId === id);
  const join = (entry: MatterFacts): NeoTodoPlacement => {
    const matterId = entry.ask.id;
    if (!agreed(entry, matterTodos(matterId))) return notAuthorized();
    const open = requireNeoTodoAddAsk(entry.ask, askId !== undefined);
    if ('reason' in open) return refuse(open.reason.reason);
    return {
      kind: 'join',
      matterId,
      after: prerequisites.filter((todo) => todo.askId === matterId).map((todo) => todo.id),
    };
  };
  const live = new Set(
    prerequisites
      .filter((todo) => {
        const { ask } = matters.get(todo.askId)!;
        return isLive(todo, ask, matterTodos(ask.id), facts.todos, now, facts.implementationKinds);
      })
      .map((todo) => todo.askId)
  );

  if (named) {
    if (
      (!matterTodos(named.ask.id).some((todo) => todo.state === 'done') &&
        prerequisites.every((todo) => todo.askId === named.ask.id)) ||
      (live.size === 1 && live.has(named.ask.id))
    )
      return join(named);
    return refuse('not_in_matter: name the step this todo continues, or omit askId.');
  }

  const [first] = prerequisites;
  if (!first) return refuse('proposal_required: use neo.matter.propose for new work.');
  if (live.size > 1) return refuse('after_spans_matters: live prerequisites must share a matter.');
  const [liveId] = live;
  if (liveId !== undefined) return join(matters.get(liveId)!);

  const source = matters.get(first.askId)!.ask;
  if (prerequisites.some((todo) => matters.get(todo.askId)!.ask.projectId !== source.projectId))
    return refuse('after_spans_projects: prerequisites must share a project.');
  if (
    !prerequisites.every(
      (todo) =>
        todo.state === 'done' &&
        (todo.startedAt !== null || !facts.targetedTodos.has(todo.id)) &&
        agreed(matters.get(todo.askId)!, matterTodos(todo.askId))
    )
  )
    return notAuthorized();

  const originMessageId = neoFollowUpOrigin(after);
  const origin = facts.matters.find(
    ({ ask }) => ask.sessionId === sessionId && ask.originMessageId === originMessageId
  );
  if (origin)
    return origin.ask.status === 'open'
      ? join(origin)
      : refuse('follow_up_settled: the follow-up matter is already settled.');
  const keyMatch =
    facts.matterKeyMatchId === undefined ? undefined : matters.get(facts.matterKeyMatchId);
  if (keyMatch?.ask.status === 'open' && keyMatch.ask.sessionId === sessionId)
    return join(keyMatch);
  if (request.desktopApps?.length)
    return refuse('proposal_required: desktop apps need a card. Use neo.matter.propose.');
  return {
    kind: 'open',
    matter: {
      sessionId,
      originMessageId,
      projectId: source.projectId,
      topic: source.topic,
      title: request.title,
      ...(request.goal ? { doneWhen: request.goal } : {}),
      request: `Follows ${prerequisites.map((todo) => `${todo.title} (${todo.id})`).join(', ')}.`,
    },
    after: [],
  };
}

export function requireNeoPlacementGoal(
  placement: NeoTodoPlacement,
  goal: string | false | undefined
): NeoTodoPlacement {
  if (placement.kind === 'open' && goal === undefined) return refuse(NEO_GOAL_REQUIRED);
  if (placement.kind === 'join' && typeof goal === 'string') return refuse(NEO_GOAL_UNUSED);
  return placement;
}
