import { AsyncLocalStorage } from 'node:async_hooks';
import { connectedDeviceReads } from '../repositories/connected-device-read.ts';
import {
  dueJobQueues,
  hasPendingMessageSearchIndex,
  neoTodoSweepPresence,
  hasOpenActionCards,
} from '../repositories/idle-work-reads-worker.ts';
import { mayHavePendingTurnVectors } from '../turn-vector-maintenance-worker.ts';
import { sdkSideOnlyWrites } from '../sdk-message-body-admission.ts';
import { startRuntimeWorker } from '../../lib/runtime-worker-url.ts';
import { forwardSQLiteWorkerLog } from '../sqlite-worker-observability.ts';
import type { StructuredLogEvent } from '@hyperneo/shared';
import { Logger } from '../../lib/logger.ts';
import { extensionWorkerEnv } from '../../lib/space-module-loader.ts';
import type { Database } from '../sqlite-compat.ts';
import type { SQLiteQueryObservabilityOptions } from '../sqlite-query-observability.ts';
import {
  ChangeRecorder,
  type DbOp,
  type Method,
  type RepositoryOp,
  type TableChange,
} from './db-op.ts';

type Lane = DbOp<unknown, unknown>['mode'] | 'background' | 'maintenance';

const MAINTENANCE_READS: ReadonlySet<string> = new Set([
  dueJobQueues.name,
  mayHavePendingTurnVectors.name,
  hasPendingMessageSearchIndex.name,
  hasOpenActionCards.name,
  connectedDeviceReads.name,
  neoTodoSweepPresence.name,
]);

export type DbGatewayRequest = {
  id: number;
  dbPath: string;
  lane: Lane;
  op: string | null;
  args?: unknown;
  queryObservability?: SQLiteQueryObservabilityOptions;
};
export type DbGatewayReply =
  | { ready: true }
  | { log: StructuredLogEvent }
  | { id: number; result?: unknown; changes?: TableChange[]; error?: string };

const log = new Logger('db-gateway');
const MAX_PENDING = 1024;
const REPLY_TIMEOUT_MS = 30_000;
const IDLE_TIMEOUT_MS = 15_000;
const RETIRE_TIMEOUT_MS = 5_000;

class WorkerLane {
  private worker: Worker | null = null;
  private ready: Promise<Worker> | null = null;
  private closed = false;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private retiring: Promise<void> | null = null;
  private id = 0;
  private sweepOnly = true;
  private readonly pending = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (error: Error) => void }
  >();

  constructor(
    private lane: Lane,
    private readonly dbPath: string,
    private readonly createWorker: () => Worker,
    private readonly replyTimeoutMs: number,
    private readonly idleTimeoutMs: number,
    private readonly replay: (changes: TableChange[]) => void,
    private readonly queryObservability?: SQLiteQueryObservabilityOptions
  ) {}

  get hasPendingRequests(): boolean {
    return this.pending.size > 0;
  }

  relabelReader(lane: 'read' | 'background') {
    this.lane = lane;
  }

  send(op: string | null, args?: unknown, sweep = false): Promise<unknown> {
    if (op !== null && this.closed)
      return Promise.reject(new Error(`DB gateway ${this.lane} closed`));
    if (op !== null && this.pending.size >= MAX_PENDING)
      return Promise.reject(new Error(`DB gateway ${this.lane} queue full`));
    if (!sweep) this.sweepOnly = false;
    this.clearIdleTimer();
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.watchdog ??= this.armWatchdog();
      const available = this.retiring
        ? this.retiring.then(() => (this.pending.has(id) ? this.open() : null))
        : this.open();
      void available.then((worker) => {
        if (!worker || worker !== this.worker || !this.pending.has(id)) return;
        try {
          worker.postMessage({
            id,
            dbPath: this.dbPath,
            lane: this.lane,
            op,
            args,
            queryObservability: this.queryObservability,
          } satisfies DbGatewayRequest);
        } catch (error) {
          const waiter = this.pending.get(id);
          this.pending.delete(id);
          this.rearmWatchdog();
          waiter?.reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
  }

  close(): Promise<void> {
    this.closed = true;
    this.clearIdleTimer();
    if (!this.worker && this.pending.size === 0) return this.retiring ?? Promise.resolve();
    return this.send(null)
      .catch(() => {})
      .then(() => this.stop());
  }

  private open(): Promise<Worker> {
    return (this.ready ??= new Promise((resolve) => {
      let worker: Worker;
      try {
        worker = this.worker = this.createWorker();
      } catch (error) {
        queueMicrotask(() => this.stop(error instanceof Error ? error : new Error(String(error))));
        return;
      }
      worker.onmessage = ({ data }: MessageEvent<DbGatewayReply>) => {
        if (this.worker !== worker) return;
        if ('ready' in data) resolve(worker);
        else if ('log' in data) forwardSQLiteWorkerLog(data, `db-gateway-${this.lane}`);
        else {
          const waiter = this.pending.get(data.id);
          this.pending.delete(data.id);
          this.rearmWatchdog();
          if (data.error !== undefined) waiter?.reject(new Error(data.error));
          else {
            if (data.changes?.length) this.replay(data.changes);
            waiter?.resolve(data.result);
          }
        }
      };
      worker.onerror = (event) => {
        event.preventDefault?.();
        if (this.worker !== worker) return;
        this.stop(new Error(event.message || `DB gateway ${this.lane} worker failed`));
      };
    }));
  }

  private armWatchdog(): ReturnType<typeof setTimeout> {
    return setTimeout(
      () =>
        this.stop(
          new Error(
            `DB gateway ${this.lane} worker gave no reply for ${this.replyTimeoutMs} ms; outcome unknown`
          )
        ),
      this.replyTimeoutMs
    );
  }

  private rearmWatchdog(): void {
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = this.pending.size > 0 ? this.armWatchdog() : null;
    if (this.watchdog || this.closed || this.lane === 'maintenance') return;
    this.clearIdleTimer();
    let delay = this.idleTimeoutMs;
    if (this.lane === 'background') delay = this.sweepOnly ? Math.min(delay, 5_000) : delay * 2;
    this.idleTimer = setTimeout(() => this.retire(), delay);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private retire(): void {
    this.idleTimer = null;
    const worker = this.worker;
    if (!worker || this.pending.size > 0 || this.closed) return;
    this.worker = null;
    this.ready = null;
    this.sweepOnly = true;
    const id = ++this.id;
    this.retiring = new Promise<void>((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        try {
          worker.terminate();
        } finally {
          resolve();
        }
      };
      const timer = setTimeout(finish, Math.min(this.replyTimeoutMs, RETIRE_TIMEOUT_MS));
      timer.unref?.();
      worker.onmessage = ({ data }: MessageEvent<DbGatewayReply>) => {
        if ('log' in data) forwardSQLiteWorkerLog(data, `db-gateway-${this.lane}`);
        else if ('id' in data && data.id === id) finish();
      };
      worker.onerror = (event) => {
        event.preventDefault?.();
        finish();
      };
      try {
        worker.postMessage({
          id,
          dbPath: this.dbPath,
          lane: this.lane,
          op: null,
        } satisfies DbGatewayRequest);
      } catch {
        finish();
      }
    }).finally(() => {
      this.retiring = null;
    });
  }

  private stop(error = new Error(`DB gateway ${this.lane} worker closed`)): void {
    this.clearIdleTimer();
    this.worker?.terminate();
    this.worker = null;
    this.ready = null;
    this.sweepOnly = true;
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = null;
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }
}

export class DbGateway {
  private readonly closing = new AbortController();
  private readonly backgroundReads = new AsyncLocalStorage<{ active: boolean }>();
  private readonly lanes: Record<Lane, WorkerLane>;
  onChanges: (changes: TableChange[]) => void = () => {};
  sdkBodyWriteMode?: () => boolean;
  writeFailureVersion = 0;
  private bootReaderTimer?: ReturnType<typeof setTimeout>;

  useSharedBootReader() {
    if (this.bootReaderTimer) return;
    this.bootReaderTimer = setTimeout(() => this.splitBootReader(), this.idleTimeoutMs);
    this.bootReaderTimer.unref?.();
  }

  splitBootReader() {
    if (!this.bootReaderTimer) return;
    clearTimeout(this.bootReaderTimer);
    this.bootReaderTimer = undefined;
    const { read, background } = this.lanes;
    if (read.hasPendingRequests) {
      read.relabelReader('background');
      background.relabelReader('read');
      this.lanes.background = read;
      this.lanes.read = background;
    }
  }

  constructor(
    dbPath: string,
    private readonly inline: Database | null,
    queryObservability?: SQLiteQueryObservabilityOptions,
    createWorker = () =>
      startRuntimeWorker(
        'storage/db-gateway/db-gateway-worker.ts',
        import.meta.url,
        extensionWorkerEnv
      ),
    replyTimeoutMs = REPLY_TIMEOUT_MS,
    private readonly idleTimeoutMs = IDLE_TIMEOUT_MS
  ) {
    const lane = (name: Lane) =>
      new WorkerLane(
        name,
        dbPath,
        createWorker,
        replyTimeoutMs,
        idleTimeoutMs,
        this.replay,
        queryObservability
      );
    this.lanes = {
      read: lane('read'),
      background: lane('background'),
      write: lane('write'),
      maintenance: lane('maintenance'),
    };
  }

  withBackgroundReads<T>(run: () => Promise<T>): Promise<T> {
    const scope = { active: true };
    return this.backgroundReads.run(scope, async () => {
      try {
        return await run();
      } finally {
        scope.active = false;
      }
    });
  }

  run<A, R>(op: DbOp<A, R>, args: A): Promise<R> {
    if (
      op.name.startsWith('sdk_messages.') &&
      this.sdkBodyWriteMode &&
      typeof args === 'object' &&
      args !== null
    )
      args = { ...args, sdkSideOnlyWrites: this.sdkBodyWriteMode() };
    const db = this.inline;
    if (db)
      return Promise.resolve().then(() => {
        const recorder = new ChangeRecorder();
        const result = db.transaction(
          () => op.run(db, args, recorder),
          op.mode === 'write' ? 'immediate' : 'deferred'
        )();
        if (recorder.changes.length) this.replay(recorder.changes);
        return result;
      });
    let lane: Lane = op.mode;
    let sweep = false;
    if (op.mode === 'read') {
      if (this.bootReaderTimer) lane = 'read';
      else if (MAINTENANCE_READS.has(op.name)) lane = 'maintenance';
      else {
        sweep = this.backgroundReads.getStore()?.active === true;
        if (sweep || op.background?.(args)) lane = 'background';
      }
    }
    return this.lanes[lane].send(op.name, args, sweep).catch((error) => {
      if (op.mode === 'write') this.writeFailureVersion += 1;
      throw error;
    }) as Promise<R>;
  }

  call<R, M extends Method<R>, K extends M>(
    op: RepositoryOp<R, M>,
    method: K,
    ...args: R[K] extends (...args: infer P) => unknown ? P : never
  ): Promise<R[K] extends (...args: never[]) => infer T ? Awaited<T> : never> {
    return this.run(op, { method, args }) as never;
  }

  get closeSignal(): AbortSignal {
    return this.closing.signal;
  }

  close(): Promise<void> {
    clearTimeout(this.bootReaderTimer);
    this.bootReaderTimer = undefined;
    this.closing.abort();
    return Promise.all(Object.values(this.lanes).map((lane) => lane.close())).then(() => {});
  }

  private readonly replay = (changes: TableChange[]) => {
    try {
      this.onChanges(changes);
    } catch (error) {
      log.error('could not announce committed table changes:', error);
    }
  };
}

const gateways = new WeakMap<Database, DbGateway>();
const unboundGateways = new WeakMap<Database, DbGateway>();

export function bindGateway(db: Database, gateway: DbGateway): void {
  gateways.set(db, gateway);
  gateway.sdkBodyWriteMode = () => sdkSideOnlyWrites(db);
}

export function boundGateway(db: Database): DbGateway | undefined {
  return gateways.get(db);
}

export function gatewayFor(db: Database): DbGateway {
  const gateway = gateways.get(db) ?? unboundGateways.get(db);
  if (gateway) return gateway;
  const unbound = new DbGateway(':memory:', db);
  let warned = false;
  unbound.onChanges = (changes) => {
    if (warned) return;
    warned = true;
    log.warn(
      `changes to ${[...new Set(changes.map((change) => change.table))].join(', ')} ran on a connection with no bound gateway, so nothing announced them`
    );
  };
  unboundGateways.set(db, unbound);
  return unbound;
}
