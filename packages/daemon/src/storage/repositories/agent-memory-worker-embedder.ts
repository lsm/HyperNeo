import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { AgentMemoryEmbedder } from './agent-memory-transformers.ts';
import { MODEL_DIMENSIONS, MODEL_ID } from './agent-memory-model.ts';
import { Logger } from '../../lib/logger.ts';

const log = new Logger('EmbeddingWorker');

const EMBED_TIMEOUT_MS = 120_000;
const EMBED_IDLE_MS = 60_000;

type EmbedResponse =
  | { ready: true }
  | { loadError: string; retryable?: boolean }
  | { vector: ArrayBuffer }
  | { error: string };
type Running = {
  child: ChildProcess;
  exited: Promise<void>;
  ready: Promise<void>;
  answer: ((response: EmbedResponse) => void) | null;
  crash: ((error: Error) => void) | null;
};

function createEmbedProcess(): ChildProcess {
  const entry = /(?:\$bunfs|~BUN)\/root\//.test(import.meta.url)
    ? '--hyperneo-embedding-process'
    : fileURLToPath(new URL('./agent-memory-embed-worker.ts', import.meta.url));
  return spawn(process.execPath, [entry], {
    serialization: 'advanced',
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
}

export class WorkerAgentMemoryEmbedder implements AgentMemoryEmbedder {
  model = MODEL_ID;
  dimensions = MODEL_DIMENSIONS;
  private running: Running | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private closing: Promise<void> | undefined;
  private idle: ReturnType<typeof setTimeout> | undefined;
  private retryAt = 0;
  private failures = 0;
  private unavailable: Error | null = null;
  private loggedFailure: string | null = null;

  constructor(
    private readonly createProcess: () => ChildProcess = createEmbedProcess,
    private readonly timeoutMs = EMBED_TIMEOUT_MS,
    private readonly idleMs = EMBED_IDLE_MS
  ) {}

  embedQuery(text: string): Promise<Float32Array> {
    return this.enqueue('query', text);
  }

  embedPassage(text: string): Promise<Float32Array> {
    return this.enqueue('passage', text);
  }

  stop(): Promise<void> | undefined {
    clearTimeout(this.idle);
    const running = this.running;
    if (!running) return this.closing;
    this.running = null;
    const closing = running.exited.then(() => {
      if (this.closing === closing) this.closing = undefined;
    });
    this.closing = closing;
    running.child.kill();
    return closing;
  }

  private enqueue(kind: 'query' | 'passage', text: string): Promise<Float32Array> {
    clearTimeout(this.idle);
    const next = this.queue.then(() => this.request(kind, text));
    const tail = next.catch(() => {});
    this.queue = tail;
    void tail.then(() => {
      if (this.queue !== tail || !this.running) return;
      this.idle = setTimeout(() => this.stop(), this.idleMs);
      this.idle.unref();
    });
    return next;
  }

  private async request(kind: 'query' | 'passage', text: string): Promise<Float32Array> {
    if (this.closing) await this.closing;
    if (this.unavailable && Date.now() < this.retryAt) throw this.unavailable;
    const running = (this.running ??= this.spawn());
    await running.ready;
    return new Promise((resolve, reject) => {
      const settle = () => {
        clearTimeout(timer);
        running.answer = null;
        running.crash = null;
      };
      const fail = (error: Error) => {
        settle();
        if (this.running === running) this.stop();
        reject(error);
      };
      const timer = setTimeout(
        () => fail(new Error(`embedding worker gave no answer in ${this.timeoutMs} ms`)),
        this.timeoutMs
      );
      running.crash = fail;
      running.answer = (response) => {
        settle();
        if ('vector' in response) resolve(new Float32Array(response.vector));
        else reject(new Error('error' in response ? response.error : 'unexpected worker answer'));
      };
      running.child.send({ kind, text }, (error) => {
        if (error) fail(error);
      });
    });
  }

  private spawn(): Running {
    const child = this.createProcess();
    let loaded: (() => void) | null = null;
    let failed: ((error: Error) => void) | null = null;
    const running: Running = {
      child,
      exited: new Promise<void>((resolve) => child.once('close', () => resolve())),
      ready: new Promise<void>((resolve, reject) => {
        loaded = resolve;
        failed = reject;
      }),
      answer: null,
      crash: null,
    };
    running.ready.catch(() => {});
    let ready = false;
    const lose = (error: Error, retryable = true) => {
      if (!ready && this.running === running) {
        this.unavailable = error;
        this.retryAt = retryable
          ? Date.now() + Math.min(300_000, 30_000 * 2 ** this.failures++)
          : Infinity;
        if (this.loggedFailure !== error.message) {
          this.loggedFailure = error.message;
          log.warn('Embeddings unavailable; initialization retry backed off:', error.message);
        }
      }
      if (this.running === running) this.stop();
      failed?.(error);
      running.crash?.(error);
    };
    child.on('message', (data: EmbedResponse) => {
      if ('ready' in data) {
        ready = true;
        this.unavailable = null;
        this.retryAt = 0;
        this.failures = 0;
        this.loggedFailure = null;
        log.info('Embeddings ready', this.model);
        loaded?.();
      } else if ('loadError' in data)
        lose(new Error(`embedding model failed to load: ${data.loadError}`), data.retryable);
      else running.answer?.(data);
    });
    child.on('error', (error) => lose(new Error(`embedding worker crashed: ${error.message}`)));
    child.once('exit', (code, signal) => {
      lose(new Error(`embedding worker crashed: process exited (${signal ?? code})`));
    });
    return running;
  }
}
