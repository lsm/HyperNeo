import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type { Database } from '../../../packages/daemon/src/storage/index.ts';
import { NeoSessionSeenRepository } from '../../../packages/daemon/src/storage/repositories/neo-session-seen-repository.ts';
import { NeoSessionWatcher } from '../../../packages/daemon/src/lib/neo/session-watcher.ts';
import { createOperationRegistry, defineOperation } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { Logger } from '../../../packages/daemon/src/lib/logger.ts';

const { z } = createRequire(new URL('../../../packages/daemon/package.json', import.meta.url))('zod');

export function sessionWatchWrites(db: Database) {
  const raw = db.getDatabase();
  const count = 10_000;
  raw.exec(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i < ${count})
    INSERT INTO neo_session_seen(session_key, listed, status)
      SELECT 'codex-desktop::' || i, 'running:1', 'running' FROM ids;
    CREATE TABLE observed_changes (key TEXT);`);
  for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
    const row = event === 'DELETE' ? 'old' : 'new';
    raw.exec(`CREATE TRIGGER observe_${event} AFTER ${event} ON neo_session_seen
      BEGIN INSERT INTO observed_changes VALUES (${row}.session_key); END`);
  }
  const seen = new NeoSessionSeenRepository(raw);
  const now = Date.now();
  const work = [{ ref: { adapter: 'codex-desktop', id: 'new' }, title: 'New', status: 'running', lastActivityAt: now }];
  const registry = createOperationRegistry([defineOperation({
    name: 'work.find', description: 'Synthetic partial session list',
    inputSchema: z.record(z.string(), z.unknown()), resultSchema: z.unknown(),
    policy: { safetyClass: 'read' },
    execute: async () => ({ places: [{ work }], more: true }),
  })]);
  const watcher = new NeoSessionWatcher({
    db, seen, registry: () => registry, defaultSessionId: () => 'neo:synthetic',
    followedCardRefs: () => [], mutedSessions: () => [], working: () => [],
    log: new Logger('verify'), notifyChanged: () => {}, recordTurns: async () => {},
    announceSessionNotice: () => {}, announceSessionNoticeGroup: () => {},
    tellSessionQuestion: async () => {},
  });
  return async () => {
    const start = performance.now();
    await watcher.watchSessions(now);
    const watchMs = performance.now() - start;
    const rows = raw.prepare('SELECT count(*) AS n FROM observed_changes').get() as { n: number };
    const restored = new Map(new NeoSessionSeenRepository(raw).list());
    assert.equal(restored.size, count + 1);
    assert.equal(restored.get('codex-desktop::new')?.status, 'running');
    return { watchMs, changed: rows.n };
  };
}
