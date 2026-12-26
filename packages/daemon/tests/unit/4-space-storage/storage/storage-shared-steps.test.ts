import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureLogger, LogLevel, subscribeToStructuredLogs } from '../../../../src/lib/logger';
import { withBusyRetry } from '../../../../src/storage/busy-retry';
import { DatabaseCore } from '../../../../src/storage/database-core';
import { createSQLiteQueryDescriptor } from '../../../../src/storage/sqlite-query-normalization';
import {
  observeExecExecution,
  observeStatementExecution,
  type SQLiteQueryExecution,
  type SQLiteQueryObserver,
} from '../../../../src/storage/sqlite-query-observability';

function captureLogs(run: () => void): { message: string; metadata: unknown }[] {
  const seen: { message: string; metadata: unknown }[] = [];
  configureLogger({ level: LogLevel.INFO });
  const unsubscribe = subscribeToStructuredLogs((event) => {
    seen.push({ message: event.message, metadata: event.metadata });
  });
  try {
    run();
  } finally {
    unsubscribe();
    configureLogger({ level: LogLevel.SILENT });
  }
  return seen;
}

describe('observed executions', () => {
  const busyThenOk = () => {
    let calls = 0;
    return () => {
      calls += 1;
      if (calls === 1)
        throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
      return null;
    };
  };

  test.each([
    ['get', 'SELECT 1'],
    ['exec', 'DELETE FROM probe'],
  ] as const)('%s records a busy failure and tags the retry with its phase', (operation, sql) => {
    const executions: SQLiteQueryExecution[] = [];
    const observer = {
      recordExecution: (execution: SQLiteQueryExecution) => executions.push(execution),
    } as unknown as SQLiteQueryObserver;
    const descriptor = createSQLiteQueryDescriptor(sql);
    const invoke = busyThenOk();

    const logs = captureLogs(() => {
      withBusyRetry(
        () =>
          operation === 'exec'
            ? observeExecExecution(observer, sql, invoke)
            : observeStatementExecution(observer, descriptor, operation, invoke),
        { sleep: () => {} }
      );
    });

    expect(executions.map((e) => [e.operation, e.outcome, e.busy, e.rowsReturned])).toEqual([
      [operation, 'error', true, undefined],
      [operation, 'ok', undefined, operation === 'get' ? 0 : undefined],
    ]);
    expect(JSON.stringify(logs)).toContain(`"operationPhase":"${operation}"`);
    expect(JSON.stringify(logs)).toContain(descriptor.fingerprint);
  });
});

describe('migration backup with stuck partial files', () => {
  test('says partial artifacts remain and keeps the database usable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'storage-shared-steps-'));
    const path = join(dir, 'test.db');
    try {
      const core = new DatabaseCore(path);
      await core.initialize();
      const internals = core as unknown as {
        tryFastCopy: () => boolean;
        removePartialBackup: () => boolean;
        tryVacuumInto: () => boolean;
        writeBackupTo: (tempDb: string, freeRoom: () => void) => string | null;
      };
      internals.tryFastCopy = () => false;
      internals.tryVacuumInto = () => false;
      internals.removePartialBackup = () => false;
      let strategy: string | null = 'unset';

      const logs = captureLogs(() => {
        strategy = internals.writeBackupTo(join(dir, 'copy.tmp'), () => {});
      });

      expect(strategy).toBeNull();
      expect(logs.map((log) => log.message).join('\n')).toContain(
        'Failed to create migration backup: partial artifacts remain'
      );
      core.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
