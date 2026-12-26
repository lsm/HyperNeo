import { describe, expect, spyOn, test } from 'bun:test';
import { runLagPhase } from '../../../src/lib/event-loop-activity';
import {
  rpcActivityName,
  startDaemonLagDiagnostics,
  startEventLoopLagLog,
} from '../../../src/lib/event-loop-lag';
import { subscribeToStructuredLogs } from '../../../src/lib/logger';
import {
  SQLiteQueryObserver,
  takeSlowestQuery,
} from '../../../src/storage/sqlite-query-observability';

const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

describe('startEventLoopLagLog', () => {
  test('keeps the synchronous phase out of the SQL used for grouping', async () => {
    let now = 0;
    const lines: string[] = [];
    const reports: Record<string, unknown>[] = [];
    const stop = startEventLoopLagLog((line) => lines.push(line), {
      now: () => now,
      tickMs: 10,
      takeSlowest: () => ({ durationMs: 350, sql: 'select count (*) from sdk_messages' }),
      onDiagnostic: (report) => reports.push(report),
    });
    try {
      runLagPhase('scanner:metadata', () => {
        now += 1510;
      });
      await settle();
      expect(lines).toEqual([
        '[Daemon] Event loop blocked for 1500ms; slowest SQL 350ms: select count (*) from sdk_messages',
      ]);
      expect(reports[0].longestSyncPhase).toMatchObject({
        name: 'scanner:metadata',
        durationMs: 1510,
      });
    } finally {
      stop();
    }
  });

  test('warns once per blocked tick with the slowest SQL seen while blocked, and stays quiet otherwise', async () => {
    const clock = [0, 10, 1_510, 1_520];
    const lines: string[] = [];
    const stop = startEventLoopLagLog((line) => lines.push(line), {
      now: () => clock.shift() ?? 1_520,
      tickMs: 10,
      takeSlowest: () => ({ durationMs: 1_234.5, sql: 'select count (*) from sdk_messages' }),
    });
    await settle();
    stop();
    expect(lines).toEqual([
      '[Daemon] Event loop blocked for 1490ms; slowest SQL 1235ms: select count (*) from sdk_messages',
    ]);
  });
});

describe('startEventLoopLagLog startup', () => {
  test('does not blame a block on SQL that ran before the log started', async () => {
    const clock = [0, 1_510, 1_520];
    const slow = [
      { durationMs: 1_835, sql: 'update neo_publications set payload_json = replace (…)' },
    ];
    const lines: string[] = [];
    const stop = startEventLoopLagLog((line) => lines.push(line), {
      now: () => clock.shift() ?? 1_520,
      tickMs: 10,
      takeSlowest: () => slow.shift() ?? null,
    });
    await settle();
    stop();
    expect(lines).toEqual(['[Daemon] Event loop blocked for 1500ms']);
  });
});

describe('rpcActivityName', () => {
  test('names the operation on an operation.invoke request only', () => {
    const data = { name: 'neo.snapshot', input: {} };
    expect(rpcActivityName({ type: 'REQ', method: 'operation.invoke', data }, 'in')).toBe(
      'rpc.in:operation.invoke:neo.snapshot'
    );
    expect(rpcActivityName({ type: 'RSP', method: 'operation.invoke', data }, 'out')).toBe(
      'rpc.out:operation.invoke'
    );
    expect(rpcActivityName({ type: 'REQ', method: 'system.health', data }, 'in')).toBe(
      'rpc.in:system.health'
    );
  });
});

describe('takeSlowestQuery', () => {
  test('returns the slowest statement over the slow threshold once, then forgets it', () => {
    const observer = new SQLiteQueryObserver(
      { slowThresholdMs: 100, summaryIntervalMs: 0, maxQueryGroups: 10, summaryQueryLimit: 5 },
      { emitEvent: () => {} }
    );
    takeSlowestQuery();
    const run = (sql: string, durationMs: number) =>
      observer.recordExecution({
        descriptor: { fingerprint: sql, normalizedSql: sql, normalizedSqlTruncated: false },
        operation: 'get',
        durationMs,
        outcome: 'ok',
      } as Parameters<SQLiteQueryObserver['recordExecution']>[0]);
    run('fast', 50);
    run('slow', 300);
    run('slower', 900);
    run('slow again', 400);
    expect(takeSlowestQuery()).toEqual({ durationMs: 900, sql: 'slower' });
    expect(takeSlowestQuery()).toBeNull();
  });
});

describe('Event-loop lag diagnostic report', () => {
  test('keeps the lag line stable while reporting before/after heap and phase names', async () => {
    const diagnostics: Record<string, unknown>[] = [];
    const clock = [0, 10, 1510, 1520];
    const heaps = [900_000_000, 910_000_000, 100_000_000, 101_000_000];
    const lines: string[] = [];
    const samplingClock = spyOn(performance, 'now').mockReturnValue(0);
    const stop = startEventLoopLagLog((line) => lines.push(line), {
      now: () => clock.shift() ?? 1520,
      tickMs: 10,
      takeSlowest: () => null,
      sampleHeap: () => heaps.shift() ?? 101_000_000,
      onDiagnostic: (report) => diagnostics.push(report),
    });
    try {
      await settle();
    } finally {
      stop();
      samplingClock.mockRestore();
    }
    expect(lines).toEqual(['[Daemon] Event loop blocked for 1490ms']);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      lagMs: 1490,
      heapBeforeBytes: 910_000_000,
      heapAfterBytes: 100_000_000,
      heapDeltaBytes: -810_000_000,
      activities: [],
    });
  });
});

describe('Event-loop lag resource breakdown', () => {
  test.each([true, false])('shutdown flushes pending SQL; sampler available: %s', (available) => {
    let time = 0;
    const events: Record<string, unknown>[] = [];
    const stop = startEventLoopLagLog(() => {}, {
      now: () => time,
      tickMs: 60_000,
      sampleResources: () =>
        available
          ? {
              cpuMs: time / 100,
              processCpuMs: time,
              cpuSampler: 'thread',
              majorFaults: 0,
              blockWrites: 0,
              voluntarySwitches: 0,
              involuntarySwitches: 0,
            }
          : undefined,
    });
    const observer = new SQLiteQueryObserver(
      { slowThresholdMs: 250, summaryIntervalMs: 0, maxQueryGroups: 10, summaryQueryLimit: 5 },
      { emitEvent: ({ metadata }) => events.push(metadata) }
    );
    const record = () =>
      observer.recordExecution({
        descriptor: {
          fingerprint: 'select',
          normalizedSql: 'select count (*) from sdk_messages',
          normalizedSqlTruncated: false,
        },
        operation: 'get',
        durationMs: 563,
        outcome: 'ok',
      });
    try {
      record();
      expect(events).toEqual([]);
      time = 600;
      stop();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        resourceScope: 'event_loop_tick',
        tickStartMs: 0,
        tickEndMs: 600,
      });
      if (available) expect(events[0].resources).toMatchObject({ threadCpuMs: 6, offCpuMs: 594 });
      else expect(events[0]).not.toHaveProperty('resources');
      record();
      expect(events).toHaveLength(2);
      expect(events[1]).not.toHaveProperty('resourceScope');
    } finally {
      stop();
      observer.close();
    }
  });

  test('sub-second slow SQL records share their current tick resources without statement sampling', async () => {
    let time = 0;
    let samples = 0;
    const events: Record<string, unknown>[] = [];
    const lines: string[] = [];
    const stop = startEventLoopLagLog((line) => lines.push(line), {
      now: () => time,
      tickMs: 10,
      sampleResources: () => ({
        cpuMs: samples++ === 0 ? 10 : 50,
        processCpuMs: 0,
        cpuSampler: 'thread',
        majorFaults: 0,
        blockWrites: 3,
        voluntarySwitches: 4,
        involuntarySwitches: 40,
      }),
    });
    const observer = new SQLiteQueryObserver(
      { slowThresholdMs: 250, summaryIntervalMs: 0, maxQueryGroups: 10, summaryQueryLimit: 5 },
      { emitEvent: ({ metadata }) => events.push(metadata) }
    );
    try {
      for (const durationMs of [563, 300])
        observer.recordExecution({
          descriptor: {
            fingerprint: 'insert',
            normalizedSql: 'insert into sdk_messages values (?)',
            normalizedSqlTruncated: false,
          },
          operation: 'run',
          durationMs,
          outcome: 'ok',
        });
      expect(samples).toBe(1);
      time = 900;
      await settle();
      expect(lines).toEqual([]);
      expect(events).toHaveLength(2);
      for (const event of events)
        expect(event).toMatchObject({
          event: 'slow',
          resourceScope: 'event_loop_tick',
          tickStartMs: 0,
          tickEndMs: 900,
          resources: {
            cpuSampler: 'thread',
            threadCpuMs: 40,
            offCpuMs: 860,
            majorPageFaults: 0,
            blockWrites: 0,
            voluntaryContextSwitches: 0,
            involuntaryContextSwitches: 0,
          },
        });
    } finally {
      stop();
      observer.close();
    }
  });

  test('a blocked tick reports its own CPU, off-CPU time, page faults, block writes and context switches', async () => {
    const diagnostics: Record<string, unknown>[] = [];
    const clock = [0, 10, 1510, 1520];
    const samples = [
      {
        cpuMs: 0,
        processCpuMs: 0,
        cpuSampler: 'thread' as const,
        majorFaults: 0,
        blockWrites: 0,
        voluntarySwitches: 0,
        involuntarySwitches: 0,
      },
      {
        cpuMs: 4,
        processCpuMs: 100,
        cpuSampler: 'thread' as const,
        majorFaults: 1,
        blockWrites: 0,
        voluntarySwitches: 1,
        involuntarySwitches: 10,
      },
      {
        cpuMs: 44,
        processCpuMs: 2600,
        cpuSampler: 'thread' as const,
        majorFaults: 901,
        blockWrites: 3,
        voluntarySwitches: 3,
        involuntarySwitches: 30,
      },
    ];
    const stop = startEventLoopLagLog(() => {}, {
      now: () => clock.shift() ?? 1520,
      tickMs: 10,
      takeSlowest: () => null,
      sampleResources: () =>
        samples.shift() ?? {
          cpuMs: 44,
          processCpuMs: 2600,
          cpuSampler: 'thread' as const,
          majorFaults: 901,
          blockWrites: 3,
          voluntarySwitches: 3,
          involuntarySwitches: 30,
        },
      sampleMachineLoad: () => ({ runnable: 41.5, cpus: 18 }),
      onDiagnostic: (report) => diagnostics.push(report),
    });
    await settle();
    stop();
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      lagMs: 1490,
      resources: {
        cpuSampler: 'thread',
        threadCpuMs: 40,
        offCpuMs: 1460,
        processCpuMs: 2500,
        majorPageFaults: 900,
        blockWrites: 3,
        voluntaryContextSwitches: 2,
        involuntaryContextSwitches: 20,
      },
      machineLoad: { runnable: 41.5, cpus: 18 },
    });
  });
});

describe('Event-loop heap sampler budget', () => {
  test('uses block-only sampling after a sample exceeds one millisecond', async () => {
    const clock = [0, 10, 1510, 1520];
    let samples = 0;
    const diagnostics: Record<string, unknown>[] = [];
    const stop = startEventLoopLagLog(() => {}, {
      now: () => clock.shift() ?? 1520,
      tickMs: 10,
      takeSlowest: () => null,
      sampleHeap: () => {
        samples++;
        const until = performance.now() + 3;
        while (performance.now() < until) {}
        return 100;
      },
      onDiagnostic: (report) => diagnostics.push(report),
    });
    await settle();
    stop();
    expect(samples).toBe(2);
    expect(diagnostics[0]).toMatchObject({ heapSampling: 'blocks_only', heapBeforeAgeMs: 1510 });
  });
});

describe('stalled-tick sampling output', () => {
  test('drains on healthy ticks and includes profiler results only in lag metadata', async () => {
    const clock = [0, 10, 1510, 1520];
    const calls: boolean[] = [];
    const reports: Record<string, unknown>[] = [];
    const lines: string[] = [];
    const stop = startEventLoopLagLog((line) => lines.push(line), {
      now: () => clock.shift() ?? 1520,
      tickMs: 10,
      takeSlowest: () => null,
      sampleStacks: (blocked) => {
        calls.push(blocked);
        return blocked ? { status: 'captured', stacks: [] } : undefined;
      },
      onDiagnostic: (report) => reports.push(report),
    });
    await settle();
    stop();
    expect(calls.slice(0, 3)).toEqual([false, true, false]);
    expect(reports).toHaveLength(1);
    expect(reports[0].samplingProfile).toEqual({ status: 'captured', stacks: [] });
    expect(lines).toEqual(['[Daemon] Event loop blocked for 1490ms']);
  });
});

describe('startDaemonLagDiagnostics slow replies', () => {
  test('logs a request whose reply leaves after 10 s', () => {
    let handler: (message: unknown, direction: 'in' | 'out') => void = () => {};
    const events: { message: string; metadata: Record<string, unknown> }[] = [];
    const off = subscribeToStructuredLogs((event) => {
      if (event.message === 'request.slow_reply') events.push(event);
    });
    const realNow = Date.now;
    let clock = 1_000_000;
    Date.now = () => clock;
    const stop = startDaemonLagDiagnostics(
      { onMessage: (fn) => ((handler = fn as typeof handler), () => {}) },
      () => {}
    );
    try {
      handler({ type: 'REQ', id: 'r1', method: 'space.list' }, 'in');
      handler(
        {
          type: 'REQ',
          id: 'r2',
          method: 'operation.invoke',
          data: { name: 'work.find', input: { text: 'private words' } },
        },
        'in'
      );
      clock += 12_000;
      handler({ type: 'RSP', requestId: 'r1', method: 'space.list' }, 'out');
      handler({ type: 'RSP', requestId: 'r2', method: 'operation.invoke' }, 'out');
    } finally {
      Date.now = realNow;
      stop();
      off();
    }
    expect(events).toHaveLength(2);
    expect(events[1].metadata.method).toBe('operation.invoke:work.find');
    expect(JSON.stringify(events)).not.toContain('private words');
    expect(events[0].metadata).toMatchObject({
      requestId: 'r1',
      method: 'space.list',
      elapsedMs: 12_000,
      answered: true,
      thresholdMs: 10_000,
    });
  });
});
