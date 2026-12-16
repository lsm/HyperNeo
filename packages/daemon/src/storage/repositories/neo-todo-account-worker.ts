import type { WorkRef } from '../../lib/drivers/types.ts';
import { continuesPreviousTurn } from '../../lib/neo/turn-todo.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { NeoMatterRepository } from './neo-matter-repository.ts';
import { NeoDriverSessionRows } from './neo-driver-session-rows.ts';
import { WorkDeliveryInputRepository } from './work-delivery-input-repository.ts';
import { WorkTurnRepository, workTurnRefKey } from './work-turn-repository.ts';
import { readTurnTodoFacts, readWorkerCompactions } from './work-turn-todo-worker.ts';

type Interval = { since: number; until: number };

function todoAccountFacts(db: Database, { since, until }: Interval) {
  const store = new NeoMatterRepository(db);
  const finished = db
    .prepare(`SELECT id FROM neo_todos
    WHERE COALESCE(finished_at, updated_at) >= ? AND COALESCE(finished_at, updated_at) < ?
      AND (state IN ('done', 'failed', 'removed') OR (state = 'blocked' AND blocked_by = 'failure'))
    ORDER BY COALESCE(finished_at, updated_at), id`)
    .all(since, until) as { id: string }[];
  const byId = new Map(store.getTodos(finished.map(({ id }) => id)).map((todo) => [todo.id, todo]));
  const todos = finished.map(({ id }) => byId.get(id)!);
  const projects = new Map(
    store
      .getMatters([...new Set(todos.map(({ askId }) => askId))])
      .map(({ id, projectId }) => [id, projectId])
  );
  const sessions = new NeoDriverSessionRows(db, 'neo_todo_sessions', 'todo_id');
  const deliveries = new WorkDeliveryInputRepository(db);
  const reached = db.prepare(`SELECT adapter, id, NULL AS daemon FROM work_started_sessions
    WHERE todo_id = ?1 UNION SELECT adapter, id, daemon FROM work_adoptions WHERE todo_id = ?1
    UNION SELECT json_extract(c.value, '$.worker.adapter'), json_extract(c.value, '$.worker.id'),
      json_extract(c.value, '$.worker.daemon')
      FROM pack_facts f, json_each(f.value_json, '$.compactions') c
      WHERE f.todo_id = ?1 AND f.pack = 'core' AND f.key = 'worker_reuse'`);
  const identities = db.prepare(`SELECT adapter, id, model, effort FROM neo_todo_roles
    WHERE todo_id = ? ORDER BY at, rowid`);
  const questions = db.prepare(
    'SELECT id FROM neo_questions WHERE matter_id = ? AND todo_id = ? ORDER BY created_at, id'
  );
  const accounts = todos.map((todo) => {
    const workers = new Map<string, WorkRef>();
    for (const { adapter, id, daemon } of reached.all(todo.id) as (WorkRef & {
      daemon: string | null;
    })[]) {
      const ref = { adapter, id, ...(daemon ? { daemon } : {}) };
      workers.set(workTurnRefKey(ref), ref);
    }
    for (const { outcome, target } of deliveries.list(todo.id, { includeNotices: true })) {
      if (outcome?.notSent) continue;
      for (const ref of [
        outcome && 'ref' in outcome ? outcome.ref : undefined,
        'ref' in target ? target.ref : undefined,
      ])
        if (ref) workers.set(workTurnRefKey(ref), ref);
    }
    const card = sessions.readCard(todo.id);
    const identitiesByWorker = new Map<string, { model: string | null; effort: string | null }>();
    if (card?.ref)
      identitiesByWorker.set(workTurnRefKey(card.ref), { model: card.model, effort: card.effort });
    for (const { adapter, id, model, effort } of identities.all(todo.id) as (Pick<
      WorkRef,
      'adapter' | 'id'
    > & {
      model: string | null;
      effort: string | null;
    })[])
      identitiesByWorker.set(workTurnRefKey({ adapter, id }), { model, effort });
    return {
      todo,
      projectId: projects.get(todo.askId) ?? null,
      questionIds: (questions.all(todo.askId, todo.id) as { id: string }[]).map(({ id }) => id),
      workers: [...workers.values()],
      identities: Object.fromEntries(identitiesByWorker),
    };
  });

  const source = new WorkTurnRepository(db);
  const refs = new Map(
    accounts.flatMap(({ workers }) => workers.map((ref) => [workTurnRefKey(ref), ref] as const))
  );
  const inWindow = db
    .prepare('SELECT DISTINCT ref FROM work_turns WHERE ended_at >= ? AND ended_at < ?')
    .all(since, until) as { ref: string }[];
  const intervals = new Map(
    [...refs].map(([key, ref]) => [key, { ref, since: undefined as number | undefined }])
  );
  for (const row of inWindow) {
    const ref = JSON.parse(row.ref) as WorkRef;
    const key = workTurnRefKey(ref);
    if (!intervals.has(key))
      intervals.set(key, { ref, since: continuesPreviousTurn(ref.adapter) ? undefined : since });
  }
  const turns = [...intervals.values()]
    .flatMap(({ ref, since }) => source.list(ref, { since, until }).map((turn) => ({ ref, turn })))
    .sort(
      (a, b) =>
        a.turn.endedAt - b.turn.endedAt ||
        workTurnRefKey(a.ref).localeCompare(workTurnRefKey(b.ref))
    );
  const compactions = readWorkerCompactions(db);
  const attribution = Object.fromEntries(
    [...intervals].map(([key, { ref }]) => [key, readTurnTodoFacts(db, ref, compactions)])
  );
  return { accounts, turns, attribution };
}

class TodoAccountRepository {
  constructor(private readonly db: Database) {}

  read(interval: Interval) {
    return todoAccountFacts(this.db, interval);
  }
}

export const todoAccountReads = defineRepositoryOp(
  'neo.todo.accountFacts',
  'read',
  TodoAccountRepository,
  ['read']
);
