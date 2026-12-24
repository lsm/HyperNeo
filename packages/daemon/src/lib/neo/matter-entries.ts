import { projectNeoCardActions } from './card-policy.ts';
import { presentNeoQuestionMedia, presentNeoTodoMedia } from './card-media.ts';
import { matterSchema, toMatter } from './matter-operation.ts';
import { neoToolDescription } from '@hyperneo/prompts';
import type {
  NeoAsk,
  NeoAskEntry,
  NeoAskEntryState,
  NeoQuestion,
  NeoTodo,
  NeoTodoEntry,
} from '@hyperneo/shared/types/neo-ask';
import { neoOptionLabels } from '@hyperneo/shared/types/neo-ask';
import { NeoTopicLabelSchema } from './matter-topic.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { NeoMatterRepository } from '../../storage/repositories/neo-matter-repository.ts';
import type { NeoTodoSessionRepository } from '../../storage/repositories/neo-todo-session-repository.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { type NeoPack, readNeoTodoStatusLines } from './pack-contract.ts';
import { neoSystemCardCodes } from './system-cards.ts';
import {
  NeoStatusCodesSchema,
  neoStatusLine,
  neoTextStatus,
  type NeoStatusLine,
} from './status-codes.ts';
import { NeoQuestionSchema } from './question-operations.ts';
import { NeoTodoSchema } from './todo-operations.ts';
import { isNeoCardWait, neoTodoPlace } from './todo-state.ts';
import { todoEvidenceFile } from '../work-locations.ts';

function internalCompletionEvidence(todo: NeoTodo): boolean {
  const assigned = todoEvidenceFile(todo.id);
  return (
    todo.check?.pack === 'core' &&
    todo.check.kind === 'evidence' &&
    todo.check.params.path === assigned &&
    todo.evidence === `File ${assigned} exists.`
  );
}

const NEO_TODO_STATUS_EN = {
  'todo.replaced': 'Replaced by "{title}"',
  'todo.replaced.reason': 'Replaced by "{title}": {reason}',
  'todo.removed': 'Removed',
  'todo.notStarted': 'Not started',
  'todo.doing': 'In progress',
  'todo.held': 'Paused',
  'todo.waitingOn': 'Waiting: {reason}',
  'todo.waitProbe': 'Checks every {every} min until {reviewAt}',
  'todo.blocked': 'Blocked: {reason}',
  'todo.waitingResult': 'Waiting for its result',
  'todo.checking': 'Session reported; checking',
  'todo.awaitingNeo': 'Turn finished; waiting for Neo to check',
  'todo.reportedDone': 'Session says it is done',
  'todo.done': 'Done',
} as const;

const coded = (code: keyof typeof NEO_TODO_STATUS_EN, params: Record<string, string> = {}) =>
  neoStatusLine(NEO_TODO_STATUS_EN, [{ code, params }]);

export function neoTodoStatusLine(
  todo: NeoTodo,
  todos: readonly NeoTodo[],
  packLine: NeoStatusLine | null
): NeoStatusLine {
  if (todo.state === 'removed') {
    const title = todos.find((other) => other.id === todo.replacedBy)?.title;
    if (title)
      return todo.reason
        ? coded('todo.replaced.reason', { title, reason: todo.reason })
        : coded('todo.replaced', { title });
    return todo.reason ? neoTextStatus(todo.reason) : coded('todo.removed');
  }
  if (todo.state === 'blocked' && todo.blockedBy === 'held') return coded('todo.held');
  if (todo.state === 'blocked' && todo.blockedBy === 'waiting') {
    const waiting = coded('todo.waitingOn', { reason: todo.blockedReason ?? '' });
    const wait = todo.wait;
    return wait?.probe && wait.reviewAt !== undefined
      ? neoStatusLine(NEO_TODO_STATUS_EN, [
          ...waiting.statusCodes,
          {
            code: 'todo.waitProbe',
            params: {
              every: String(wait.probe.every),
              reviewAt: new Date(wait.reviewAt).toISOString(),
            },
          },
        ])
      : waiting;
  }
  if (todo.state === 'blocked' && todo.blockedBy === 'check') return coded('todo.waitingResult');
  if (todo.state === 'blocked') return coded('todo.blocked', { reason: todo.blockedReason ?? '' });
  if (packLine) return packLine;
  if (todo.state === 'todo')
    return todo.reason ? neoTextStatus(todo.reason) : coded('todo.notStarted');
  if (todo.state === 'doing')
    return coded(!todo.report ? 'todo.doing' : todo.check ? 'todo.checking' : 'todo.awaitingNeo');
  if (todo.evidence)
    return internalCompletionEvidence(todo) ? coded('todo.done') : neoTextStatus(todo.evidence);
  return coded(todo.report ? 'todo.reportedDone' : 'todo.done');
}

export function neoMatterEntryState(
  matter: NeoAsk,
  todos: readonly NeoTodo[],
  questions: readonly NeoQuestion[],
  cards: readonly NeoQuestion[] = questions
): NeoAskEntryState {
  if (matter.status === 'dropped') return 'dropped';
  if (matter.status === 'done') return 'done';
  const unheld = cards.filter((card) => !card.heldAt);
  if (
    questions.some((question) => question.state === 'open' && !question.heldAt) ||
    todos.some((todo) => neoTodoPlace(todo, unheld) === 'waiting')
  )
    return 'waiting';
  if (
    todos.some(
      (todo) =>
        todo.state === 'doing' ||
        (todo.state === 'blocked' && (!isNeoCardWait(todo) || todo.startedAt !== null))
    )
  )
    return 'doing';
  const live = todos.filter((todo) => todo.state !== 'removed');
  if (!live.length || live.some((todo) => todo.state !== 'done')) return 'todo';
  return matter.doneWhen ? 'doing' : 'done';
}

const NEO_OWNED_BLOCKERS: readonly NeoTodo['blockedBy'][] = ['stalled', 'environment'];
const neoHandlesBlocker = (todo: Pick<NeoTodo, 'state' | 'blockedBy'>) =>
  todo.state === 'blocked' && NEO_OWNED_BLOCKERS.includes(todo.blockedBy);

export function neoWorkCounts(
  openTodos: readonly Pick<NeoTodo, 'id' | 'askId' | 'state' | 'blockedBy' | 'startedAt'>[],
  openQuestions: readonly Pick<NeoQuestion, 'askId' | 'state' | 'todos' | 'heldAt'>[],
  awaitingNeo: readonly Pick<NeoTodo, 'id'>[]
): { needsYou: number; neoUnhandled: number } {
  const cards = openQuestions.filter((question) => question.state === 'open');
  const unheld = cards.filter((question) => !question.heldAt);
  const covered = openTodos.filter((todo) => neoTodoPlace(todo, cards) === 'waiting');
  const waiting = openTodos.filter((todo) => neoTodoPlace(todo, unheld) === 'waiting');
  const blocked = openTodos.filter((todo) => neoHandlesBlocker(todo) && !covered.includes(todo));
  return {
    needsYou: new Set([...unheld, ...waiting].map((held) => held.askId)).size,
    neoUnhandled: new Set([...blocked, ...awaitingNeo].map((todo) => todo.id)).size,
  };
}

export const NEO_DONE_TODOS_SHOWN = 3;
const NEO_QUESTION_DOCUMENT_PREVIEW_CHARS = 2000;

export function summarizeNeoMatterEntry(entry: NeoAskEntry): NeoAskEntry {
  const line = (text: string) => text.split(/\r?\n/, 1)[0].slice(0, 200);
  return {
    ...entry,
    summary: {
      todoCount: entry.todos.filter((todo) => todo.state !== 'done').length + entry.doneCount,
      questionCount: entry.questions.length,
      openQuestionCount: entry.questions.filter((question) => question.state === 'open').length,
      questionRefs: entry.questions.map(({ id, replacedBy }) => ({ id, replacedBy })),
    },
    ask: { ...entry.ask, request: '', outcome: null },
    todos: entry.todos.map((todo) =>
      presentNeoTodoMedia({
        ...todo,
        instruction: null,
        report: null,
        evidence: null,
        reason: null,
        blockedReason: null,
        nextAction: null,
        named:
          typeof todo.named?.requestFrom === 'string' ||
          typeof todo.named?.desktopControl === 'boolean'
            ? {
                ...(typeof todo.named?.requestFrom === 'string'
                  ? { requestFrom: todo.named.requestFrom }
                  : {}),
                ...(typeof todo.named?.desktopControl === 'boolean'
                  ? { desktopControl: todo.named.desktopControl }
                  : {}),
              }
            : null,
        check: null,
        artifacts: undefined,
        status: line(todo.status),
        statusCodes: todo.statusCodes?.map((code) => ({
          ...code,
          params: Object.fromEntries(
            Object.entries(code.params).map(([key, value]) => [key, line(value)])
          ),
        })),
      })
    ),
    questions: entry.questions
      .filter((question) => question.state === 'open')
      .map((question) =>
        presentNeoQuestionMedia(
          question.document && question.document.length > NEO_QUESTION_DOCUMENT_PREVIEW_CHARS
            ? {
                ...question,
                document: `${question.document.slice(0, NEO_QUESTION_DOCUMENT_PREVIEW_CHARS)}\n\n[Document preview truncated]`,
              }
            : question
        )
      ),
  };
}

const NEO_TODO_LIST_ORDER: Record<NeoTodo['state'], number> = {
  blocked: 0,
  doing: 1,
  todo: 2,
  done: 3,
  removed: 4,
};

function neoTodoListOrder<T extends NeoTodo>(todos: readonly T[]): T[] {
  return [...todos].sort((a, b) => NEO_TODO_LIST_ORDER[a.state] - NEO_TODO_LIST_ORDER[b.state]);
}

const isSettledGoal = (matter: NeoAsk) => matter.status !== 'open' && !!matter.doneWhen;

export function neoSnapshotMatterEntries(
  entries: readonly NeoAskEntry[],
  doneTodosShown = NEO_DONE_TODOS_SHOWN
): {
  todoAsks: NeoAskEntry[];
  pinned: string[];
} {
  return {
    todoAsks: entries.map((entry) =>
      entry.doneCount > (isSettledGoal(entry.ask) ? 0 : doneTodosShown)
        ? { ...entry, todos: entry.todos.filter((todo) => todo.state !== 'done') }
        : entry
    ),
    pinned: entries
      .filter((entry) => entry.ask.status === 'open')
      .flatMap((entry) => entry.todos.map((todo) => todo.id)),
  };
}

function projectNeoTodoEntries(
  shown: readonly NeoTodo[],
  todos: readonly NeoTodo[],
  links: ReturnType<NeoTodoSessionRepository['readLinksForTodos']>,
  statusLines: ReadonlyMap<string, NeoStatusLine>
): NeoTodoEntry[] {
  return shown.map((todo) => ({
    ...presentNeoTodoMedia(todo),
    doneWhen:
      todo.check?.pack === 'core' &&
      todo.check.kind === 'evidence' &&
      todo.check.params.path === todoEvidenceFile(todo.id) &&
      todo.doneWhen.includes(todoEvidenceFile(todo.id))
        ? ''
        : todo.doneWhen,
    evidence: internalCompletionEvidence(todo) ? null : todo.evidence,
    ...neoTodoStatusLine(todo, todos, statusLines.get(todo.id) ?? null),
    ...(links.get(todo.id) ?? { worker: null, link: null, remoteLink: null }),
  }));
}

export function projectNeoMatterEntries(
  matters: readonly NeoAsk[],
  facts: ReturnType<NeoMatterRepository['snapshot']>['facts'],
  packs: readonly NeoPack[],
  statusLines: ReadonlyMap<string, NeoStatusLine> = new Map()
): NeoAskEntry[] {
  if (!matters.length) return [];
  const { todos: allTodos, questions: allQuestions, links } = facts;
  return matters.map((matter) => {
    const todos = allTodos.filter((todo) => todo.askId === matter.id);
    const questions = allQuestions.filter((question) => question.askId === matter.id);
    return {
      ask: matter,
      state: neoMatterEntryState(matter, todos, questions, allQuestions),
      todos: projectNeoTodoEntries(neoTodoListOrder(todos), todos, links, statusLines),
      doneCount: todos.filter((todo) => todo.state === 'done').length,
      questions: questions.map((card) => {
        const question = presentNeoQuestionMedia(projectNeoCardActions(card));
        return {
          ...question,
          ...(question.kind === 'choice' && question.options
            ? { optionLabels: neoOptionLabels(question.options) }
            : {}),
          ...neoSystemCardCodes(question, allTodos, packs),
        };
      }),
    };
  });
}

const Nullable = z.string().nullable();

const NeoTodoEntrySchema = NeoTodoSchema.extend({
  status: z.string(),
  statusCodes: NeoStatusCodesSchema,
  link: Nullable,
  remoteLink: Nullable,
});

export const NeoMatterEntrySchema = z.object({
  summary: z
    .object({
      todoCount: z.number(),
      questionCount: z.number(),
      openQuestionCount: z.number(),
      questionRefs: z.array(z.object({ id: z.string(), replacedBy: Nullable })).optional(),
    })
    .optional(),
  ask: z.object({
    focusedSession: NeoQuestionSchema.shape.sourceSession,
    id: z.string(),
    projectId: Nullable,
    parentId: Nullable,
    sessionId: z.string(),
    originMessageId: Nullable,
    title: z.string(),
    topic: Nullable,
    doneWhen: Nullable.optional(),
    topicKey: z.string().optional(),
    topicSource: NeoTopicLabelSchema.shape.topicSource,
    desktopApps: z
      .array(
        z.object({
          bundleId: z.string(),
          name: z.string(),
          sites: z.array(z.string()).optional(),
          inputs: z.literal('task').optional(),
        })
      )
      .optional(),
    request: z.string(),
    status: z.enum(['open', 'done', 'dropped']),
    outcome: Nullable,
    createdAt: z.number(),
    updatedAt: z.number(),
    settledAt: z.number().nullable(),
  }),
  state: z.enum(['waiting', 'doing', 'done', 'dropped', 'todo']),
  todos: z.array(NeoTodoEntrySchema),
  doneCount: z.number(),
  questions: z.array(
    NeoQuestionSchema.extend({
      textCodes: NeoStatusCodesSchema,
      optionLabels: z.array(z.string()).optional(),
      optionCodes: NeoStatusCodesSchema,
    })
  ),
});

const DoneTodos = z.object({
  askId: z.string().trim().min(1),
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(50).default(20),
});

type Rejection = { ok: false; reason: string };
type DonePage = { ok: true; todos: NeoTodoEntry[]; doneCount: number; nextOffset: number | null };

export function requireNeoMatterFound(
  matter: NeoAsk | null
): { value: NeoAsk } | { reason: Rejection } {
  return matter ? { value: matter } : { reason: { ok: false, reason: 'not_found: no such ask.' } };
}

export function pageNeoDoneTodos(
  todos: readonly NeoTodo[],
  input: z.infer<typeof DoneTodos>
): { page: NeoTodo[]; doneCount: number; nextOffset: number | null } {
  const done = todos.filter((todo) => todo.state === 'done');
  const end = input.offset + input.limit;
  return {
    page: done.slice(input.offset, end),
    doneCount: done.length,
    nextOffset: end < done.length ? end : null,
  };
}

export function createNeoDoneTodosOperations(
  store: NeoMatterRepository,
  _sessions: NeoTodoSessionRepository,
  packs: () => readonly NeoPack[],
  admit: (caller: OperationCaller) => { value: OperationCaller } | { reason: Rejection },
  project: <T extends NeoTodo>(todos: readonly T[]) => Promise<T[]> = async (todos) => [...todos]
) {
  const read = (superpipe({})('neo.matter.doneTodos') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(admit, 'caller', 'result:outcome')
    .pipe(
      (input: z.infer<typeof DoneTodos>) => store.read('doneTodoFacts', input.askId),
      'input',
      'facts'
    )
    .pipe(
      (facts: ReturnType<NeoMatterRepository['doneTodoFacts']>) =>
        requireNeoMatterFound(facts.matter),
      'facts',
      'result:outcome'
    )
    .pipe(
      (facts: ReturnType<NeoMatterRepository['doneTodoFacts']>) => facts.todos,
      'facts',
      'todos'
    )
    .pipe(pageNeoDoneTodos, ['todos', 'input'], 'paged')
    .pipe(
      async (
        paged: ReturnType<typeof pageNeoDoneTodos>,
        todos: NeoTodo[],
        facts: ReturnType<NeoMatterRepository['doneTodoFacts']>
      ): Promise<DonePage> => ({
        ok: true,
        todos: projectNeoTodoEntries(
          paged.page,
          todos,
          facts.links,
          await readNeoTodoStatusLines(paged.page, packs())
        ),
        doneCount: paged.doneCount,
        nextOffset: paged.nextOffset,
      }),
      ['paged', 'todos', 'facts'],
      'outcome'
    )
    .pipe(
      async (page: DonePage) => ({ ...page, todos: await project(page.todos) }),
      'outcome',
      'outcome'
    )
    .endAsync('outcome') as (
    input: z.infer<typeof DoneTodos>,
    caller: OperationCaller
  ) => Promise<DonePage | Rejection>;
  const inputSchema = DoneTodos.omit({ askId: true }).extend({ matterId: DoneTodos.shape.askId });
  return [
    defineOperation({
      name: 'neo.matter.doneTodos',
      description: neoToolDescription('neo.matter.doneTodos'),
      inputSchema: inputSchema,
      resultSchema: matterSchema(
        z.union([
          z.object({ ok: z.literal(false), reason: z.string() }),
          z.object({
            ok: z.literal(true),
            todos: z.array(NeoTodoEntrySchema),
            doneCount: z.number(),
            nextOffset: z.number().nullable(),
          }),
        ])
      ),
      policy: { safetyClass: 'read', roles: ['neo'] },
      execute: async ({ matterId, ...input }, caller) =>
        toMatter(await read({ ...input, askId: matterId }, caller)),
    }),
  ] as const;
}

export function createNeoMatterReadOperations(
  store: NeoMatterRepository,
  packs: () => readonly NeoPack[],
  admit: (caller: OperationCaller) => { value: OperationCaller } | { reason: Rejection },
  project: <T extends NeoTodo>(todos: readonly T[]) => Promise<T[]>,
  holder: ReadHolder = async () => ({})
) {
  const id = z.string().trim().min(1);
  const matterInput = z
    .object({ matterId: id.optional(), todoId: id.optional(), questionId: id.optional() })
    .refine(
      ({ matterId, todoId, questionId }) => !!(matterId || todoId || questionId),
      'Provide a matter, todo or question id.'
    );
  const read = (superpipe({})('neo.matter.read') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(admit, 'caller', 'result:outcome')
    .pipe(
      (input: z.infer<typeof matterInput>) => store.read('matterFacts', input),
      'input',
      'facts'
    )
    .pipe(
      (facts: ReturnType<NeoMatterRepository['matterFacts']>) =>
        requireNeoMatterFound(facts.matter),
      'facts',
      'result:outcome'
    )
    .pipe(
      async (facts: ReturnType<NeoMatterRepository['matterFacts']>) => {
        const installed = packs();
        const lines = await readNeoTodoStatusLines(facts.todos, installed);
        const entry = projectNeoMatterEntries([facts.matter!], facts, installed, lines)[0]!;
        return { ok: true as const, entry: { ...entry, todos: await project(entry.todos) } };
      },
      'facts',
      'outcome'
    )
    .pipe(
      (outcome: { ok: true; entry: NeoAskEntry }, caller: OperationCaller) =>
        caller.source === 'mcp'
          ? {
              ...outcome,
              entry: {
                ...outcome.entry,
                todos: outcome.entry.todos.map(({ id, title, state }) => ({ id, title, state })),
              },
            }
          : outcome,
      ['outcome', 'caller'],
      'outcome'
    )
    .pipe(
      async (outcome: { ok: true; entry: NeoAskEntry }, caller: OperationCaller) => ({
        ...outcome,
        ...(await holder(outcome.entry.ask.id, caller)),
      }),
      ['outcome', 'caller'],
      'outcome'
    )
    .endAsync('outcome') as (
    input: z.infer<typeof matterInput>,
    caller: OperationCaller
  ) => Promise<
    { ok: true; entry: NeoAskEntry; heldBy?: string; helperSaid?: string[] } | Rejection
  >;
  return [
    defineOperation({
      name: 'neo.matter.read',
      description: neoToolDescription('neo.matter.read'),
      inputSchema: matterInput,
      resultSchema: matterSchema(
        z.union([
          z.object({ ok: z.literal(false), reason: z.string() }),
          z.object({
            ok: z.literal(true),
            heldBy: z.string().optional(),
            helperSaid: z.array(z.string()).optional(),
            entry: NeoMatterEntrySchema.extend({
              todos: z.array(z.union([NeoTodoEntrySchema, TodoLine])),
            }),
          }),
        ])
      ),
      policy: { safetyClass: 'read', roles: ['neo'] },
      execute: async (input, caller) => toMatter(await read(input, caller)),
    }),
  ] as const;
}

type ReadHolder = (
  matterId: string,
  caller: OperationCaller
) => Promise<{ heldBy?: string; helperSaid?: string[] }>;

const TodoLine = NeoTodoSchema.pick({ id: true, title: true, state: true });

const TodoStartConfiguration = z.object({
  requestedModel: z.string().nullable(),
  requestedEffort: z.string().nullable(),
  actualModel: z.string().nullable(),
  actualEffort: z.string().nullable(),
});

export function createNeoTodoReadOperation(
  store: NeoMatterRepository,
  sessions: NeoTodoSessionRepository,
  admit: (caller: OperationCaller) => { value: OperationCaller } | { reason: Rejection },
  project: <T extends NeoTodo>(todos: readonly T[]) => Promise<T[]>,
  holder: ReadHolder = async () => ({})
) {
  const inputSchema = z.object({ todoId: z.string().trim().min(1) });
  async function readDetail(todo: NeoTodo, caller: OperationCaller) {
    const [projected, card, held] = await Promise.all([
      project([todo]),
      sessions.read('readCard', todo.id),
      holder(todo.askId, caller),
    ]);
    const startConfiguration =
      card?.target?.verb === 'start'
        ? {
            requestedModel: card.target.model ?? null,
            requestedEffort: card.target.effort ?? null,
            actualModel: card.model,
            actualEffort: card.effort,
          }
        : null;
    return {
      ok: true as const,
      ...held,
      todo: projected[0]!,
      startConfiguration,
    };
  }
  const read = (superpipe({})('neo.todo.read') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(admit, 'caller', 'result:outcome')
    .pipe(
      (input: z.infer<typeof inputSchema>) => store.read('getTodo', input.todoId),
      'input',
      'todo'
    )
    .pipe(
      (todo: NeoTodo | null) =>
        todo ? { value: todo } : { reason: { ok: false, reason: 'not_found: no such todo.' } },
      'todo',
      'result:outcome'
    )
    .pipe(readDetail, ['outcome', 'caller'], 'outcome')
    .endAsync('outcome') as (
    input: z.infer<typeof inputSchema>,
    caller: OperationCaller
  ) => Promise<Awaited<ReturnType<typeof readDetail>> | Rejection>;
  return defineOperation({
    name: 'neo.todo.read',
    description: neoToolDescription('neo.todo.read'),
    inputSchema,
    resultSchema: z.union([
      z.object({ ok: z.literal(false), reason: z.string() }),
      z.object({
        ok: z.literal(true),
        heldBy: z.string().optional(),
        helperSaid: z.array(z.string()).optional(),
        todo: NeoTodoSchema,
        startConfiguration: TodoStartConfiguration.nullable(),
      }),
    ]),
    policy: { safetyClass: 'read', roles: ['neo'] },
    execute: read,
  });
}
