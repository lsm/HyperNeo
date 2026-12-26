import { runMigration418 } from '../../../../src/storage/schema/m418-sdk-message-bodies';
import { describe, expect, it, beforeEach, afterEach } from 'bun:test';
import { Database } from '../../../../src/storage/sqlite-compat';
import { SDKMessageRepository } from '../../../../src/storage/repositories/sdk-message-repository';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository';
import { MESSAGE_DELIVERY } from '../../../../src/lib/job-queue-constants';
import {
  activatePrompts,
  activatePromptsInTransaction,
  ensurePrompt as ensurePromptAsync,
  ensurePromptInTransaction as ensurePrompt,
  PromptContentConflictError,
  retryPrompt,
  retryPromptInTransaction,
  verifyPromptContent,
} from '../../../../src/lib/agent/message-delivery-outbox';
import type { JobQueueRepository as JobQueueRepoType } from '../../../../src/storage/repositories/job-queue-repository';
import type { SDKMessage } from '@hyperneo/shared/sdk';

const SESSION = 'sess-outbox';

function userMessage(uuid: string, text = 'hello'): SDKMessage {
  return {
    type: 'user',
    uuid,
    message: { role: 'user', content: [{ type: 'text', text }] },
  } as SDKMessage;
}

function setup() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE sdk_messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      message_type TEXT NOT NULL,
      message_subtype TEXT,
      sdk_message TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      send_status TEXT,
      origin TEXT,
      is_renderable INTEGER NOT NULL DEFAULT 1,
      is_terminal INTEGER NOT NULL DEFAULT 0,
      conversation_turn_index INTEGER,
      parent_tool_use_id TEXT,
      task_id TEXT,
      sdk_uuid TEXT,
      replacement_metadata_normalized INTEGER NOT NULL DEFAULT 0,
      consumed_seq INTEGER
    );
    CREATE TABLE sdk_message_replacements (
      source_message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      task_id TEXT,
      target_uuid TEXT NOT NULL,
      kind TEXT NOT NULL,
      PRIMARY KEY (source_message_id, target_uuid, kind)
    );
    CREATE TABLE sessions (id TEXT PRIMARY KEY, visible_message_count INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX idx_sdk_messages_session ON sdk_messages(session_id);

    CREATE TABLE job_queue (
      id TEXT PRIMARY KEY,
      queue TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending', 'processing', 'completed', 'failed', 'dead')),
      payload TEXT NOT NULL DEFAULT '{}',
      result TEXT,
      error TEXT,
      priority INTEGER NOT NULL DEFAULT 0,
      max_retries INTEGER NOT NULL DEFAULT 3,
      retry_count INTEGER NOT NULL DEFAULT 0,
      run_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      heartbeat_at INTEGER,
      completed_at INTEGER
    );
  `);
  runMigration418(db);
  const sdkRepo = new SDKMessageRepository(db as never);
  const jobQueue = new JobQueueRepository(db as never);
  return { db, sdkRepo, jobQueue };
}

function jobPayload(db: Database, sessionId: string, messageUuid: string) {
  const row = db
    .prepare(
      `SELECT payload FROM job_queue
        WHERE queue = ? AND json_extract(payload, '$.sessionId') = ?
          AND json_extract(payload, '$.messageUuid') = ? LIMIT 1`
    )
    .get(MESSAGE_DELIVERY, sessionId, messageUuid) as { payload: string } | undefined;
  return row ? (JSON.parse(row.payload) as Record<string, unknown>) : null;
}

describe('transactional outbox (ensurePrompt)', () => {
  let db: Database;
  let sdkRepo: SDKMessageRepository;
  let jobQueue: JobQueueRepository;

  beforeEach(() => {
    ({ db, sdkRepo, jobQueue } = setup());
  });
  afterEach(() => db.close());

  it.each(['done', 'blocked', 'question', 'failed'])(
    'retries an identical %s report when stored history lacks routing metadata',
    (kind) => {
      const args = {
        db,
        sdkMessageRepo: sdkRepo,
        jobQueue,
        sessionId: SESSION,
        delivery: { origin: 'chat' as const },
      };
      const first = ensurePrompt({ maxRetries: 8, ...args, message: userMessage('report-retry') });
      const replay = ensurePrompt({
        maxRetries: 8,
        ...args,
        message: Object.assign(userMessage('report-retry'), { workerReportKind: kind }),
      });
      expect(replay.dbMessageId).toBe(first.dbMessageId);
      expect(replay.created).toBe(false);
      expect(db.prepare('SELECT COUNT(*) AS n FROM sdk_messages').get()).toEqual({ n: 1 });
      expect(
        db.prepare("SELECT COUNT(*) AS n FROM job_queue WHERE queue='message_delivery'").get()
      ).toEqual({ n: 1 });
    }
  );

  it('synchronous activation commits the row and job without publishing', () => {
    const { dbMessageId } = ensurePrompt({
      maxRetries: 8,
      db,
      sdkMessageRepo: sdkRepo,
      jobQueue,
      sessionId: SESSION,
      message: userMessage('sync-activate'),
      hold: 'manual',
      delivery: { origin: 'chat' },
    });
    let published = false;
    const result = activatePromptsInTransaction({
      maxRetries: 8,
      db,
      jobQueue,
      sessionId: SESSION,
      messageUuids: ['sync-activate'],
      origin: 'chat',
      publishStatusChanged: () => {
        published = true;
      },
    });
    expect(result).not.toBeInstanceOf(Promise);
    expect(result).toEqual({ activated: [{ dbId: dbMessageId, messageUuid: 'sync-activate' }] });
    expect(sdkRepo.getDeliveryContent(SESSION, 'sync-activate')?.sendStatus).toBe('enqueued');
    expect(jobPayload(db, SESSION, 'sync-activate')?.released).toBe(true);
    expect(published).toBe(false);
  });

  it('synchronous retry rolls the row and revived job back with its outer transaction', () => {
    const { dbMessageId } = ensurePrompt({
      maxRetries: 8,
      db,
      sdkMessageRepo: sdkRepo,
      jobQueue,
      sessionId: SESSION,
      message: userMessage('sync-retry'),
      delivery: { origin: 'chat' },
    });
    sdkRepo.updateMessageStatus([dbMessageId], 'failed');
    db.prepare("UPDATE job_queue SET status='dead',error='retry fixture' WHERE queue=?").run(
      MESSAGE_DELIVERY
    );
    let published = false;
    expect(() =>
      db.transaction(() => {
        const result = retryPromptInTransaction({
          maxRetries: 8,
          db,
          sdkMessageRepo: sdkRepo,
          jobQueue,
          sessionId: SESSION,
          messageUuid: 'sync-retry',
          origin: 'chat',
          publishStatusChanged: () => {
            published = true;
          },
        });
        expect(result).not.toBeInstanceOf(Promise);
        expect(result).toEqual({ dbId: dbMessageId, messageUuid: 'sync-retry' });
        expect(sdkRepo.getDeliveryContent(SESSION, 'sync-retry')?.sendStatus).toBe('enqueued');
        expect(
          db.prepare('SELECT status FROM job_queue WHERE queue=?').get(MESSAGE_DELIVERY)
        ).toEqual({ status: 'pending' });
        throw new Error('outer rollback');
      })()
    ).toThrow('outer rollback');
    expect(sdkRepo.getDeliveryContent(SESSION, 'sync-retry')?.sendStatus).toBe('failed');
    expect(
      db.prepare('SELECT status,error FROM job_queue WHERE queue=?').get(MESSAGE_DELIVERY)
    ).toEqual({ status: 'dead', error: 'retry fixture' });
    expect(published).toBe(false);
  });

  it('every ensurePrompt delivery path writes the same job fields', () => {
    const delivery = {
      origin: 'space_agent' as const,
      parentToolUseId: 'tool-1',
      injectedMidTurn: true,
      admittedAt: 1234,
      admissionRowid: 7,
      priority: 5,
    };
    const expected = {
      sessionId: SESSION,
      messageUuid: 'same-fields',
      ...delivery,
      priority: 5,
    };
    const ensure = () =>
      ensurePrompt({
        maxRetries: 8,
        db,
        sdkMessageRepo: sdkRepo,
        jobQueue,
        sessionId: SESSION,
        message: userMessage('same-fields'),
        delivery,
      });

    ensure();
    expect(jobPayload(db, SESSION, 'same-fields')).toMatchObject({ ...expected, released: true });
    db.prepare('DELETE FROM job_queue').run();
    ensure();
    expect(jobPayload(db, SESSION, 'same-fields')).toMatchObject({ ...expected, released: true });
  });

  it('activation and retry jobs carry no priority', () => {
    const args = {
      maxRetries: 8,
      db,
      jobQueue,
      sessionId: SESSION,
      origin: 'chat' as const,
      priority: 5,
    };
    sdkRepo.saveUserMessage(SESSION, userMessage('activate-me'), 'deferred');
    sdkRepo.saveUserMessage(SESSION, userMessage('retry-me'), 'failed');

    activatePromptsInTransaction({ ...args, messageUuids: ['activate-me'] });
    retryPromptInTransaction({ ...args, messageUuid: 'retry-me' });

    for (const uuid of ['activate-me', 'retry-me']) {
      expect(jobPayload(db, SESSION, uuid)).toMatchObject({ messageUuid: uuid, released: true });
      expect(jobPayload(db, SESSION, uuid)).not.toHaveProperty('priority');
    }
  });

  it('the async facade resolves after both outbox writes commit', async () => {
    const pending = ensurePromptAsync({
      db,
      sdkMessageRepo: sdkRepo,
      jobQueue,
      sessionId: SESSION,
      message: userMessage('async-commit'),
      delivery: { origin: 'chat' },
    });
    expect(pending).toBeInstanceOf(Promise);
    const { dbMessageId } = await pending;
    expect(sdkRepo.getDeliveryContent(SESSION, 'async-commit')?.sendStatus).toBe('enqueued');
    expect(jobPayload(db, SESSION, 'async-commit')?.messageUuid).toBe('async-commit');
    expect(dbMessageId).toBeTruthy();
  });

  it('the async facade rejects after rolling back a failed enqueue', async () => {
    db.exec(
      "CREATE TRIGGER fail_async_enqueue BEFORE INSERT ON job_queue BEGIN SELECT RAISE(ABORT, 'async enqueue failed'); END"
    );
    await expect(
      ensurePromptAsync({
        db,
        sdkMessageRepo: sdkRepo,
        jobQueue,
        sessionId: SESSION,
        message: userMessage('async-rollback'),
        delivery: { origin: 'chat' },
      })
    ).rejects.toThrow('async enqueue failed');
    expect(sdkRepo.getDeliveryContent(SESSION, 'async-rollback')).toBeNull();
    expect(jobPayload(db, SESSION, 'async-rollback')).toBeNull();
  });

  it('saves the user message AND enqueues a turn delivery job atomically', () => {
    const uuid = 'msg-1';
    const { dbMessageId } = ensurePrompt({
      maxRetries: 8,
      db: db as never,
      sdkMessageRepo: sdkRepo,
      jobQueue,
      sessionId: SESSION,
      message: userMessage(uuid),
      delivery: { origin: 'chat' },
    });

    const row = db
      .prepare(`SELECT send_status FROM sdk_messages WHERE id = ?`)
      .get(dbMessageId) as { send_status: string };
    expect(row.send_status).toBe('enqueued');
    const payload = jobPayload(db, SESSION, uuid);
    expect(payload).not.toBeNull();
    expect(payload?.origin).toBe('chat');
  });

  it('enqueues a second FIFO sibling when a delivery job already owns the session', () => {
    ensurePrompt({
      maxRetries: 8,
      db: db as never,
      sdkMessageRepo: sdkRepo,
      jobQueue,
      sessionId: SESSION,
      message: userMessage('msg-first'),
      delivery: { origin: 'chat' },
    });
    const { dbMessageId } = ensurePrompt({
      maxRetries: 8,
      db: db as never,
      sdkMessageRepo: sdkRepo,
      jobQueue,
      sessionId: SESSION,
      message: userMessage('msg-second'),
      delivery: { origin: 'chat' },
    });
    expect(dbMessageId).toBeTruthy();
    const payload = jobPayload(db, SESSION, 'msg-second');
    expect(payload?.sessionId).toBe(SESSION);
    const [head] = jobQueue.dequeueSessionFifo(MESSAGE_DELIVERY, 2);
    expect(head?.payload.messageUuid).toBe('msg-first');
    jobQueue.complete(head!.id, { ok: true });
    const [tail] = jobQueue.dequeueSessionFifo(MESSAGE_DELIVERY, 2);
    expect(tail?.payload.messageUuid).toBe('msg-second');
  });

  it('rolls back BOTH writes when the enqueue fails (no stranded row)', () => {
    const failingQueue = {
      enqueue: () => {
        throw new Error('simulated job_queue transient failure');
      },
    } as unknown as JobQueueRepoType;

    expect(() =>
      ensurePrompt({
        maxRetries: 8,
        db: db as never,
        sdkMessageRepo: sdkRepo,
        jobQueue: failingQueue,
        sessionId: SESSION,
        message: userMessage('msg-fail'),
        delivery: { origin: 'chat' },
      })
    ).toThrow(/simulated job_queue transient failure/);

    const sdkCount = db
      .prepare(`SELECT COUNT(*) AS c FROM sdk_messages WHERE session_id = ?`)
      .get(SESSION) as { c: number };
    expect(sdkCount.c).toBe(0);
    const jobCount = db
      .prepare(`SELECT COUNT(*) AS c FROM job_queue WHERE queue = ?`)
      .get(MESSAGE_DELIVERY) as { c: number };
    expect(jobCount.c).toBe(0);
  });

  it('does NOT reject when a post-commit side effect throws (no duplicate on retry)', () => {
    const sdkMessageRepo = new Proxy(sdkRepo, {
      get(target, prop) {
        if (prop === 'runPostSaveSideEffects') {
          return () => {
            throw new Error('FTS index exploded');
          };
        }
        return Reflect.get(target, prop);
      },
    }) as typeof sdkRepo;

    const result = ensurePrompt({
      maxRetries: 8,
      db: db as never,
      sdkMessageRepo,
      jobQueue,
      sessionId: SESSION,
      message: userMessage('msg-sideeffect'),
      delivery: { origin: 'chat' },
    });

    expect(result.dbMessageId).toBeTruthy();
    expect(jobPayload(db, SESSION, 'msg-sideeffect')).not.toBeNull();
    const row = db
      .prepare(`SELECT send_status FROM sdk_messages WHERE id = ?`)
      .get(result.dbMessageId) as { send_status: string };
    expect(row.send_status).toBe('enqueued');
  });

  it('throws when the message carries no uuid (cannot key the job)', () => {
    const noUuid = { type: 'user', message: { role: 'user', content: [] } } as SDKMessage;
    expect(() =>
      ensurePrompt({
        maxRetries: 8,
        db: db as never,
        sdkMessageRepo: sdkRepo,
        jobQueue,
        sessionId: SESSION,
        message: noUuid,
        delivery: { origin: 'chat' },
      })
    ).toThrow(/no uuid/);
  });

  describe('call-site characterization (A1b)', () => {
    it('commits the save alongside the enqueue with no arbiter collision', () => {
      jobQueue.enqueue({
        queue: MESSAGE_DELIVERY,
        payload: { sessionId: SESSION, messageUuid: 'anchor', origin: 'chat' },
      });
      const { dbMessageId } = ensurePrompt({
        maxRetries: 8,
        db: db as never,
        sdkMessageRepo: sdkRepo,
        jobQueue,
        sessionId: SESSION,
        message: userMessage('collide'),
        delivery: { origin: 'chat' },
      });
      const saved = db
        .prepare(`SELECT send_status FROM sdk_messages WHERE id = ?`)
        .get(dbMessageId) as { send_status: string } | undefined;
      expect(saved).not.toBeUndefined();
      expect(saved?.send_status).toBe('enqueued');
      expect(jobPayload(db, SESSION, 'collide')).not.toBeNull();
    });
  });

  describe('enqueue failure wiring (A3b — Phase 0 transactional ownership)', () => {
    it('attempts exactly one enqueue when the enqueue fails', () => {
      let calls = 0;
      const failingQueue = {
        enqueue: () => {
          calls++;
          throw new Error('simulated job_queue transient failure');
        },
      } as unknown as JobQueueRepoType;

      expect(() =>
        ensurePrompt({
          maxRetries: 8,
          db: db as never,
          sdkMessageRepo: sdkRepo,
          jobQueue: failingQueue,
          sessionId: SESSION,
          message: userMessage('msg-single-fail'),
          delivery: { origin: 'chat' },
        })
      ).toThrow(/simulated job_queue transient failure/);

      expect(calls).toBe(1);
      const sdkCount = db
        .prepare(`SELECT COUNT(*) AS c FROM sdk_messages WHERE session_id = ?`)
        .get(SESSION) as { c: number };
      expect(sdkCount.c).toBe(0);
    });
  });

  describe('pipeline composition (ensurePrompt create path)', () => {
    it('persists the same admission-derived columns as saveUserMessageCore', () => {
      const viaOutbox = setup();
      const viaWrapper = setup();

      const { dbMessageId: outboxId } = ensurePrompt({
        maxRetries: 8,
        db: viaOutbox.db as never,
        sdkMessageRepo: viaOutbox.sdkRepo,
        jobQueue: viaOutbox.jobQueue,
        sessionId: SESSION,
        message: userMessage('parity'),
        delivery: { origin: 'chat' },
      });
      const core = viaWrapper.sdkRepo.saveUserMessageCore(
        SESSION,
        userMessage('parity'),
        'enqueued'
      );

      const projection = `SELECT message_type, message_subtype, send_status, origin, is_renderable,
                          is_terminal, conversation_turn_index, parent_tool_use_id, task_id, sdk_uuid,
                          replacement_metadata_normalized
                          FROM sdk_messages WHERE id = ?`;
      expect(viaOutbox.db.prepare(projection).get(outboxId)).toEqual(
        viaWrapper.db.prepare(projection).get(core.id)
      );
      viaOutbox.db.close();
      viaWrapper.db.close();
    });

    it('carries delivery.parentToolUseId and origin into the enqueued job payload', () => {
      ensurePrompt({
        maxRetries: 8,
        db: db as never,
        sdkMessageRepo: sdkRepo,
        jobQueue,
        sessionId: SESSION,
        message: userMessage('msg-parent'),
        delivery: { origin: 'space_inject', parentToolUseId: 'toolu_1' },
      });
      const payload = jobPayload(db, SESSION, 'msg-parent');
      expect(payload?.parentToolUseId).toBe('toolu_1');
      expect(payload?.origin).toBe('space_inject');
    });

    it('runs post-save side effects with the committed row id and badge flag', () => {
      const calls: Array<[string, string, boolean]> = [];
      const spyRepo = new Proxy(sdkRepo, {
        get(target, prop) {
          if (prop === 'runPostSaveSideEffects') {
            return (sessionId: string, id: string, countsTowardsBadge: boolean) => {
              calls.push([sessionId, id, countsTowardsBadge]);
            };
          }
          return Reflect.get(target, prop);
        },
      }) as typeof sdkRepo;

      const { dbMessageId } = ensurePrompt({
        maxRetries: 8,
        db: db as never,
        sdkMessageRepo: spyRepo,
        jobQueue,
        sessionId: SESSION,
        message: userMessage('msg-spy'),
        delivery: { origin: 'chat' },
      });

      expect(calls).toEqual([[SESSION, dbMessageId, false]]);
    });
  });

  describe('canonical producer API (ensurePrompt / activatePrompts / retryPrompt)', () => {
    function insertStatusRow(uuid: string, sendStatus: string, dbId = `db-${uuid}`): string {
      db.prepare(
        `INSERT INTO sdk_messages (id, session_id, message_type, sdk_message, timestamp, send_status, sdk_uuid, replacement_metadata_normalized)
         VALUES (?, ?, 'user', ?, ?, ?, ?, 1)`
      ).run(
        dbId,
        SESSION,
        JSON.stringify(userMessage(uuid)),
        new Date().toISOString(),
        sendStatus,
        uuid
      );
      return dbId;
    }

    function rowStatus(uuid: string): string | undefined {
      const row = db
        .prepare(`SELECT send_status FROM sdk_messages WHERE session_id = ? AND sdk_uuid = ?`)
        .get(SESSION, uuid) as { send_status: string } | undefined;
      return row?.send_status;
    }

    function repoHeldCount(uuid: string): number {
      return (
        db
          .prepare(
            `SELECT COUNT(*) AS c FROM job_queue
              WHERE queue = ?
                AND json_extract(payload, '$.sessionId') = ?
                AND json_extract(payload, '$.messageUuid') = ?
                AND COALESCE(json_extract(payload, '$.released'), 1) = 0
                AND status IN ('pending', 'processing')`
          )
          .get(MESSAGE_DELIVERY, SESSION, uuid) as { c: number }
      ).c;
    }

    function jobsFor(uuid: string): Array<{
      id: string;
      status: string;
      released: number;
      retryCount: number;
    }> {
      return db
        .prepare(
          `SELECT id, status,
                  COALESCE(json_extract(payload, '$.released'), 1) AS released, retry_count AS retryCount
             FROM job_queue
            WHERE queue = ?
              AND json_extract(payload, '$.sessionId') = ?
              AND json_extract(payload, '$.messageUuid') = ?
            ORDER BY created_at ASC, rowid ASC`
        )
        .all(MESSAGE_DELIVERY, SESSION, uuid) as Array<{
        id: string;
        status: string;
        released: number;
        retryCount: number;
      }>;
    }

    it('ensurePrompt immediate saves an enqueued row with a released turn job', () => {
      const result = ensurePrompt({
        maxRetries: 8,
        db: db as never,
        sdkMessageRepo: sdkRepo,
        jobQueue,
        sessionId: SESSION,
        message: userMessage('persist-immediate'),
        delivery: { origin: 'chat' },
      });

      expect(result.released).toBe(true);
      expect(result.dbMessageId).toBeTruthy();
      expect(rowStatus('persist-immediate')).toBe('enqueued');
      expect(jobsFor('persist-immediate')).toHaveLength(1);
      expect(jobsFor('persist-immediate')[0].released).toBe(1);
    });

    it('ensurePrompt manual hold saves a deferred row with an unreleased job', () => {
      const result = ensurePrompt({
        maxRetries: 8,
        db: db as never,
        sdkMessageRepo: sdkRepo,
        jobQueue,
        sessionId: SESSION,
        message: userMessage('persist-manual'),
        hold: 'manual',
        delivery: { origin: 'chat' },
      });

      expect(result.released).toBe(false);
      expect(result.dbMessageId).toBeTruthy();
      expect(rowStatus('persist-manual')).toBe('deferred');
      expect(jobsFor('persist-manual')).toHaveLength(1);
      expect(jobsFor('persist-manual')[0].released).toBe(0);
    });

    it('ensurePrompt replays the same content onto the existing row and revives its job', () => {
      const first = ensurePrompt({
        maxRetries: 8,
        db: db as never,
        sdkMessageRepo: sdkRepo,
        jobQueue,
        sessionId: SESSION,
        message: userMessage('ensure-me'),
        delivery: { origin: 'chat' },
      });
      db.prepare(`UPDATE job_queue SET status = 'completed' WHERE id = ?`).run(
        jobsFor('ensure-me')[0].id
      );

      const replay = ensurePrompt({
        maxRetries: 8,
        db: db as never,
        sdkMessageRepo: sdkRepo,
        jobQueue,
        sessionId: SESSION,
        message: userMessage('ensure-me'),
        delivery: { origin: 'chat' },
      });

      expect(replay.created).toBe(false);
      expect(replay.dbMessageId).toBe(first.dbMessageId);
      expect(replay.activated).toBe(true);
      expect(replay.released).toBe(true);
      const rows = db
        .prepare(`SELECT COUNT(*) AS c FROM sdk_messages WHERE session_id = ? AND sdk_uuid = ?`)
        .get(SESSION, 'ensure-me') as { c: number };
      expect(rows.c).toBe(1);
      const active = jobsFor('ensure-me').filter((job) => job.status === 'pending');
      expect(active).toHaveLength(1);
    });

    it('ensurePrompt errors on conflicting content without touching state', () => {
      ensurePrompt({
        maxRetries: 8,
        db: db as never,
        sdkMessageRepo: sdkRepo,
        jobQueue,
        sessionId: SESSION,
        message: userMessage('ensure-conflict'),
        delivery: { origin: 'chat' },
      });

      expect(() =>
        ensurePrompt({
          maxRetries: 8,
          db: db as never,
          sdkMessageRepo: sdkRepo,
          jobQueue,
          sessionId: SESSION,
          message: userMessage('ensure-conflict', 'different text'),
          delivery: { origin: 'chat' },
        })
      ).toThrow(/different content/);
      const rows = db
        .prepare(`SELECT COUNT(*) AS c FROM sdk_messages WHERE session_id = ? AND sdk_uuid = ?`)
        .get(SESSION, 'ensure-conflict') as { c: number };
      expect(rows.c).toBe(1);
      expect(jobsFor('ensure-conflict')).toHaveLength(1);
    });

    it('ensurePrompt creates the row and job when nothing exists', () => {
      const outcome = ensurePrompt({
        maxRetries: 8,
        db: db as never,
        sdkMessageRepo: sdkRepo,
        jobQueue,
        sessionId: SESSION,
        message: userMessage('ensure-fresh', 'fresh'),
        hold: 'manual',
        delivery: { origin: 'chat' },
      });

      expect(outcome.created).toBe(true);
      expect(outcome.activated).toBe(true);
      expect(outcome.released).toBe(false);
      expect(rowStatus('ensure-fresh')).toBe('deferred');
      expect(jobsFor('ensure-fresh')[0].released).toBe(0);
    });

    it('ensurePrompt leaves a consumed row jobless and reports not activated', () => {
      insertStatusRow('ensure-consumed', 'consumed');

      const outcome = ensurePrompt({
        maxRetries: 8,
        db: db as never,
        sdkMessageRepo: sdkRepo,
        jobQueue,
        sessionId: SESSION,
        message: userMessage('ensure-consumed'),
        delivery: { origin: 'chat' },
      });

      expect(outcome.created).toBe(false);
      expect(outcome.activated).toBe(false);
      expect(outcome.released).toBe(true);
      expect(jobsFor('ensure-consumed')).toHaveLength(0);
    });

    it('activatePrompts enqueues several deferred rows in one transaction with FIFO roles', async () => {
      insertStatusRow('act-1', 'deferred');
      insertStatusRow('act-2', 'deferred');
      insertStatusRow('act-3', 'deferred');
      const publishes: Array<{ ids: string[]; jobsAtPublish: number }> = [];

      const { activated } = await activatePrompts({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuids: ['act-1', 'act-2', 'act-3', 'act-1'],
        origin: 'recovery',
        publishStatusChanged: (ids) => {
          publishes.push({
            ids: [...ids],
            jobsAtPublish: (
              db
                .prepare(`SELECT COUNT(*) AS c FROM job_queue WHERE queue = ?`)
                .get(MESSAGE_DELIVERY) as { c: number }
            ).c,
          });
        },
      });

      expect(activated.map((entry) => entry.messageUuid)).toEqual(['act-1', 'act-2', 'act-3']);
      for (const uuid of ['act-1', 'act-2', 'act-3']) {
        expect(rowStatus(uuid)).toBe('enqueued');
        expect(jobsFor(uuid)[0].released).toBe(1);
      }
      expect(publishes).toEqual([{ ids: activated.map((entry) => entry.dbId), jobsAtPublish: 3 }]);
    });

    it('activatePrompts gates activation on the caller-supplied claim fence', async () => {
      insertStatusRow('act-fenced', 'deferred');

      const denied = await activatePrompts({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuids: ['act-fenced'],
        origin: 'recovery',
        canDeliver: () => false,
      });

      expect(denied.activated).toEqual([]);
      expect(rowStatus('act-fenced')).toBe('deferred');
      expect(jobsFor('act-fenced')).toHaveLength(0);

      const { activated } = await activatePrompts({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuids: ['act-fenced'],
        origin: 'recovery',
        canDeliver: () => true,
      });

      expect(activated.map((entry) => entry.messageUuid)).toEqual(['act-fenced']);
      expect(rowStatus('act-fenced')).toBe('enqueued');
      expect(jobsFor('act-fenced')).toHaveLength(1);
    });

    it('activatePrompts releases a held job in place instead of inserting a second one', async () => {
      insertStatusRow('held-1', 'deferred');
      jobQueue.enqueue({
        queue: MESSAGE_DELIVERY,
        payload: {
          sessionId: SESSION,
          messageUuid: 'held-1',
          origin: 'chat',
          parentToolUseId: null,
          released: false,
        },
      });
      const heldJob = jobsFor('held-1')[0];
      expect(heldJob.released).toBe(0);

      const { activated } = await activatePrompts({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuids: ['held-1'],
        origin: 'recovery',
      });

      expect(activated).toHaveLength(1);
      expect(rowStatus('held-1')).toBe('enqueued');
      const after = jobsFor('held-1');
      expect(after).toHaveLength(1);
      expect(after[0].id).toBe(heldJob.id);
      expect(after[0].released).toBe(1);
    });

    it('activatePrompts releases every duplicate held job so the FIFO lane keeps draining', async () => {
      insertStatusRow('dup-held', 'deferred');
      insertStatusRow('later-msg', 'deferred');
      const firstHeld = jobQueue.enqueue({
        queue: MESSAGE_DELIVERY,
        payload: {
          sessionId: SESSION,
          messageUuid: 'dup-held',
          origin: 'chat',
          parentToolUseId: null,
          released: false,
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 2));
      jobQueue.enqueue({
        queue: MESSAGE_DELIVERY,
        payload: {
          sessionId: SESSION,
          messageUuid: 'dup-held',
          origin: 'chat',
          parentToolUseId: null,
          released: false,
        },
      });
      await activatePrompts({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuids: ['dup-held', 'later-msg'],
        origin: 'recovery',
      });

      expect(repoHeldCount('dup-held')).toBe(0);
      expect(repoHeldCount('later-msg')).toBe(0);
      const claimed: string[] = [];
      for (let i = 0; i < 3; i++) {
        const [head] = jobQueue.dequeueSessionFifo(MESSAGE_DELIVERY, 1, {
          releasedPath: '$.released',
        });
        if (!head) break;
        claimed.push(head.payload.messageUuid as string);
        jobQueue.complete(head.id, { ok: true });
      }
      expect(claimed).toEqual(['dup-held', 'dup-held', 'later-msg']);
      expect(firstHeld.id).toBeDefined();
    });

    it('activatePrompts leaves rows outside the deferred/enqueued lane untouched', async () => {
      insertStatusRow('skip-consumed', 'consumed');
      insertStatusRow('skip-failed', 'failed');

      const { activated } = await activatePrompts({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuids: ['skip-consumed', 'skip-failed', 'missing-uuid'],
        origin: 'recovery',
      });

      expect(activated).toEqual([]);
      expect(rowStatus('skip-consumed')).toBe('consumed');
      expect(rowStatus('skip-failed')).toBe('failed');
      expect(jobsFor('skip-consumed')).toHaveLength(0);
      expect(jobsFor('skip-failed')).toHaveLength(0);
    });

    it('activatePrompts rolls the whole batch back when the enqueue fails', async () => {
      insertStatusRow('rollback-1', 'deferred');
      insertStatusRow('rollback-2', 'deferred');
      db.exec(
        "CREATE TRIGGER fail_activate_enqueue BEFORE INSERT ON job_queue BEGIN SELECT RAISE(ABORT, 'simulated job_queue transient failure'); END"
      );
      let published = 0;

      await expect(
        activatePrompts({
          db: db as never,
          jobQueue,
          sessionId: SESSION,
          messageUuids: ['rollback-1', 'rollback-2'],
          origin: 'recovery',
          publishStatusChanged: () => {
            published++;
          },
        })
      ).rejects.toThrow(/simulated job_queue transient failure/);

      expect(rowStatus('rollback-1')).toBe('deferred');
      expect(rowStatus('rollback-2')).toBe('deferred');
      const jobCount = db
        .prepare(`SELECT COUNT(*) AS c FROM job_queue WHERE queue = ?`)
        .get(MESSAGE_DELIVERY) as { c: number };
      expect(jobCount.c).toBe(0);
      expect(published).toBe(0);
    });

    it('retryPrompt reopens a failed row with no prior job as a fresh released job', async () => {
      insertStatusRow('retry-fresh', 'failed');
      let publishedIds: string[] | null = null;

      const retried = await retryPrompt({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuid: 'retry-fresh',
        origin: 'chat',
        publishStatusChanged: (ids) => {
          publishedIds = [...ids];
        },
      });

      expect(retried?.dbId).toBeTruthy();
      expect(rowStatus('retry-fresh')).toBe('enqueued');
      const jobs = jobsFor('retry-fresh');
      expect(jobs).toHaveLength(1);
      expect(jobs[0].status).toBe('pending');
      expect(jobs[0].released).toBe(1);
      expect(publishedIds).toEqual([retried?.dbId]);
    });

    it('retryPrompt gates the reopen on the caller-supplied claim fence', async () => {
      insertStatusRow('retry-fenced', 'failed');

      const denied = await retryPrompt({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuid: 'retry-fenced',
        origin: 'chat',
        canDeliver: () => false,
      });

      expect(denied).toBeNull();
      expect(rowStatus('retry-fenced')).toBe('failed');
      expect(jobsFor('retry-fenced')).toHaveLength(0);

      const retried = await retryPrompt({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuid: 'retry-fenced',
        origin: 'chat',
        canDeliver: () => true,
      });

      expect(retried?.dbId).toBeTruthy();
      expect(rowStatus('retry-fenced')).toBe('enqueued');
      expect(jobsFor('retry-fenced')).toHaveLength(1);
    });

    it('retryPrompt re-pends the SAME dead job with a fresh retry budget', async () => {
      insertStatusRow('retry-dead', 'failed');
      const deadJob = jobQueue.enqueue({
        queue: MESSAGE_DELIVERY,
        payload: {
          sessionId: SESSION,
          messageUuid: 'retry-dead',
          origin: 'chat',
          parentToolUseId: null,
          released: true,
        },
        maxRetries: 8,
      });
      db.prepare(
        `UPDATE job_queue SET status = 'dead', retry_count = 8, error = 'exhausted' WHERE id = ?`
      ).run(deadJob.id);

      const retried = await retryPrompt({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuid: 'retry-dead',
        origin: 'chat',
      });

      expect(retried?.dbId).toBeTruthy();
      expect(rowStatus('retry-dead')).toBe('enqueued');
      const jobs = jobsFor('retry-dead');
      expect(jobs).toHaveLength(1);
      expect(jobs[0].id).toBe(deadJob.id);
      expect(jobs[0].status).toBe('pending');
      expect(jobs[0].retryCount).toBe(0);
      expect(jobs[0].released).toBe(1);
    });

    it('retryPrompt refreshes a pending active job in place with a fresh budget and payload', async () => {
      insertStatusRow('retry-pending', 'failed');
      const staleJob = jobQueue.enqueue({
        queue: MESSAGE_DELIVERY,
        payload: {
          sessionId: SESSION,
          messageUuid: 'retry-pending',
          origin: 'space_inject',
          parentToolUseId: 'toolu_9',
          released: true,
          __parkCount: 4,
        },
        maxRetries: 8,
      });
      db.prepare(`UPDATE job_queue SET retry_count = 7, error = 'boom' WHERE id = ?`).run(
        staleJob.id
      );

      const retried = await retryPrompt({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuid: 'retry-pending',
        origin: 'chat',
      });

      expect(retried?.dbId).toBeTruthy();
      expect(rowStatus('retry-pending')).toBe('enqueued');
      const jobs = jobsFor('retry-pending');
      expect(jobs).toHaveLength(1);
      expect(jobs[0].id).toBe(staleJob.id);
      expect(jobs[0].status).toBe('pending');
      expect(jobs[0].retryCount).toBe(0);
      const payload = jobPayload(db, SESSION, 'retry-pending');
      expect(payload?.origin).toBe('chat');
      expect(payload?.parentToolUseId).toBeNull();
      expect(payload?.__parkCount).toBeUndefined();
      expect(payload?.released).toBe(true);
    });

    it('retryPrompt revives the dead job in place even when a sibling job is active', async () => {
      insertStatusRow('retry-steer', 'failed');
      const deadJob = jobQueue.enqueue({
        queue: MESSAGE_DELIVERY,
        payload: {
          sessionId: SESSION,
          messageUuid: 'retry-steer',
          origin: 'chat',
          parentToolUseId: null,
          released: true,
        },
      });
      db.prepare(`UPDATE job_queue SET status = 'dead' WHERE id = ?`).run(deadJob.id);
      jobQueue.enqueue({
        queue: MESSAGE_DELIVERY,
        payload: {
          sessionId: SESSION,
          messageUuid: 'other-active',
          origin: 'chat',
          parentToolUseId: null,
          released: true,
        },
      });

      const retried = await retryPrompt({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuid: 'retry-steer',
        origin: 'chat',
      });

      expect(retried?.dbId).toBe('db-retry-steer');
      const jobs = jobsFor('retry-steer');
      expect(jobs).toHaveLength(1);
      expect(jobs[0].id).toBe(deadJob.id);
      expect(jobs[0].status).toBe('pending');
    });

    it('retryPrompt clears a stale mid-turn classification when reviving as a kickoff', async () => {
      insertStatusRow('retry-flip-off', 'failed');
      const deadJob = jobQueue.enqueue({
        queue: MESSAGE_DELIVERY,
        payload: {
          sessionId: SESSION,
          messageUuid: 'retry-flip-off',
          origin: 'space_inject',
          parentToolUseId: null,
          released: true,
          injectedMidTurn: true,
        },
        maxRetries: 8,
      });
      db.prepare(`UPDATE job_queue SET status = 'dead' WHERE id = ?`).run(deadJob.id);

      await retryPrompt({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuid: 'retry-flip-off',
        origin: 'space_inject',
      });

      expect(jobPayload(db, SESSION, 'retry-flip-off')?.injectedMidTurn).not.toBe(true);
    });

    it('retryPrompt stamps the mid-turn classification when reviving a kickoff as an injection', async () => {
      insertStatusRow('retry-flip-on', 'failed');
      const deadJob = jobQueue.enqueue({
        queue: MESSAGE_DELIVERY,
        payload: {
          sessionId: SESSION,
          messageUuid: 'retry-flip-on',
          origin: 'space_inject',
          parentToolUseId: null,
          released: true,
        },
        maxRetries: 8,
      });
      db.prepare(`UPDATE job_queue SET status = 'dead' WHERE id = ?`).run(deadJob.id);

      await retryPrompt({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuid: 'retry-flip-on',
        origin: 'space_inject',
        injectedMidTurn: true,
      });

      expect(jobPayload(db, SESSION, 'retry-flip-on')?.injectedMidTurn).toBe(true);
    });

    it('retryPrompt returns null for a row that is not failed', async () => {
      insertStatusRow('retry-consumed', 'consumed');

      const retried = await retryPrompt({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuid: 'retry-consumed',
        origin: 'chat',
      });

      expect(retried).toBeNull();
      expect(rowStatus('retry-consumed')).toBe('consumed');
      expect(jobsFor('retry-consumed')).toHaveLength(0);
    });

    it('activatePrompts transitions exactly one row per uuid when duplicates exist', async () => {
      insertStatusRow('dup-activate', 'deferred', 'db-dup-activate-old');
      await new Promise((resolve) => setTimeout(resolve, 2));
      insertStatusRow('dup-activate', 'deferred', 'db-dup-activate-new');

      const { activated } = await activatePrompts({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuids: ['dup-activate'],
        origin: 'recovery',
      });

      expect(activated).toHaveLength(1);
      expect(activated[0].dbId).toBe('db-dup-activate-old');
      const statuses = db
        .prepare(
          `SELECT id, send_status FROM sdk_messages WHERE sdk_uuid = ? ORDER BY timestamp ASC, rowid ASC`
        )
        .all('dup-activate') as Array<{ id: string; send_status: string }>;
      expect(statuses).toEqual([
        { id: 'db-dup-activate-old', send_status: 'enqueued' },
        { id: 'db-dup-activate-new', send_status: 'deferred' },
      ]);
      expect(jobsFor('dup-activate')).toHaveLength(1);
    });

    it('retryPrompt transitions exactly one row per uuid when duplicates exist', async () => {
      insertStatusRow('dup-retry', 'failed', 'db-dup-retry-old');
      await new Promise((resolve) => setTimeout(resolve, 2));
      insertStatusRow('dup-retry', 'failed', 'db-dup-retry-new');

      const retried = await retryPrompt({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuid: 'dup-retry',
        origin: 'chat',
      });

      expect(retried?.dbId).toBe('db-dup-retry-old');
      const statuses = db
        .prepare(
          `SELECT id, send_status FROM sdk_messages WHERE sdk_uuid = ? ORDER BY timestamp ASC, rowid ASC`
        )
        .all('dup-retry') as Array<{ id: string; send_status: string }>;
      expect(statuses).toEqual([
        { id: 'db-dup-retry-old', send_status: 'enqueued' },
        { id: 'db-dup-retry-new', send_status: 'failed' },
      ]);
      expect(jobsFor('dup-retry')).toHaveLength(1);
    });

    it('retryPrompt strips park budget, claim token, and batch membership when reviving', async () => {
      insertStatusRow('retry-strip', 'failed');
      const deadJob = jobQueue.enqueue({
        queue: MESSAGE_DELIVERY,
        payload: {
          sessionId: SESSION,
          messageUuid: 'retry-strip',
          origin: 'space_inject',
          parentToolUseId: 'toolu_1',
          released: true,
          __parkCount: 12,
          __claimToken: 'stale-claim',
        },
        maxRetries: 8,
      });
      db.prepare(
        `UPDATE job_queue SET status = 'dead', retry_count = 8, result = ? WHERE id = ?`
      ).run('{"outcome":"parked"}', deadJob.id);

      await retryPrompt({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuid: 'retry-strip',
        origin: 'chat',
      });

      const payload = jobPayload(db, SESSION, 'retry-strip');
      expect(payload?.__parkCount).toBeUndefined();
      expect(payload?.__claimToken).toBeUndefined();
      expect(payload?.released).toBe(true);
      expect(payload?.origin).toBe('chat');
      expect(payload?.parentToolUseId).toBeNull();
      const job = jobsFor('retry-strip')[0];
      expect(job.retryCount).toBe(0);
      expect(job.status).toBe('pending');
    });

    it('retryPrompt commits the status, badge and released job together', async () => {
      db.prepare('INSERT INTO sessions (id) VALUES (?)').run(SESSION);
      const id = sdkRepo.saveUserMessage(SESSION, userMessage('retry-book'), 'failed');
      const retried = await retryPrompt({
        db: db as never,
        jobQueue,
        sdkMessageRepo: sdkRepo,
        sessionId: SESSION,
        messageUuid: 'retry-book',
        origin: 'chat',
      });
      expect(retried?.dbId).toBe(id);
      expect(
        db.prepare('SELECT visible_message_count AS n FROM sessions WHERE id = ?').get(SESSION)
      ).toEqual({ n: 0 });
      expect(db.prepare('SELECT send_status FROM sdk_messages WHERE id = ?').get(id)).toEqual({
        send_status: 'enqueued',
      });
      expect(jobPayload(db, SESSION, 'retry-book')?.released).toBe(true);
    });

    it('retryPrompt rolls back its status and job if the badge write fails', async () => {
      db.prepare('INSERT INTO sessions (id) VALUES (?)').run(SESSION);
      const id = sdkRepo.saveUserMessage(SESSION, userMessage('retry-atomic'), 'failed');
      db.exec(`CREATE TRIGGER reject_badge BEFORE UPDATE OF visible_message_count ON sessions
        BEGIN SELECT RAISE(ABORT, 'badge write failed'); END`);
      await expect(
        retryPrompt({
          db: db as never,
          jobQueue,
          sdkMessageRepo: sdkRepo,
          sessionId: SESSION,
          messageUuid: 'retry-atomic',
          origin: 'chat',
        })
      ).rejects.toThrow('badge write failed');
      expect(db.prepare('SELECT send_status FROM sdk_messages WHERE id = ?').get(id)).toEqual({
        send_status: 'failed',
      });
      expect(
        db.prepare('SELECT visible_message_count AS n FROM sessions WHERE id = ?').get(SESSION)
      ).toEqual({ n: 1 });
      expect(jobPayload(db, SESSION, 'retry-atomic')).toBeNull();
    });

    it('activatePrompts requeues a processing held claim in place instead of trusting it', async () => {
      insertStatusRow('claim-held', 'deferred');
      const heldJob = jobQueue.enqueue({
        queue: MESSAGE_DELIVERY,
        payload: {
          sessionId: SESSION,
          messageUuid: 'claim-held',
          origin: 'chat',
          parentToolUseId: null,
          released: false,
          __claimToken: 'live-claim',
          __parkCount: 3,
        },
      });
      db.prepare(`UPDATE job_queue SET status = 'processing' WHERE id = ?`).run(heldJob.id);

      const { activated } = await activatePrompts({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuids: ['claim-held'],
        origin: 'recovery',
      });

      expect(activated).toHaveLength(1);
      expect(rowStatus('claim-held')).toBe('enqueued');
      const jobs = jobsFor('claim-held');
      expect(jobs).toHaveLength(1);
      expect(jobs[0].id).toBe(heldJob.id);
      expect(jobs[0].status).toBe('pending');
      expect(jobs[0].released).toBe(1);
      const payload = jobPayload(db, SESSION, 'claim-held');
      expect(payload?.__claimToken).toBeUndefined();
      expect(payload?.__parkCount).toBeUndefined();
    });

    it('activatePrompts leaves a released processing claim delivering instead of revoking it', async () => {
      insertStatusRow('claim-released', 'enqueued');
      const liveJob = jobQueue.enqueue({
        queue: MESSAGE_DELIVERY,
        payload: {
          sessionId: SESSION,
          messageUuid: 'claim-released',
          origin: 'chat',
          parentToolUseId: null,
          released: true,
          __claimToken: 'live-claim',
        },
      });
      db.prepare(`UPDATE job_queue SET status = 'processing' WHERE id = ?`).run(liveJob.id);

      await activatePrompts({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuids: ['claim-released'],
        origin: 'recovery',
      });

      const jobs = jobsFor('claim-released');
      expect(jobs).toHaveLength(1);
      expect(jobs[0].id).toBe(liveJob.id);
      expect(jobs[0].status).toBe('processing');
      expect(jobs[0].released).toBe(1);
      expect(jobPayload(db, SESSION, 'claim-released')?.__claimToken).toBe('live-claim');
    });

    it('retryPrompt revives a released processing claim instead of trusting its skip outcome', async () => {
      insertStatusRow('retry-live', 'failed');
      const liveJob = jobQueue.enqueue({
        queue: MESSAGE_DELIVERY,
        payload: {
          sessionId: SESSION,
          messageUuid: 'retry-live',
          origin: 'chat',
          parentToolUseId: null,
          released: true,
          __claimToken: 'live-claim',
        },
        maxRetries: 8,
      });
      db.prepare(`UPDATE job_queue SET status = 'processing', retry_count = 5 WHERE id = ?`).run(
        liveJob.id
      );

      const retried = await retryPrompt({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuid: 'retry-live',
        origin: 'chat',
      });

      expect(retried?.dbId).toBe('db-retry-live');
      expect(rowStatus('retry-live')).toBe('enqueued');
      const jobs = jobsFor('retry-live');
      expect(jobs).toHaveLength(1);
      expect(jobs[0].id).toBe(liveJob.id);
      expect(jobs[0].status).toBe('pending');
      expect(jobs[0].retryCount).toBe(0);
      expect(jobPayload(db, SESSION, 'retry-live')?.__claimToken).toBeUndefined();
    });

    it('activatePrompts honors an explicit dbId over oldest-row reselection', async () => {
      insertStatusRow('dup-db', 'deferred', 'db-dup-old');
      await new Promise((resolve) => setTimeout(resolve, 2));
      insertStatusRow('dup-db', 'deferred', 'db-dup-picked');

      const { activated } = await activatePrompts({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuids: ['dup-db'],
        dbIds: ['db-dup-picked'],
        origin: 'recovery',
      });

      expect(activated).toHaveLength(1);
      expect(activated[0].dbId).toBe('db-dup-picked');
      const statuses = db
        .prepare(
          `SELECT id, send_status FROM sdk_messages WHERE sdk_uuid = ? ORDER BY timestamp ASC, rowid ASC`
        )
        .all('dup-db') as Array<{ id: string; send_status: string }>;
      expect(statuses).toEqual([
        { id: 'db-dup-old', send_status: 'deferred' },
        { id: 'db-dup-picked', send_status: 'enqueued' },
      ]);
    });

    it('activatePrompts skips activation when an explicit dbId belongs to a different prompt', async () => {
      insertStatusRow('target-uuid', 'deferred', 'db-target');
      insertStatusRow('other-uuid', 'deferred', 'db-other');

      const { activated } = await activatePrompts({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuids: ['target-uuid'],
        dbIds: ['db-other'],
        origin: 'recovery',
      });

      expect(activated).toEqual([]);
      expect(rowStatus('target-uuid')).toBe('deferred');
      expect(rowStatus('other-uuid')).toBe('deferred');
    });

    it('ensurePrompt replays equivalent content whose object keys were built in a different order', () => {
      ensurePrompt({
        maxRetries: 8,
        db: db as never,
        sdkMessageRepo: sdkRepo,
        jobQueue,
        sessionId: SESSION,
        message: {
          type: 'user',
          uuid: 'order-uuid',
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'same words' }],
          },
        } as unknown as SDKMessage,
        delivery: { origin: 'chat' },
      });

      const replay = ensurePrompt({
        maxRetries: 8,
        db: db as never,
        sdkMessageRepo: sdkRepo,
        jobQueue,
        sessionId: SESSION,
        message: {
          message: {
            content: [{ text: 'same words', type: 'text' }],
            role: 'user',
          },
          uuid: 'order-uuid',
          type: 'user',
        } as unknown as SDKMessage,
        delivery: { origin: 'chat' },
      });

      expect(replay.created).toBe(false);
      expect(replay.activated).toBe(true);
    });

    it('retryPrompt honors an explicit dbId over oldest-row reselection', async () => {
      insertStatusRow('retry-dup', 'failed', 'db-retry-old');
      await new Promise((resolve) => setTimeout(resolve, 2));
      insertStatusRow('retry-dup', 'failed', 'db-retry-picked');

      const retried = await retryPrompt({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuid: 'retry-dup',
        dbId: 'db-retry-picked',
        origin: 'chat',
      });

      expect(retried?.dbId).toBe('db-retry-picked');
      const statuses = db
        .prepare(
          `SELECT id, send_status FROM sdk_messages WHERE sdk_uuid = ? ORDER BY timestamp ASC, rowid ASC`
        )
        .all('retry-dup') as Array<{ id: string; send_status: string }>;
      expect(statuses).toEqual([
        { id: 'db-retry-old', send_status: 'failed' },
        { id: 'db-retry-picked', send_status: 'enqueued' },
      ]);
    });

    it('retryPrompt returns null when the explicitly selected row went stale, instead of falling back', async () => {
      insertStatusRow('retry-stale', 'failed', 'db-retry-stale');
      insertStatusRow('retry-stale', 'failed', 'db-retry-other');
      db.prepare(`UPDATE sdk_messages SET send_status = 'enqueued' WHERE id = ?`).run(
        'db-retry-stale'
      );

      const retried = await retryPrompt({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuid: 'retry-stale',
        dbId: 'db-retry-stale',
        origin: 'chat',
      });

      expect(retried).toBeNull();
      const statuses = db
        .prepare(`SELECT id, send_status FROM sdk_messages WHERE sdk_uuid = ? ORDER BY rowid ASC`)
        .all('retry-stale') as Array<{ id: string; send_status: string }>;
      expect(statuses).toEqual([
        { id: 'db-retry-stale', send_status: 'enqueued' },
        { id: 'db-retry-other', send_status: 'failed' },
      ]);
    });

    it('activatePrompts skips an explicitly selected row that went stale instead of falling back', async () => {
      insertStatusRow('act-stale', 'deferred', 'db-act-stale');
      insertStatusRow('act-stale', 'deferred', 'db-act-other');
      db.prepare(`UPDATE sdk_messages SET send_status = 'consumed' WHERE id = ?`).run(
        'db-act-stale'
      );

      const { activated } = await activatePrompts({
        db: db as never,
        jobQueue,
        sessionId: SESSION,
        messageUuids: ['act-stale'],
        dbIds: ['db-act-stale'],
        origin: 'recovery',
      });

      expect(activated).toEqual([]);
      const statuses = db
        .prepare(`SELECT id, send_status FROM sdk_messages WHERE sdk_uuid = ? ORDER BY rowid ASC`)
        .all('act-stale') as Array<{ id: string; send_status: string }>;
      expect(statuses).toEqual([
        { id: 'db-act-stale', send_status: 'consumed' },
        { id: 'db-act-other', send_status: 'deferred' },
      ]);
    });
  });
});

describe('prompt content verification (verifyPromptContent)', () => {
  let db: Database;
  let sdkRepo: SDKMessageRepository;
  let jobQueue: JobQueueRepository;

  beforeEach(() => {
    ({ db, sdkRepo, jobQueue } = setup());
  });
  afterEach(() => db.close());

  function seedRow(uuid: string, text: string): void {
    ensurePrompt({
      maxRetries: 8,
      db: db as never,
      sdkMessageRepo: sdkRepo,
      jobQueue,
      sessionId: SESSION,
      message: userMessage(uuid, text),
      delivery: { origin: 'space_inject' },
    });
  }

  it('returns silently when no row exists for the uuid', () => {
    expect(() =>
      verifyPromptContent({
        db: db as never,
        sessionId: SESSION,
        messageUuid: 'verify-absent',
        message: userMessage('verify-absent'),
      })
    ).not.toThrow();
  });

  it('accepts content that matches the stored row', () => {
    seedRow('verify-same', 'original');
    expect(() =>
      verifyPromptContent({
        db: db as never,
        sessionId: SESSION,
        messageUuid: 'verify-same',
        message: userMessage('verify-same', 'original'),
      })
    ).not.toThrow();
  });

  it('throws PromptContentConflictError when content differs', () => {
    seedRow('verify-diff', 'original');
    expect(() =>
      verifyPromptContent({
        db: db as never,
        sessionId: SESSION,
        messageUuid: 'verify-diff',
        message: userMessage('verify-diff', 'conflicting'),
      })
    ).toThrow(PromptContentConflictError);
  });

  it('accepts a legacy stored shape whose nested message carries role', () => {
    seedRow('verify-legacy-role', 'original');
    const retry = userMessage('verify-legacy-role', 'original');
    const { role: _role, ...roleless } = retry.message as Record<string, unknown>;
    expect(() =>
      verifyPromptContent({
        db: db as never,
        sessionId: SESSION,
        messageUuid: 'verify-legacy-role',
        message: { ...retry, message: roleless } as SDKMessage,
      })
    ).not.toThrow();
  });

  it('still conflicts when a nested role differs beyond the legacy shape', () => {
    seedRow('verify-legacy-role-shift', 'original');
    const retry = userMessage('verify-legacy-role-shift', 'original');
    const shifted = {
      ...retry,
      message: { ...(retry.message as Record<string, unknown>), role: 'assistant' },
    } as SDKMessage;
    expect(() =>
      verifyPromptContent({
        db: db as never,
        sessionId: SESSION,
        messageUuid: 'verify-legacy-role-shift',
        message: shifted,
      })
    ).toThrow(PromptContentConflictError);
  });

  it('types the conflict ensurePrompt raises so producers can classify it', () => {
    seedRow('verify-ensure', 'original');
    expect(() =>
      ensurePrompt({
        maxRetries: 8,
        db: db as never,
        sdkMessageRepo: sdkRepo,
        jobQueue,
        sessionId: SESSION,
        message: userMessage('verify-ensure', 'conflicting'),
        delivery: { origin: 'space_inject' },
      })
    ).toThrow(PromptContentConflictError);
  });

  it('rejects conflicting content on ANY sibling when duplicates share a uuid', () => {
    const insert = db.prepare(
      `INSERT INTO sdk_messages
        (id, session_id, message_type, sdk_message, timestamp, send_status, sdk_uuid,
         replacement_metadata_normalized, consumed_seq)
       VALUES (?, ?, 'user', ?, ?, ?, ?, 1, ?)`
    );
    insert.run(
      'db-verify-earliest',
      SESSION,
      JSON.stringify(userMessage('verify-siblings', 'requested')),
      new Date().toISOString(),
      'enqueued',
      'verify-siblings',
      null
    );
    insert.run(
      'db-verify-evidenced',
      SESSION,
      JSON.stringify(userMessage('verify-siblings', 'different')),
      new Date().toISOString(),
      'failed',
      'verify-siblings',
      2
    );
    expect(() =>
      verifyPromptContent({
        db: db as never,
        sessionId: SESSION,
        messageUuid: 'verify-siblings',
        message: userMessage('verify-siblings', 'requested'),
      })
    ).toThrow(PromptContentConflictError);
  });
});

describe('retryPrompt consumption-evidence guard', () => {
  let db: Database;
  let sdkRepo: SDKMessageRepository;
  let jobQueue: JobQueueRepository;

  beforeEach(() => {
    ({ db, sdkRepo, jobQueue } = setup());
  });
  afterEach(() => db.close());

  function failedRowWithEvidence(uuid: string): string {
    const { dbMessageId } = ensurePrompt({
      maxRetries: 8,
      db: db as never,
      sdkMessageRepo: sdkRepo,
      jobQueue,
      sessionId: SESSION,
      message: userMessage(uuid),
      delivery: { origin: 'space_inject' },
    });
    sdkRepo.updateMessageStatus([dbMessageId], 'failed' as never);
    db.prepare(
      `UPDATE sdk_messages SET consumed_seq = 1 WHERE session_id = ? AND sdk_uuid = ?`
    ).run(SESSION, uuid);
    db.prepare(`UPDATE job_queue SET status = 'completed'`).run();
    return dbMessageId;
  }

  it('refuses to re-enqueue a failed row that carries consumption evidence', async () => {
    failedRowWithEvidence('retry-evidence-1');
    const retried = await retryPrompt({
      db: db as never,
      jobQueue,
      sdkMessageRepo: sdkRepo,
      sessionId: SESSION,
      messageUuid: 'retry-evidence-1',
      origin: 'space_inject',
    });
    expect(retried).toBeNull();
    const status = db
      .prepare(`SELECT send_status FROM sdk_messages WHERE sdk_uuid = ?`)
      .get('retry-evidence-1') as { send_status: string };
    expect(status.send_status).toBe('failed');
    const jobs = db
      .prepare(
        `SELECT COUNT(*) AS n FROM job_queue
          WHERE status IN ('pending', 'processing')
            AND json_extract(payload, '$.messageUuid') = ?`
      )
      .get('retry-evidence-1') as { n: number };
    expect(jobs.n).toBe(0);
  });

  it('still retries a failed row whose consumed_seq is NULL', async () => {
    const dbId = failedRowWithEvidence('retry-null-1');
    db.prepare(`UPDATE sdk_messages SET consumed_seq = NULL WHERE sdk_uuid = ?`).run(
      'retry-null-1'
    );
    const retried = await retryPrompt({
      db: db as never,
      jobQueue,
      sdkMessageRepo: sdkRepo,
      sessionId: SESSION,
      messageUuid: 'retry-null-1',
      origin: 'space_inject',
    });
    expect(retried).toEqual({ dbId, messageUuid: 'retry-null-1' });
  });

  it('refuses to retry when a duplicate sibling carries consumption evidence', async () => {
    const insert = db.prepare(
      `INSERT INTO sdk_messages
        (id, session_id, message_type, sdk_message, timestamp, send_status, sdk_uuid,
         replacement_metadata_normalized, consumed_seq)
       VALUES (?, ?, 'user', ?, ?, 'failed', ?, 1, ?)`
    );
    insert.run(
      'db-sibling-clean',
      SESSION,
      JSON.stringify(userMessage('retry-sibling-1')),
      new Date().toISOString(),
      'retry-sibling-1',
      null
    );
    insert.run(
      'db-sibling-evidenced',
      SESSION,
      JSON.stringify(userMessage('retry-sibling-1')),
      new Date().toISOString(),
      'retry-sibling-1',
      3
    );
    const retried = await retryPrompt({
      db: db as never,
      jobQueue,
      sdkMessageRepo: sdkRepo,
      sessionId: SESSION,
      messageUuid: 'retry-sibling-1',
      origin: 'space_inject',
    });
    expect(retried).toBeNull();
    const statuses = db
      .prepare(`SELECT send_status FROM sdk_messages WHERE sdk_uuid = ? ORDER BY id`)
      .all('retry-sibling-1') as Array<{ send_status: string }>;
    expect(statuses).toEqual([{ send_status: 'failed' }, { send_status: 'failed' }]);
  });

  it('refuses to retry when a sibling is legacy-consumed without evidence', async () => {
    const insert = db.prepare(
      `INSERT INTO sdk_messages
        (id, session_id, message_type, sdk_message, timestamp, send_status, sdk_uuid,
         replacement_metadata_normalized, consumed_seq)
       VALUES (?, ?, 'user', ?, ?, ?, ?, 1, NULL)`
    );
    insert.run(
      'db-legacy-clean',
      SESSION,
      JSON.stringify(userMessage('retry-legacy-1')),
      new Date().toISOString(),
      'failed',
      'retry-legacy-1'
    );
    insert.run(
      'db-legacy-consumed',
      SESSION,
      JSON.stringify(userMessage('retry-legacy-1')),
      new Date().toISOString(),
      'consumed',
      'retry-legacy-1'
    );
    const retried = await retryPrompt({
      db: db as never,
      jobQueue,
      sdkMessageRepo: sdkRepo,
      sessionId: SESSION,
      messageUuid: 'retry-legacy-1',
      origin: 'space_inject',
    });
    expect(retried).toBeNull();
  });
});

describe('admission-stamped delivery enqueue (admittedAt)', () => {
  let db: Database;
  let sdkRepo: SDKMessageRepository;
  let jobQueue: JobQueueRepository;

  beforeEach(() => {
    ({ db, sdkRepo, jobQueue } = setup());
  });
  afterEach(() => db.close());

  function deliveryJobRow(messageUuid: string): { created_at: number; payload: string } {
    const row = db
      .prepare(
        `SELECT created_at, payload FROM job_queue
          WHERE queue = ? AND json_extract(payload, '$.messageUuid') = ?
          ORDER BY rowid DESC LIMIT 1`
      )
      .get(MESSAGE_DELIVERY, messageUuid) as { created_at: number; payload: string };
    return row;
  }

  it('ensurePrompt stamps the delivery job created_at with delivery.admittedAt', () => {
    const before = Date.now();
    ensurePrompt({
      maxRetries: 8,
      db: db as never,
      sdkMessageRepo: sdkRepo,
      jobQueue,
      sessionId: SESSION,
      message: userMessage('stamp-persist'),
      delivery: { origin: 'space_agent', admittedAt: 1234 },
    });

    const row = deliveryJobRow('stamp-persist');
    expect(row.created_at).toBe(1234);
    expect(JSON.parse(row.payload).admittedAt).toBe(1234);
    expect(before).toBeGreaterThan(1234);
  });

  it('ensurePrompt carries delivery.admissionRowid into the delivery payload', () => {
    ensurePrompt({
      maxRetries: 8,
      db: db as never,
      sdkMessageRepo: sdkRepo,
      jobQueue,
      sessionId: SESSION,
      message: userMessage('stamp-rowid'),
      delivery: { origin: 'space_agent', admittedAt: 1234, admissionRowid: 7 },
    });

    const row = deliveryJobRow('stamp-rowid');
    expect(JSON.parse(row.payload).admissionRowid).toBe(7);
  });

  it('ensurePrompt without admittedAt keeps created_at as the physical insert time', () => {
    const before = Date.now();
    ensurePrompt({
      maxRetries: 8,
      db: db as never,
      sdkMessageRepo: sdkRepo,
      jobQueue,
      sessionId: SESSION,
      message: userMessage('stamp-now'),
      delivery: { origin: 'chat' },
    });

    const row = deliveryJobRow('stamp-now');
    expect(row.created_at).toBeGreaterThanOrEqual(before);
    expect(JSON.parse(row.payload).admittedAt).toBeUndefined();
  });

  it('ensurePrompt stamps the minted job on the created path', () => {
    ensurePrompt({
      maxRetries: 8,
      db: db as never,
      sdkMessageRepo: sdkRepo,
      jobQueue,
      sessionId: SESSION,
      message: userMessage('stamp-ensure'),
      delivery: { origin: 'space_agent', admittedAt: 2345 },
    });

    expect(deliveryJobRow('stamp-ensure').created_at).toBe(2345);
  });

  it('an admittedAt-stamped job sorts ahead of a later direct sibling in the session FIFO', () => {
    const before = Date.now();
    ensurePrompt({
      maxRetries: 8,
      db: db as never,
      sdkMessageRepo: sdkRepo,
      jobQueue,
      sessionId: SESSION,
      message: userMessage('stamp-early'),
      delivery: { origin: 'space_agent', admittedAt: before - 60_000 },
    });
    ensurePrompt({
      maxRetries: 8,
      db: db as never,
      sdkMessageRepo: sdkRepo,
      jobQueue,
      sessionId: SESSION,
      message: userMessage('stamp-late'),
      delivery: { origin: 'chat' },
    });

    const [head] = jobQueue.dequeueSessionFifo(MESSAGE_DELIVERY, 2);
    expect(head?.payload.messageUuid).toBe('stamp-early');
    jobQueue.complete(head!.id, { ok: true });
    const [tail] = jobQueue.dequeueSessionFifo(MESSAGE_DELIVERY, 2);
    expect(tail?.payload.messageUuid).toBe('stamp-late');
  });

  it('retryPrompt mints a fallback job stamped with admittedAt', async () => {
    db.prepare(
      `INSERT INTO sdk_messages
        (id, session_id, message_type, sdk_message, timestamp, send_status, sdk_uuid,
         replacement_metadata_normalized)
       VALUES (?, ?, 'user', ?, ?, 'failed', ?, 1)`
    ).run(
      'db-retry-stamp',
      SESSION,
      JSON.stringify(userMessage('stamp-retry')),
      new Date().toISOString(),
      'stamp-retry'
    );

    const retried = await retryPrompt({
      db: db as never,
      jobQueue,
      sdkMessageRepo: sdkRepo,
      sessionId: SESSION,
      messageUuid: 'stamp-retry',
      origin: 'space_agent',
      admittedAt: 3456,
    });

    expect(retried).not.toBeNull();
    expect(deliveryJobRow('stamp-retry').created_at).toBe(3456);
  });

  it('activatePrompts mints a released job stamped with admittedAt', async () => {
    db.prepare(
      `INSERT INTO sdk_messages
        (id, session_id, message_type, sdk_message, timestamp, send_status, sdk_uuid,
         replacement_metadata_normalized)
       VALUES (?, ?, 'user', ?, ?, 'deferred', ?, 1)`
    ).run(
      'db-activate-stamp',
      SESSION,
      JSON.stringify(userMessage('stamp-activate')),
      new Date().toISOString(),
      'stamp-activate'
    );

    const { activated } = await activatePrompts({
      db: db as never,
      jobQueue,
      sessionId: SESSION,
      messageUuids: ['stamp-activate'],
      origin: 'space_agent',
      admittedAt: 4567,
    });

    expect(activated).toHaveLength(1);
    expect(deliveryJobRow('stamp-activate').created_at).toBe(4567);
  });
});
