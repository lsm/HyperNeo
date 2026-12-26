import { expect, test } from 'bun:test';
import { vi } from 'vitest';
import {
  mirrorNeoWorkspaceProjectsAsync,
  stopProjectMirror,
} from '../../../../src/lib/neo/packs/coding/project-mirror-async';

class FixtureWorker {
  onmessage: ((event: { data: { changed: boolean } | { error: string } }) => void) | null = null;
  onerror: ((event: { message: string }) => void) | null = null;
  stopped = false;
  postMessage() {}
  terminate() {
    this.stopped = true;
  }
  asWorker() {
    return this as unknown as Worker;
  }
}
const database = (path: string) => ({
  getDbPath: () => path,
  getDatabase: () => {
    throw new Error('File fixture must use its worker');
  },
});
const turn = () => new Promise((done) => setTimeout(done, 0));

test('an unresponsive worker times out and releases the next mirror', async () => {
  vi.useFakeTimers();
  const workers: FixtureWorker[] = [];
  const spawn = () => {
    const worker = new FixtureWorker();
    workers.push(worker);
    return worker.asWorker();
  };
  try {
    const first = mirrorNeoWorkspaceProjectsAsync(
      database('/synthetic/timeout.db'),
      [],
      spawn
    ).then(
      (value) => ({ value }),
      (error: Error) => ({ error: error.message })
    );
    const next = mirrorNeoWorkspaceProjectsAsync(database('/synthetic/timeout.db'), [], spawn);
    await vi.advanceTimersByTimeAsync(30_000);
    const stoppedBeforeReply = workers[0].stopped;
    const workersAfterTimeout = workers.length;
    workers[0].onmessage!({ data: { changed: false } });
    const outcome = await first;
    await vi.advanceTimersByTimeAsync(0);
    workers[1].onmessage!({ data: { changed: false } });
    expect(await next).toBe(false);
    expect(outcome).toEqual({ error: 'Project mirror worker timed out' });
    expect(stoppedBeforeReply).toBe(true);
    expect(workersAfterTimeout).toBe(2);
    expect(workers[1].stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(workers[1].stopped).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test('same-database mirrors complete in order and retain a false result', async () => {
  const workers: FixtureWorker[] = [];
  const spawn = () => {
    const w = new FixtureWorker();
    workers.push(w);
    return w.asWorker();
  };
  const first = mirrorNeoWorkspaceProjectsAsync(database('/synthetic/serial.db'), [], spawn);
  const second = mirrorNeoWorkspaceProjectsAsync(database('/synthetic/serial.db'), [], spawn);
  await turn();
  expect(workers).toHaveLength(1);
  workers[0].onmessage!({ data: { changed: false } });
  expect(await first).toBe(false);
  await turn();
  expect(workers).toHaveLength(1);
  workers[0].onmessage!({ data: { changed: true } });
  expect(await second).toBe(true);
  expect(workers[0].stopped).toBe(false);
  stopProjectMirror('/synthetic/serial.db');
  expect(workers[0].stopped).toBe(true);
});

test('a thread that crashes while idle is replaced, and stopping fails the run in progress', async () => {
  const workers: FixtureWorker[] = [];
  const mirror = () =>
    mirrorNeoWorkspaceProjectsAsync(database('/synthetic/idle.db'), [], () => {
      const w = new FixtureWorker();
      workers.push(w);
      return w.asWorker();
    });
  const first = mirror();
  await turn();
  workers[0].onmessage!({ data: { changed: false } });
  await first;
  workers[0].onerror!({ message: 'synthetic crash' });
  expect(workers[0].stopped).toBe(true);
  const rejection = expect(mirror()).rejects.toThrow('Project mirror stopped');
  await turn();
  expect(workers).toHaveLength(2);
  stopProjectMirror('/synthetic/idle.db');
  await rejection;
  expect(workers[1].stopped).toBe(true);
});

test('stopping also cancels mirrors still waiting their turn, and a later mirror can start', async () => {
  const workers: FixtureWorker[] = [];
  const mirror = () =>
    mirrorNeoWorkspaceProjectsAsync(database('/synthetic/queued.db'), [], () => {
      const w = new FixtureWorker();
      workers.push(w);
      return w.asWorker();
    });
  const outcomes = [mirror(), mirror(), mirror()].map((run) =>
    run.then(
      () => 'finished',
      (error: Error) => error.message
    )
  );
  await turn();
  stopProjectMirror('/synthetic/queued.db');
  await turn();
  expect(workers).toHaveLength(1);
  expect(workers[0].stopped).toBe(true);
  expect(await Promise.all(outcomes)).toEqual(Array(3).fill('Project mirror stopped'));

  const later = mirror();
  await turn();
  expect(workers).toHaveLength(2);
  workers[1].onmessage!({ data: { changed: true } });
  expect(await later).toBe(true);
  stopProjectMirror('/synthetic/queued.db');
});

test.each(['reply', 'event', 'post', 'spawn'])(
  'a %s failure is reported and a later mirror can retry',
  async (kind) => {
    const w = new FixtureWorker();
    if (kind === 'post')
      w.postMessage = () => {
        throw new Error('synthetic failure');
      };
    const result = mirrorNeoWorkspaceProjectsAsync(database(`/synthetic/${kind}.db`), [], () => {
      if (kind === 'spawn') throw new Error('synthetic failure');
      return w.asWorker();
    });
    const rejection = expect(result).rejects.toThrow('synthetic failure');
    await turn();
    if (kind === 'reply') w.onmessage!({ data: { error: 'synthetic failure' } });
    if (kind === 'event') w.onerror!({ message: 'synthetic failure' });
    await rejection;
    if (kind !== 'spawn') expect(w.stopped).toBe(true);
    const next = new FixtureWorker();
    const retried = mirrorNeoWorkspaceProjectsAsync(database(`/synthetic/${kind}.db`), [], () =>
      next.asWorker()
    );
    await turn();
    next.onmessage!({ data: { changed: false } });
    expect(await retried).toBe(false);
    stopProjectMirror(`/synthetic/${kind}.db`);
    expect(next.stopped).toBe(true);
  }
);

test('the default mirror starts its sibling module without an environment override', async () => {
  const path = '/synthetic/default.db';
  const starts: unknown[][] = [];
  class MirrorWorker extends FixtureWorker {
    constructor(...args: unknown[]) {
      super();
      starts.push(args);
    }
    override postMessage() {
      this.onmessage?.({ data: { changed: true } });
    }
  }
  vi.stubGlobal('Worker', MirrorWorker);
  try {
    expect(await mirrorNeoWorkspaceProjectsAsync(database(path), [])).toBe(true);
    const entry = new URL(
      '../../../../src/lib/neo/packs/coding/project-mirror-worker.ts',
      import.meta.url
    );
    expect(starts).toEqual([[entry.href, { type: 'module' }]]);
  } finally {
    stopProjectMirror(path);
    vi.unstubAllGlobals();
  }
});
