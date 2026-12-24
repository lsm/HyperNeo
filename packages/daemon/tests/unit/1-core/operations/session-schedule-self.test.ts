import { scheduleAdapters } from '../../helpers/schedule-adapters';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { DESKTOP_WORKER_TOOLS } from '../../../../src/lib/desktop/worker-profile';
import { neoWorkerReply } from '../../../../src/lib/neo/driver-work';
import { invokeOperation } from '../../../../src/lib/operations/invoke';
import { registerOperationMcpTools } from '../../../../src/lib/operations/mcp-server';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry';
import { createSessionScheduleOperations } from '../../../../src/lib/scheduler/operations';
import { SessionScheduler } from '../../../../src/lib/scheduler/session-schedules';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository';
import { recordStartedWork } from '../../../../src/storage/repositories/work-started-sessions-worker';
import { createTables, runMigrations } from '../../../../src/storage/schema/index';
import { Database } from '../../../../src/storage/sqlite-compat';

const worker: OperationCaller = {
  source: 'mcp',
  sessionId: 'worker-1',
  role: 'universal_read',
};
const other: OperationCaller = {
  source: 'mcp',
  sessionId: 'worker-2',
  role: 'universal_read',
};
const plain: OperationCaller = {
  source: 'mcp',
  sessionId: 'plain-1',
  role: 'universal_read',
};
const desktop: OperationCaller = { ...worker, profile: 'desktop' };
const minute = { kind: 'every', everyMs: 60_000 };

describe('worker self-wake schedules', () => {
  let db: Database;
  let scheduler: SessionScheduler;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    scheduler = new SessionScheduler(db, new JobQueueRepository(db));
    for (const id of ['worker-1', 'worker-2'])
      recordStartedWork(
        db,
        { adapter: 'hyperneo', id },
        Date.now(),
        false,
        false,
        undefined,
        'worker'
      );
  });
  afterEach(() => db.close());

  const registry = () =>
    createOperationRegistry(createSessionScheduleOperations(scheduler, scheduleAdapters));
  const call = async (name: string, input: unknown, caller: OperationCaller) => {
    const outcome = await invokeOperation(registry(), name, input, caller);
    return outcome.kind === 'completed' ? outcome.value : outcome;
  };

  test('a started worker schedules its own one-minute wake, sees it, and cannot create a second', async () => {
    const created = await call(
      'schedule.self.create',
      { cadence: minute, note: 'Check the support queue.' },
      worker
    );
    expect(created).toMatchObject({
      ok: true,
      schedule: {
        status: 'active',
        sourceKind: 'self_wake',
        sourceId: 'worker-1',
        target: { adapter: 'hyperneo', id: 'worker-1' },
        note: 'Check the support queue.',
        createdBySession: 'worker-1',
      },
    });
    expect(await call('schedule.self.list', {}, worker)).toMatchObject({
      ok: true,
      schedules: [{ sourceKind: 'self_wake', sourceLabel: 'Check the support queue.' }],
    });
    expect(
      await call('schedule.self.create', { cadence: minute, note: 'Again.' }, worker)
    ).toMatchObject({ ok: false, reason: expect.stringMatching(/^exists/) });
    expect(scheduler.source('self_wake')?.dailyRunLimit?.('worker-1')).toBe(1500);
  });

  test('a Codex Desktop worker HyperNeo started books a one-time wake for its own thread', async () => {
    recordStartedWork(
      db,
      { adapter: 'codex-desktop', id: 'thread-1' },
      Date.now(),
      false,
      false,
      undefined,
      'worker'
    );
    const codex: OperationCaller = { source: 'mcp', sessionId: 'codex-desktop:thread-1' };
    const at = Date.now() + 120_000;
    const created = (await call(
      'schedule.self.create',
      { cadence: { kind: 'once', at }, note: 'Check the PR.' },
      codex
    )) as { schedule: { id: string } };
    expect(created).toMatchObject({
      ok: true,
      schedule: {
        sourceKind: 'self_wake',
        target: { adapter: 'codex-desktop', id: 'thread-1' },
        cadence: { kind: 'once', at },
        nextRunAt: at,
      },
    });
    expect(await call('schedule.self.list', {}, codex)).toMatchObject({
      ok: true,
      schedules: [{ id: created.schedule.id }],
    });
    expect(await call('schedule.self.list', {}, worker)).toEqual({ ok: true, schedules: [] });
    expect(
      await call('schedule.self.delete', { scheduleId: created.schedule.id }, worker)
    ).toMatchObject({ ok: false, reason: expect.stringMatching(/^not_found/) });
    expect(
      await call(
        'schedule.self.create',
        { cadence: minute, note: 'x' },
        {
          source: 'mcp',
          sessionId: 'codex-desktop:thread-unstarted',
        }
      )
    ).toMatchObject({ ok: false, reason: expect.stringMatching(/^forbidden/) });
    expect(
      await call('schedule.self.delete', { scheduleId: created.schedule.id }, codex)
    ).toMatchObject({ ok: true });
  });

  test('a session nobody started as a worker is refused', async () => {
    expect(await call('schedule.self.create', { cadence: minute, note: 'x' }, plain)).toMatchObject(
      { ok: false }
    );
    expect(scheduler.repo.list()).toEqual([]);
  });

  test('cadences under one minute are refused, including six-field cron', async () => {
    for (const cadence of [
      { kind: 'every', everyMs: 30_000 },
      { kind: 'cron', cron: '*/10 * * * * *' },
    ])
      expect(await call('schedule.self.create', { cadence, note: 'x' }, worker)).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/^invalid_cadence/),
      });
    expect(
      await call(
        'schedule.self.create',
        { cadence: { kind: 'cron', cron: '* * * * *' }, note: 'x' },
        worker
      )
    ).toMatchObject({ ok: true });
  });

  test("another worker cannot see or delete the schedule; the owner's delete removes it", async () => {
    const created = (await call(
      'schedule.self.create',
      { cadence: minute, note: 'Check the queue.' },
      worker
    )) as { schedule: { id: string } };
    const scheduleId = created.schedule.id;
    expect(await call('schedule.self.list', {}, other)).toEqual({
      ok: true,
      schedules: [],
    });
    expect(await call('schedule.self.delete', { scheduleId }, other)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/^not_found/),
    });
    expect(await call('schedule.self.delete', { scheduleId }, worker)).toMatchObject({ ok: true });
    expect(await call('schedule.self.list', {}, worker)).toEqual({
      ok: true,
      schedules: [],
    });
    expect(scheduler.repo.get(scheduleId)).toBeNull();
  });

  test('a desktop worker gets the three schedule tools, allowed and admitted', async () => {
    const tools = new Map<string, (args: unknown) => Promise<{ content: { text: string }[] }>>();
    registerOperationMcpTools(
      (name, _description, _schema, handler) => tools.set(name, handler as never),
      registry(),
      () => desktop,
      undefined,
      'desktop'
    );
    for (const name of ['schedule_self_create', 'schedule_self_list', 'schedule_self_delete']) {
      expect(tools.has(name)).toBe(true);
      expect(DESKTOP_WORKER_TOOLS).toContain(`mcp__desktop__${name}`);
    }
    const created = await tools.get('schedule_self_create')!({
      cadence: minute,
      note: 'Look at the queue.',
    });
    expect(JSON.parse(created.content[0].text)).toMatchObject({
      ok: true,
      schedule: { sourceKind: 'self_wake', sourceId: 'worker-1' },
    });
  });

  test('worker guidance names self-wake right after the no-polling rule', () => {
    const paragraphs = neoWorkerReply().split('\n\n');
    const polling = paragraphs.findIndex((p) => p.includes('Never poll or sleep'));
    expect(polling).toBeGreaterThanOrEqual(0);
    expect(paragraphs[polling]).toContain('schedule.self.create');
    expect(paragraphs[polling]).toContain('schedule_self_create');
  });
});
