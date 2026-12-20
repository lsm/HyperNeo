import { appendFile, mkdir, readdir, unlink } from 'node:fs/promises';
import { availableParallelism, loadavg } from 'node:os';
import { dirname, join } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { StructuredLogEvent } from '@hyperneo/shared';
import { redactStructuredLogEvent } from './structured-log-file-sink.ts';

const DAY_MS = 86_400_000;
const ARCHIVE_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const LAG_LINE = /^\[Daemon\] Event loop (?:blocked|unresponsive) for \d+ms/;

export const LAG_EVENT_ARCHIVE_RETAIN_DAYS = 14;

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
  machineLoad: { runnable: number; cpus: number }
): LagArchiveEntry {
  const day = utcDay(event.timestamp);
  return {
    day,
    file: join(directory, `${day}.jsonl`),
    line: `${JSON.stringify({ ...redactStructuredLogEvent(event), machineLoad })}\n`,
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
  .input(['event', 'directory', 'previousDay', 'retainDays', 'machineLoad'])
  .pipe(
    planLagArchiveEntry,
    ['event', 'directory', 'previousDay', 'retainDays', 'machineLoad'],
    'entry'
  )
  .pipe(pruneLagArchive, ['entry', 'directory'], 'entry')
  .pipe(appendLagArchiveLine, 'entry', 'day')
  .endAsync('day') as (
  event: StructuredLogEvent,
  directory: string,
  previousDay: string | null,
  retainDays: number,
  machineLoad: { runnable: number; cpus: number }
) => Promise<string>;

export class LagEventArchive {
  private tail: Promise<void> = Promise.resolve();
  private day: string | null = null;
  private readonly directory: string;
  private readonly retainDays: number;

  constructor(options: { directory: string; retainDays?: number }) {
    this.directory = options.directory;
    this.retainDays = options.retainDays ?? LAG_EVENT_ARCHIVE_RETAIN_DAYS;
  }

  capture(event: StructuredLogEvent): void {
    if (!isLagEvent(event)) return;
    const machineLoad = { runnable: loadavg()[0], cpus: availableParallelism() };
    this.tail = this.tail
      .then(async () => {
        this.day = await archiveLagEvent(
          event,
          this.directory,
          this.day,
          this.retainDays,
          machineLoad
        );
      })
      .catch(() => {});
  }

  async close(): Promise<void> {
    await this.tail;
  }
}
