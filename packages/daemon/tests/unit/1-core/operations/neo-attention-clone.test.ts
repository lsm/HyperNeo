import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Session } from '@hyperneo/shared';
import {
  createNeoAttentionClone,
  NEO_CLONE_LIMIT,
} from '../../../../src/lib/neo/attention/clone.ts';
import { createNeoMatterHolds } from '../../../../src/lib/neo/matter-holds.ts';
import { renderAddress } from '../../../../src/lib/mailbox/address.ts';
import { admitCreateSessionConfig } from '../../../../src/lib/session/create-session-config.ts';
import type { CreateSessionParams } from '../../../../src/lib/session/session-lifecycle.ts';
import { DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const neo = {
  id: 'neo:main',
  title: 'Neo',
  workspacePath: '/neo',
  config: {
    model: 'claude-opus-5-5',
    systemPrompt: 'You are Neo',
    toolSelection: { version: 1, choices: {} },
    allowedTools: [
      'Read',
      'mcp__hyperneo-operations__neo_publish',
      'mcp__hyperneo-operations__invoke',
    ],
  },
} as unknown as Session;
const told = [
  {
    kind: 'todo.stalled',
    subject: { type: 'todo', id: 'release' },
    since: 1,
    times: 2,
    toldAt: 2,
  },
];
const batch = {
  text: '# Neo attention round\n- Todo "Release" is still stalled',
  matters: ['launch'],
  told,
  consume: [{ id: 'note-1', version: { jobId: 'job-1', payloadHash: 'h1' } }],
};
const done = { told, consume: batch.consume };

describe('createNeoAttentionClone', () => {
  let created: CreateSessionParams[];
  let stopped: string[];
  let db: Database;
  let gateway: DbGateway;
  const briefs = () =>
    (
      db
        .prepare(
          `SELECT json_extract(payload, '$.to.sessionId') AS sessionId,
            json_extract(payload, '$.origin') AS origin,
            json_extract(payload, '$.message.message.content') AS text
          FROM job_queue WHERE queue = 'mailbox'`
        )
        .all() as { sessionId: string; origin: string; text: string }[]
    ).map((row) => ({ ...row }));
  let recorded: unknown[];
  let succeeded: boolean;
  let closed: string[];
  let archived: string[];
  let leftovers: Session[];
  let holds: ReturnType<typeof createNeoMatterHolds>;
  let released: number;
  let neoBusy: boolean;
  const deps = {
    get holds() {
      return holds;
    },
    released: () => {
      released += 1;
    },
    busy: () => neoBusy,
    sessions: () => leftovers,
    close: async (sessionId: string) => {
      closed.push(sessionId);
    },
    archive: async (sessionId: string) => {
      archived.push(sessionId);
    },
    record: async (record: unknown) => {
      recorded.push(record);
    },
    succeeded: () => succeeded,
    neo: () => neo,
    create: async (params: CreateSessionParams) => {
      admitCreateSessionConfig(params.config);
      created.push(params);
      db.prepare(
        `INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata)
        VALUES (?, 'Clone', 'general', '/neo', ?, ?, 'active', '{}', '{}')`
      ).run(params.sessionId!, new Date(0).toISOString(), new Date(0).toISOString());
      return params.sessionId!;
    },
    jobQueue: () => new JobQueueRepository(db),
    stop: async (sessionId: string) => {
      stopped.push(sessionId);
    },
    failed: (error: unknown) => {
      throw error;
    },
  };

  beforeEach(() => {
    vi.useFakeTimers();
    created = [];
    stopped = [];
    recorded = [];
    succeeded = true;
    closed = [];
    archived = [];
    leftovers = [];
    holds = createNeoMatterHolds();
    released = 0;
    neoBusy = false;
    db = new Database(':memory:');
    createTables(db);
    runMigrations(db, () => {});
    gateway = new DbGateway(':memory:', db);
    db.prepare(
      `INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata)
      VALUES (?, 'Neo', 'general', '/neo', ?, ?, 'active', '{}', '{}')`
    ).run(neo.id, new Date(0).toISOString(), new Date(0).toISOString());
  });

  afterEach(async () => {
    vi.useRealTimers();
    await gateway.close();
    db.close();
  });

  test('starts one fresh clone of Neo with its model and tools', async () => {
    const clone = createNeoAttentionClone(deps);
    await clone.start(batch);
    await clone.start({ text: 'another batch', matters: ['docs'], told: [], consume: [] });
    expect(created).toHaveLength(1);
    const [params] = created;
    expect(params.sessionId).toMatch(/^neo:clone:/);
    expect(params).toMatchObject({ parentSessionId: neo.id, workspacePath: '/neo' });
    expect(params.config).toMatchObject({ model: 'claude-opus-5-5', systemPrompt: 'You are Neo' });
    expect(params.config?.allowedTools).toEqual(neo.config.allowedTools);
    expect(params.config).not.toHaveProperty('toolSelection');
    expect(briefs()).toEqual([
      {
        sessionId: params.sessionId,
        origin: renderAddress({ kind: 'session', sessionId: neo.id }),
        text: expect.stringMatching(/You are a clone of Neo[\s\S]*still stalled/),
      },
    ]);
    expect(clone.state()).toMatchObject({ running: true, held: new Set(['launch']) });
  });

  test('unlocks its items without a return when the clone finishes its turn', async () => {
    const clone = createNeoAttentionClone(deps);
    await clone.start(batch);
    const id = created[0].sessionId!;
    clone.observe(id, 'idle');
    expect(clone.state().running).toBe(true);
    clone.observe(id, 'processing');
    clone.observe('neo:main', 'idle');
    expect(clone.state().running).toBe(true);
    expect(recorded).toEqual([]);
    clone.observe(id, 'idle');
    await vi.advanceTimersByTimeAsync(0);
    expect(clone.state()).toMatchObject({ running: false, held: new Set() });
    expect(recorded).toEqual([done]);
    await vi.advanceTimersByTimeAsync(NEO_CLONE_LIMIT);
    expect(stopped).toEqual([]);
    expect(briefs().filter((row) => row.sessionId === neo.id)).toEqual([]);
  });

  test('stops a clone after 30 minutes and returns its items', async () => {
    const clone = createNeoAttentionClone(deps);
    await clone.start(batch);
    clone.observe(created[0].sessionId!, 'processing');
    await vi.advanceTimersByTimeAsync(NEO_CLONE_LIMIT - 1);
    expect(stopped).toEqual([]);
    expect(recorded).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(stopped).toEqual([created[0].sessionId]);
    expect(recorded).toEqual([done]);
    expect(clone.state().running).toBe(false);
    expect(briefs().filter((row) => row.sessionId === neo.id)).toEqual([
      {
        sessionId: neo.id,
        origin: renderAddress({ kind: 'session', sessionId: created[0].sessionId! }),
        text: expect.stringMatching(/did not finish[\s\S]*still stalled/),
      },
    ]);
    holds.endNeoTurn();
    await clone.start(batch);
    expect(created).toHaveLength(2);
  });

  test('stops a clone that fails to start and returns its items to Neo', async () => {
    const failures: unknown[] = [];
    const clone = createNeoAttentionClone({
      ...deps,
      create: async (params: CreateSessionParams) => {
        created.push(params);
        throw new Error('create failed');
      },
      failed: (error) => failures.push(error),
    });
    await clone.start(batch);
    expect(failures).toHaveLength(1);
    expect(stopped).toEqual([created[0].sessionId]);
    expect(recorded).toEqual([done]);
    expect(clone.state()).toMatchObject({ running: false, held: new Set() });
    expect(briefs()).toEqual([
      {
        sessionId: neo.id,
        origin: renderAddress({ kind: 'session', sessionId: created[0].sessionId! }),
        text: expect.stringMatching(/did not finish[\s\S]*still stalled/),
      },
    ]);
  });

  test.each(['idle', 'interrupted'] as const)(
    'a clone turn that ends %s without a successful result returns its items',
    async (status) => {
      succeeded = status === 'interrupted';
      const clone = createNeoAttentionClone(deps);
      await clone.start(batch);
      const id = created[0].sessionId!;
      clone.observe(id, 'processing');
      clone.observe(id, status);
      await vi.advanceTimersByTimeAsync(0);
      expect(stopped).toEqual([id]);
      expect(recorded).toEqual([done]);
      expect(clone.state().running).toBe(false);
      expect(briefs().filter((row) => row.sessionId === neo.id)).toEqual([
        expect.objectContaining({ text: expect.stringMatching(/did not finish/) }),
      ]);
    }
  );

  test('returns its items to Neo without starting when Neo took one of its matters first', async () => {
    const failures: unknown[] = [];
    const clone = createNeoAttentionClone({ ...deps, failed: (error) => failures.push(error) });
    holds.read('launch');
    await clone.start({ ...batch, matters: ['launch', 'docs'] });
    expect(created).toEqual([]);
    expect(failures).toHaveLength(1);
    expect(recorded).toEqual([done]);
    expect(briefs()).toEqual([
      expect.objectContaining({
        sessionId: neo.id,
        text: expect.stringMatching(/did not finish[\s\S]*still stalled/),
      }),
    ]);
    expect(clone.state().running).toBe(false);
    expect(holds.holder('launch')?.by).toBe('neo');
    expect(holds.holder('docs')?.by).toBe('neo');
  });

  test('a finished clone frees its matters and asks for a round; a stopped one gives them to Neo', async () => {
    const clone = createNeoAttentionClone(deps);
    await clone.start(batch);
    clone.observe(created[0].sessionId!, 'processing');
    clone.observe(created[0].sessionId!, 'idle');
    await vi.advanceTimersByTimeAsync(0);
    expect(holds.holder('launch')).toBeUndefined();
    expect(released).toBe(1);

    await clone.start(batch);
    await vi.advanceTimersByTimeAsync(NEO_CLONE_LIMIT);
    expect(holds.holder('launch')?.by).toBe('neo');
    expect(released).toBe(2);
  });

  test('items returned while Neo is busy stay with Neo until the turn that reads them ends', async () => {
    const clone = createNeoAttentionClone(deps);
    await clone.start(batch);
    neoBusy = true;
    await vi.advanceTimersByTimeAsync(NEO_CLONE_LIMIT);
    holds.endNeoTurn();
    expect(holds.holder('launch')?.by).toBe('neo');
    holds.endNeoTurn();
    expect(holds.holder('launch')).toBeUndefined();
  });

  test('stops a running clone when the daemon shuts down', async () => {
    const clone = createNeoAttentionClone(deps);
    await clone.start(batch);
    await clone.dispose();
    expect(stopped).toEqual([created[0].sessionId]);
    expect(clone.state().running).toBe(false);
  });

  test('a timed-out clone whose stop fires idle mid-turn still returns its items', async () => {
    const holder: { clone?: ReturnType<typeof createNeoAttentionClone> } = {};
    const clone = createNeoAttentionClone({
      ...deps,
      stop: async (sessionId: string) => {
        stopped.push(sessionId);
        holder.clone?.observe(sessionId, 'idle');
      },
    });
    holder.clone = clone;
    await clone.start(batch);
    const id = created[0].sessionId!;
    clone.observe(id, 'processing');
    await vi.advanceTimersByTimeAsync(NEO_CLONE_LIMIT);
    expect(stopped).toEqual([id]);
    expect(recorded).toEqual([done]);
    expect(briefs().filter((row) => row.sessionId === neo.id)).toHaveLength(1);
  });

  test('keeps its items held until the tell is recorded', async () => {
    let finishRecord = () => {};
    const clone = createNeoAttentionClone({
      ...deps,
      record: (record: unknown) =>
        new Promise<void>((resolve) => {
          recorded.push(record);
          finishRecord = resolve;
        }),
    });
    await clone.start(batch);
    const id = created[0].sessionId!;
    clone.observe(id, 'processing');
    clone.observe(id, 'idle');
    clone.observe(id, 'idle');
    await vi.advanceTimersByTimeAsync(0);
    expect(recorded).toEqual([done]);
    expect(clone.state()).toMatchObject({ running: true, held: new Set(['launch']) });
    finishRecord();
    await vi.advanceTimersByTimeAsync(0);
    expect(clone.state()).toMatchObject({ running: false, held: new Set() });
  });

  test.each(['finishes', 'times out', 'fails', 'is shut down'])(
    'archives a clone that %s only after its result and returned work are recorded',
    async (end) => {
      const returnedWhenArchived: number[] = [];
      let finishRecord = () => {};
      succeeded = end === 'finishes';
      const clone = createNeoAttentionClone({
        ...deps,
        record: () =>
          new Promise<void>((resolve) => {
            finishRecord = resolve;
          }),
        archive: async (sessionId: string) => {
          archived.push(sessionId);
          returnedWhenArchived.push(briefs().filter((row) => row.sessionId === neo.id).length);
        },
      });
      await clone.start(batch);
      const id = created[0].sessionId!;
      clone.observe(id, 'processing');
      const stopping = end === 'is shut down' ? clone.dispose() : undefined;
      if (end === 'times out') await vi.advanceTimersByTimeAsync(NEO_CLONE_LIMIT);
      if (end === 'finishes' || end === 'fails') clone.observe(id, 'idle');
      await vi.advanceTimersByTimeAsync(0);
      expect(closed).toEqual([id]);
      expect(archived).toEqual([]);
      finishRecord();
      await vi.advanceTimersByTimeAsync(0);
      await stopping;
      expect(archived).toEqual([id]);
      expect(returnedWhenArchived).toEqual([end === 'finishes' ? 0 : 1]);
    }
  );

  test.each([true, false])(
    'keeps a clone out of the archive when its result is not recorded (succeeded: %s)',
    async (success) => {
      succeeded = success;
      const failures: unknown[] = [];
      const clone = createNeoAttentionClone({
        ...deps,
        record: async () => {
          throw new Error('record failed');
        },
        failed: (error: unknown) => failures.push(error),
      });
      await clone.start(batch);
      const id = created[0].sessionId!;
      clone.observe(id, 'processing');
      clone.observe(id, 'idle');
      await vi.advanceTimersByTimeAsync(0);
      expect(failures).toHaveLength(1);
      expect(closed).toEqual([id]);
      expect(archived).toEqual([]);
      expect(clone.state().running).toBe(false);
    }
  );

  test('a brief that is queued and then dropped does not count as the clone finishing', async () => {
    const clone = createNeoAttentionClone(deps);
    await clone.start(batch);
    const id = created[0].sessionId!;
    clone.observe(id, 'queued');
    clone.observe(id, 'idle');
    await vi.advanceTimersByTimeAsync(0);
    expect(clone.state().running).toBe(true);
    expect(recorded).toEqual([]);
    await vi.advanceTimersByTimeAsync(NEO_CLONE_LIMIT);
    expect(stopped).toEqual([id]);
    expect(recorded).toEqual([done]);
    expect(briefs().filter((row) => row.sessionId === neo.id)).toHaveLength(1);
  });

  test('a rate-limit pause mid-turn keeps the clone and its items', async () => {
    const clone = createNeoAttentionClone(deps);
    await clone.start(batch);
    const id = created[0].sessionId!;
    clone.observe(id, 'processing');
    clone.observe(id, 'rate_limit_cooldown');
    clone.observe(id, 'waiting_for_input');
    await vi.advanceTimersByTimeAsync(0);
    expect(clone.state()).toMatchObject({ running: true, held: new Set(['launch']) });
    expect(recorded).toEqual([]);
    clone.observe(id, 'processing');
    clone.observe(id, 'idle');
    await vi.advanceTimersByTimeAsync(0);
    expect(clone.state().running).toBe(false);
    expect(closed).toEqual([id]);
  });

  test('closes and archives every clone left over from a restart without returning its items', async () => {
    leftovers = [
      { id: 'neo:clone:old', status: 'active' },
      { id: 'neo:clone:other-neo', status: 'paused' },
      { id: 'neo:clone:done', status: 'ended' },
      { id: 'neo:clone:filed', status: 'archived' },
      { id: 'neo:main', status: 'active' },
    ] as Session[];
    const clone = createNeoAttentionClone(deps);
    await clone.recover();
    expect(closed).toEqual(['neo:clone:old', 'neo:clone:other-neo']);
    expect(archived).toEqual(['neo:clone:old', 'neo:clone:other-neo', 'neo:clone:done']);
    expect(recorded).toEqual([]);
    expect(briefs()).toEqual([]);
    await clone.start(batch);
    expect(created).toHaveLength(1);
    expect(clone.state().running).toBe(true);
  });

  test('one leftover clone that cannot be closed does not keep the others open', async () => {
    leftovers = [
      { id: 'neo:clone:stuck', status: 'active' },
      { id: 'neo:clone:old', status: 'active' },
    ] as Session[];
    const failures: unknown[] = [];
    const clone = createNeoAttentionClone({
      ...deps,
      close: async (sessionId: string) => {
        if (sessionId === 'neo:clone:stuck') throw new Error('close failed');
        closed.push(sessionId);
      },
      failed: (error) => failures.push(error),
    });
    await clone.recover();
    expect(closed).toEqual(['neo:clone:old']);
    expect(failures).toHaveLength(1);
  });
});
