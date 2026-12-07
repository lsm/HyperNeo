import { expect, test } from 'bun:test';
import { DbGateway, bindGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { WorkDeliveryInputRepository } from '../../../../src/storage/repositories/work-delivery-input-repository.ts';
import { runMigration431 } from '../../../../src/storage/schema/m431-work-delivery-inputs.ts';
import { runMigration475 } from '../../../../src/storage/schema/m475-work-delivery-optional-todo.ts';
import { runMigration552 } from '../../../../src/storage/schema/m552-work-delivery-change-seq.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

test('only delivered inputs get a change position, in outcome order, and announce it', async () => {
  const db = new Database(':memory:');
  try {
    runMigration431(db);
    runMigration475(db);
    runMigration552(db);
    runMigration552(db);
    const gateway = new DbGateway(':memory:', db);
    const announced: string[] = [];
    gateway.onChanges = (changes) => announced.push(...changes.map((change) => change.table));
    bindGateway(db, gateway);
    const ref = { adapter: 'codex-desktop', id: 'worker' };
    const inputs = new WorkDeliveryInputRepository(db);
    const first = await inputs.accept(null, 'neo', { verb: 'send', ref }, 'first', 1000);
    const failed = await inputs.accept(null, 'neo', { verb: 'send', ref }, 'failed', 1001);
    const second = await inputs.accept(null, 'neo', { verb: 'send', ref }, 'second', 1002);
    const unanswered = await inputs.accept(null, 'neo', { verb: 'send', ref }, 'none', 1003);

    await inputs.recordOutcome(second, { ref }, 2000);
    await inputs.recordOutcome(failed, { failure: 'gone' }, 2001);
    await inputs.recordOutcome(first, { ref, queued: true }, 2002);

    const rows = db.prepare('SELECT id, change_seq AS seq FROM work_delivery_inputs').all() as {
      id: string;
      seq: number | null;
    }[];
    expect(Object.fromEntries(rows.map((row) => [row.id, row.seq]))).toEqual({
      [second]: 1,
      [failed]: null,
      [first]: 2,
      [unanswered]: null,
    });
    expect(announced).toEqual(['work_delivery_inputs', 'work_delivery_inputs']);
  } finally {
    db.close();
  }
});
