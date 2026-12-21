import { afterEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StructuredLogEvent } from '@hyperneo/shared';
import {
  LagEventArchive,
  lagEventArchiveDirectory,
  parseTopProcesses,
} from '../../../../src/lib/lag-event-archive';
import { StructuredLogFileSink } from '../../../../src/lib/structured-log-file-sink';
import { readLagEvents, summarizeLag } from '../../../../../../scripts/daemon-lag-tally.ts';

const tempDirs: string[] = [];
const DAY_MS = 86_400_000;
const START = Date.parse('2026-12-10T12:00:00Z');

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe('LagEventArchive', () => {
  it('keeps a block after the rotating daemon log has dropped it', async () => {
    const root = await tempRoot();
    const logPath = join(root, 'daemon.jsonl');
    const sink = new StructuredLogFileSink({
      path: logPath,
      maxBytes: 2_000,
      retainedFiles: 1,
      maxPendingBytes: 1_000_000,
    });
    const archive = new LagEventArchive({ directory: lagEventArchiveDirectory(logPath) });
    const capture = (captured: StructuredLogEvent) => {
      sink.capture(captured);
      archive.capture(captured);
    };
    capture(event(START, '[Daemon] Event loop blocked for 1500ms'));
    for (let i = 0; i < 50; i++) capture(event(START + i + 1, `filler ${i}`));
    await sink.close();
    await archive.close();

    const logs = (await readdir(root)).filter((name) => name.endsWith('.jsonl'));
    const rotated = await Promise.all(logs.map((name) => readFile(join(root, name), 'utf8')));
    expect(rotated.join('')).not.toContain('Event loop blocked');

    const archived = await readFile(join(root, 'lag-archive', '2026-12-10.jsonl'), 'utf8');
    expect(summarizeLag(readLagEvents(archived)).days).toEqual([
      { day: '2026-12-10', blocks: 1, unresponsive: 0, worstBlockMs: 1500 },
    ]);
  });

  it('archives slow queries and drops unrelated records', async () => {
    const directory = join(await tempRoot(), 'lag-archive');
    const archive = new LagEventArchive({ directory });
    archive.capture(
      event(START, 'sqlite.query.slow', 'hyperneo:daemon:sqlite.query', { durationMs: 300 })
    );
    archive.capture(event(START + 1, '[Daemon] Event loop blocked for 900ms ok'));
    archive.capture(event(START + 2, 'ordinary output'));
    await archive.close();

    const records = (await readFile(join(directory, '2026-12-10.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as StructuredLogEvent);
    expect(records.map((record) => [record.timestamp, record.message])).toEqual([
      [START, 'sqlite.query.slow'],
      [START + 1, '[Daemon] Event loop blocked for 900ms ok'],
    ]);
    expect(records[0].metadata.durationMs).toBe(300);
  });

  it('archives the CPU and load report of a block and stamps each record with the machine load', async () => {
    const directory = join(await tempRoot(), 'lag-archive');
    const archive = new LagEventArchive({ directory });
    archive.capture(
      event(START, 'event_loop.lag_activity', 'hyperneo:daemon:event-loop-lag', {
        lagMs: 1957,
        resources: { threadCpuMs: 15, offCpuMs: 1942 },
      })
    );
    archive.capture(event(START + 1, 'sqlite.query.slow', 'hyperneo:daemon:sqlite.query', {}));
    archive.capture(
      event(START + 2, 'request.slow_reply', 'hyperneo:daemon:event-loop-lag', {
        method: 'space.list',
        elapsedMs: 12500,
        answered: true,
      })
    );
    await archive.close();

    const records = (await readFile(join(directory, '2026-12-10.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as StructuredLogEvent & { machineLoad: unknown });
    expect(records.map((record) => record.message)).toEqual([
      'event_loop.lag_activity',
      'sqlite.query.slow',
      'request.slow_reply',
    ]);
    expect(records[0].metadata.resources).toEqual({ threadCpuMs: 15, offCpuMs: 1942 });
    for (const record of records)
      expect(record.machineLoad).toEqual({
        runnable: expect.any(Number),
        cpus: expect.any(Number),
      });
  });

  it('samples the busiest processes only while load exceeds the CPU count, at most once a minute', async () => {
    const directory = join(await tempRoot(), 'lag-archive');
    let runnable = 20;
    let now = START;
    let samples = 0;
    const archive = new LagEventArchive({
      directory,
      readLoad: () => ({ runnable, cpus: 12 }),
      now: () => now,
      sampleProcesses: async () => {
        samples++;
        return [{ name: 'builder', cpuPercent: 310 }];
      },
    });
    const capture = async (offset: number) => {
      archive.capture(
        event(START + offset, 'sqlite.query.slow', 'hyperneo:daemon:sqlite.query', {})
      );
      await archive.close();
    };
    await capture(0);
    now += 30_000;
    await capture(1);
    now += 31_000;
    await capture(2);
    runnable = 3;
    now += 61_000;
    await capture(3);

    const records = (await readFile(join(directory, '2026-12-10.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { topProcesses?: unknown });
    expect(samples).toBe(2);
    expect(records.map((record) => record.topProcesses)).toEqual([
      [{ name: 'builder', cpuPercent: 310 }],
      undefined,
      [{ name: 'builder', cpuPercent: 310 }],
      undefined,
    ]);
  });

  it('rate-limits where a sample starts and leaves a stale queued event without a sample', async () => {
    const directory = join(await tempRoot(), 'lag-archive');
    let now = START;
    let samples = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const archive = new LagEventArchive({
      directory,
      readLoad: () => ({ runnable: 20, cpus: 12 }),
      now: () => now,
      sampleProcesses: async () => {
        samples++;
        if (samples === 1) await gate;
        return [{ name: 'builder', cpuPercent: 310 }];
      },
    });
    const capture = (offset: number) =>
      archive.capture(
        event(START + offset, 'sqlite.query.slow', 'hyperneo:daemon:sqlite.query', {})
      );
    capture(0);
    await new Promise((resolve) => setTimeout(resolve, 5));
    now += 70_000;
    capture(1);
    now += 10_000;
    release();
    await archive.close();
    capture(2);
    capture(3);
    await archive.close();

    const records = (await readFile(join(directory, '2026-12-10.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { topProcesses?: unknown });
    expect(records.map((record) => record.topProcesses !== undefined)).toEqual([
      true,
      false,
      true,
      false,
    ]);
    expect(samples).toBe(2);
  });

  it('keeps only executable names of the five busiest processes from ps output', () => {
    const output = [
      '  1.5 /usr/sbin/cfprefsd',
      ' 310.2 /Users/someone/tools/builder',
      '  88.0 /Applications/Some App.app/Contents/MacOS/Some App',
      '  not a row',
      '  40.0 python3',
      '  12.0 a',
      '  11.0 b',
      '  10.0 c',
    ].join('\n');
    expect(parseTopProcesses(output)).toEqual([
      { name: 'builder', cpuPercent: 310.2 },
      { name: 'Some App', cpuPercent: 88 },
      { name: 'python3', cpuPercent: 40 },
      { name: 'a', cpuPercent: 12 },
      { name: 'b', cpuPercent: 11 },
    ]);
  });

  it('keeps today plus seven earlier days and prunes older files as days start', async () => {
    const directory = join(await tempRoot(), 'lag-archive');
    await mkdir(directory, { recursive: true });
    for (const day of ['2026-12-02', '2026-12-03', '2026-12-09', 'notes.txt'])
      await writeFile(join(directory, day.includes('.') ? day : `${day}.jsonl`), 'x\n');
    const archive = new LagEventArchive({ directory, retainDays: 7 });
    archive.capture(event(START, '[Daemon] Event loop blocked for 1200ms'));
    archive.capture(event(START + DAY_MS, '[Daemon] Event loop blocked for 1300ms'));
    await archive.close();

    expect((await readdir(directory)).sort()).toEqual([
      '2026-12-09.jsonl',
      '2026-12-10.jsonl',
      '2026-12-11.jsonl',
      'notes.txt',
    ]);
  });

  it('the tally CLI prints daily block count and worst block across archive files', async () => {
    const directory = join(await tempRoot(), 'lag-archive');
    const archive = new LagEventArchive({ directory });
    archive.capture(event(START, '[Daemon] Event loop blocked for 1200ms'));
    archive.capture(event(START + 1, '[Daemon] Event loop blocked for 6500ms'));
    archive.capture(event(START + DAY_MS, '[Daemon] Event loop blocked for 1100ms'));
    await archive.close();

    const files = (await readdir(directory)).sort().map((name) => join(directory, name));
    const script = join(import.meta.dirname, '../../../../../../scripts/daemon-lag-tally.ts');
    const result = spawnSync('bun', [script, ...files], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('| 2026-12-10 | 2 | 0 | 6500 |');
    expect(result.stdout).toContain('| 2026-12-11 | 1 | 0 | 1100 |');
  });
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'lag-event-archive-'));
  tempDirs.push(root);
  return root;
}

function event(
  timestamp: number,
  message: string,
  module?: string,
  metadata: Record<string, unknown> = {}
): StructuredLogEvent {
  return {
    id: `${timestamp}`,
    timestamp,
    level: 'warn',
    message,
    module,
    source: 'console',
    context: {},
    process: { pid: 1, ppid: 0, platform: 'darwin', arch: 'arm64', runtime: 'bun' },
    metadata,
  } as StructuredLogEvent;
}
