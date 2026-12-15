import { describe, expect, test } from 'bun:test';
import { DB_OPS } from '../../../../src/storage/db-gateway/db-ops';
import {
  NeoSessionSeenRepository,
  updateNeoSessionSeen,
} from '../../../../src/storage/repositories/neo-session-seen-repository';
import { runMigration340 } from '../../../../src/storage/schema/m340-neo-session-seen';
import { runMigration483 } from '../../../../src/storage/schema/m483-neo-session-seen-question';
import { runMigration573 } from '../../../../src/storage/schema/m573-neo-session-seen-wait';
import { Database } from '../../../../src/storage/sqlite-compat';

describe('runMigration340', () => {
  test('creates the session seen table once', () => {
    const db = new Database(':memory:');
    runMigration340(db);
    runMigration340(db);
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE name = 'neo_session_seen'").get()
    ).toEqual({ name: 'neo_session_seen' });
  });
});

describe('NeoSessionSeenRepository', () => {
  test('applies session additions, removals and updates through the gateway and survives a new repository instance', async () => {
    expect(DB_OPS.get(updateNeoSessionSeen.name)).toBe(updateNeoSessionSeen);
    const db = new Database(':memory:');
    runMigration340(db);
    runMigration483(db);
    runMigration573(db);
    await new NeoSessionSeenRepository(db).update({
      removed: [],
      changed: [
        ['codex::a', { listed: 'running:1', status: 'running' }],
        ['codex::b', { listed: 'done:2', status: 'done' }],
      ],
    });
    await new NeoSessionSeenRepository(db).update({
      removed: ['codex::a'],
      changed: [
        ['codex::b', { listed: 'failed:3', status: 'failed', question: 'tool-1' }],
        ['codex::c', { listed: 'needs_you:4', status: 'needs_you', question: 'turn-1', wait: 0 }],
        ['codex::d', { listed: 'needs_you:5', status: 'needs_you', question: 'turn-2', wait: 5 }],
      ],
    });
    expect(new NeoSessionSeenRepository(db).list()).toEqual([
      ['codex::b', { listed: 'failed:3', status: 'failed', question: 'tool-1' }],
      ['codex::c', { listed: 'needs_you:4', status: 'needs_you', question: 'turn-1', wait: 0 }],
      ['codex::d', { listed: 'needs_you:5', status: 'needs_you', question: 'turn-2', wait: 5 }],
    ]);
  });

  test('reads a pre-upgrade question without a wait stamp after migration', () => {
    const db = new Database(':memory:');
    runMigration340(db);
    runMigration483(db);
    db.exec("INSERT INTO neo_session_seen VALUES ('codex::a', 'x:1', 'needs_you', 'turn-1')");
    runMigration573(db);
    runMigration573(db);
    expect(new NeoSessionSeenRepository(db).list()).toEqual([
      ['codex::a', { listed: 'x:1', status: 'needs_you', question: 'turn-1' }],
    ]);
  });

  test('skips a row whose status is no longer a work status', () => {
    const db = new Database(':memory:');
    runMigration340(db);
    runMigration483(db);
    runMigration573(db);
    db.exec(
      "INSERT INTO neo_session_seen(session_key, listed, status) VALUES ('codex::a', 'x:1', 'retired')"
    );
    expect(new NeoSessionSeenRepository(db).list()).toEqual([]);
  });
});
