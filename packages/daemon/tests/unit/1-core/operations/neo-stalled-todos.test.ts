import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import type { MessageHub } from '@hyperneo/shared';
import {
  type DaemonInternalEventMap,
  InternalEventBus,
} from '../../../../src/lib/internal-event-bus.ts';
import { createNeoService } from '../../helpers/neo-service.ts';
import type { SessionManager } from '../../../../src/lib/session/session-manager.ts';
import { createTestDb } from '../../../helpers/database.ts';

const hour = 3_600_000;
let db: Awaited<ReturnType<typeof createTestDb>>;
let service: ReturnType<typeof createNeoService>;
let events: InternalEventBus<DaemonInternalEventMap>;
let clock: number;
let now: ReturnType<typeof spyOn>;
beforeEach(async () => {
  db = await createTestDb();
  events = new InternalEventBus<DaemonInternalEventMap>();
  service = createNeoService(
    db,
    {} as SessionManager,
    { event: mock(() => {}) } as unknown as MessageHub,
    events
  );
  spyOn(service.todoRunner, 'refresh').mockResolvedValue(undefined);
  spyOn(service.sessionWatcher, 'watchSessions').mockResolvedValue(undefined);
  clock = 10 * hour;
  now = spyOn(Date, 'now').mockImplementation(() => clock);
  db.getDatabase()
    .prepare(`INSERT INTO sessions
    (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata)
    VALUES ('neo','Synthetic','general','/synthetic',?,?, 'active','{}','{}')`)
    .run(new Date(clock).toISOString(), new Date(clock).toISOString());
  service.repo.reserveBinding({ sessionId: 'neo', projectId: null, kind: 'neo' });
  service.todos.openMatter({
    id: 'ask',
    sessionId: 'neo',
    projectId: null,
    originMessageId: null,
    title: 'Busy ask',
    request: 'Synthetic',
    createdAt: clock,
  });
  add('busy', 'doing');
  service.todos.askQuestion(
    'unrelated',
    'ask',
    {
      text: 'Unrelated choice',
      kind: 'yesno',
      options: null,
      multiple: false,
      noLabel: 'No',
      yesLabel: 'Yes',
      confirm: null,
      document: null,
      replyTo: [],
      todoId: 'busy',
      artifacts: [],
    },
    clock
  );
});
afterEach(async () => {
  await service.dispose();
  now.mockRestore();
  db.close();
});
function add(id: string, state: 'doing' | 'blocked' = 'blocked') {
  const todo = service.todos.addTodo(
    id,
    'ask',
    { title: id, doneWhen: 'Done', check: null, instruction: null, named: null },
    clock
  );
  return service.todos.commitState(
    todo.id,
    state === 'blocked' ? { state, blockedBy: 'stalled', blockedReason: 'No progress' } : { state },
    clock,
    { state: 'no_opinion' }
  ).todo!;
}
function notes() {
  return (
    db
      .getDatabase()
      .prepare("SELECT payload FROM job_queue WHERE queue='mailbox' ORDER BY rowid")
      .all() as { payload: string }[]
  ).map((row) => JSON.parse(row.payload));
}

const stallRounds = () =>
  notes()
    .map((note) => String(note.message.message.content))
    .filter((text) => text.includes('## P3 · Stuck'));

test('the round owns stalls in a busy ask and hands the four-hour repeat to a clone', async () => {
  add('stuck');
  await service.sweepPacks();
  await service.sweepPacks();
  expect(stallRounds()).toHaveLength(1);
  expect(stallRounds()[0]).toContain('Todo "stuck" (stuck) is still stalled (told 0 times');
  expect(stallRounds()[0]).not.toContain('Todo "busy"');
  for (const status of ['processing', 'idle'])
    await events.publish('session.updated', {
      sessionId: 'neo',
      processingState: { status } as never,
    });

  clock += 4 * hour - 1;
  await service.refreshDriverWork();
  await service.sweepPacks();
  expect(notes()).toHaveLength(1);
  clock++;
  await service.sweepPacks();
  expect(notes()).toHaveLength(3);
  expect(String(notes()[1].message.message.content)).toMatch(
    /## P4[\s\S]*A clone is handling this: Todo "stuck" \(stuck\) is still stalled/
  );
  expect(String(notes()[2].message.message.content)).toMatch(
    /clone \(分身\)[\s\S]*did not finish[\s\S]*Todo "stuck" \(stuck\) is still stalled \(told 1 time/
  );
  clock += 4 * hour;
  await service.sweepPacks();
  expect(notes()).toHaveLength(3);
  expect(service.todos.getTodo('stuck')?.blockedBy).toBe('stalled');
});

test('stalls retain their own clocks and a changed blocker starts a new episode', async () => {
  add('first');
  await service.sweepPacks();
  clock += hour;
  add('second');
  await service.sweepPacks();
  expect(stallRounds()[1]).toContain('Todo "second" (second) is still stalled (told 0 times');
  expect(stallRounds()[1]).not.toContain('Todo "first"');

  service.todos.updateTodo(
    service.todos.getTodo('first')!,
    { blockedBy: 'environment', blockedReason: 'Synthetic DNS failure' },
    clock
  );
  await service.sweepPacks();
  expect(stallRounds()[2]).toContain('Synthetic DNS failure (told 0 times');
  expect(stallRounds()[2]).not.toContain('Todo "second"');
});

test('a card tied to the stalled todo covers it until the card closes', async () => {
  add('stuck');
  const card = service.todos.askQuestion(
    'stall-card',
    'ask',
    {
      text: 'What next?',
      kind: 'reply',
      options: null,
      multiple: false,
      noLabel: null,
      yesLabel: null,
      todoId: 'stuck',
      todos: ['stuck'],
    },
    clock
  );
  await service.sweepPacks();
  expect(notes()).toHaveLength(0);
  service.todos.retireQuestion(card, 'Resolved', null, clock);
  await service.sweepPacks();
  expect(stallRounds()).toHaveLength(1);
  expect(stallRounds()[0]).toContain('Todo "stuck" (stuck) is still stalled (told 0 times');
});
