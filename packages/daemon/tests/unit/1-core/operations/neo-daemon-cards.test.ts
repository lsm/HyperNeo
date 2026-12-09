import { createNeoStepSweep } from '../../helpers/neo-service.ts';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { neoStartRetryDue } from '../../../../src/lib/neo/daemon-cards.ts';
import { DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { openHumanCard } from '../../../../src/lib/neo/human-card.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const DAY = 24 * 60 * 60 * 1000;

describe('neoStartRetryDue', () => {
  test('the daemon retries a failed start twice, then stops', () => {
    expect([0, 1, 2, 3].map(neoStartRetryDue)).toEqual([true, true, false, false]);
  });
});

describe('the step sweep opens no card for check-only steps', () => {
  let db: Database;
  let gateway: DbGateway;
  let sweep: (now: number) => Promise<void>;
  let store: NeoAskTodoRepository;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    createCodingPackTables(db);
    gateway = new DbGateway(':memory:', db);
    store = new NeoAskTodoRepository(db);
    sweep = createNeoStepSweep(db, store, 'neo', {
      sessions: new NeoTodoSessionRepository(db),
      packs: () => [],
      limits: () => ({ running: 6, perGroup: 3 }),
      scan: async () => [],
      tell: async () => {},
      failed: (_event, error) => {
        throw error;
      },
    });
    db.prepare(
      "INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES ('neo','Neo','/tmp','2026-11-13T00:00:00Z','2026-11-13T00:00:00Z','active','{}','{}')"
    ).run();
    store.openMatter({
      id: 'ask',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'Wait for the merge',
      request: 'Wait for the merge',
      createdAt: 0,
    });
    store.addTodo(
      'check',
      'ask',
      {
        title: 'Merged',
        doneWhen: 'Merged',
        check: { pack: 'coding', kind: 'pr_merged', params: { urls: [] } },
        instruction: null,
        named: null,
      },
      0
    );
  });
  afterEach(async () => {
    await gateway.close();
    db.close();
  });
  const after = (id: string, dependsOn: string[], instruction: string | null = null) =>
    store.addTodo(
      id,
      'ask',
      {
        title: id,
        doneWhen: id,
        check: instruction ? null : { pack: 'core', kind: 'evidence', params: {} },
        instruction,
        named: null,
        dependsOn,
      },
      0
    );
  test('the sweep opens no card for a check-only todo, however long it waits', async () => {
    await sweep(1);
    await sweep(DAY * 2);
    expect(store.listQuestions('ask')).toEqual([]);
  });

  test('a check-only todo whose prerequisites are unfinished gets no card', async () => {
    after('build', [], 'Build it');
    after('sign', ['build']);
    await sweep(DAY * 2);
    expect(
      store.listQuestions('ask').filter((q) => q.state === 'open' && q.todos.includes('sign'))
    ).toEqual([]);
  });

  test('a check-only todo that already has a card gets no other card', async () => {
    openHumanCard(
      store,
      'asked',
      'ask',
      {
        text: 'Which branch?',
        kind: 'choice',
        options: ['main', 'dev'],
        multiple: false,
        noLabel: null,
        yesLabel: null,
        todos: ['check'],
        cause: null,
      },
      1
    );
    await sweep(DAY * 2);
    expect(store.listQuestions('ask').filter((q) => q.state === 'open')).toMatchObject([
      { id: 'asked' },
    ]);
  });
});
