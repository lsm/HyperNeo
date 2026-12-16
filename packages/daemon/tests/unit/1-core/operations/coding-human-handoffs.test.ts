import { describe, expect, test } from 'bun:test';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import {
  codingHumanHandoffs,
  codingHumanMergeNotice,
} from '../../../../src/lib/neo/packs/coding/human-merge-notice.ts';
import { ChangeRecorder } from '../../../../src/storage/db-gateway/db-op.ts';
import { NeoRepository } from '../../../../src/storage/repositories/neo-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

describe('codingHumanHandoffs', () => {
  test('reads on the read lane before the Neo conversation is reserved', () => {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    createCodingPackTables(db);
    const neo = new NeoRepository(db);
    neo.reserveBinding({ sessionId: 'neo:fresh', projectId: null, kind: 'neo' });
    db.exec('PRAGMA query_only=ON');
    expect(codingHumanHandoffs(db, [])).toEqual([]);
    db.exec('PRAGMA query_only=OFF');
    expect(neo.readConversationId()).toBeNull();
    db.close();
  });
});

test('a manual merge notice waits for the first binding and stays unique on retry', () => {
  const db = new Database(':memory:');
  try {
    runMigrations(db, () => {});
    createTables(db);
    const input = { key: 'manual-merge', text: 'Merge manually' };
    const publish = () => codingHumanMergeNotice.run(db, input, new ChangeRecorder());
    expect(publish()).toBeNull();
    const conversationId = '10000000-0000-4000-8000-000000000001';
    new NeoRepository(db).reserveBinding({
      sessionId: `neo:${conversationId}`,
      projectId: null,
      kind: 'neo',
    });
    expect(publish()).toMatchObject({
      accepted: true,
      created: true,
      publication: { conversationId },
    });
    expect(publish()).toMatchObject({ accepted: true, created: false });
  } finally {
    db.close();
  }
});
