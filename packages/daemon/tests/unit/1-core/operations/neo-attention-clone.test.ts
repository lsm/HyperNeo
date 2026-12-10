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
  let succeeded: boolean;
  let closed: string[];
  let archived: string[];
  let leftovers: Session[];
  let holds: ReturnType<typeof createNeoMatterHolds>;
  let released: number;
  const deps = {
    get holds() {
      return holds;
    },
    released: () => {
      released += 1;
    },
    sessions: () => leftovers,
    close: async (sessionId: string) => {
      closed.push(sessionId);
    },
    archive: async (sessionId: string) => {
      archived.push(sessionId);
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
    succeeded = true;
    closed = [];
    archived = [];
    leftovers = [];
    holds = createNeoMatterHolds();
    released = 0;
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

  const toNeo = () => briefs().filter((row) => row.sessionId === neo.id);

  test('frees its matters and asks for a round when the helper finishes its turn', async () => {
    const clone = createNeoAttentionClone(deps);
    await clone.start(batch);
    const id = created[0].sessionId!;
    clone.observe(id, 'idle');
    expect(clone.state().running).toBe(true);
    clone.observe(id, 'processing');
    clone.observe('neo:main', 'idle');
    expect(clone.state().running).toBe(true);
    clone.observe(id, 'idle');
    await vi.advanceTimersByTimeAsync(0);
    expect(clone.state()).toMatchObject({ running: false, held: new Set() });
    expect(holds.holder('launch')).toBeUndefined();
    expect(released).toBe(1);
    expect(closed).toEqual([id]);
    expect(archived).toEqual([id]);
    await vi.advanceTimersByTimeAsync(NEO_CLONE_LIMIT);
    expect(stopped).toEqual([]);
    expect(toNeo()).toEqual([]);
  });

  test('stops a helper after 30 minutes and leaves its unreported items to the next round', async () => {
    const clone = createNeoAttentionClone(deps);
    await clone.start(batch);
    clone.observe(created[0].sessionId!, 'processing');
    await vi.advanceTimersByTimeAsync(NEO_CLONE_LIMIT - 1);
    expect(stopped).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(stopped).toEqual([created[0].sessionId]);
    expect(clone.state()).toMatchObject({ running: false, held: new Set() });
    expect(released).toBe(1);
    expect(toNeo()).toEqual([]);
    await clone.start(batch);
    expect(created).toHaveLength(2);
  });

  test('stops a helper that fails to start and leaves its items to the next round', async () => {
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
    expect(clone.state()).toMatchObject({ running: false, held: new Set() });
    expect(released).toBe(1);
    expect(briefs()).toEqual([]);
  });

  test.each(['idle', 'interrupted'] as const)(
    'a helper turn that ends %s without a successful result leaves its items to the next round',
    async (status) => {
      succeeded = status === 'interrupted';
      const clone = createNeoAttentionClone(deps);
      await clone.start(batch);
      const id = created[0].sessionId!;
      clone.observe(id, 'processing');
      clone.observe(id, status);
      await vi.advanceTimersByTimeAsync(0);
      expect(stopped).toEqual([id]);
      expect(clone.state().running).toBe(false);
      expect(released).toBe(1);
      expect(toNeo()).toEqual([]);
    }
  );

  test('does not start when Neo took one of its matters first, and holds nothing', async () => {
    const failures: unknown[] = [];
    const clone = createNeoAttentionClone({ ...deps, failed: (error) => failures.push(error) });
    holds.read('launch');
    await clone.start({ ...batch, matters: ['launch', 'docs'] });
    expect(created).toEqual([]);
    expect(failures).toHaveLength(1);
    expect(briefs()).toEqual([]);
    expect(clone.state().running).toBe(false);
    expect(released).toBe(1);
    expect(holds.holder('launch')?.by).toBe('neo');
    expect(holds.holder('docs')).toBeUndefined();
  });

  test('stops a running helper when the daemon shuts down', async () => {
    const clone = createNeoAttentionClone(deps);
    await clone.start(batch);
    await clone.dispose();
    expect(stopped).toEqual([created[0].sessionId]);
    expect(clone.state().running).toBe(false);
  });

  test('a timed-out helper whose stop fires idle mid-turn ends once', async () => {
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
    expect(released).toBe(1);
    expect(archived).toEqual([id]);
  });

  test('stops naming its items as given once it ends', async () => {
    const clone = createNeoAttentionClone(deps);
    await clone.start(batch);
    const id = created[0].sessionId!;
    expect(clone.given(id)).toEqual(done);
    await clone.dispose();
    expect(clone.given(id)).toBeUndefined();
  });

  test('a brief that is queued and then dropped does not count as the clone finishing', async () => {
    const clone = createNeoAttentionClone(deps);
    await clone.start(batch);
    const id = created[0].sessionId!;
    clone.observe(id, 'queued');
    clone.observe(id, 'idle');
    await vi.advanceTimersByTimeAsync(0);
    expect(clone.state().running).toBe(true);
    await vi.advanceTimersByTimeAsync(NEO_CLONE_LIMIT);
    expect(stopped).toEqual([id]);
    expect(released).toBe(1);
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
