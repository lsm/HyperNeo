import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createMemoryReviewDoneOperation,
  ensureMemoryReview,
  memoryReviewSource,
} from '../../../../src/lib/neo/memory-review-source';
import { nightlyChildId } from '../../../../src/lib/neo/nightly-child';
import { nightlyReviewWindow } from '../../../../src/lib/neo/nightly-review-builders';
import { clearModelsCache, setModelsCache } from '../../../../src/lib/model-service';
import { invokeOperation } from '../../../../src/lib/operations/invoke';
import { createOperationRegistry } from '../../../../src/lib/operations/registry';
import { getProviderRegistry } from '../../../../src/lib/providers/registry';
import { createScheduleDelivery } from '../../../../src/lib/scheduler/session-schedule-delivery';
import { createSessionScheduleFire } from '../../../../src/lib/scheduler/session-schedule-fire';
import type { SessionManager } from '../../../../src/lib/session/session-manager';
import { SessionScheduler } from '../../../../src/lib/scheduler/session-schedules';
import { NeoPublicationRepository } from '../../../../src/storage/repositories/neo-publication-repository';
import { createTestDb, createTestSession } from '../../../helpers/database';

const conversation = crypto.randomUUID();
const neo = `neo:${conversation}`;
let db: Awaited<ReturnType<typeof createTestDb>>;
let clock: ReturnType<typeof spyOn>;
let now = Date.now();

beforeEach(async () => {
  now = Date.parse('2026-12-02T07:45:00Z');
  db = await createTestDb();
  await db.createSession(createTestSession(neo));
  clock = spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => {
  clock.mockRestore();
  db.close();
});

function wakes() {
  return db
    .getJobQueueRepo()
    .listActiveByPayload('mailbox', { 'to.sessionId': neo })
    .map(({ payload }) => {
      const { message } = payload as {
        message: { neoWakeEvent?: boolean; message: { content: string } };
      };
      expect(message.neoWakeEvent).toBe(true);
      return message.message.content;
    });
}

function setup() {
  const raw = db.getDatabase();
  const scheduler = new SessionScheduler(raw, db.getJobQueueRepo());
  const deps = {
    scheduler,
    db,
    sessions: {} as SessionManager,
    memories: async () => [],
    rules: () => [],
    notify: () => {},
    packs: () => [],
    desktopSweep: async () => ({ ok: false, error: 'desktop_app_not_connected' }),
  };
  scheduler.registerSource(memoryReviewSource(deps));
  ensureMemoryReview(deps, neo, now);
  const delivery = createScheduleDelivery(db, () => createOperationRegistry([]));
  const fire = createSessionScheduleFire({
    scheduler,
    status: delivery.status,
    deliver: delivery.deliver,
  });
  const row = () => scheduler.repo.getBySource('memory_review', neo)!;
  const due = async (at = row().nextRunAt!) => {
    now = at;
    return fire(db.getJobQueueRepo().getJob(row().pendingJobId!)!);
  };
  return { scheduler, deps, due };
}

test('the review schedule keeps its note after root Neo is archived and reopened', async () => {
  const { scheduler, deps, due } = setup();
  const initial = scheduler.repo.getBySource('memory_review', neo)!;
  expect(scheduler.repo.replaceNote(initial.id, initial.note, '{"completedOn":"2026-12-02"}')).toBe(
    true
  );
  const before = scheduler.repo.getBySource('memory_review', neo)!;
  await db.updateSession(neo, { status: 'archived' });
  expect(await due()).toEqual({ outcome: 'target_gone' });
  expect(scheduler.repo.getBySource('memory_review', neo)?.status).toBe('done');
  ensureMemoryReview(deps, neo, now);
  expect(scheduler.repo.getBySource('memory_review', neo)?.status).toBe('done');
  await db.updateSession(neo, { status: 'active' });
  ensureMemoryReview(deps, neo, now);
  const after = scheduler.repo.getBySource('memory_review', neo)!;
  expect(after).toMatchObject({ status: 'active', note: before.note });
  expect(after.pendingJobId).not.toBeNull();
  expect(await due()).toEqual({ outcome: 'skipped_not_due' });
});

test('only the dispatched child can file the morning report, once', async () => {
  const { deps, scheduler } = setup();
  const reportFolder = await mkdtemp(join(tmpdir(), 'nightly-filing-'));
  try {
    const window = nightlyReviewWindow(new Date(now));
    const attempt = {
      runId: crypto.randomUUID(),
      window,
      selection: { model: 'sonnet', provider: 'anthropic', reason: 'same_model' },
    };
    const schedule = scheduler.repo.getBySource('memory_review', neo)!;
    const pending = JSON.stringify({ attempt });
    expect(scheduler.repo.replaceNote(schedule.id, schedule.note, pending)).toBe(true);
    const registry = createOperationRegistry([
      createMemoryReviewDoneOperation({ ...deps, reportFolder }),
    ]);
    db.updateGlobalSettings({ language: 'zh-Hans' });
    const finish = (cloneSessionId?: string, done = '做完了回顾。') =>
      invokeOperation(
        registry,
        'memory.review.done',
        { summaries: { done, stillStuck: '还差一步。' }, details: 'Full review evidence' },
        { role: 'neo', source: 'mcp', sessionId: neo, cloneSessionId }
      );
    const denied = {
      kind: 'completed',
      value: { accepted: false, reason: 'no_pending_review' },
    } as const;
    const reports = new NeoPublicationRepository(db.getDatabase());
    const file = join(reportFolder, conversation, `${window.date}.md`);
    const child = nightlyChildId(neo, attempt.runId);
    expect(await finish()).toEqual(denied);
    expect(await finish(nightlyChildId(neo, crypto.randomUUID()))).toEqual(denied);
    expect(reports.list(conversation)).toEqual([]);

    expect(await finish(child, '长'.repeat(396))).toEqual({
      kind: 'completed',
      value: {
        accepted: false,
        reason: 'report_too_long',
        detail: expect.stringMatching(/401 characters.*400.*details/),
      },
    });
    expect(scheduler.repo.get(schedule.id)?.note).toBe(pending);
    expect(reports.list(conversation)).toEqual([]);

    await mkdir(file, { recursive: true });
    expect(await finish(child)).toMatchObject({ kind: 'failed', code: 'execution_failed' });
    expect(scheduler.repo.get(schedule.id)?.note).toBe(pending);
    expect(reports.list(conversation)).toEqual([]);
    expect(wakes()).toEqual([]);

    await rmdir(file);
    expect(await finish(child)).toEqual({ kind: 'completed', value: { accepted: true } });
    expect(await finish(child)).toEqual(denied);
    const [wake, ...extra] = wakes();
    expect(extra).toEqual([]);
    expect(wake).toContain('- Still stuck: 还差一步。');
    expect(wake).toContain(file);
    expect(wake).not.toContain('做完了回顾。');
    expect(reports.list(conversation)).toMatchObject([
      {
        shortText: expect.stringContaining('- 做完了：做完了回顾。'),
        fullText: expect.stringContaining('Full review evidence'),
      },
    ]);
    expect(await readFile(file, 'utf8')).toContain('Full review evidence');
  } finally {
    await rm(reportFolder, { recursive: true, force: true });
  }
});

test('a review with nothing unfinished files without waking Neo', async () => {
  const { deps, scheduler } = setup();
  const reportFolder = await mkdtemp(join(tmpdir(), 'nightly-filing-'));
  try {
    const attempt = {
      runId: crypto.randomUUID(),
      window: nightlyReviewWindow(new Date(now)),
      selection: { model: 'sonnet', provider: 'anthropic', reason: 'same_model' },
    };
    const schedule = scheduler.repo.getBySource('memory_review', neo)!;
    scheduler.repo.replaceNote(schedule.id, schedule.note, JSON.stringify({ attempt }));
    const filed = await invokeOperation(
      createOperationRegistry([createMemoryReviewDoneOperation({ ...deps, reportFolder })]),
      'memory.review.done',
      { summaries: { done: 'Shipped.', moved: 'Restarted.', stillStuck: '  ' }, details: '' },
      {
        role: 'neo',
        source: 'mcp',
        sessionId: neo,
        cloneSessionId: nightlyChildId(neo, attempt.runId),
      }
    );
    expect(filed).toEqual({ kind: 'completed', value: { accepted: true } });
    expect(wakes()).toEqual([]);
  } finally {
    await rm(reportFolder, { recursive: true, force: true });
  }
});

test('delivery adds the desktop sweep counts to the child brief', async () => {
  const { deps, scheduler } = setup();
  const row = scheduler.repo.getBySource('memory_review', neo)!;
  const starts: { brief: string }[] = [];
  const source = memoryReviewSource({
    ...deps,
    sessions: {
      nightlyReview: { start: async (input: { brief: string }) => starts.push(input) },
    } as never,
    desktopSweep: async () => ({ ok: true, result: { closed: 1, seen: 2, browsers: {} } }),
  });
  const note = JSON.stringify({
    attempt: {
      runId: crypto.randomUUID(),
      window: nightlyReviewWindow(new Date(now)),
      selection: { model: 'sonnet', provider: 'anthropic', reason: 'same_model' },
    },
  });
  await source.deliver!(row, 'm', 'BRIEF', 0, { note } as never);
  expect(starts[0]?.brief).toContain('BRIEF');
  expect(starts[0]?.brief).toContain('2 windows open, 1 recorded tabs closed');
  scheduler.delete(row);
  expect(await source.deliver!(row, 'm', 'BRIEF', 0, { note } as never)).toBe('unconfirmed');
  expect(starts).toHaveLength(1);
});

test.each([
  ['runs when only the usage cannot be read', true, 'custom:lab'],
  ['waits when the provider itself is down', false, undefined],
])('the nightly review %s', async (_name, available, provider) => {
  const { deps, scheduler } = setup();
  const session = createTestSession(neo);
  await db.updateSession(neo, {
    config: { ...session.config, provider: 'custom:lab' as never, model: 'm' },
  });
  getProviderRegistry().register({
    id: 'custom:lab',
    isAvailable: async () => {
      if (!available) throw new Error('down');
      return true;
    },
    getUsage: async () => {
      throw new Error('usage request failed with status 500.');
    },
  } as never);
  setModelsCache(
    new Map([
      ['global', [{ id: 'm', name: 'M', provider: 'custom:lab', available: true }]],
    ]) as never
  );
  try {
    now = scheduler.repo.getBySource('memory_review', neo)!.nextRunAt!;
    const facts = await memoryReviewSource(deps).facts!(neo);
    expect(facts === 'not_due').toBe(!available);
    if (provider) expect(JSON.stringify(facts)).toContain(provider);
  } finally {
    getProviderRegistry().unregister('custom:lab');
    clearModelsCache();
  }
});
