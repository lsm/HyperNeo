import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NEO_ATTENTION_KINDS } from '../../../../src/lib/neo/attention/decide.ts';
import { createNeoAttentionRound } from '../../../../src/lib/neo/attention/round.ts';
import {
  createNeoAttention,
  neoAttentionDelivery,
} from '../../../../src/lib/neo/attention/tell.ts';
import { neoTurnEffects } from '../../../../src/lib/neo/attention/turn-beat.ts';
import { CODING_ATTENTION_KINDS } from '../../../../src/lib/neo/packs/coding/attention.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { heldNeoNotes } from '../../../../src/storage/repositories/neo-attention-round-read.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const minute = 60_000;
const sessionId = 'neo';

describe('Neo wake batching', () => {
  let db: Database;
  let round: ReturnType<typeof createNeoAttentionRound>;
  let tell: ReturnType<typeof createNeoAttention>;
  let planned: Promise<void> | undefined;
  const send = async (kind: string, text: string, id = 'step', facts = {}) => {
    const since = Date.now();
    await tell({ kind, subject: { type: 'todo', id }, since, facts: { text, ...facts } }, since);
    await planned;
  };
  const messages = () =>
    new JobQueueRepository(db)
      .listActiveByPayload('mailbox', { 'to.sessionId': sessionId })
      .map(({ payload }) => JSON.stringify(payload.message));

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    const run = gatewayFor(db).run.bind(gatewayFor(db));
    const sessions = new NeoTodoSessionRepository(db);
    round = createNeoAttentionRound({
      sessions,
      packs: () => [],
      limits: () => ({ running: 6, perGroup: 3 }),
      turns: neoTurnEffects(
        new NeoAskTodoRepository(db),
        run,
        { posted: () => false, post: async () => true },
        sessions
      ),
      messages: async () => [],
      session: () => sessionId,
      busy: () => true,
      held: (sessionId, legacyOnly) => run(heldNeoNotes, { sessionId, legacyOnly }),
      now: () => Date.now(),
      named: () => {},
      goalRounds: { running: () => false, start: async () => {} },
      clone: {
        state: () => ({ running: false, held: new Set(), free: () => false }),
        start: async () => {
          throw new Error('unexpected helper');
        },
      },
      runDbOp: run,
      failed: (error) => {
        throw error;
      },
    });
    tell = createNeoAttention({
      kinds: () => [...NEO_ATTENTION_KINDS, ...CODING_ATTENTION_KINDS],
      read: () => ({ covered: false, latestReportAt: null }),
      ...neoAttentionDelivery(
        db,
        () => sessionId,
        (kind) => (planned = round.trigger(kind))
      ),
      dropped: () => {
        throw new Error('unexpected drop');
      },
    });
    await round.trigger('sweep');
  });
  afterEach(async () => {
    await round.dispose();
    await gatewayFor(db).close();
    db.close();
    vi.useRealTimers();
  });

  it('delivers a lone external event ten minutes from insertion without another sweep', async () => {
    await send('external.event', 'Review arrived');
    await vi.advanceTimersByTimeAsync(10 * minute - 1);
    expect(messages()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(messages()).toEqual([expect.stringContaining('Review arrived')]);
  });

  it('keeps the original deadline when turn reports replace each other every nine minutes', async () => {
    const report = (text: string) => send('turn.report', text, 'step', { status: 'done' });
    await report('First');
    await vi.advanceTimersByTimeAsync(9 * minute);
    await report('Latest');
    await vi.advanceTimersByTimeAsync(minute - 1);
    expect(messages()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(messages()).toEqual([expect.stringContaining('Latest')]);
    expect(messages()[0]).not.toContain('First');
  });

  it('restores the deadline of a line deferred by a question on the same subject', async () => {
    await send('driver.health', 'Health warning');
    await vi.advanceTimersByTimeAsync(9 * minute);
    await send('worker.report', 'Choose?', 'step', { kind: 'question' });
    expect(messages()).toHaveLength(1);
    expect(messages()[0]).not.toContain('Health warning');
    await vi.advanceTimersByTimeAsync(minute);
    expect(messages()).toContainEqual(expect.stringContaining('Health warning'));
  });

  it('does not deliver a done report on settle', async () => {
    await send('worker.report', 'Finished', 'step', { kind: 'done' });
    await round.trigger('settled');
    expect(messages()).toHaveLength(0);
  });

  it.each(['reported', 'discovered'])(
    'delivers a %s stall immediately and waits ten minutes after the four-hour rung',
    async (source) => {
      const store = new NeoAskTodoRepository(db);
      const now = Date.now();
      store.openMatter({
        id: 'matter',
        title: 'Build',
        request: 'Build',
        sessionId,
        projectId: null,
        originMessageId: null,
        createdAt: now,
      });
      const todo = store.addTodo(
        'step',
        'matter',
        {
          title: 'Build',
          doneWhen: 'Built',
          instruction: null,
          approvedAt: now,
          dependsOn: [],
          check: null,
          named: null,
        },
        now
      );
      store.updateTodo(todo, { state: 'blocked', blockedBy: 'stalled' }, now);
      if (source === 'reported') await send('todo.stalled', 'Worker stalled');
      else await round.trigger('sweep');
      expect(messages()).toEqual([
        expect.stringContaining(source === 'reported' ? 'Worker stalled' : 'still stalled'),
      ]);
      await vi.advanceTimersByTimeAsync(240 * minute);
      await round.trigger('sweep');
      await vi.advanceTimersByTimeAsync(10 * minute - 1);
      expect(messages()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(messages()).toHaveLength(2);
      expect(messages()).toContainEqual(expect.stringContaining('told 1 time before'));
      await vi.advanceTimersByTimeAsync(24 * 60 * minute);
      await round.trigger('sweep');
      expect(messages()).toHaveLength(2);
    }
  );

  it('delivers a confirmed merge immediately', async () => {
    await send('coding.merge_confirmed', 'Merged');
    expect(messages()).toEqual([expect.stringContaining('Merged')]);
  });

  it('drains overdue overflow immediately after a worker question', async () => {
    const long = '🚀'.repeat(1500);
    for (const id of ['z', 'y', 'x']) {
      await send('external.event', id + long, id);
      vi.setSystemTime(Date.now() + minute);
    }
    vi.setSystemTime(Date.now() + 10 * minute);
    await send('worker.report', 'Choose?' + long, 'question', { kind: 'question' });
    const rounds = messages();
    expect(rounds).toHaveLength(3);
    expect(rounds.find((text) => text.includes('Choose?'))).toContain('z' + long);
  });
});
