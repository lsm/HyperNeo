import { appendFile, mkdir, readdir, unlink } from 'node:fs/promises';
import { availableParallelism, loadavg } from 'node:os';
import { dirname, join } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { StructuredLogEvent } from '@hyperneo/shared';
import { spawnProcess } from './runtime-spawn/index.ts';
import { redactStructuredLogEvent } from './structured-log-file-sink.ts';

const DAY_MS = 86_400_000;
const ARCHIVE_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const LAG_LINE = /^\[Daemon\] Event loop (?:blocked|unresponsive) for \d+ms/;

export const LAG_EVENT_ARCHIVE_RETAIN_DAYS = 14;

const TOP_PROCESS_COUNT = 5;
const TOP_PROCESS_INTERVAL_MS = 60_000;
const TOP_PROCESS_TIMEOUT_MS = 5_000;
const TOP_PROCESS_STALE_MS = 5_000;

export interface TopProcess {
  name: string;
  cpuPercent: number;
}

export function parseTopProcesses(output: string): TopProcess[] {
  const rows: TopProcess[] = [];
  for (const line of output.split('\n')) {
    const match = line.match(/^\s*(\d+(?:\.\d+)?)\s+(.+?)\s*$/);
    if (!match) continue;
    const name = match[2].split('/').pop() ?? match[2];
    if (name) rows.push({ name, cpuPercent: Number(match[1]) });
  }
  return rows.sort((a, b) => b.cpuPercent - a.cpuPercent).slice(0, TOP_PROCESS_COUNT);
}

async function sampleTopProcesses(): Promise<TopProcess[]> {
  const probe = spawnProcess(['ps', '-Ao', 'pcpu=,comm='], { stdout: 'pipe', stderr: 'ignore' });
  const timer = setTimeout(() => probe.kill(), TOP_PROCESS_TIMEOUT_MS);
  try {
    const [code, output] = await Promise.all([probe.exited, new Response(probe.stdout).text()]);
    return code === 0 ? parseTopProcesses(output) : [];
  } finally {
    clearTimeout(timer);
  }
}

interface MachineLoad {
  runnable: number;
  cpus: number;
}

interface LagArchiveEntry {
  day: string;
  file: string;
  line: string;
  pruneBefore?: string;
}

export function lagEventArchiveDirectory(structuredLogPath: string): string {
  return join(dirname(structuredLogPath), 'lag-archive');
}

function isLagEvent(event: StructuredLogEvent): boolean {
  return (
    LAG_LINE.test(event.message) ||
    (event.module === 'hyperneo:daemon:sqlite.query' && event.message === 'sqlite.query.slow') ||
    (event.module === 'hyperneo:daemon:event-loop-lag' &&
      (event.message === 'event_loop.lag_activity' || event.message === 'request.slow_reply'))
  );
}

const utcDay = (timestamp: number): string => new Date(timestamp).toISOString().slice(0, 10);

export function planLagArchiveEntry(
  event: StructuredLogEvent,
  directory: string,
  previousDay: string | null,
  retainDays: number,
  machineLoad: MachineLoad,
  topProcesses?: TopProcess[]
): LagArchiveEntry {
  const day = utcDay(event.timestamp);
  return {
    day,
    file: join(directory, `${day}.jsonl`),
    line: `${JSON.stringify({ ...redactStructuredLogEvent(event), machineLoad, ...(topProcesses ? { topProcesses } : {}) })}\n`,
    ...(day === previousDay ? {} : { pruneBefore: utcDay(event.timestamp - retainDays * DAY_MS) }),
  };
}

async function pruneLagArchive(
  entry: LagArchiveEntry,
  directory: string
): Promise<LagArchiveEntry> {
  if (entry.pruneBefore === undefined) return entry;
  await mkdir(directory, { recursive: true });
  for (const name of await readdir(directory)) {
    const day = name.match(ARCHIVE_FILE)?.[1];
    if (day && day < entry.pruneBefore) await unlink(join(directory, name)).catch(() => {});
  }
  return entry;
}

async function appendLagArchiveLine(entry: LagArchiveEntry): Promise<string> {
  await appendFile(entry.file, entry.line, { encoding: 'utf8', mode: 0o600 });
  return entry.day;
}

const archiveLagEvent = (superpipe({})('archive-lag-event') as PipelineAPI)
  .input(['event', 'directory', 'previousDay', 'retainDays', 'machineLoad', 'topProcesses'])
  .pipe(
    planLagArchiveEntry,
    ['event', 'directory', 'previousDay', 'retainDays', 'machineLoad', 'topProcesses'],
    'entry'
  )
  .pipe(pruneLagArchive, ['entry', 'directory'], 'entry')
  .pipe(appendLagArchiveLine, 'entry', 'day')
  .endAsync('day') as (
  event: StructuredLogEvent,
  directory: string,
  previousDay: string | null,
  retainDays: number,
  machineLoad: MachineLoad,
  topProcesses?: TopProcess[]
) => Promise<string>;

export class LagEventArchive {
  private tail: Promise<void> = Promise.resolve();
  private day: string | null = null;
  private readonly directory: string;
  private readonly retainDays: number;

  private lastSampleAt = -Infinity;
  private readonly readLoad: () => MachineLoad;
  private readonly now: () => number;
  private readonly sampleProcesses: () => Promise<TopProcess[]>;

  constructor(options: {
    directory: string;
    retainDays?: number;
    readLoad?: () => MachineLoad;
    now?: () => number;
    sampleProcesses?: () => Promise<TopProcess[]>;
  }) {
    this.directory = options.directory;
    this.retainDays = options.retainDays ?? LAG_EVENT_ARCHIVE_RETAIN_DAYS;
    this.readLoad =
      options.readLoad ?? (() => ({ runnable: loadavg()[0], cpus: availableParallelism() }));
    this.now = options.now ?? Date.now;
    this.sampleProcesses = options.sampleProcesses ?? sampleTopProcesses;
  }

  capture(event: StructuredLogEvent): void {
    if (!isLagEvent(event)) return;
    const machineLoad = this.readLoad();
    const queuedAt = this.now();
    const overloaded = machineLoad.runnable > machineLoad.cpus;
    this.tail = this.tail
      .then(async () => {
        const startedAt = this.now();
        const sampling =
          overloaded &&
          startedAt - queuedAt <= TOP_PROCESS_STALE_MS &&
          startedAt - this.lastSampleAt >= TOP_PROCESS_INTERVAL_MS;
        if (sampling) this.lastSampleAt = startedAt;
        const topProcesses = sampling
          ? await this.sampleProcesses().catch(() => undefined)
          : undefined;
        this.day = await archiveLagEvent(
          event,
          this.directory,
          this.day,
          this.retainDays,
          machineLoad,
          topProcesses
        );
      })
      .catch(() => {});
  }

  async close(): Promise<void> {
    await this.tail;
  }
}
