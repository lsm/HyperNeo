import type { WorkRef } from '../../lib/drivers/types.ts';
import type { NeoDeliveryTarget, readDriverOutcome } from '../../lib/neo/driver-work.ts';
import { gatewayFor } from '../db-gateway/db-gateway.ts';
import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';

type Target = (NeoDeliveryTarget | { verb: 'todo'; todoId: string }) & { noticeTodoId?: string };
type Outcome = ReturnType<typeof readDriverOutcome> & { notSent?: true };
type InputRow = {
  id: string;
  todoId: string | null;
  originSessionId: string;
  target: string;
  message: string;
  acceptedAt: number;
  deadlineAt: number;
  outcome: string | null;
  observedAt: number | null;
};

const matchesWorker = (column: 'outcome' | 'target') =>
  `json_extract(${column}, '$.ref.adapter') = ?1
        AND json_extract(${column}, '$.ref.id') = ?2 AND json_extract(${column}, '$.ref.daemon') IS ?3`;

const SELECT = `SELECT id, todo_id AS todoId, origin_session_id AS originSessionId,
  target, message, accepted_at AS acceptedAt, deadline_at AS deadlineAt,
  json_remove(outcome, '$.reopen') AS outcome, observed_at AS observedAt, rowid AS seq FROM work_delivery_inputs`;

function readInput<T extends Pick<InputRow, 'target' | 'outcome'> & { seq: number }>({
  seq: _seq,
  target,
  outcome,
  ...row
}: T) {
  return {
    ...row,
    target: JSON.parse(target) as Target,
    outcome: outcome ? (JSON.parse(outcome) as Outcome) : null,
  };
}

function readNoticeTodo(db: Database, ref: WorkRef): string | undefined {
  const row = db
    .prepare(`SELECT min(t.id) AS id FROM neo_todo_sessions s
      JOIN neo_todos t ON t.id = s.todo_id
      WHERE json_extract(s.ref, '$.adapter') = ? AND json_extract(s.ref, '$.id') = ?
        AND json_extract(s.ref, '$.daemon') IS ?
        AND (t.state IN ('todo', 'doing') OR (t.state = 'blocked' AND t.blocked_by IS NOT 'failure'))
      HAVING count(*) = 1`)
    .get(ref.adapter, ref.id, ref.daemon ?? null) as { id: string } | null;
  return row?.id;
}

export const acceptWorkDeliveryInput = defineDbOp({
  name: 'work.deliveryInput.accept',
  mode: 'write',
  run: (
    db: Database,
    input: {
      id: string;
      todoId: string | null;
      originSessionId: string;
      target: Target;
      notice?: boolean;
      message: string;
      now: number;
    }
  ): void => {
    const noticeTodoId =
      input.notice && input.target.verb === 'send'
        ? readNoticeTodo(db, input.target.ref)
        : undefined;
    db.prepare(`INSERT INTO work_delivery_inputs
      (id, todo_id, origin_session_id, target, message, accepted_at, deadline_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      input.id,
      input.todoId,
      input.originSessionId,
      JSON.stringify({ ...input.target, noticeTodoId }),
      input.message,
      input.now,
      input.now + 30_000
    );
  },
});

export const recordWorkDeliveryOutcome = defineDbOp({
  name: 'work.deliveryInput.recordOutcome',
  mode: 'write',
  run: (
    db: Database,
    input: { id: string; outcome: Outcome; now: number; replacesQueued?: true },
    changes
  ) => {
    const { id, outcome, now, replacesQueued } = input;
    const replaces = replacesQueued ? 1 : 0;
    const published = 'ref' in outcome || replaces;
    const updated = db
      .prepare(`UPDATE work_delivery_inputs SET outcome = ?, observed_at = ?,
        target = CASE WHEN ? THEN json_set(target, '$.ref', json_extract(outcome, '$.ref'))
          ELSE target END,
        change_seq = CASE WHEN ? THEN
          (SELECT COALESCE(MAX(change_seq), 0) + 1 FROM work_delivery_inputs) END
      WHERE id = ? AND CASE WHEN ? THEN json_extract(outcome, '$.delivery.delivered') = 0
        ELSE outcome IS NULL END`)
      .run(JSON.stringify(outcome), now, replaces, published ? 1 : 0, id, replaces);
    if (updated.changes !== 1 && !replacesQueued)
      throw new Error('Delivery input is missing or already acknowledged.');
    if (published && updated.changes) changes.notifyChange('work_delivery_inputs');
  },
});

export class WorkDeliveryInputRepository {
  constructor(private readonly db: Database) {}

  async accept(
    todoId: string | null,
    originSessionId: string,
    target: Target,
    message: string,
    now: number,
    notice?: boolean
  ): Promise<string> {
    const id = crypto.randomUUID();
    await gatewayFor(this.db).run(acceptWorkDeliveryInput, {
      id,
      todoId,
      originSessionId,
      target,
      notice,
      message,
      now,
    });
    return id;
  }

  recordOutcome(id: string, outcome: Outcome, now: number): Promise<void> {
    return gatewayFor(this.db).run(recordWorkDeliveryOutcome, { id, outcome, now });
  }

  private deliveryRows(scope: string | WorkRef, select: string, includeNotices = false) {
    const attributedNotice = includeNotices
      ? " OR (todo_id IS NULL AND json_extract(target, '$.noticeTodoId') = ?1)"
      : '';
    const sql =
      typeof scope === 'string'
        ? `${select} WHERE todo_id = ?1${attributedNotice} ORDER BY accepted_at, rowid`
        : `${select} WHERE ${matchesWorker('outcome')}
          UNION ${select} WHERE ${matchesWorker('target')} ORDER BY acceptedAt, seq`;
    const params =
      typeof scope === 'string' ? [scope] : [scope.adapter, scope.id, scope.daemon ?? null];
    return this.db.prepare(sql).all(...params);
  }

  workerRefs(todoId: string): WorkRef[] {
    const rows = this.deliveryRows(
      todoId,
      `SELECT DISTINCT
      COALESCE(json_extract(outcome, '$.ref'), json_extract(target, '$.ref')) AS ref
      FROM work_delivery_inputs`
    ) as { ref: string | null }[];
    return rows.flatMap(({ ref }) => (ref ? [JSON.parse(ref) as WorkRef] : []));
  }

  ownership(ref: WorkRef) {
    const rows = this.deliveryRows(
      ref,
      `SELECT todo_id AS todoId, target, json_remove(outcome, '$.reopen') AS outcome,
      accepted_at AS acceptedAt, rowid AS seq FROM work_delivery_inputs`
    ) as (Pick<InputRow, 'todoId' | 'target' | 'outcome' | 'acceptedAt'> & { seq: number })[];
    return rows.map(readInput);
  }

  list(scope: string | WorkRef, { includeNotices = false } = {}) {
    const rows = this.deliveryRows(scope, SELECT, includeNotices) as (InputRow & { seq: number })[];
    return rows.map(readInput);
  }

  queuedFor(todoId: string, messages: readonly string[], ref: WorkRef) {
    return gatewayFor(this.db).run(findWorkDeliveryInput, { todoId, messages, ref });
  }

  catchUpWorkerRefs(finishedSince: number): { ref: WorkRef; lastActivityAt: number | null }[] {
    const rows = this.db
      .prepare(`WITH eligible(id, finishedAt) AS MATERIALIZED (
          SELECT t.id, NULL FROM neo_matters a JOIN neo_todos t ON t.matter_id = a.id
            WHERE a.status = 'open' AND t.state NOT IN ('done', 'removed')
          UNION ALL
          SELECT t.id, COALESCE(t.finished_at, t.updated_at) FROM neo_todos t
            WHERE (+t.state IN ('done', 'failed', 'removed') OR (+t.state = 'blocked' AND t.blocked_by = 'failure'))
              AND COALESCE(t.finished_at, t.updated_at) >= ?
        ), workers(ref, finishedAt) AS (
          SELECT COALESCE(json_extract(d.outcome, '$.ref'), json_extract(d.target, '$.ref')), t.finishedAt
            FROM eligible t CROSS JOIN work_delivery_inputs d ON d.todo_id = t.id
            WHERE t.finishedAt IS NULL OR json_extract(d.outcome, '$.notSent') IS NOT TRUE
          UNION ALL
          SELECT COALESCE(json_extract(d.outcome, '$.ref'), json_extract(d.target, '$.ref')), t.finishedAt
            FROM eligible t CROSS JOIN work_delivery_inputs d
              ON json_extract(d.target, '$.noticeTodoId') = +t.id
            WHERE +d.todo_id IS NULL
              AND (t.finishedAt IS NULL OR json_extract(d.outcome, '$.notSent') IS NOT TRUE)
          UNION ALL
          SELECT s.ref, t.finishedAt FROM eligible t
            CROSS JOIN neo_todo_sessions s ON s.todo_id = t.id
            WHERE json_extract(s.target, '$.verb') = 'adopt'
          UNION ALL
          SELECT json_object('adapter', s.adapter, 'id', s.id), t.finishedAt FROM eligible t
            JOIN work_started_sessions s ON s.todo_id = t.id WHERE t.finishedAt IS NOT NULL
          UNION ALL
          SELECT CASE WHEN s.daemon IS NULL THEN json_object('adapter', s.adapter, 'id', s.id)
            ELSE json_object('adapter', s.adapter, 'id', s.id, 'daemon', s.daemon) END, t.finishedAt
            FROM eligible t JOIN work_adoptions s ON s.todo_id = t.id WHERE t.finishedAt IS NOT NULL
          UNION ALL
          SELECT json_extract(c.value, '$.worker'), t.finishedAt
            FROM eligible t CROSS JOIN pack_facts f ON f.todo_id = t.id, json_each(f.value_json, '$.compactions') c
            WHERE f.pack = 'core' AND f.key = 'worker_reuse'
        ), by_ref AS (
          SELECT ref, CASE WHEN count(*) = count(finishedAt) THEN max(finishedAt) END AS finishedAt
          FROM workers WHERE ref IS NOT NULL GROUP BY ref
        )
        SELECT by_ref.ref, CASE WHEN by_ref.finishedAt IS NULL THEN w.last_activity_at
          ELSE max(by_ref.finishedAt, COALESCE(w.last_activity_at, by_ref.finishedAt)) END AS lastActivityAt
        FROM by_ref LEFT JOIN work_sessions w ON w.adapter = json_extract(by_ref.ref, '$.adapter')
          AND w.id = json_extract(by_ref.ref, '$.id') ORDER BY by_ref.ref`)
      .all(finishedSince) as { ref: string; lastActivityAt: number | null }[];
    return rows.map((row) => ({ ...row, ref: JSON.parse(row.ref) as WorkRef }));
  }

  due(now: number, limit = 100) {
    return (
      this.db
        .prepare(`${SELECT} WHERE deadline_at <= ? ORDER BY deadline_at, id LIMIT ?`)
        .all(now, limit) as (InputRow & { seq: number })[]
    ).map(readInput);
  }
}

export const readCatchUpWorkers = defineDbOp({
  name: 'work.deliveryInput.catchUpWorkers',
  mode: 'read',
  background: () => true,
  run: (db: Database, finishedSince: number) =>
    new WorkDeliveryInputRepository(db).catchUpWorkerRefs(finishedSince),
});

export const findWorkDeliveryInput = defineDbOp({
  name: 'work.deliveryInput.find',
  mode: 'read',
  run: (db: Database, input: { todoId: string; messages: readonly string[]; ref: WorkRef }) => {
    const messages = input.messages.map((message) => message.trim());
    return (
      new WorkDeliveryInputRepository(db)
        .list(input.todoId)
        .findLast(
          (row) =>
            messages.includes(row.message) &&
            row.target.verb === 'send' &&
            row.target.ref.adapter === input.ref.adapter &&
            row.target.ref.id === input.ref.id &&
            row.target.ref.daemon === input.ref.daemon
        ) ?? null
    );
  },
});
