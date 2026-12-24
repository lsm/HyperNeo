import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { Database } from '../../../../src/storage/sqlite-compat';
import { DbGateway } from '../../../../src/storage/db-gateway/db-gateway';
import type { DbOp } from '../../../../src/storage/db-gateway/db-op';
import { DB_OPS } from '../../../../src/storage/db-gateway/db-ops';
import { createWatchedTable, insertWatchedRow } from '../../helpers/github-watched-read-fixture';

const name = 'github.space.enabled.write';
type Args = { method: string; args: [string, boolean, number] };
async function operation(): Promise<DbOp<Args, number>> {
  const file = new URL(
    '../../../../src/storage/repositories/github-space-enabled-write.ts',
    import.meta.url
  );
  if (!existsSync(file)) throw new Error('Atomic GitHub Space enabled writer is unavailable');
  return (await import(file.href)).gitHubSpaceEnabledWrites;
}
class FaultGateway extends DbGateway {
  calls = 0;
  rejectNext = false;
  loseNext = false;
  override async run<A, R>(op: DbOp<A, R>, args: A): Promise<R> {
    if (op.name !== name) return super.run(op, args);
    this.calls++;
    if (this.rejectNext) {
      this.rejectNext = false;
      throw new Error('synthetic admission rejected');
    }
    const result = await super.run(op, args);
    if (this.loseNext) {
      this.loseNext = false;
      throw new Error('synthetic committed reply lost; outcome unknown');
    }
    return result;
  }
}
describe('atomic GitHub Space enabled writer construction', () => {
  let db: Database;
  let gateway: FaultGateway;
  beforeEach(async () => {
    db = new Database(':memory:');
    db.exec(
      "PRAGMA foreign_keys=ON;CREATE TABLE spaces(id TEXT PRIMARY KEY);INSERT INTO spaces VALUES('synthetic-one'),('synthetic-two'),('synthetic-empty');CREATE TABLE space_github_source_settings(space_id TEXT PRIMARY KEY,enabled INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,polling_intent INTEGER NOT NULL DEFAULT 0,filter_current_user INTEGER NOT NULL DEFAULT 1);INSERT INTO space_github_source_settings VALUES('synthetic-one',0,11,12,1,0),('synthetic-two',1,21,22,0,1)"
    );
    createWatchedTable(db);
    insertWatchedRow(db, { space_id: 'synthetic-one', enabled: 0 });
    insertWatchedRow(db, {
      id: 'synthetic-next',
      space_id: 'synthetic-one',
      repo: 'repo-next',
      enabled: 0,
    });
    insertWatchedRow(db, { id: 'synthetic-other', space_id: 'synthetic-two' });
    gateway = new FaultGateway(':memory:', db);
  });
  afterEach(async () => {
    await gateway.close();
    db.close();
  });
  const persist = async (enabled = true, now = 41, spaceId = 'synthetic-one') =>
    gateway.run(await operation(), { method: 'persist', args: [spaceId, enabled, now] });
  const state = () => ({
    source: db.prepare('SELECT * FROM space_github_source_settings ORDER BY space_id').all(),
    watched: db.prepare('SELECT * FROM space_github_watched_repos ORDER BY id').all(),
  });
  const sourceRow = () =>
    db.prepare("SELECT * FROM space_github_source_settings WHERE space_id='synthetic-one'").get();
  test('registered write returns the committed count with shared supplied time and unchanged creation times', async () => {
    const op = await operation();
    expect(DB_OPS.get(name)).toBe(op);
    expect(op.mode).toBe('write');
    const other = db
      .prepare("SELECT * FROM space_github_watched_repos WHERE space_id='synthetic-two'")
      .all();
    const otherSource = db
      .prepare("SELECT * FROM space_github_source_settings WHERE space_id='synthetic-two'")
      .get();
    expect(await persist()).toBe(2);
    expect(sourceRow()).toMatchObject({
      enabled: 1,
      created_at: 11,
      updated_at: 41,
      polling_intent: 1,
      filter_current_user: 0,
    });
    expect(
      db
        .prepare(
          "SELECT enabled,updated_at FROM space_github_watched_repos WHERE space_id='synthetic-one'"
        )
        .all()
    ).toEqual([
      { enabled: 1, updated_at: 41 },
      { enabled: 1, updated_at: 41 },
    ]);
    expect(
      db.prepare("SELECT * FROM space_github_watched_repos WHERE space_id='synthetic-two'").all()
    ).toEqual(other);
    expect(
      db.prepare("SELECT * FROM space_github_source_settings WHERE space_id='synthetic-two'").get()
    ).toEqual(otherSource);
    expect(await persist(false, 52)).toBe(2);
    expect(sourceRow()).toMatchObject({ enabled: 0, created_at: 11, updated_at: 52 });
    expect(await persist(false, 63)).toBe(2);
  });
  test('empty Space stores defaults and returns zero watched changes without touching existing Spaces', async () => {
    const before = state();
    expect(await persist(false, 71, 'synthetic-empty')).toBe(0);
    expect(
      db
        .prepare(
          "SELECT created_at,updated_at FROM space_github_source_settings WHERE space_id='synthetic-empty'"
        )
        .get()
    ).toEqual({ created_at: 71, updated_at: 71 });
    expect(state().watched).toEqual(before.watched);
    expect(sourceRow()).toMatchObject({ enabled: 0, updated_at: 12 });
  });
  test('watched failure rolls back source and watched flags together', async () => {
    await operation();
    const before = state();
    db.exec(
      "CREATE TRIGGER reject_synthetic_watched AFTER UPDATE ON space_github_watched_repos BEGIN SELECT RAISE(ABORT,'synthetic watched failure');END"
    );
    await expect(persist()).rejects.toThrow('synthetic watched failure');
    expect(state()).toEqual(before);
  });
  test('invalid Space ids retain the existing validation error without writes', async () => {
    await operation();
    const before = state();
    for (const spaceId of ['', ' ', ' synthetic-one', 'synthetic-one '])
      await expect(persist(true, 41, spaceId)).rejects.toThrow(
        'Space id must be non-empty and must not include edge whitespace'
      );
    expect(state()).toEqual(before);
  });
  test('admission failure does not write or replay', async () => {
    await operation();
    const before = state();
    gateway.rejectNext = true;
    await expect(persist()).rejects.toThrow('admission rejected');
    expect(state()).toEqual(before);
    expect(gateway.calls).toBe(1);
  });
  test('lost committed acknowledgement propagates while retaining the commit without replay', async () => {
    await operation();
    gateway.loseNext = true;
    await expect(persist()).rejects.toThrow('outcome unknown');
    expect(sourceRow()).toMatchObject({ enabled: 1, updated_at: 41 });
    expect(
      db
        .prepare(
          "SELECT enabled,updated_at FROM space_github_watched_repos WHERE space_id='synthetic-one'"
        )
        .all()
    ).toEqual([
      { enabled: 1, updated_at: 41 },
      { enabled: 1, updated_at: 41 },
    ]);
    await new Promise((done) => setTimeout(done, 30));
    expect(gateway.calls).toBe(1);
  });
});
