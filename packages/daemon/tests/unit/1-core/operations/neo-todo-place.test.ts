import { describe, expect, test } from 'bun:test';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { neoWorkCounts, projectNeoMatterEntries } from '../../../../src/lib/neo/matter-entries.ts';
import { neoTodoStartRefusal } from '../../../../src/lib/neo/todo-start-gate.ts';
import { decideNeoTodoNudge } from '../../../../src/lib/neo/nudge.ts';
import {
  NEO_TODO_STALLED_CARD_TAIL,
  neoTodoCovered,
  neoTodoPlace,
} from '../../../../src/lib/neo/todo-state.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const card = (state: 'open' | 'answered' | 'retired', todos: string[]) => ({ state, todos });

describe('neoTodoPlace', () => {
  test('a live todo waits on the human exactly when an open card covers it', () => {
    const step = (state: NeoTodo['state'], patch: Partial<NeoTodo> = {}) => ({
      id: 'step',
      state,
      blockedBy: null,
      startedAt: null,
      ...patch,
    });
    const rows = [
      step('todo'),
      step('doing', { startedAt: 5 }),
      step('blocked', { blockedBy: 'check', startedAt: 5 }),
      step('blocked', { blockedBy: 'waiting' }),
      step('blocked', { blockedBy: 'waiting', startedAt: 5 }),
      step('done', { startedAt: 5 }),
      step('removed'),
    ];
    const places = (cards: ReturnType<typeof card>[]) =>
      rows.map((row) => neoTodoPlace(row, cards));
    expect(places([card('open', ['other', 'step'])])).toEqual([
      ...Array.from({ length: 5 }, () => 'waiting' as const),
      null,
      null,
    ]);
    expect(places([card('answered', ['step']), card('open', ['other']), card('open', [])])).toEqual(
      ['queued', 'running', null, null, null, null, null]
    );
  });
});

describe('todo place and nudge admission', () => {
  test('a started todo under an open stalled card waits in the list and is not nudged', () => {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    const store = new NeoAskTodoRepository(db);
    const sessions = new NeoTodoSessionRepository(db);
    store.openMatter({
      id: 'ask',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'ask',
      request: 'Synthetic request',
      createdAt: 1,
    });
    store.addTodo(
      'step',
      'ask',
      {
        title: 'step',
        doneWhen: 'Observed',
        check: null,
        instruction: 'Continue',
        named: null,
        approvedAt: 1,
      },
      1
    );
    const ref = { adapter: 'hyperneo', id: 'worker' };
    sessions.create('step', { verb: 'send', ref });
    sessions.recordRef('step', ref, 1);
    db.prepare("UPDATE neo_todos SET state = 'doing', started_at = 1 WHERE id = 'step'").run();
    store.askQuestion(
      'stalled',
      'ask',
      {
        text: `"step"${NEO_TODO_STALLED_CARD_TAIL}`,
        kind: 'reply',
        options: null,
        multiple: false,
        noLabel: null,
        yesLabel: null,
        todoId: 'step',
      },
      2
    );
    const read = () => {
      const step = store.getTodo('step')!;
      const snapshot = store.snapshot(undefined, 10, true);
      const facts = sessions.nudgeFacts(step.id)!;
      const nudge = decideNeoTodoNudge(
        facts,
        { status: 'stopped', lastActivityAt: 0 },
        21 * 60_000,
        true
      );
      return {
        place: neoTodoPlace(step, store.todoCards(step)),
        section: projectNeoMatterEntries(snapshot.matters, snapshot.facts, [])[0]?.state,
        nudged: !!nudge?.plan && sessions.claimNudge(facts, nudge.next),
      };
    };
    expect(read()).toEqual({ place: 'waiting', section: 'waiting', nudged: false });
    store.answerQuestion(store.getQuestion('stalled')!, 'Carry on', 'button', 3);
    expect(read()).toEqual({ place: 'running', section: 'doing', nudged: true });
    db.close();
  });
});

describe('projectNeoMatterEntries', () => {
  test('the sections, the counts and the runner agree on a child todo that a parent card covers', () => {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    const store = new NeoAskTodoRepository(db);
    const sessions = new NeoTodoSessionRepository(db);
    const open = (id: string, parentId?: string) =>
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
    open('parent');
    const child = open('child', 'parent');
    store.addTodo(
      'step',
      'child',
      {
        title: 'step',
        doneWhen: 'Observed',
        check: null,
        instruction: 'Continue',
        named: null,
        approvedAt: 1,
      },
      1
    );
    db.prepare('INSERT INTO neo_todo_sessions (todo_id, target) VALUES (?, ?)').run(
      'step',
      JSON.stringify({
        verb: 'start',
        adapter: 'hyperneo',
        place: { machine: 'local', name: 'Fixture', folder: '/synthetic' },
      })
    );
    const asked = store.askQuestion(
      'card',
      'parent',
      {
        text: 'Which release?',
        kind: 'reply',
        options: null,
        multiple: false,
        noLabel: null,
        yesLabel: null,
      },
      2
    );
    expect(asked.todos).toEqual(['step']);
    const read = () => {
      const { detail, ...rest } = facts();
      return { ...rest, detail: detail.state, detailCards: detail.questions.length };
    };
    const facts = () => {
      const snapshot = store.snapshot(undefined, 10, true);
      const step = store.getTodo('step')!;
      const detail = store.matterFacts({ matterId: 'child' });
      return {
        detail: projectNeoMatterEntries([detail.matter!], detail, [])[0],
        section: projectNeoMatterEntries(snapshot.matters, snapshot.facts, []).find(
          (entry) => entry.ask.id === 'child'
        )?.state,
        needsYou: neoWorkCounts(
          snapshot.openWork.todos,
          snapshot.openWork.questions,
          snapshot.openWork.awaitingNeo
        ).needsYou,
        place: neoTodoPlace(step, store.todoCards(step)),
        refused: neoTodoStartRefusal(
          step,
          store.listFamilyTodos('child'),
          store.gateQuestions(child)
        )?.split(':')[0],
        awaits: neoTodoCovered(step, store.todoCards(step)),
        queued: sessions.queueFacts().candidates.map((candidate) => candidate.id),
      };
    };
    expect(read()).toEqual({
      section: 'waiting',
      detail: 'waiting',
      detailCards: 0,
      needsYou: 2,
      place: 'waiting',
      refused: 'question_open',
      awaits: true,
      queued: [],
    });
    expect(store.updateTodo(store.getTodo('step')!, {}, 3).blockedBy).toBe('waiting');
    store.answerQuestion(store.getQuestion('card')!, 'The next one', 'button', 4);
    expect(read()).toEqual({
      section: 'todo',
      detail: 'todo',
      detailCards: 0,
      needsYou: 0,
      place: 'queued',
      refused: undefined,
      awaits: false,
      queued: ['step'],
    });
    expect(store.updateTodo(store.getTodo('step')!, {}, 5)).toMatchObject({
      state: 'todo',
      blockedBy: null,
    });
    expect(read()).toMatchObject({
      section: 'todo',
      detail: 'todo',
      place: 'queued',
      queued: ['step'],
    });
    db.close();
  });
});
