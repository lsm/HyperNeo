import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoAsk, NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { WorkRef } from '../../lib/drivers/types.ts';
import { decideNeoAskLifecycle } from '../../lib/neo/ask-lifecycle.ts';
import { neoLegacyFinishedAskUuids } from '../../lib/neo/stalled-asks.ts';
import { requireNeoOpenAsk } from '../../lib/neo/todo-operations.ts';
import { defineDbOp, defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { ReactiveDatabase } from '../reactive-database.ts';
import type { Database } from '../sqlite-compat.ts';
import { readOpenAskLifecycleFacts } from './neo-ask-lifecycle-facts.ts';
import { NEO_ANSWER_NOTE, NeoAskTodoRepository } from './neo-ask-todo-repository.ts';
import { NeoRepository } from './neo-repository.ts';
import { NeoTodoSessionRepository } from './neo-todo-session-repository.ts';
import { neoNoteBatches } from './neo-wake-queue-repository.ts';
import { SESSION_BILLING_TERMINAL, CONSUMED_INPUT } from './sdk-message-input-predicates.ts';

type Input = { askId: string; status: 'done' | 'dropped'; outcome: string; todosVersion?: string };

export const neoAskTodosVersion = (todos: readonly Pick<NeoTodo, 'id' | 'state' | 'updatedAt'>[]) =>
  todos.map((todo) => `${todo.id}:${todo.state}:${todo.updatedAt}`).join(',');

const ASK_CHANGED: Rejection = {
  ok: false,
  reason: 'ask_changed: its todos changed while it was settling. Read the ask and settle again.',
};
type Snapshot = { ask: NeoAsk; todos: NeoTodo[] };
type Rejection = { ok: false; reason: string };
type Receipt = {
  ok: true;
  refs: { todoId: string; ref: WorkRef | null }[];
} & Snapshot;
type Changes = Pick<ReactiveDatabase, 'notifyChange'> | undefined;

const snapshot = (superpipe({})('neo.ask.settlement-snapshot') as PipelineAPI)
  .input(['store', 'id'])
  .pipe(
    (store: NeoAskTodoRepository, id: string) => requireNeoOpenAsk(store.getAsk(id)),
    ['store', 'id'],
    'result:outcome'
  )
  .pipe(
    (store: NeoAskTodoRepository, ask: NeoAsk) => ({ ask, todos: store.listTodos(ask.id) }),
    ['store', 'outcome'],
    'outcome'
  )
  .end('outcome') as (store: NeoAskTodoRepository, id: string) => Snapshot | Rejection;

export function requireNeoAskSettlement(
  current: Snapshot | Rejection,
  input: Input
): { value: Snapshot } | { reason: Rejection } {
  if ('ok' in current) return { reason: current };
  const unfinished =
    input.status === 'done'
      ? current.todos.filter(
          (todo) => todo.state !== 'done' && !(todo.state === 'removed' && todo.reason)
        )
      : [];
  return unfinished.length
    ? {
        reason: {
          ok: false,
          reason: `todos_unfinished: ${unfinished.map((todo) => `${todo.title} (${todo.id}): ${todo.doneWhen}`).join('; ')}. Finish these todos, remove them with reasons, or settle dropped.`,
        },
      }
    : { value: current };
}

const settle = (superpipe({})('neo.ask.commit-settlement') as PipelineAPI)
  .input(['store', 'sessions', 'input', 'now', 'changes'])
  .pipe(
    (store: NeoAskTodoRepository, input: Input) =>
      requireNeoAskSettlement(snapshot(store, input.askId), input),
    ['store', 'input'],
    'result:outcome'
  )
  .pipe(
    (store: NeoAskTodoRepository, current: Snapshot, input: Input) =>
      input.todosVersion === undefined ||
      neoAskTodosVersion(store.listFamilyTodos(input.askId)) === input.todosVersion
        ? { value: current }
        : { reason: ASK_CHANGED },
    ['store', 'outcome', 'input'],
    'result:outcome'
  )
  .pipe(
    (
      store: NeoAskTodoRepository,
      sessions: NeoTodoSessionRepository,
      current: Snapshot,
      input: Input,
      now: number,
      changes: Changes
    ): Receipt => {
      const before = current.todos;
      const questionOpen = store
        .listQuestions(current.ask.id)
        .some((question) => question.state === 'open');
      const ask = store.settleAsk(current.ask, input.status, input.outcome, now);
      const todos = store.listTodos(ask.id);
      changes?.notifyChange('neo_matters');
      if (before.some((todo) => ['todo', 'doing', 'blocked'].includes(todo.state)))
        changes?.notifyChange('neo_todos');
      if (questionOpen) changes?.notifyChange('neo_questions');
      return {
        ok: true,
        ask,
        todos,
        refs: todos.map((todo) => ({ todoId: todo.id, ref: sessions.readRef(todo.id) })),
      };
    },
    ['store', 'sessions', 'outcome', 'input', 'now', 'changes'],
    'outcome'
  )
  .end('outcome') as (
  store: NeoAskTodoRepository,
  sessions: NeoTodoSessionRepository,
  input: Input,
  now: number,
  changes: Changes
) => Receipt | Rejection;

class NeoAskSettlement {
  private readonly store: NeoAskTodoRepository;
  private readonly sessions: NeoTodoSessionRepository;
  constructor(
    db: Database,
    private readonly changes: Changes = undefined
  ) {
    this.store = new NeoAskTodoRepository(db, undefined, undefined, undefined, changes);
    this.sessions = new NeoTodoSessionRepository(db, changes);
  }
  snapshot(id: string) {
    return snapshot(this.store, id);
  }
  settle(input: Input, now: number) {
    return settle(this.store, this.sessions, input, now, this.changes);
  }
}

export const neoAskSettlementReads = defineRepositoryOp(
  'neo.askSettlementReads',
  'read',
  NeoAskSettlement,
  ['snapshot']
);
export const neoAskSettlementWrites = defineRepositoryOp(
  'neo.askSettlementWrites',
  'write',
  NeoAskSettlement,
  ['settle']
);

const MAX_IN_LIST = 500;

type Candidate = {
  id: string;
  session_id: string;
  updated_at: number;
  since: number;
  answer_note: string | null;
  uuids: string[];
};
type SessionFacts = {
  maxConsumedInput: number | null;
  lastTerminal: { seq: number; timestamp: string } | null;
};

const CANDIDATE_SELECT = `SELECT id, session_id, updated_at, title,
  (SELECT MAX(updated_at) FROM neo_todos WHERE matter_id = neo_matters.id) AS since,
  (SELECT CASE WHEN q.answered_by = 'button' THEN '${NEO_ANSWER_NOTE.button}' || q.id
      WHEN q.answer_provenance_json IS NOT NULL AND json_extract(q.answer_provenance_json, '$.via') IS NOT 'neo-chat' THEN '${NEO_ANSWER_NOTE.relay}' || q.id END
    FROM neo_questions q WHERE q.matter_id = neo_matters.id AND q.state = 'answered'
    ORDER BY q.answered_at DESC LIMIT 1) AS answer_note FROM neo_matters`;

const candidate = (row: Omit<Candidate, 'uuids'> & { title: string }): Candidate => ({
  ...row,
  uuids: neoLegacyFinishedAskUuids(row),
});

const latestConsumedSeq = (db: Database, sessionId: string, predicate: string): number | null =>
  (
    db
      .prepare(`SELECT consumed_seq AS seq FROM sdk_messages
        WHERE session_id = ? AND consumed_seq IS NOT NULL AND ${predicate}
        ORDER BY consumed_seq DESC LIMIT 1`)
      .get(sessionId) as { seq: number } | undefined
  )?.seq ?? null;

const wakeTurnSeqs = (
  db: Database,
  sessionId: string,
  uuids: readonly string[],
  since: number
): number[] => {
  const seqs: number[] = [];
  const from = new Date(since).toISOString();
  for (let at = 0; at < uuids.length; at += MAX_IN_LIST) {
    const chunk = uuids.slice(at, at + MAX_IN_LIST);
    const marks = chunk.map(() => '?').join(',');
    const told =
      db.prepare(`SELECT consumed_seq AS seq FROM sdk_messages INDEXED BY idx_sdk_messages_session_uuid
      WHERE session_id = ? AND message_type = 'user' AND consumed_seq IS NOT NULL
        AND sdk_uuid IN (${marks}) AND timestamp >= ?`);
    for (const row of told.iterate(sessionId, ...chunk, from) as Iterable<{ seq: number }>)
      seqs.push(row.seq);
  }
  return seqs;
};

const wakeTurnEnded = (
  db: Database,
  sessionId: string,
  terminal: { seq: number; timestamp: string } | null,
  wakeSeqs: number[],
  askUpdatedAt: number
): boolean => {
  if (!terminal) return false;
  const since = new Date(askUpdatedAt).toISOString();
  if (terminal.timestamp >= since) return wakeSeqs.some((seq) => seq <= terminal.seq);
  const ended =
    db.prepare(`SELECT 1 AS ended FROM sdk_messages INDEXED BY idx_sdk_messages_session_consumed
    WHERE session_id = ? AND ${SESSION_BILLING_TERMINAL}
      AND consumed_seq >= ? AND timestamp >= ? LIMIT 1`);
  return wakeSeqs.some((seq) => seq <= terminal.seq && ended.get(sessionId, seq, since) != null);
};

const sessionFacts = (db: Database, sessionId: string): SessionFacts => ({
  maxConsumedInput: latestConsumedSeq(db, sessionId, CONSUMED_INPUT),
  lastTerminal: db
    .prepare(`SELECT consumed_seq AS seq, timestamp FROM sdk_messages
      WHERE session_id = ? AND consumed_seq IS NOT NULL AND ${SESSION_BILLING_TERMINAL}
      ORDER BY consumed_seq DESC LIMIT 1`)
    .get(sessionId) as { seq: number; timestamp: string } | null,
});

type Recipients = Map<string, Map<string, string[]>>;

const wakeRecipients = (db: Database, asks: readonly Candidate[]): Recipients => {
  const neo = new NeoRepository(db).defaultBinding()?.sessionId;
  return new Map(
    asks.map((ask) => {
      const sessions = new Map(
        [ask.session_id, neo ?? ask.session_id].map((id) => [id, [...ask.uuids]])
      );
      for (const { sessionId, batchUuid } of neoNoteBatches(db, `ask.idle:${ask.id}`))
        sessions.set(sessionId, [...(sessions.get(sessionId) ?? []), batchUuid]);
      return [ask.id, sessions];
    })
  );
};

const askWakeEnded = (
  db: Database,
  ask: Candidate,
  recipients: Recipients,
  facts: Map<string, SessionFacts>
): boolean => {
  if (ask.answer_note && !wakeTurnSeqs(db, ask.session_id, [ask.answer_note], 0).length)
    return false;
  let ended = false;
  for (const [sessionId, uuids] of recipients.get(ask.id) ?? []) {
    const wakeSeqs = wakeTurnSeqs(db, sessionId, uuids, ask.since);
    if (!wakeSeqs.length && sessionId !== ask.session_id) continue;
    let fact = facts.get(sessionId);
    if (!fact) facts.set(sessionId, (fact = sessionFacts(db, sessionId)));
    if (
      fact.maxConsumedInput !== null &&
      (fact.lastTerminal === null || fact.lastTerminal.seq < fact.maxConsumedInput)
    )
      return false;
    ended ||= wakeTurnEnded(db, sessionId, fact.lastTerminal, wakeSeqs, ask.updated_at);
  }
  return ended;
};

const selectSettlementCandidates = (asks: ReturnType<typeof readOpenAskLifecycleFacts>): string[] =>
  asks.filter((ask) => decideNeoAskLifecycle(ask).settlementCandidate).map((ask) => ask.id);

const confirmCandidateWakeTurns = (db: Database, ids: string[]): string[] => {
  if (!ids.length) return [];
  const candidates = (
    db
      .prepare(`${CANDIDATE_SELECT} WHERE id IN (SELECT value FROM json_each(?)) ORDER BY rowid`)
      .all(JSON.stringify(ids)) as Parameters<typeof candidate>[0][]
  ).map(candidate);
  const recipients = wakeRecipients(db, candidates);
  const facts = new Map<string, SessionFacts>();
  return candidates.filter((ask) => askWakeEnded(db, ask, recipients, facts)).map((ask) => ask.id);
};

const settleReadyAsks = (superpipe({})('neo.turnedAskSettleReads') as PipelineAPI)
  .input(['db'])
  .pipe(readOpenAskLifecycleFacts, 'db', 'facts')
  .pipe(selectSettlementCandidates, 'facts', 'ids')
  .pipe(confirmCandidateWakeTurns, ['db', 'ids'], 'ready')
  .end('ready') as (db: Database) => string[];

const settleOutcomeSentence = (todos: readonly NeoTodo[]): string => {
  const names = (states: readonly string[]) =>
    todos
      .filter((todo) => states.includes(todo.state))
      .map((todo) => todo.title)
      .join(', ');
  const finished = names(['done']);
  const dropped = names(['removed']);
  const sentence = [
    ...(finished ? [`Finished ${finished}`] : []),
    ...(dropped ? [`cancelled or removed ${dropped}`] : []),
  ].join('; ');
  return sentence ? `${sentence[0]!.toUpperCase()}${sentence.slice(1)}.` : 'No steps recorded.';
};

type TurnedSnapshot = Snapshot & { questions: NeoQuestion[]; children: NeoAsk[] };

export function requireNeoAskTurnedSettle(
  current: TurnedSnapshot | Rejection
): { value: TurnedSnapshot } | { reason: Rejection } {
  if ('ok' in current) return { reason: current };
  if (!current.todos.length) return { reason: { ok: false, reason: 'todos_empty' } };
  if (current.todos.some((todo) => ['todo', 'doing', 'blocked'].includes(todo.state)))
    return { reason: { ok: false, reason: 'todos_live' } };
  if (current.questions.some((card) => card.state === 'open'))
    return { reason: { ok: false, reason: 'card_open' } };
  if (current.children.some((child) => child.status === 'open'))
    return { reason: { ok: false, reason: 'child_open' } };
  return { value: current };
}

const turnedSettle = (superpipe({})('neo.ask.turned-settle') as PipelineAPI)
  .input(['store', 'id', 'now', 'changes'])
  .pipe(
    (store: NeoAskTodoRepository, id: string) => {
      const current = snapshot(store, id);
      return 'ok' in current
        ? current
        : requireNeoAskTurnedSettle({
            ...current,
            questions: store.listBlockingQuestions(id),
            children: store.listChildAsks(id),
          });
    },
    ['store', 'id'],
    'result:outcome'
  )
  .pipe(
    (
      store: NeoAskTodoRepository,
      current: TurnedSnapshot,
      now: number,
      changes: Changes
    ): string => {
      const status = current.todos.some((todo) => todo.state === 'done') ? 'done' : 'dropped';
      const ask = store.settleAsk(
        current.ask,
        status,
        current.ask.outcome ?? settleOutcomeSentence(current.todos),
        now
      );
      changes?.notifyChange('neo_matters');
      return ask.id;
    },
    ['store', 'outcome', 'now', 'changes'],
    'outcome'
  )
  .end('outcome') as (
  store: NeoAskTodoRepository,
  id: string,
  now: number,
  changes: Changes
) => string | Rejection;

export const neoAskTurnedSettleReads = defineDbOp<Record<string, never>, string[]>({
  name: 'neo.turnedAskSettleReads',
  mode: 'read',
  run(db) {
    return settleReadyAsks(db);
  },
});

export const neoAskTurnedSettleWrites = defineDbOp<
  { now: number; ids: string[]; versions?: Record<string, string> },
  string[]
>({
  name: 'neo.turnedAskSettles',
  mode: 'write',
  run(db, { now, ids, versions }, changes) {
    const store = new NeoAskTodoRepository(db, undefined, undefined, undefined, changes);
    if (!ids.length) return [];
    const asks = ids.flatMap((id) => {
      const row = db.prepare(`${CANDIDATE_SELECT} WHERE id = ?`).get(id) as
        | Parameters<typeof candidate>[0]
        | undefined;
      return row?.since == null ? [] : [candidate(row)];
    });
    const recipients = wakeRecipients(db, asks);
    const facts = new Map<string, SessionFacts>();
    const settled: string[] = [];
    for (const ask of asks) {
      const id = ask.id;
      if (versions && neoAskTodosVersion(store.listFamilyTodos(id)) !== versions[id]) continue;
      if (!askWakeEnded(db, ask, recipients, facts)) continue;
      const outcome = turnedSettle(store, id, now, changes);
      if (typeof outcome === 'string') settled.push(outcome);
    }
    return settled;
  },
});
