import type { NeoCardSearchPage } from './neo-card-search.ts';
import type { WorkDetail, WorkTurnFact } from '../lib/drivers/types.ts';
import { startRuntimeWorker } from '../lib/runtime-worker-url.ts';
import { extensionWorkerEnv } from '../lib/space-module-loader.ts';
import type {
  CodexSnapshot,
  CodexSnapshotMode,
  CodexThreadDetail,
} from '../lib/drivers/codex-desktop-adapter.ts';
import type { AntigravityDesktopRead } from '../lib/drivers/antigravity-desktop-discovery.ts';
import type { AntigravitySteps, AntigravityStepsRead } from './antigravity-cli-steps-read.ts';
import type { readAntigravityDesktop } from './antigravity-desktop-read.ts';
import type { CursorStore, CursorStoreRead } from './cursor-cli-store-read.ts';
import type {
  CursorDesktopRead,
  CursorDesktopSession,
} from '../lib/drivers/cursor-desktop-discovery.ts';
import type {
  CopilotDesktopRead,
  CopilotDesktopSession,
} from '../lib/drivers/copilot-desktop-adapter.ts';
import type { ClaudeDesktopRecord } from './claude-desktop-read.ts';
import type { PendingTurn } from './turn-vectors.ts';
import type { Fact, NeoMessageStatusRef } from '../lib/neo/message-status.ts';
import type { MessageFeedArgs } from './sdk-message-feed-read.ts';
import type { LiveQueryEvaluation } from './live-query.ts';
import { capSdkMessage } from '../lib/rpc-handlers/message-output-cap.ts';
import { emitStructuredLogEvent } from '../lib/logger.ts';
import type { StructuredLogEvent } from '@hyperneo/shared';
import type { SDKMessageRepository, SendStatus } from './repositories/sdk-message-repository.ts';
import type { SQLiteQueryObservabilityOptions } from './sqlite-query-observability.ts';
import type { WorkChatKind, WorkChatMatch } from './work-chat-search.ts';

export type SDKStatusArgs = { sessionId: string; status: SendStatus; limit: number };
export type SDKStatusPage = {
  messages: { dbId: string; uuid: string; timestamp: number; status: SendStatus; text: string }[];
  total: number;
};
export type SDKPageParams = {
  requireSession?: boolean;
  limit?: number;
  before?: number;
  since?: number;
  beforeRowid?: number;
  sinceRowid?: number;
};
export type SDKPageArgs = { sessionId: string; page: SDKPageParams };
export type SDKMessagePage = {
  sdkMessages: ReturnType<SDKMessageRepository['getSDKMessages']>['messages'];
  hasMore: boolean;
  backgroundTaskMessages: ReturnType<SDKMessageRepository['getBackgroundTaskMessages']>;
};
export type WorkSearchArgs = {
  query: string;
  limit: number;
  semantic?: { vector: number[]; model: string };
  kinds?: readonly WorkChatKind[];
};
export type CardSearchArgs = {
  cardQuery: { query: string; cursor?: string; limit?: number };
};
export type CodexApprovalReview = { id: string; rolloutPath: string };

type SDKReadArgs =
  | SDKStatusArgs
  | { hyperneoTurnFacts: { sessionId: string; cursor?: string; limit?: number } }
  | { hyperneoTurnEnds: { sessionId: string; since: number } }
  | SDKPageArgs
  | WorkSearchArgs
  | MessageFeedArgs
  | { neoMessageStatus: NeoMessageStatusRef[] }
  | { claudeRecords: { sessionsDir: string } }
  | { copilotDesktop: CopilotDesktopRead }
  | { cursorDesktop: CursorDesktopRead }
  | { antigravityDesktop: AntigravityDesktopRead }
  | { antigravitySteps: AntigravityStepsRead }
  | { cursorStore: CursorStoreRead }
  | { codexApprovalReviews: string }
  | { codexThreads: { statePath: string; ids: string[] } }
  | {
      codexSnapshot: {
        statePath: string;
        includeClosed: boolean;
        idPrefix?: string;
        fullTitles?: boolean;
        mode?: CodexSnapshotMode;
      };
    }
  | { turnVectors: { model: string; dimensions: number; limit: number | null } }
  | CardSearchArgs;

export function isDesktopDatabaseRead(args: SDKReadArgs): boolean {
  return (
    'codexSnapshot' in args ||
    'codexApprovalReviews' in args ||
    'codexThreads' in args ||
    'copilotDesktop' in args ||
    'cursorDesktop' in args ||
    'antigravityDesktop' in args ||
    'antigravitySteps' in args ||
    'cursorStore' in args
  );
}

export type SDKReadResult =
  | SDKStatusPage
  | NonNullable<WorkDetail['turnEnds']>
  | SDKMessagePage
  | NeoCardSearchPage
  | WorkChatMatch[]
  | LiveQueryEvaluation
  | Fact[]
  | PendingTurn[]
  | number
  | CodexSnapshot
  | CodexApprovalReview[]
  | (CodexThreadDetail | null)[]
  | ClaudeDesktopRecord[]
  | CopilotDesktopSession[]
  | CursorDesktopSession[]
  | ReturnType<typeof readAntigravityDesktop>
  | AntigravitySteps
  | CursorStore
  | WorkTurnFact[];
export type SDKStatusRequest = {
  id: number;
  epoch: number;
  dbPath: string;
  sentAt: number;
  args: SDKReadArgs | null;
  queryObservability?: SQLiteQueryObservabilityOptions;
};
export type SDKStatusReply =
  | { ready: true }
  | { log: StructuredLogEvent }
  | {
      id: number;
      epoch: number;
      result?: SDKReadResult | null;
      error?: string;
      finishedAt: number;
      workerMs: number;
      queueMs: number;
    };

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (typeof block !== 'object' || block === null) return '';
      const record = block as Record<string, unknown>;
      return record.type === 'text' && typeof record.text === 'string' ? record.text : '';
    })
    .filter(Boolean)
    .join('\n');
}

export function projectSDKStatusPage(
  page: ReturnType<SDKMessageRepository['getUserMessagesByStatus']>,
  status: SendStatus
): SDKStatusPage {
  return {
    total: page.total,
    messages: page.messages.map((message) => ({
      dbId: message.dbId,
      uuid: message.uuid ?? '',
      timestamp: message.timestamp,
      status,
      text: extractMessageText(message.message.content),
    })),
  };
}

export function projectSDKStatusMessage(
  message: ReturnType<SDKMessageRepository['getUserMessagesByStatus']>['messages'][number]
) {
  return {
    ...message,
    message: { ...message.message, content: extractMessageText(message.message.content) },
  };
}

export function readSDKMessagePage(
  repository: SDKMessageRepository,
  { sessionId, page }: SDKPageArgs
): SDKMessagePage {
  if (page.requireSession && !repository.sessionExists(sessionId))
    throw new Error('Session not found');
  const selected = repository.getSDKMessages(
    sessionId,
    page.limit,
    page.before,
    page.since,
    page.beforeRowid,
    page.sinceRowid,
    capSdkMessage(sessionId)
  );
  return {
    sdkMessages: selected.messages,
    hasMore: selected.hasMore,
    backgroundTaskMessages: repository
      .getBackgroundTaskMessages(sessionId)
      .map(capSdkMessage(sessionId)),
  };
}

export function sdkReadLogMetadata(metadata: Record<string, unknown>, workerOperation: string) {
  return {
    ...metadata,
    ...(metadata.event === 'summary' ? {} : { workerOperation }),
  };
}

export function sdkReadOperation(args: SDKReadArgs | null): string {
  return args
    ? 'cardQuery' in args
      ? 'card-search'
      : 'query' in args
        ? 'work-search'
        : 'hyperneoTurnFacts' in args
          ? 'hyperneo-turn-facts'
          : 'hyperneoTurnEnds' in args
            ? 'hyperneo-turn-ends'
            : 'claudeRecords' in args
              ? 'claude-records'
              : 'codexSnapshot' in args
                ? 'codex-snapshot'
                : 'codexThreads' in args
                  ? 'codex-threads'
                  : 'copilotDesktop' in args
                    ? 'copilot-desktop'
                    : 'cursorDesktop' in args
                      ? 'cursor-desktop'
                      : 'turnVectors' in args
                        ? 'turn-vectors'
                        : 'neoMessageStatus' in args
                          ? 'neo-message-status'
                          : 'feed' in args
                            ? 'message-feed'
                            : 'page' in args
                              ? 'sdk-page'
                              : 'antigravityDesktop' in args
                                ? 'antigravity-desktop'
                                : 'antigravitySteps' in args
                                  ? 'antigravity-steps'
                                  : 'cursorStore' in args
                                    ? 'cursor-store'
                                    : 'sdk-status'
    : 'close';
}

const TURN_VECTOR_IDLE_MS = 15_000;

export class SDKStatusReader {
  private worker: Worker | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private lastNonVectorReadAt = -Infinity;
  private readonly ready = new WeakSet<Worker>();
  private queue: Promise<unknown> = Promise.resolve();
  private waiting = 0;
  private running = false;
  private pending: { search: boolean; run: () => Promise<void> }[] = [];
  private epoch = 0;
  private id = 0;
  private closing: Promise<void> | null = null;
  private rejectActive: ((error: Error) => void) | null = null;
  private readonly threadBatches = new Map<
    string,
    { ids: string[]; read: Promise<(CodexThreadDetail | null)[]> }
  >();
  private readonly threadReads = new Map<string, Promise<void>>();

  constructor(
    private readonly dbPath: string,
    private readonly createWorker = () =>
      startRuntimeWorker('storage/sdk-status-worker.ts', import.meta.url, extensionWorkerEnv),
    private readonly timeoutMs = 30_000,
    private readonly queryObservability?: SQLiteQueryObservabilityOptions,
    private readonly beforeRead?: (args: SDKReadArgs) => Promise<void>,
    private readonly searchAdmission = { active: 0 },
    private readonly idleMs?: number,
    private readonly vectorIdleMs = TURN_VECTOR_IDLE_MS
  ) {}

  read(args: SDKStatusArgs): Promise<SDKStatusPage> {
    return this.enqueue(args) as Promise<SDKStatusPage>;
  }

  readMessages(args: SDKPageArgs): Promise<SDKMessagePage> {
    return this.enqueue(args) as Promise<SDKMessagePage>;
  }

  readWorkChats(args: WorkSearchArgs): Promise<WorkChatMatch[]> {
    return this.enqueue(args) as Promise<WorkChatMatch[]>;
  }

  readNeoCardSearch(args: CardSearchArgs): Promise<NeoCardSearchPage> {
    return this.enqueue(args) as Promise<NeoCardSearchPage>;
  }

  readMessageFeed(args: MessageFeedArgs): Promise<LiveQueryEvaluation> {
    return this.enqueue(args) as Promise<LiveQueryEvaluation>;
  }

  readNeoMessageStatusFacts(refs: NeoMessageStatusRef[]): Promise<Fact[]> {
    return this.enqueue({ neoMessageStatus: refs }) as Promise<Fact[]>;
  }

  readPendingTurns(model: string, dimensions: number, limit: number): Promise<PendingTurn[]> {
    return this.enqueue({ turnVectors: { model, dimensions, limit } }) as Promise<PendingTurn[]>;
  }

  countPendingTurns(model: string, dimensions: number): Promise<number> {
    return this.enqueue({ turnVectors: { model, dimensions, limit: null } }) as Promise<number>;
  }

  readHyperneoTurnEnds(sessionId: string, since: number) {
    return this.enqueue({ hyperneoTurnEnds: { sessionId, since } }) as Promise<
      NonNullable<WorkDetail['turnEnds']>
    >;
  }

  readHyperneoTurnFacts(sessionId: string, cursor?: string, limit?: number) {
    return this.enqueue({ hyperneoTurnFacts: { sessionId, cursor, limit } }) as Promise<
      WorkTurnFact[]
    >;
  }

  readClaudeRecords(sessionsDir: string): Promise<ClaudeDesktopRecord[]> {
    return this.enqueue({ claudeRecords: { sessionsDir } }) as Promise<ClaudeDesktopRecord[]>;
  }

  readCopilotDesktop(args: CopilotDesktopRead) {
    return this.enqueue({ copilotDesktop: args }) as Promise<CopilotDesktopSession[]>;
  }

  readCursorDesktop(args: CursorDesktopRead) {
    return this.enqueue({ cursorDesktop: args }) as Promise<CursorDesktopSession[]>;
  }

  readAntigravityDesktop(args: AntigravityDesktopRead) {
    return this.enqueue({ antigravityDesktop: args }) as Promise<
      ReturnType<typeof readAntigravityDesktop>
    >;
  }

  readAntigravitySteps(args: AntigravityStepsRead) {
    return this.enqueue({ antigravitySteps: args }) as Promise<AntigravitySteps | null>;
  }

  readCursorStore(args: CursorStoreRead) {
    return this.enqueue({ cursorStore: args }) as Promise<CursorStore | null>;
  }

  readCodexApprovalReviews(statePath: string): Promise<CodexApprovalReview[]> {
    return this.enqueue({ codexApprovalReviews: statePath }) as Promise<CodexApprovalReview[]>;
  }

  private forgetThreadRead(statePath: string, settled: Promise<void>) {
    if (this.threadReads.get(statePath) === settled) this.threadReads.delete(statePath);
  }

  readCodexThread(statePath: string, id: string): Promise<CodexThreadDetail | null> {
    let next = this.threadBatches.get(statePath);
    if (!next) {
      const ids: string[] = [];
      const read = (this.threadReads.get(statePath) ?? Promise.resolve()).then(() => {
        this.threadBatches.delete(statePath);
        return this.enqueue({ codexThreads: { statePath, ids } }) as Promise<
          (CodexThreadDetail | null)[]
        >;
      });
      const settled: Promise<void> = read.then(
        () => this.forgetThreadRead(statePath, settled),
        () => this.forgetThreadRead(statePath, settled)
      );
      this.threadReads.set(statePath, settled);
      next = { ids, read };
      this.threadBatches.set(statePath, next);
    }
    const known = next.ids.indexOf(id);
    const at = known >= 0 ? known : next.ids.push(id) - 1;
    return next.read.then((details) => details[at] ?? null);
  }

  readCodexSnapshot(
    statePath: string,
    includeClosed: boolean,
    idPrefix?: string,
    fullTitles?: boolean,
    mode?: CodexSnapshotMode
  ): Promise<CodexSnapshot> {
    return this.enqueue({
      codexSnapshot: {
        statePath,
        includeClosed,
        ...(idPrefix ? { idPrefix } : {}),
        ...(fullTitles ? { fullTitles } : {}),
        ...(mode ? { mode } : {}),
      },
    }) as Promise<CodexSnapshot>;
  }

  private async enqueue(args: SDKReadArgs): Promise<SDKReadResult> {
    if (this.beforeRead) await this.beforeRead(args);
    if (this.closing) return Promise.reject(new Error('SDK reader closed'));
    const search = 'query' in args || 'cardQuery' in args;
    if ((search ? this.searchAdmission.active : this.waiting) >= (search ? 3 : 16))
      return Promise.reject(new Error('SDK reader queue full'));
    clearTimeout(this.idleTimer);
    const epoch = this.epoch,
      queuedAt = performance.now();
    if (search) this.searchAdmission.active++;
    else this.waiting++;
    return new Promise((resolve, reject) => {
      this.pending.push({
        search,
        run: async () => {
          try {
            if (epoch !== this.epoch) throw new Error('SDK reader generation failed');
            resolve((await this.exchange(args, queuedAt)) as SDKReadResult);
          } catch (error) {
            reject(error);
          } finally {
            if (!('turnVectors' in args)) this.lastNonVectorReadAt = performance.now();
            if (search) this.searchAdmission.active--;
            else this.waiting--;
          }
        },
      });
      if (!this.running) {
        this.running = true;
        this.queue = this.drain();
      }
    });
  }

  private async drain() {
    while (this.pending.length) {
      const next = this.pending.findIndex((entry) => !entry.search);
      await this.pending.splice(Math.max(0, next), 1)[0].run();
    }
    this.running = false;
    if (this.idleMs === undefined || this.closing || !this.worker) return;
    const remainingSearchIdle = this.lastNonVectorReadAt + this.idleMs - performance.now();
    const delay = Math.min(this.idleMs, Math.max(this.vectorIdleMs, remainingSearchIdle));
    this.idleTimer = setTimeout(() => {
      const idleWorker = this.worker;
      this.worker = null;
      idleWorker?.terminate();
    }, delay);
    this.idleTimer.unref();
  }

  close(): Promise<void> {
    clearTimeout(this.idleTimer);
    return (this.closing ??= this.queue
      .then(async () => {
        if (this.worker) await this.exchange(null, performance.now());
      })
      .finally(() => {
        this.worker?.terminate();
        this.worker = null;
      }));
  }

  private exchange(args: SDKReadArgs | null, queuedAt: number): Promise<SDKReadResult | null> {
    if (
      this.dbPath === ':memory:' &&
      args &&
      !('claudeRecords' in args || isDesktopDatabaseRead(args))
    )
      return Promise.reject(new Error('SDK reader needs a file-backed DB'));
    const worker = (this.worker ??= this.createWorker());
    const id = ++this.id,
      epoch = this.epoch,
      started = performance.now();
    return new Promise((resolve, reject) => {
      let settled = false,
        sent = false;
      const finish = (
        error?: Error,
        result?: SDKReadResult | null,
        timing?: { workerMs: number; queueMs: number; finishedAt: number; error?: string }
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.rejectActive = null;
        const totalMs = performance.now() - queuedAt;
        emitStructuredLogEvent({
          level: error || totalMs >= 250 ? 'warn' : 'info',
          source: 'logger',
          module: 'hyperneo:daemon:sqlite.worker',
          args: ['sqlite.worker.request'],
          metadata: {
            operation: sdkReadOperation(args),
            id,
            epoch,
            outcome: error ? 'error' : 'ok',
            totalMs,
            queueMs: started - queuedAt,
            workerMs: timing?.workerMs ?? null,
            workerQueueMs: timing?.queueMs ?? null,
            replyMs: timing ? Date.now() - timing.finishedAt : null,
          },
        });
        if (error) {
          if (!args || !isDesktopDatabaseRead(args) || !timing?.error) {
            this.worker = null;
            this.epoch++;
            worker.terminate();
          }
          reject(error);
        } else resolve(result ?? null);
      };
      this.rejectActive = (error) => finish(error);
      const timer = setTimeout(() => finish(new Error('SDK reader timeout')), this.timeoutMs);
      worker.onerror = (event) => {
        event.preventDefault?.();
        if (this.worker !== worker) return;
        if (this.rejectActive) this.rejectActive(new Error(`SDK reader failed: ${event.message}`));
        else {
          this.worker = null;
          this.epoch++;
          worker.terminate();
        }
      };
      worker.onmessage = ({ data }: MessageEvent<SDKStatusReply>) => {
        if (this.worker !== worker) return;
        if ('ready' in data) {
          this.ready.add(worker);
          send();
          return;
        }
        if ('log' in data) {
          emitStructuredLogEvent({
            ...data.log,
            args: [data.log.message],
            metadata: { ...data.log.metadata, workerKind: 'sdk-status' },
          });
          return;
        }
        if (data.id !== id || data.epoch !== epoch) return;
        finish(data.error ? new Error(data.error) : undefined, data.result, data);
      };
      const send = () => {
        if (sent || settled) return;
        try {
          worker.postMessage({
            id,
            epoch,
            dbPath: this.dbPath,
            sentAt: Date.now(),
            args,
            queryObservability: this.queryObservability,
          } satisfies SDKStatusRequest);
          sent = true;
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      };
      if (this.ready.has(worker)) send();
    });
  }
}
