import { describe, expect, test } from 'bun:test';
import { requireNeoTodoCardsAnswered } from '../../../../../src/lib/neo/todo-operations.ts';
import { neoTodoStartRefusal } from '../../../../../src/lib/neo/todo-start-gate.ts';
import { NeoAskTodoRepository } from '../../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { createTables, runMigrations } from '../../../../../src/storage/schema/index.ts';
import { runMigration502 } from '../../../../../src/storage/schema/m502-neo-question-todos.ts';
import { Database } from '../../../../../src/storage/sqlite-compat.ts';

const lists = (db: Database) =>
  Object.fromEntries(
    (
      db.prepare('SELECT id, todos FROM neo_questions').all() as { id: string; todos: string }[]
    ).map((row) => [row.id, (JSON.parse(row.todos) as string[]).sort()])
  );

const draft = {
  text: 'Which release?',
  kind: 'reply' as const,
  options: null,
  multiple: false,
  noLabel: null,
  yesLabel: null,
};

function world() {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const store = new NeoAskTodoRepository(db);
  const ask = (id: string, parentId?: string) =>
    store.openMatter({
      id,
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: id,
      request: 'Synthetic request',
      createdAt: 1,
      ...(parentId ? { parentId } : {}),
    });
  const step = (id: string, askId: string) =>
    store.addTodo(
      id,
      askId,
      {
        title: id,
        doneWhen: 'Observed',
        check: null,
        instruction: 'Continue',
        named: null,
        approvedAt: 1,
      },
      1
    );
  return { db, store, ask, step };
}

describe('runMigration502', () => {
  test('lists the todos each card covers and is safe to run twice', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE neo_asks (id TEXT PRIMARY KEY, parent_id TEXT);
      CREATE TABLE neo_todos (id TEXT PRIMARY KEY, ask_id TEXT, state TEXT, blocked_by TEXT,
        started_at INTEGER);
      CREATE TABLE neo_questions (id TEXT PRIMARY KEY, ask_id TEXT, kind TEXT, state TEXT,
        todo_id TEXT, start_todos TEXT);
      INSERT INTO neo_asks VALUES ('ask', NULL), ('child', 'ask'), ('other', NULL);
      INSERT INTO neo_todos VALUES
        ('waiting', 'ask', 'todo', NULL, NULL),
        ('held', 'ask', 'blocked', 'held', NULL),
        ('asked', 'ask', 'blocked', 'question', 5),
        ('running', 'ask', 'doing', NULL, 5),
        ('stuck', 'ask', 'blocked', 'check', 5),
        ('finished', 'ask', 'done', NULL, 5),
        ('child-step', 'child', 'todo', NULL, NULL),
        ('elsewhere', 'other', 'todo', NULL, NULL);
      INSERT INTO neo_questions VALUES
        ('start', 'ask', 'start', 'open', NULL, '["waiting","held"]'),
        ('one', 'ask', 'reply', 'open', 'running', NULL),
        ('whole', 'ask', 'reply', 'open', NULL, NULL),
        ('answered', 'ask', 'reply', 'answered', NULL, NULL),
        ('child-card', 'child', 'reply', 'open', NULL, NULL);
    `);
    runMigration502(db);
    runMigration502(db);
    expect(lists(db)).toEqual({
      start: ['held', 'waiting'],
      one: ['running'],
      whole: ['asked', 'child-step', 'held', 'waiting'],
      answered: [],
      'child-card': ['child-step'],
    });
    db.close();
  });

  test('an approved todo under an open ask-level question is still held after the switch', () => {
    const { db, store, ask, step } = world();
    const home = ask('ask');
    step('approved', 'ask');
    store.askQuestion('legacy', 'ask', draft, 2);
    db.exec(`
      CREATE TEMP VIEW neo_asks AS SELECT id, parent_id FROM main.neo_matters;
      CREATE TEMP VIEW neo_todos AS SELECT *, matter_id AS ask_id FROM main.neo_todos;
      CREATE TEMP TABLE neo_questions AS
        SELECT *, CAST(NULL AS TEXT) AS start_todos FROM main.neo_questions;
      ALTER TABLE temp.neo_questions DROP COLUMN todos;
      ALTER TABLE temp.neo_questions RENAME COLUMN matter_id TO ask_id;
    `);
    runMigration502(db);
    db.exec(`
      ALTER TABLE temp.neo_questions RENAME COLUMN ask_id TO matter_id;
      DROP VIEW temp.neo_todos;
    `);
    expect(store.getQuestion('legacy')?.todos).toEqual(['approved']);
    expect(
      neoTodoStartRefusal(
        store.getTodo('approved')!,
        store.listFamilyTodos('ask'),
        store.gateQuestions(home)
      )
    ).toContain('question_open');
    db.close();
  });
});

describe('NeoAskTodoRepository.askQuestion', () => {
  test('a card opened without a todo lists the unstarted todos it holds, child asks included', () => {
    const { db, store, ask, step } = world();
    ask('ask');
    ask('child', 'ask');
    step('waiting', 'ask');
    step('child-step', 'child');
    store.claimStart(step('running', 'ask'), 2);
    expect(store.askQuestion('whole', 'ask', draft, 3).todos.sort()).toEqual([
      'child-step',
      'waiting',
    ]);
    db.close();
  });

  test('a card for one todo lists that todo', () => {
    const { db, store, ask, step } = world();
    ask('ask');
    step('first', 'ask');
    step('second', 'ask');
    expect(store.askQuestion('one', 'ask', { ...draft, todoId: 'second' }, 3).todos).toEqual([
      'second',
    ]);
    db.close();
  });
});

describe('NeoAskTodoRepository.retireCheckedQuestion', () => {
  test('a passing todo check retires the card that targets the todo, not a card that only holds it', () => {
    const { db, store, ask } = world();
    ask('ask');
    const check = { pack: 'core', kind: 'evidence', params: { path: '/synthetic/seen' } };
    store.addTodo(
      'only',
      'ask',
      { title: 'only', doneWhen: 'Seen', check, instruction: 'Continue', named: null },
      1
    );
    store.askQuestion('targeted', 'ask', { ...draft, todoId: 'only' }, 2);
    store.askQuestion('whole', 'ask', draft, 3);
    expect(store.getQuestion('targeted')?.todos).toEqual(['only']);
    expect(store.getQuestion('whole')?.todos).toEqual(['only']);
    expect(
      Object.fromEntries(
        store.openQuestionChecks().map(({ question, todo }) => [question.id, todo?.id ?? null])
      )
    ).toEqual({ targeted: 'only', whole: null });
    expect(store.retireCheckedQuestion(store.getQuestion('whole')!, check, 'Seen', 4)).toBeNull();
    expect(
      store.retireCheckedQuestion(store.getQuestion('targeted')!, check, 'Seen', 4)?.state
    ).toBe('retired');
    expect(store.getQuestion('whole')?.state).toBe('open');
    db.close();
  });
});

describe('requireNeoTodoCardsAnswered', () => {
  test('a card with no todo of its own, like a rule or preference card, does not stop its one held todo from being marked done', () => {
    const { db, store, ask, step } = world();
    ask('ask');
    const only = step('only', 'ask');
    const whole = store.askQuestion('whole', 'ask', draft, 2);
    const targeted = store.askQuestion('targeted', 'ask', { ...draft, todoId: 'only' }, 3);
    expect(whole.todos).toEqual(['only']);
    const plan = { todo: only, patch: { state: 'done' as const } };
    expect(requireNeoTodoCardsAnswered(plan, [whole])).toEqual({ value: plan });
    expect(requireNeoTodoCardsAnswered(plan, [whole, targeted])).toEqual({
      reason: {
        ok: false,
        reason: 'card_unanswered: card targeted is still waiting for the human.',
      },
    });
    db.close();
  });
});
