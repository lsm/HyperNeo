import { describe, expect, test } from 'bun:test';
import {
  recordWorkerStarted,
  workStartedSessionReads,
} from '../../../../../src/storage/repositories/work-started-sessions-worker.ts';
import { createTables, runMigrations } from '../../../../../src/storage/schema/index.ts';
import { runMigration581 } from '../../../../../src/storage/schema/m581-worker-checkout.ts';
import { Database } from '../../../../../src/storage/sqlite-compat.ts';

describe('runMigration581', () => {
  test('adds the column once and leaves earlier workers without a checkout', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE work_started_sessions (adapter TEXT, id TEXT);
      INSERT INTO work_started_sessions VALUES ('hyperneo', 'old');`);
    runMigration581(db);
    runMigration581(db);
    expect(db.prepare('SELECT id, checkout FROM work_started_sessions').all()).toEqual([
      { id: 'old', checkout: null },
    ]);
    db.close();
  });
});

describe('recordWorkerStarted', () => {
  test('a worker keeps the checkout the daemon created for it', () => {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    const reads = new workStartedSessionReads.Repository(db);
    const started = { startedBy: 'neo', machine: 'synthetic', harness: 'codex-desktop' };
    const ref = (id: string) => ({ adapter: 'codex-desktop', id });
    recordWorkerStarted(db, ref('own'), { ...started, folder: '/w/own', checkout: '/w/own' });
    recordWorkerStarted(db, ref('in-place'), { ...started, folder: '/home/app' });
    expect(reads.workerCheckout(ref('own'))).toBe('/w/own');
    expect(reads.workerCheckout(ref('in-place'))).toBeNull();
    expect(reads.workerCheckout(ref('stranger'))).toBeNull();
    db.close();
  });
});
