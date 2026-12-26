import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import type { Session } from '@hyperneo/shared';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  RPCHandlerDependencies,
  RPCHandlerSetupResult,
} from '../../../../src/lib/rpc-handlers';
import { setupRPCHandlers } from '../../../../src/lib/rpc-handlers';
import { DaemonExtensions } from '../../../../src/lib/extensions/contract.ts';
import type { OperationRegistry } from '../../../../src/lib/operations/registry.ts';
import { Logger } from '../../../../src/lib/logger.ts';
import { JobQueueProcessor } from '../../../../src/storage/job-queue-processor.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NEO_ANSWER_JOB } from '../../../../src/storage/repositories/neo-question-answer-repository.ts';
import { Database } from '../../../../src/storage/index';
import { createReactiveDatabase } from '../../../../src/storage/reactive-database';

function noopProxy(overrides: Record<string, unknown> = {}): unknown {
  const make = (): unknown =>
    new Proxy((() => {}) as unknown as () => unknown, {
      get: (_target, prop) => {
        if (typeof prop === 'string' && prop in overrides) return overrides[prop];
        if (prop === 'then') return undefined;
        if (prop === Symbol.toPrimitive) return () => '';
        return make();
      },
      apply: () => make(),
    });
  return make();
}

function session(id: string, parentSessionId: string | null): Session {
  const now = new Date().toISOString();
  return {
    id,
    title: id,
    workspacePath: tmpdir(),
    createdAt: now,
    lastActiveAt: now,
    status: 'active',
    config: { model: 'test', maxTokens: 1, temperature: 0 },
    metadata: {
      messageCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalCost: 0,
      toolCallCount: 0,
    },
    parentSessionId,
  } as Session;
}

describe('setupRPCHandlers without an extension', () => {
  let db: Database;
  let processor: JobQueueProcessor;
  let dbPath: string;
  let setup: RPCHandlerSetupResult;
  let provider: (() => OperationRegistry) | undefined;
  let handlers: Map<string, (data: unknown, context: unknown) => Promise<unknown>>;
  let deleted: string[];

  beforeEach(async () => {
    dbPath = join(mkdtempSync(join(tmpdir(), 'rpc-no-space-')), 'test.db');
    db = new Database(dbPath);
    const reactiveDb = createReactiveDatabase(db);
    await db.initialize(reactiveDb);
    processor = new JobQueueProcessor(db.getJobQueueRepo(), { maxConcurrent: 8, db: db.gateway });
    handlers = new Map();
    deleted = [];
    const messageHub = noopProxy({
      onRequest: (method: string, handler: (data: unknown, context: unknown) => Promise<unknown>) =>
        handlers.set(method, handler),
    });
    setup = await setupRPCHandlers({
      extensions: new DaemonExtensions(db.getDatabase()),
      messageHub,
      sessionManager: noopProxy({
        getCachedSession: () => null,
        deleteSessionResources: async (id: string) => {
          deleted.push(id);
        },
        setDefaultOperationRegistryProvider: (next: () => OperationRegistry) => {
          provider = next;
        },
      }),
      authManager: noopProxy(),
      settingsManager: noopProxy(),
      config: {
        host: 'localhost',
        port: 8484,
        nodeEnv: 'test',
        dbPath,
        workspaceRoot: tmpdir(),
        defaultModel: 'claude-sonnet-4-5-20250929',
        maxTokens: 4096,
        temperature: 0.7,
      },
      internalEventBus: noopProxy(),
      externalEventExtensionManager: noopProxy(),
      externalEventExtensionConfigStore: noopProxy(),
      externalEventExtensionContext: noopProxy(),
      db,
      jobQueue: db.getJobQueueRepo(),
      jobProcessor: processor,
      messageDeliveryProcessor: noopProxy(),
      reactiveDb,
      liveQueries: noopProxy(),
      skillsManager: noopProxy(),
    } as unknown as RPCHandlerDependencies);
  });

  afterEach(async () => {
    try {
      await setup?.cleanup();
    } finally {
      try {
        db?.close();
      } finally {
        rmSync(dirname(dbPath), { recursive: true, force: true });
      }
    }
  });

  it('reports the card and cause when an answer follow-up exhausts retries', async () => {
    const jobs = db.getJobQueueRepo();
    const job = jobs.enqueue({
      queue: NEO_ANSWER_JOB,
      payload: { questionId: 'missing-card' },
      maxRetries: 0,
    });
    const warn = spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    try {
      await processor.tick();
      await processor.stop();
      expect(jobs.getJob(job.id)?.status).toBe('dead');
      expect(warn).toHaveBeenCalledWith('Card answer follow-up failed', {
        questionId: 'missing-card',
        jobId: job.id,
        error: 'Missing card for saved answer',
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('tells the owner why a queued approval failed and leaves the card open', async () => {
    const store = new NeoAskTodoRepository(db.getDatabase());
    const card = store.askQuestion(
      'approval',
      { sessionId: 'neo' },
      {
        kind: 'choice',
        text: 'Approve?',
        options: ['Yes', 'No'],
        multiple: false,
        yesLabel: null,
        noLabel: null,
      },
      Date.now()
    );
    const jobs = db.getJobQueueRepo();
    const job = store.questionAnswers.enqueue(card.id, {
      answer: ['Yes'],
      check: { pack: 'test', kind: 'previous', params: {} },
    });
    if (!job) throw new Error('Expected a new approval job');
    await processor.tick();
    await processor.stop();
    expect(jobs.getJob(job.id)?.status).toBe('dead');
    expect(store.getQuestion(card.id)).toMatchObject({ state: 'open', answer: null });
    expect(jobs.listActiveByPayload('mailbox', { 'to.sessionId': 'neo' })).toMatchObject([
      {
        payload: {
          message: { message: { content: expect.stringContaining('card_policy_changed') } },
        },
      },
    ]);
  });

  it('gives sessions no hooks', () => {
    expect(db.sessionHooks).toEqual({});
  });

  it('gives sessions a core operation registry without Space families', () => {
    const registry = provider?.();
    expect(registry?.get('settings.model.get')).toBeDefined();
    expect(registry?.get('space.list')).toBeUndefined();
  });

  it('keeps clone admission and cascade on session.delete', async () => {
    await db.createSession(session('parent', null));
    await db.createSession(session('clone', 'parent'));
    const remove = handlers.get('session.delete');

    expect(await remove?.({ sessionId: 'parent' }, {})).toMatchObject({
      success: false,
      reason: 'has_clones',
      clones: [{ id: 'clone' }],
    });
    expect(deleted).toEqual([]);

    await remove?.({ sessionId: 'parent', children: 'cascade' }, {});
    expect(deleted).toEqual(['clone', 'parent']);
  });

  it('tells the session hooks about a cascaded clone that leaves', async () => {
    const left: string[] = [];
    db.sessionHooks!.removed = async (sessionId) => {
      left.push(sessionId);
    };
    await db.createSession(session('parent', null));
    await db.createSession(session('clone', 'parent'));
    await db.updateSession('clone', { context: { spaceId: 'space-1' } });

    await handlers.get('session.delete')?.({ sessionId: 'parent', children: 'cascade' }, {});

    expect(left).toContain('clone');
  });
});
