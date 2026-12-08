import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { NEO_ATTENTION_KINDS } from '../../../../src/lib/neo/attention/decide.ts';
import { createNeoAttentionSweep } from '../../../../src/lib/neo/attention/sweep.ts';
import {
  createNeoAttention,
  neoAttentionDelivery,
} from '../../../../src/lib/neo/attention/tell.ts';
import { neoTurnEffects } from '../../../../src/lib/neo/attention/turn-beat.ts';
import type { NeoPack } from '../../../../src/lib/neo/pack-contract.ts';
import {
  CODING_ATTENTION_KINDS,
  scanCodingIdleOpenPrs,
} from '../../../../src/lib/neo/packs/coding/attention.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { CodingTodoPrRepository } from '../../../../src/lib/neo/packs/coding/todo-prs.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const HOUR = 3_600_000;
const T0 = 1_000_000;
const ROOT = 'neo:root';
const URL = 'https://github.com/acme/app/pull/7';
const ref = { adapter: 'hyperneo', id: 'worker-1' };
const LINE =
  'Todo "Ship it" (todo-1) has an idle worker and an open pull request: https://github.com/acme/app/pull/7 (failing CI). Continue its worker if the pull request needs work; otherwise it waits on review, CI or the merge.';

describe('coding.idle_with_open_pr through the Neo attention sweep', () => {
  let db: Database;
  let store: NeoAskTodoRepository;
  let sessions: NeoTodoSessionRepository;
  let sweep: (now: number) => Promise<void>;

  const told = (kind: 'neo.turn_list' | 'coding.idle_with_open_pr') =>
    (
      db
        .prepare(
          "SELECT payload FROM job_queue WHERE queue = 'neo_notes' AND json_extract(payload, '$.neoAttention.kind') = ?"
        )
        .all(kind) as {
        payload: string;
      }[]
    ).map((row) => String(JSON.parse(row.payload).message.message.content));
  const live = (todoId: string, status: string, since = T0) =>
    sessions.recordNudge(todoId, { since, nudges: 0, live: status });
  const ledger = (state: string, since: number, closedAt: number | null = null) =>
    db
      .prepare(
        `INSERT INTO pack_coding_pr_ledger
           (repo, number, title, branch, head, state, state_since, closed_at, read_at)
         VALUES ('acme/app', 7, 'Ship it', 'ship', 'abc1234', ?, ?, ?, ?)
         ON CONFLICT(repo, number) DO UPDATE SET state = excluded.state,
           state_since = excluded.state_since, closed_at = excluded.closed_at`
      )
      .run(state, since, closedAt, since);

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    createCodingPackTables(db, T0);
    store = new NeoAskTodoRepository(db);
    sessions = new NeoTodoSessionRepository(db);
    const prs = new CodingTodoPrRepository(db);
    store.openMatter({
      id: 'ask-1',
      title: 'Cache layer',
      request: 'Build the cache layer',
      sessionId: ROOT,
      projectId: null,
      originMessageId: null,
      createdAt: T0,
    });
    const todo: NeoTodo = store.addTodo(
      'todo-1',
      'ask-1',
      {
        title: 'Ship it',
        doneWhen: 'Merged',
        check: null,
        named: null,
        instruction: 'Ship the change.',
        approvedAt: T0,
        dependsOn: [],
      },
      T0
    );
    sessions.create(todo.id, { verb: 'send', ref });
    sessions.recordRef(todo.id, ref, T0);
    store.updateTodo(todo, { state: 'doing', startedAt: T0 }, T0);
    live(todo.id, 'done');
    prs.record(todo.id, [{ url: URL, state: 'OPEN' } as never], T0);
    ledger('waiting_review', T0);
    const packs = [
      {
        id: 'coding',
        todos: { waiting: (todos: NeoTodo[]) => prs.readWaiting(todos.map((item) => item.id)) },
        attention: { kinds: CODING_ATTENTION_KINDS, scan: scanCodingIdleOpenPrs(prs) },
      } as never as NeoPack,
    ];
    sweep = createNeoAttentionSweep({
      sessions,
      packs: () => packs,
      limits: () => ({ running: 6, perGroup: 3 }),
      scan: (now, waiting) =>
        Promise.all(packs.map((pack) => pack.attention?.scan?.(now, waiting) ?? [])).then((lists) =>
          lists.flat()
        ),
      tell: createNeoAttention({
        kinds: () => [...NEO_ATTENTION_KINDS, ...CODING_ATTENTION_KINDS],
        read: () => ({ covered: false, latestReportAt: null }),
        ...neoAttentionDelivery(db, () => ROOT),
        dropped: () => {},
      }),
      failed: (_event, error) => {
        throw error;
      },
      turns: neoTurnEffects(store, gatewayFor(db).run.bind(gatewayFor(db))),
    });
  });
  afterEach(() => db.close());

  test('an idle worker with failing CI is one digest line, and one more after 4 hours', async () => {
    ledger('failing', T0);
    for (const hours of [0, 0.5, 1, 3.9]) await sweep(T0 + hours * HOUR);
    expect(told('coding.idle_with_open_pr')).toEqual([LINE]);
    for (const hours of [4, 5, 24]) await sweep(T0 + hours * HOUR);
    expect(told('coding.idle_with_open_pr')).toEqual([LINE, LINE]);
    expect(told('neo.turn_list')).toEqual([]);
  });

  test('a pull request waiting on a human goes back to Neo instead of the pack', async () => {
    ledger('waiting_human', T0);
    await sweep(T0 + HOUR);
    expect(told('coding.idle_with_open_pr')).toEqual([]);
    expect(told('neo.turn_list')).toEqual([expect.stringContaining('- Todo "Ship it" (todo-1):')]);
  });

  test('a pull request whose nudges are spent goes back to Neo', async () => {
    ledger('failing', T0);
    db.prepare('UPDATE pack_coding_pr_ledger SET nudges = 3').run();
    await sweep(T0 + HOUR);
    expect(told('neo.turn_list')).toEqual([expect.stringContaining('- Todo "Ship it" (todo-1):')]);
  });

  test('a pull request the ledger does not track goes back to Neo', async () => {
    db.prepare('DELETE FROM pack_coding_pr_ledger').run();
    await sweep(T0 + HOUR);
    expect(told('neo.turn_list')).toEqual([expect.stringContaining('- Todo "Ship it" (todo-1):')]);
  });

  test('a running worker is no message', async () => {
    live('todo-1', 'running');
    await sweep(T0);
    expect([told('coding.idle_with_open_pr'), told('neo.turn_list')]).toEqual([[], []]);
  });

  test.each(['waiting_review', 'waiting_ci', 'approved_pending'])(
    'an idle worker with a pull request in %s stays quiet past its old reminder budget',
    async (state) => {
      ledger(state, T0);
      await sweep(T0);
      db.prepare('UPDATE pack_coding_pr_ledger SET nudges = 3').run();
      await sweep(T0 + 4 * HOUR);
      expect([told('coding.idle_with_open_pr'), told('neo.turn_list')]).toEqual([[], []]);
      ledger('failing', T0 + 5 * HOUR);
      db.prepare('UPDATE pack_coding_pr_ledger SET nudges = 0').run();
      await sweep(T0 + 5 * HOUR);
      expect(told('coding.idle_with_open_pr')).toEqual([LINE]);
    }
  );

  test('a merged pull request is no message', async () => {
    ledger('merged', T0, T0);
    new CodingTodoPrRepository(db).record('todo-1', [{ url: URL, state: 'MERGED' } as never], T0);
    await sweep(T0);
    await sweep(T0 + 4 * HOUR);
    expect(told('coding.idle_with_open_pr')).toEqual([]);
  });

  test('a pull request on another host never borrows the ledger state of the same number', async () => {
    const other = 'https://git.example.com/acme/app/pull/7';
    ledger('failing', T0);
    new CodingTodoPrRepository(db).record(
      'todo-1',
      [{ url: URL, state: 'OPEN' } as never, { url: other, state: 'OPEN' } as never],
      T0
    );
    await sweep(T0);
    expect(told('coding.idle_with_open_pr')).toEqual([LINE]);
  });
});
