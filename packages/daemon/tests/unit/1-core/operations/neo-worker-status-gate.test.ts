import { describe, expect, test } from 'bun:test';
import { neoSyncedWorkers, neoWorkerStatusDue } from '../../../../src/lib/neo/worker-status-gate';

describe('neoWorkerStatusDue', () => {
  test('reads a worker the sync does not hold, or one that changed', () => {
    expect(neoWorkerStatusDue(undefined, undefined)).toBe(true);
    expect(neoWorkerStatusDue('done:1', undefined)).toBe(true);
    expect(neoWorkerStatusDue('done:2', 'done:1')).toBe(true);
    expect(neoWorkerStatusDue('done:1', 'done:1')).toBe(false);
  });

  test('always reads a worker that waits on someone, and once more when it runs again', () => {
    const fact = (status: string) =>
      neoSyncedWorkers([{ adapter: 'claude-desktop', id: 'a', status, at: 5 }]).get(
        'claude-desktop:a'
      );
    expect(neoWorkerStatusDue(fact('needs_you'), fact('needs_you'))).toBe(true);
    expect(fact('needs_you')).toBeDefined();
    expect(neoWorkerStatusDue(fact('running'), fact('needs_you'))).toBe(true);
    expect(neoWorkerStatusDue(fact('running'), fact('running'))).toBe(false);
  });
});

describe('neoSyncedWorkers', () => {
  test('keys each worker by status and last activity', () => {
    expect(
      neoSyncedWorkers([{ adapter: 'codex-desktop', id: 'a', status: 'done', at: 5 }]).get(
        'codex-desktop:a'
      )
    ).toBe('done:5');
  });
});
