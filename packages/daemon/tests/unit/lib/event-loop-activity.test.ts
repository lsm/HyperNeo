import { describe, expect, test } from 'bun:test';
import {
  EventLoopActivity,
  beginLagPhase,
  measureLagSync,
  nameProcessStarts,
  runLagPhase,
} from '../../../src/lib/event-loop-activity';

describe('Event-loop diagnostic activity', () => {
  test('reports only phases from the delayed tick and bounds retained names', () => {
    let now = 0;
    const activity = new EventLoopActivity(() => now);
    activity.record('stale.rpc');
    expect(activity.drain().entries).toHaveLength(1);
    now = 1500;
    for (let i = 0; i < 518; i++) activity.record(`job.${i}`);
    const report = activity.drain();
    expect(report.entries).toHaveLength(512);
    expect(report.dropped).toBe(6);
    expect(report.entries[0].name).toBe('job.6');
    expect(report.entries.at(-1)?.name).toBe('job.517');
    expect(activity.drain()).toEqual({ entries: [], dropped: 0 });
  });

  test('phase completion records elapsed time even after an earlier tick drained its start', () => {
    let now = 0;
    const activity = new EventLoopActivity(() => now);
    const stop = activity.activate();
    const end = beginLagPhase('timer.stranded_delivery');
    activity.drain();
    now = 1800;
    end();
    expect(activity.drain().entries).toEqual([
      { name: 'timer.stranded_delivery', kind: 'end', atMs: 1800, durationMs: 1800 },
    ]);
    stop();
    beginLagPhase('after.stop')();
    expect(activity.drain().entries).toEqual([]);
  });
});

describe('runLagPhase', () => {
  test('measures a resumed step in its own tick without counting the await', async () => {
    let now = 0;
    const activity = new EventLoopActivity(() => now);
    const stop = activity.activate();
    try {
      const pending = runLagPhase('listing', async () => {
        await Promise.resolve();
        return measureLagSync('pending', () => {
          now += 1200;
          return 42;
        });
      });
      now += 5000;
      activity.drain();
      expect(await pending).toBe(42);
      expect(activity.drain(5000).longestSyncPhase).toEqual({
        name: 'pending',
        atMs: 5000,
        durationMs: 1200,
      });
    } finally {
      stop();
    }
  });

  test('retains only synchronous time from the current tick, even after eviction', async () => {
    let now = 0;
    const activity = new EventLoopActivity(() => now);
    const stop = activity.activate();
    try {
      const pending = runLagPhase('waiting', async () => {
        now += 2;
        await Promise.resolve();
        now += 5000;
      });
      runLagPhase('blocked', () => {
        now += 1300;
      });
      await pending;
      for (let i = 0; i < 520; i++) activity.record('burst');
      const report = activity.drain();
      expect(report.dropped).toBeGreaterThan(0);
      expect(report.longestSyncPhase).toEqual({ name: 'blocked', atMs: 2, durationMs: 1300 });
      expect(activity.drain().longestSyncPhase).toBeUndefined();
    } finally {
      stop();
    }
  });

  test('preserves return values, thrown errors and the original promise', async () => {
    let now = 0;
    const activity = new EventLoopActivity(() => now);
    const stop = activity.activate();
    const value = {};
    expect(runLagPhase('sync', () => value)).toBe(value);
    const failure = new Error('unchanged');
    expect(() =>
      runLagPhase('failure', () => {
        throw failure;
      })
    ).toThrow(failure);
    const promise = Promise.resolve(value);
    expect(runLagPhase('async', () => promise)).toBe(promise);
    now = 40;
    await promise;
    expect(
      activity
        .drain()
        .entries.filter((e) => e.kind === 'end')
        .map((e) => e.name)
    ).toEqual(['sync', 'failure', 'async']);
    const pendingEnd = beginLagPhase('pending');
    stop();
    pendingEnd();
    expect(activity.drain().entries).toEqual([]);
  });
});

describe('EventLoopActivity GC records', () => {
  test('keeps overlapping GC timing but discards late GC records from an earlier tick', () => {
    const activity = new EventLoopActivity(() => 2000);
    activity.gc({ startTime: 0, duration: 100, detail: { kind: 4 } });
    activity.gc({ startTime: 1000, duration: 1500, detail: { kind: 4 } });
    expect(activity.drain(1500).entries).toEqual([
      { name: 'gc', kind: 'gc', atMs: 1000, durationMs: 1500, gcKind: 4 },
    ]);
  });
});

describe('nameProcessStarts', () => {
  test('times the start of each program by name, passes calls through and restores them', () => {
    let now = 0;
    const calls: unknown[][] = [];
    const start = (...args: unknown[]) => {
      calls.push(args);
      now += 3_000;
      if (args[0] === undefined) throw new TypeError('no command');
      return { pid: calls.length };
    };
    const runtime = { spawn: start, spawnSync: start };
    const activity = new EventLoopActivity(() => now);
    const deactivate = activity.activate();
    const restore = nameProcessStarts(runtime);
    const options = { stdout: 'pipe' };
    expect(runtime.spawn(['/usr/bin/git', 'log', '--secret'], options)).toEqual({ pid: 1 });
    expect(runtime.spawnSync({ cmd: ['ps', '-p', '1'] })).toEqual({ pid: 2 });
    expect(() => runtime.spawn(undefined)).toThrow('no command');
    expect(calls).toEqual([
      [['/usr/bin/git', 'log', '--secret'], options],
      [{ cmd: ['ps', '-p', '1'] }],
      [undefined],
    ]);
    expect(activity.drain().entries).toEqual([
      { name: 'process:start:git', kind: 'start', atMs: 0 },
      { name: 'process:start:git', kind: 'end', atMs: 3_000, durationMs: 3_000 },
      { name: 'process:run:ps', kind: 'start', atMs: 3_000 },
      { name: 'process:run:ps', kind: 'end', atMs: 6_000, durationMs: 3_000 },
      { name: 'process:start:unknown', kind: 'start', atMs: 6_000 },
      { name: 'process:start:unknown', kind: 'end', atMs: 9_000, durationMs: 3_000 },
    ]);
    restore();
    expect(runtime).toEqual({ spawn: start, spawnSync: start });
    deactivate();
  });
});
