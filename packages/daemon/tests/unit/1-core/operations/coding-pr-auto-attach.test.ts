import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { recordWorkTurns } from '../../../../src/storage/repositories/work-turn-repository.ts';
import { neoRemainingKey } from '../../../../src/lib/neo/todo-remaining.ts';
import { neoPlanCheckReads } from '../../../../src/storage/repositories/neo-plan-check-worker.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import {
  CodingPrLedgerRepository,
  codingLedgerWrites,
} from '../../../../src/lib/neo/packs/coding/pr-ledger.ts';
import { ChangeRecorder } from '../../../../src/storage/db-gateway/db-op.ts';
import {
  CodingPrEventRepository,
  deliverCodingPrEvents,
} from '../../../../src/lib/neo/packs/coding/pr-events.ts';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';

const url = 'https://github.com/example/repo/pull/1';
const ref = { adapter: 'hyperneo', id: 'worker' };
let db: Database, todos: NeoAskTodoRepository, ledger: CodingPrLedgerRepository;
beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  createCodingPackTables(db);
  todos = new NeoAskTodoRepository(db);
  todos.openMatter({
    id: 'ask',
    sessionId: 'neo',
    projectId: null,
    originMessageId: null,
    title: 'Implement change',
    request: 'Open a PR',
    createdAt: 1,
  });
  ledger = new CodingPrLedgerRepository(db);
  db.prepare(
    `INSERT INTO pack_coding_pr_ledger (repo,number,title,branch,head,state,state_since,read_at,created_at) VALUES ('example/repo',1,'Change','work','head','waiting_review',1,1,105)`
  ).run();
  recordWorkTurns.run(
    db,
    {
      ref,
      turns: [
        {
          id: 'turn',
          startedAt: 100,
          endedAt: 110,
          ended: 'success',
          inputs: [],
          urls: [url],
          finalUrls: [url],
          complete: true,
          cursor: '{"seq":1}',
        },
      ],
    },
    undefined as never
  );
});
afterEach(() => db.close());
const add = (id: string, repo = 'github.com/example/repo', state: NeoTodo['state'] = 'doing') => {
  const todo = todos.addTodo(
    id,
    'ask',
    {
      title: id,
      check: { pack: 'coding', kind: 'pr_merged', params: { keep: true } },
      doneWhen: 'Merged',
      instruction: 'Implement',
      named: null,
      approvedAt: 1,
    },
    1,
    repo
  );
  const updated = todos.updateTodo(todo, { state, startedAt: 90 }, 2);
  new NeoTodoSessionRepository(db).bind(id, ref, 2);
  return updated;
};

test('the sole doing coding todo records its produced PR through addUrls', () => {
  add('owner');
  ledger.assignOwners(ledger.ownerFacts());
  expect(todos.getTodo('owner')!.check?.params).toEqual({ keep: true, urls: [url] });
  expect(todos.getTodo('owner')!.doneWhen).toBe('example/repo#1 merged');
  expect(new CodingPrEventRepository(db).route({ repo: 'example/repo', number: 1 }).owner).toEqual(
    ref
  );
  ledger.assignOwners(ledger.ownerFacts());
  expect(todos.getTodo('owner')!.check?.params.urls).toEqual([url]);
});

test('attaching a PR keeps the question its doer already answered', () => {
  const owner = add('owner');
  db.prepare("UPDATE neo_todos SET remaining_json = ? WHERE id = 'owner'").run(
    JSON.stringify({ asked: { key: neoRemainingKey(owner) } })
  );
  ledger.assignOwners(ledger.ownerFacts());
  expect(new neoPlanCheckReads.Repository(db).remaining('owner')!.remaining).toMatchObject({
    asked: { key: neoRemainingKey(todos.getTodo('owner')!) },
  });
});

test('a completed prior binding does not hide the sole active todo', () => {
  add('owner');
  const prior = add('prior');
  todos.updateTodo(prior, { state: 'done', finishedAt: 104 }, 104);
  ledger.assignOwners(ledger.ownerFacts());
  expect(todos.getTodo('owner')!.check?.params.urls).toEqual([url]);
  expect(new CodingPrEventRepository(db).route({ repo: 'example/repo', number: 1 }).owner).toEqual(
    ref
  );
});

test.each([
  'two doing todos',
  'another repository',
  'already named',
  'non-coding',
  'finished',
  'historical PR',
  'shown-only PR',
  'merged PR',
  'closed PR',
])('does not attach with %s', (scenario) => {
  const owner = add(
    'owner',
    scenario === 'another repository' ? 'github.com/example/other' : undefined
  );
  if (scenario === 'two doing todos') add('second');
  if (scenario === 'already named') {
    const other = add('named');
    todos.updateTodo(
      other,
      { state: 'blocked', check: { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } } },
      3
    );
  }
  if (scenario === 'non-coding')
    todos.updateTodo(owner, { check: { pack: 'core', kind: 'evidence', params: {} } }, 3);
  if (scenario === 'merged PR' || scenario === 'closed PR')
    db.prepare('UPDATE pack_coding_pr_ledger SET state = ?').run(
      scenario === 'merged PR' ? 'merged' : 'closed'
    );
  if (scenario === 'shown-only PR') db.prepare("UPDATE work_turns SET final_urls = '[]'").run();
  if (scenario === 'historical PR') todos.updateTodo(owner, { startedAt: 120 }, 3);
  if (scenario === 'finished') todos.updateTodo(owner, { state: 'done', finishedAt: 100 }, 3);
  ledger.assignOwners(ledger.ownerFacts());
  expect(todos.getTodo('owner')!.check?.params.urls).toBeUndefined();
});

test('merge confirmation for the attached PR is delivered to the worker', async () => {
  add('owner');
  ledger.assignOwners(ledger.ownerFacts());
  expect(todos.getTodo('owner')!.check?.params.urls).toEqual([url]);
  const event = {
    repo: 'example/repo',
    number: 1,
    title: 'Change',
    branch: 'work',
    head: 'head',
    state: 'merged',
    from: 'waiting_review',
    closedAt: 200,
  };
  db.prepare(
    'UPDATE pack_coding_pr_ledger SET state = ?, closed_at = ?, terminal_event_json = ?'
  ).run('merged', 200, JSON.stringify(event));
  const deliveries: { ref: unknown; text: string }[] = [];
  let wakes = 0;
  await deliverCodingPrEvents(new CodingPrEventRepository(db), [], {
    host: 'github.com',
    tell: async (target, _key, text) => {
      deliveries.push({ ref: target, text });
      return true;
    },
    wake: async () => {
      wakes++;
      return true;
    },
  });
  expect(deliveries).toEqual([{ ref, text: expect.stringContaining('was merged') }]);
  expect(wakes).toBe(0);
});

test('attachment announces the todo and ask changes through the existing writer', () => {
  add('owner');
  const changes = new ChangeRecorder();
  codingLedgerWrites.run(db, { method: 'assignOwners', args: [ledger.ownerFacts()] }, changes);
  expect(changes.changes.map(({ table }) => table)).toContain('neo_todos');
  expect(changes.changes.map(({ table }) => table)).toContain('neo_matters');
});

test('owners are saved without reading worker turns again', () => {
  add('owner');
  const facts = ledger.ownerFacts();
  db.exec('DELETE FROM work_turns; DELETE FROM work_turn_urls');
  ledger.assignOwners(facts);
  expect(todos.getTodo('owner')!.check?.params.urls).toEqual([url]);
  expect(db.prepare('SELECT owner FROM pack_coding_pr_ledger').get()).toEqual({
    owner: JSON.stringify(ref),
  });
});

test('a PR claimed or closed after the read is not attached', () => {
  add('owner');
  const facts = ledger.ownerFacts();
  db.prepare("UPDATE pack_coding_pr_ledger SET state = 'closed'").run();
  ledger.assignOwners(facts);
  expect(todos.getTodo('owner')!.check?.params.urls).toBeUndefined();
  db.prepare("UPDATE pack_coding_pr_ledger SET state = 'waiting_review'").run();
  todos.updateTodo(
    add('other'),
    { state: 'blocked', check: { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } } },
    3
  );
  ledger.assignOwners(facts);
  expect(todos.getTodo('owner')!.check?.params.urls).toBeUndefined();
});

test('finding a PR owner loads only the turns that were running when it opened', () => {
  add('owner');
  const turn = (id: string, startedAt: number, finalUrls: string[] = []) => ({
    id,
    startedAt,
    endedAt: startedAt + 5,
    ended: 'success',
    inputs: [],
    urls: [url],
    finalUrls,
    complete: true,
    cursor: JSON.stringify({ seq: startedAt }),
  });
  for (const [id, turns] of [
    ['worker', [turn('before', 90), turn('after', 120)]],
    ['reviewer', [turn('review', 130, [url])]],
  ] as const)
    recordWorkTurns.run(
      db,
      { ref: { adapter: 'hyperneo', id }, turns: [...turns] },
      undefined as never
    );
  const loaded: string[] = [];
  const counted = Object.assign(Object.create(db), {
    prepare: (sql: string) => {
      const statement = db.prepare(sql);
      if (!sql.includes('work_turn_urls')) return statement;
      return {
        all: (...args: never[]) => {
          const rows = statement.all(...args) as { id: string }[];
          loaded.push(...rows.map(({ id }) => id));
          return rows;
        },
      };
    },
  });
  expect(new CodingPrLedgerRepository(counted).ownerFacts()).toMatchObject([
    { url, placed: { state: 'placed', session: ref }, producer: ref },
  ]);
  expect(loaded).toEqual(['turn']);
});

test.each([
  ['plain text', 'text', undefined],
  ['one pull request', url, 'worker'],
  ['null', null, undefined],
  ['a number', 7, undefined],
  ['an object', { first: url }, 'worker'],
])('a todo whose urls parameter is %s does not stop owner facts', (_name, urls, owner) => {
  const ref = JSON.stringify({ adapter: 'hyperneo', id: 'worker' });
  todos.addTodo(
    'odd',
    'ask',
    {
      title: 'odd',
      check: { pack: 'coding', kind: 'pr_approved', params: { url, urls } },
      doneWhen: 'Approved',
      instruction: 'Review',
      named: null,
    },
    1
  );
  new NeoTodoSessionRepository(db).create('odd', { verb: 'start', adapter: 'hyperneo' });
  db.prepare('UPDATE neo_todo_sessions SET ref = ? WHERE todo_id = ?').run(ref, 'odd');
  expect(ledger.ownerFacts().map(({ named }) => named)).toEqual([owner && ref]);
});

test('unstarted todos naming one PR resolve ties by worker reference, not creation order', () => {
  const named = (id: string) => JSON.stringify({ adapter: 'hyperneo', id });
  for (const [id, worker] of [
    ['first', 'worker-z'],
    ['second', 'worker-a'],
    ['third', 'worker-m'],
  ]) {
    todos.addTodo(
      id,
      'ask',
      {
        title: id,
        check: { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } },
        doneWhen: 'Merged',
        instruction: 'Implement',
        named: null,
      },
      1
    );
    new NeoTodoSessionRepository(db).create(id, { verb: 'start', adapter: 'hyperneo' });
    db.prepare('UPDATE neo_todo_sessions SET ref = ? WHERE todo_id = ?').run(named(worker), id);
  }
  expect(ledger.ownerFacts()).toMatchObject([{ named: named('worker-z') }]);
});

test('a PR with no known opening time keeps an unknown owner', () => {
  add('owner');
  db.exec('UPDATE pack_coding_pr_ledger SET created_at = NULL');
  expect(ledger.ownerFacts()).toMatchObject([{ placed: { state: 'unknown' }, producer: null }]);
});
