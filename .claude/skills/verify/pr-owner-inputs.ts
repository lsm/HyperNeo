import type { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

export function prOwnerInputs(db: Database) {
  return db.prepare(`
    SELECT i.id, json_extract(j.payload, '$.idempotencyKey') AS key,
           json_extract(i.target, '$.ref.id') AS recipient, i.message
    FROM work_delivery_inputs i
    JOIN job_queue j ON json_extract(j.payload, '$.inputId') = i.id
    WHERE j.queue = 'worker_input'
      AND json_extract(j.payload, '$.idempotencyKey') LIKE 'neo-pr-event:%'
    ORDER BY key, i.id
  `).all() as { id: string; key: string; recipient: string; message: string }[];
}
