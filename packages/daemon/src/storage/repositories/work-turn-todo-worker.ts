import type { WorkRef } from '../../lib/drivers/types.ts';
import type { TurnTodoFacts } from '../../lib/neo/turn-todo.ts';
import { gatewayFor } from '../db-gateway/db-gateway.ts';
import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { WorkDeliveryInputRepository } from './work-delivery-input-repository.ts';

type Delivery = ReturnType<WorkDeliveryInputRepository['ownership']>[number];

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
  const named = rows.some((row) => {
    const todoId = deliveryTodo(row);
    return !!todoId && todoId !== starter && !row.outcome?.notSent;
  });
  const adopted = db
    .prepare(`SELECT 1 FROM work_adoptions
      WHERE adapter = ? AND id = ? AND daemon IS ? AND todo_id != ? LIMIT 1`)
    .get(ref.adapter, ref.id, ref.daemon ?? null, starter);
  return named || adopted ? null : starter;
}

type Compaction = { todoId: string; turnId: string };

export function readWorkerCompactions(db: Database): ReadonlyMap<string, Compaction[]> {
  const rows = db
    .prepare(`SELECT f.todo_id AS todoId, json_extract(c.value, '$.turnId') AS turnId,
        json_array(json_extract(c.value, '$.worker.adapter'), json_extract(c.value, '$.worker.id'),
          json_extract(c.value, '$.worker.daemon')) AS worker
      FROM pack_facts f, json_each(f.value_json, '$.compactions') c
      WHERE f.pack = 'core' AND f.key = 'worker_reuse'`)
    .all() as (Compaction & { worker: string })[];
  return Map.groupBy(rows, ({ worker }) => worker);
}

export function readTurnTodoFacts(
  db: Database,
  ref: WorkRef,
  workerCompactions = readWorkerCompactions(db)
): TurnTodoFacts {
  const rows = new WorkDeliveryInputRepository(db).ownership(ref);
  const keys: Record<string, string[]> = {};
  for (const row of rows) {
    const todoId = deliveryTodo(row);
    if (todoId)
      for (const key of deliveryKeys(row))
        if (!keys[key]?.includes(todoId)) (keys[key] ??= []).push(todoId);
  }
  const compactions =
    workerCompactions.get(JSON.stringify([ref.adapter, ref.id, ref.daemon])) ?? [];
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
  run: (
    db: Database,
    input: { id: string; ref: WorkRef | null } | { id: string; folder: string }
  ) => {
    if ('folder' in input) {
      db.prepare(`UPDATE work_delivery_inputs SET target = json_set(target, '$.reservedCheckout', ?)
        WHERE id = ? AND outcome IS NULL AND json_extract(target, '$.verb') = 'start'`).run(
        input.folder,
        input.id
      );
      return;
    }
    const { id, ref } = input;
    const updated = db
      .prepare(`UPDATE work_delivery_inputs SET target = CASE WHEN ?1 IS NULL
          THEN json_remove(target, '$.ref', '$.reservedCheckout') ELSE json_set(target, '$.ref', json(?1)) END
        WHERE id = ?2`)
      .run(ref ? JSON.stringify(ref) : null, id);
    if (updated.changes !== 1) throw new Error('Delivery input is missing.');
  },
});

export function retargetDeliveryInput(db: Database, id: string, ref: WorkRef | null) {
  return gatewayFor(db).run(retargetWorkDeliveryInput, { id, ref });
}

export const readQueuedDeliveries = defineDbOp({
  name: 'work.deliveryInput.queued',
  mode: 'read',
  run: (db: Database, { ref, clientMessageIds }: { ref: WorkRef; clientMessageIds: string[] }) =>
    db
      .prepare(`SELECT id, json_extract(outcome, '$.delivery.clientMessageId') AS clientMessageId
        FROM work_delivery_inputs WHERE json_extract(outcome, '$.ref.adapter') = ?1
          AND json_extract(outcome, '$.ref.id') = ?2 AND json_extract(outcome, '$.ref.daemon') IS ?3
          AND json_extract(outcome, '$.delivery.delivered') = 0
          AND json_extract(outcome, '$.delivery.clientMessageId') IN (SELECT value FROM json_each(?4))`)
      .all(ref.adapter, ref.id, ref.daemon ?? null, JSON.stringify(clientMessageIds)) as {
      id: string;
      clientMessageId: string;
    }[],
});
