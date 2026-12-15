import { basename } from 'node:path';
import { PerformanceObserver } from 'node:perf_hooks';

interface Activity {
  name: string;
  kind: 'start' | 'end' | 'event' | 'gc';
  atMs: number;
  durationMs?: number;
  gcKind?: number;
}

let active: EventLoopActivity | null = null;
const noop = () => {};

export class EventLoopActivity {
  private entries: Activity[] = [];
  private dropped = 0;
  private longestSyncPhase?: { name: string; atMs: number; durationMs: number };

  constructor(private now: () => number = () => performance.now()) {}

  activate(): () => void {
    active = this;
    return () => {
      if (active === this) active = null;
      this.drain();
    };
  }

  record(name: string, kind: Activity['kind'] = 'event', durationMs?: number): void {
    this.add({
      name: name.slice(0, 160),
      kind,
      atMs: this.now(),
      ...(durationMs === undefined ? {} : { durationMs }),
    });
  }

  gc(entry: { startTime: number; duration: number; detail?: { kind?: number } }): void {
    this.add({
      name: 'gc',
      kind: 'gc',
      atMs: entry.startTime,
      durationMs: entry.duration,
      gcKind: entry.detail?.kind,
    });
  }

  private add(entry: Activity): void {
    if (this.entries.length === 512) {
      this.entries.shift();
      this.dropped++;
    }
    this.entries.push(entry);
  }

  measureSync<T>(name: string, run: () => T): T {
    const atMs = this.now();
    try {
      return run();
    } finally {
      const durationMs = this.now() - atMs;
      if (active === this && durationMs > (this.longestSyncPhase?.durationMs ?? 0)) {
        this.longestSyncPhase = { name: name.slice(0, 160), atMs, durationMs };
      }
    }
  }

  drain(since = -Infinity) {
    const longestSyncPhase = this.longestSyncPhase;
    this.longestSyncPhase = undefined;
    const result = {
      entries: this.entries.filter(
        (entry) => entry.atMs + (entry.kind === 'gc' ? (entry.durationMs ?? 0) : 0) >= since
      ),
      dropped: this.dropped,
      ...(longestSyncPhase && longestSyncPhase.atMs >= since ? { longestSyncPhase } : {}),
    };
    this.entries = [];
    this.dropped = 0;
    return result;
  }

  phase(name: string): () => void {
    const start = this.now();
    this.record(name, 'start');
    return () => {
      if (active === this) this.record(name, 'end', this.now() - start);
    };
  }
}

export function beginLagPhase(name: string): () => void {
  return active?.phase(name) ?? noop;
}

export function observeLagGc(activity: EventLoopActivity): {
  status: string;
  stop: () => void;
  flush: () => void;
} {
  if (!PerformanceObserver.supportedEntryTypes.includes('gc'))
    return { status: 'unsupported', stop: noop, flush: noop };
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) activity.gc(entry);
  });
  observer.observe({ entryTypes: ['gc'] });
  return {
    status: 'supported',
    stop: () => observer.disconnect(),
    flush: () => {
      for (const entry of observer.takeRecords()) activity.gc(entry);
    },
  };
}

export function measureLagSync<T>(name: string, run: () => T): T {
  return active ? active.measureSync(name, run) : run();
}

export function runLagPhase<T>(name: string, run: () => T): T {
  if (!active) return run();
  const end = beginLagPhase(name);
  try {
    const result = active.measureSync(name, run);
    if (result instanceof Promise) void result.then(end, end);
    else end();
    return result;
  } catch (error) {
    end();
    throw error;
  }
}

type ProcessStart = (command: unknown, ...rest: unknown[]) => unknown;
export type ProcessStarts = { spawn: ProcessStart; spawnSync: ProcessStart };

function programName(command: unknown): string {
  const args = Array.isArray(command) ? command : (command as { cmd?: unknown[] } | undefined)?.cmd;
  return basename(String(args?.[0] ?? 'unknown'));
}

export function nameProcessStarts(
  runtime = (globalThis as { Bun?: ProcessStarts }).Bun
): () => void {
  if (!runtime) return noop;
  const { spawn, spawnSync } = runtime;
  const named =
    (step: 'start' | 'run', start: ProcessStart): ProcessStart =>
    (command, ...rest) => {
      if (!active) return start(command, ...rest);
      const name = `process:${step}:${programName(command)}`;
      const end = beginLagPhase(name);
      try {
        return active.measureSync(name, () => start(command, ...rest));
      } finally {
        end();
      }
    };
  Object.assign(runtime, { spawn: named('start', spawn), spawnSync: named('run', spawnSync) });
  return () => void Object.assign(runtime, { spawn, spawnSync });
}
