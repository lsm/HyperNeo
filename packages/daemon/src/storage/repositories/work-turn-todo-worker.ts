import type { WorkRef } from '../../lib/drivers/types.ts';
import type { TurnTodoFacts } from '../../lib/neo/turn-todo.ts';
import { gatewayFor } from '../db-gateway/db-gateway.ts';
import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { WorkDeliveryInputRepository } from './work-delivery-input-repository.ts';

type Delivery = ReturnType<WorkDeliveryInputRepository['list']>[number];

const deliveryTodo = ({ todoId, target }: Delivery) => todoId ?? target.noticeTodoId;

const PENDING_RECEIPT = /^desktop-pending:\d+:([a-f0-9]+)$/;

export function deliveryKeys({ outcome }: Pick<Delivery, 'outcome'>): string[] {
  const reply = outcome as {
    receipt?: { inputId?: string };
    clientMessageId?: string;
    delivery?: { startedTurnId?: string; steeredIntoTurnId?: string; clientMessageId?: string };
  } | null;
  const input = reply?.receipt?.inputId;
  const pending = input && PENDING_RECEIPT.exec(input);
  return [
    ...(pending ? [`desktop-pending:${pending[1]}`] : input ? [input] : []),
    ...(reply?.delivery?.startedTurnId ? [reply.delivery.startedTurnId] : []),
    ...(reply?.delivery?.steeredIntoTurnId ? [reply.delivery.steeredIntoTurnId] : []),
    ...(reply?.delivery?.clientMessageId ? [reply.delivery.clientMessageId] : []),
    ...(reply?.clientMessageId ? [reply.clientMessageId] : []),
  ];
}

function readStarter(db: Database, ref: WorkRef, rows: readonly Delivery[]): string | null {
  if (ref.daemon) return null;
  const started = db
    .prepare(`SELECT w.todo_id AS todoId FROM work_started_sessions w
      JOIN migration_markers m ON m.key = 'migration_541'
      WHERE w.adapter = ? AND w.id = ? AND w.todo_id IS NOT NULL AND w.started_at >= m.applied_at`)
    .get(ref.adapter, ref.id) as { todoId: string } | null;
  const starter = started?.todoId ?? null;
  if (!starter) return null;
  const named = rows.some(
    (row) => deliveryTodo(row) !== starter && !(row.outcome as { notSent?: true } | null)?.notSent
  );
  const adopted = db
    .prepare(`SELECT 1 FROM work_adoptions
      WHERE adapter = ? AND id = ? AND daemon IS ? AND todo_id != ? LIMIT 1`)
    .get(ref.adapter, ref.id, ref.daemon ?? null, starter);
  return named || adopted ? null : starter;
}

export function readTurnTodoFacts(db: Database, ref: WorkRef): TurnTodoFacts {
  const rows = new WorkDeliveryInputRepository(db).list(ref);
  const keys: Record<string, string[]> = {};
  for (const row of rows) {
    const todoId = deliveryTodo(row);
    if (todoId)
      for (const key of deliveryKeys(row))
        if (!keys[key]?.includes(todoId)) (keys[key] ??= []).push(todoId);
  }
  const compactions = ref.daemon
    ? []
    : (db
        .prepare(`SELECT f.todo_id AS todoId, json_extract(c.value, '$.turnId') AS turnId
          FROM pack_facts f, json_each(f.value_json, '$.compactions') c
          WHERE f.pack = 'core' AND f.key = 'worker_reuse'
            AND json_extract(c.value, '$.worker.adapter') = ? AND json_extract(c.value, '$.worker.id') = ?
            AND json_extract(c.value, '$.worker.daemon') IS NULL`)
        .all(ref.adapter, ref.id) as { todoId: string; turnId: string }[]);
  for (const { todoId, turnId } of compactions)
    if (!keys[turnId]?.includes(todoId)) (keys[turnId] ??= []).push(todoId);
  const roles = ref.daemon
    ? []
    : (db
        .prepare(`SELECT todo_id AS todoId, role FROM neo_todo_roles
          WHERE adapter = ? AND id = ? ORDER BY at, rowid`)
        .all(ref.adapter, ref.id) as { todoId: string; role: string }[]);
  return {
    keys,
    starter: readStarter(db, ref, rows),
    roles: Object.fromEntries(roles.map(({ todoId, role }) => [todoId, role])),
  };
}

export const retargetWorkDeliveryInput = defineDbOp({
  name: 'work.deliveryInput.retarget',
  mode: 'write',
  run: (db: Database, { id, ref }: { id: string; ref: WorkRef | null }) => {
    const updated = db
      .prepare(`UPDATE work_delivery_inputs SET target = CASE WHEN ?1 IS NULL
          THEN json_remove(target, '$.ref') ELSE json_set(target, '$.ref', json(?1)) END
        WHERE id = ?2`)
      .run(ref ? JSON.stringify(ref) : null, id);
    if (updated.changes !== 1) throw new Error('Delivery input is missing.');
  },
});

export function retargetDeliveryInput(db: Database, id: string, ref: WorkRef | null) {
  return gatewayFor(db).run(retargetWorkDeliveryInput, { id, ref });
}

const QUEUED_ON = `FROM work_delivery_inputs WHERE json_extract(outcome, '$.ref.adapter') = ?1
  AND json_extract(outcome, '$.ref.id') = ?2 AND json_extract(outcome, '$.ref.daemon') IS ?3
  AND json_extract(outcome, '$.delivery.delivered') = 0
  AND json_extract(outcome, '$.delivery.clientMessageId') IN (SELECT value FROM json_each(?4))`;

type QueuedOn = { ref: WorkRef; clientMessageIds: readonly string[] };
const queuedOn = ({ ref, clientMessageIds }: QueuedOn) => [
  ref.adapter,
  ref.id,
  ref.daemon ?? null,
  JSON.stringify(clientMessageIds),
];

export const readQueuedDeliveries = defineDbOp({
  name: 'work.deliveryInput.queued',
  mode: 'read',
  run: (db: Database, input: QueuedOn) =>
    (
      db
        .prepare(`SELECT json_extract(outcome, '$.delivery.clientMessageId') AS id ${QUEUED_ON}`)
        .all(...queuedOn(input)) as { id: string }[]
    ).map((row) => row.id),
});

export const dropQueuedDeliveries = defineDbOp({
  name: 'work.deliveryInput.dropQueued',
  mode: 'write',
  run: (db: Database, input: QueuedOn & { detail: string; now: number }) => {
    db.prepare(`UPDATE work_delivery_inputs SET observed_at = ?5, outcome = json_object(
        'failure', 'not_delivered: ' || ?6, 'reason', 'not_delivered',
        'clientMessageId', json_extract(outcome, '$.delivery.clientMessageId'), 'notSent', json('true'))
      WHERE rowid IN (SELECT rowid ${QUEUED_ON})`).run(...queuedOn(input), input.now, input.detail);
  },
});
