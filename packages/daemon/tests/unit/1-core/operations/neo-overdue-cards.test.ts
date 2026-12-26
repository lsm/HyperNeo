import type { JobHandler } from '../../../../src/storage/job-queue-processor.ts';
import { NEO_ANSWER_JOB } from '../../../../src/storage/repositories/neo-question-answer-repository.ts';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { MessageHub } from '@hyperneo/shared';
import type { NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import {
  type DaemonInternalEventMap,
  InternalEventBus,
} from '../../../../src/lib/internal-event-bus.ts';
import { previewNeoAnsweredCard } from '../../../../src/lib/neo/answered-cards.ts';
import { neoTurnEffects, planNeoStuckCards } from '../../../../src/lib/neo/attention/turn-beat.ts';
import type { NeoTurnEntry } from '../../../../src/lib/neo/attention/turn-list.ts';
import { neoDerivedId } from '../../../../src/lib/neo/derived-id.ts';
import { neoSystemCardCodes } from '../../../../src/lib/neo/system-cards.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';
import type { SessionManager } from '../../../../src/lib/session/session-manager.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { createTestDb, createTestSession } from '../../../helpers/database.ts';
import { createNeoOperations, createNeoService } from '../../helpers/neo-service.ts';

const ROOT = 'neo:10000000-0000-4000-8000-000000000003';
const NEO = 'Let Neo handle it now';
const DONE = 'Done, continue';
const MESSAGE = '10000000-0000-4000-8000-000000000004';
const MESSAGE_CARD = neoDerivedId(`neo-message-turn-overdue:${ROOT}:${MESSAGE}`);
const stuck: NeoTurnEntry = { id: 'step', title: 'Ship it', since: 10, reason: 'failed' };
const finished: NeoTurnEntry = {
  id: 'ask',
  askId: 'ask',
  title: 'Cache layer',
  since: 10,
  reason: 'ask_finished',
};
const message: NeoTurnEntry = {
  id: MESSAGE,
  sessionId: ROOT,
  title: 'Is the cache ready?',
  since: 10,
  reason: 'message_unanswered',
};
const neoLine = { code: 'question.overdueNeo', params: {} };

describe('the one-day cards', () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  let service: ReturnType<typeof createNeoService>;
  let told: string[];

  beforeEach(async () => {
    db = await createTestDb();
    await db.createSession(createTestSession(ROOT));
    service = createNeoService(
      db,
      {} as SessionManager,
      { event: mock(() => {}) } as unknown as MessageHub,
      new InternalEventBus<DaemonInternalEventMap>()
    );
    told = [];
    service.deliverForward = async (_to, _id, note) => {
      told.push(String(note));
    };
    service.repo.reserveBinding({ sessionId: ROOT, kind: 'neo', projectId: null });
    service.todos.openMatter({
      id: 'ask',
      projectId: null,
      sessionId: ROOT,
      originMessageId: null,
      title: 'Cache layer',
      request: 'Build the cache layer',
      createdAt: 1,
    });
    addStep('step', 'Ship it', 1);
  });
  afterEach(() => {
    service.dispose();
    db.close();
  });

  const addStep = (id: string, title: string, at: number, dependsOn: string[] = []) =>
    service.todos.addTodo(
      id,
      'ask',
      { title, doneWhen: 'Shipped', check: null, named: null, instruction: 'Go', dependsOn },
      at
    );
  const blockOnHuman = (at: number) => {
    const worker = { adapter: 'hyperneo', id: 'worker' };
    service.todoSessions.create('step', { verb: 'send', ref: worker });
    service.todoSessions.recordRef('step', worker, 1);
    const blocked = service.todos.updateTodo(
      service.todos.getTodo('step')!,
      { report: 'I tried twice.\nBlocked (needs_human): sign in to the registry.' },
      at
    );
    service.todoSessions.recordNudge('step', {
      since: at,
      nudges: 0,
      blockerReport: { id: 'report', dispatchId: 'sent', at, triagedAt: blocked.updatedAt },
    });
    return blocked;
  };
  const finishStep = (at: number) =>
    service.todos.updateTodo(service.todos.getTodo('step')!, { state: 'done', finishedAt: at }, at);
  const open = (entry: NeoTurnEntry) => {
    const gateway = gatewayFor(db.getDatabase());
    const turns = neoTurnEffects(
      service.todos,
      gateway.run.bind(gateway),
      {
        posted: () => false,
        post: async () => true,
      },
      service.todoSessions
    );
    for (const due of planNeoStuckCards([entry], turns.cards([entry])).open)
      turns.escalate(due, 20);
  };
  test.each([
    { name: 'the one-day card', open: 'daemon' },
    { name: "Neo's own card", open: 'neo' },
  ])('$name for a worker waiting on the human opens its session', async ({ open: by }) => {
    await db.createSession(createTestSession('worker'));
    blockOnHuman(5);
    if (by === 'daemon') {
      const gateway = gatewayFor(db.getDatabase());
      const turns = neoTurnEffects(
        service.todos,
        gateway.run.bind(gateway),
        { posted: () => false, post: async () => true },
        service.todoSessions,
        (todoId) => service.waitingSource(todoId)
      );
      await turns.escalate({ ...stuck, reason: 'idle_worker' }, 20);
    } else {
      const result = await invokeOperation(
        createOperationRegistry(createNeoOperations(service)),
        'neo.question.ask',
        {
          askId: 'ask',
          todoId: 'step',
          kind: 'choice',
          text: 'Sign in to the registry in the session',
          options: ['Signed in, continue'],
          retireWhen: { pack: 'core', kind: 'evidence', params: { path: '/never' } },
        },
        { source: 'mcp', role: 'neo', sessionId: ROOT }
      );
      expect(result).toMatchObject({ kind: 'completed', value: { ok: true } });
    }

    expect(cards(stuck)).toMatchObject([
      { sourceSession: { adapter: 'hyperneo', id: 'worker', link: '/session/worker' } },
    ]);
  });

  const cards = (entry: NeoTurnEntry): NeoQuestion[] => {
    if (entry.reason !== 'message_unanswered') return service.todos.listQuestions('ask');
    const card = service.todos.getQuestion(MESSAGE_CARD);
    return card ? [card] : [];
  };
  const answer = async (questionId: string, value: string) => {
    let deliver!: JobHandler;
    const result = await invokeOperation(
      createOperationRegistry(
        createNeoOperations(service, (handler) => {
          deliver = handler;
        })
      ),
      'neo.question.answer',
      { questionId, answer: value },
      { source: 'rpc', principal: 'local' }
    );
    const jobs = db.getJobQueueRepo();
    const [job] = jobs.dequeue(NEO_ANSWER_JOB);
    await deliver(job);
    jobs.complete(job.id);
    return result;
  };
  const codes = (card: NeoQuestion) => neoSystemCardCodes(card, []);

  test.each([
    {
      name: 'a stuck step',
      entry: stuck,
      cause: 'neo_turn_overdue',
      text: '"Ship it" has not moved for a day; it failed; let Neo take it up now',
      textCodes: [
        { code: 'question.overdueStep', params: { title: 'Ship it' } },
        { code: 'question.stuck.failed', params: {} },
        neoLine,
      ],
      instruction: 'Move todo step now',
    },
    {
      name: 'a step whose folder still holds files',
      entry: { ...stuck, reason: 'worktree' as const },
      cause: 'neo_turn_overdue',
      text: '"Ship it" has not moved for a day; its worker\'s folder still holds unfinished files; let Neo take it up now',
      textCodes: [
        { code: 'question.overdueStep', params: { title: 'Ship it' } },
        { code: 'question.stuck.worktree', params: {} },
        neoLine,
      ],
      instruction: 'Move todo step now',
    },
    {
      name: 'a finished matter nobody closed',
      entry: finished,
      cause: 'neo_ask_turn_overdue',
      text: 'Every step of "Cache layer" is finished, but nobody has closed it for a day; let Neo take it up now',
      textCodes: [{ code: 'question.overdueMatter', params: { title: 'Cache layer' } }, neoLine],
      instruction: 'neo.matter.settle',
    },
    {
      name: 'an unanswered message',
      entry: message,
      cause: 'neo_message_turn_overdue',
      text: 'Neo has not followed up on "Is the cache ready?" for a day; let Neo take it up now',
      textCodes: [
        { code: 'question.overdueMessage', params: { title: 'Is the cache ready?' } },
        neoLine,
      ],
      instruction: `message ${MESSAGE}`,
    },
  ])('$name opens one coded button card, and its button hands Neo that item', async (row) => {
    const { entry, cause, text, textCodes, instruction } = row;
    open(entry);
    open(entry);
    expect(cards(entry)).toHaveLength(1);
    const [card] = cards(entry);
    expect(card).toMatchObject({
      cause,
      text,
      kind: 'choice',
      options: [NEO],
      subject: { params: { id: entry.id } },
      state: 'open',
    });
    expect(codes(card)).toEqual({
      textCodes: [...textCodes],
      optionCodes: [{ code: 'question.overdueNeoPress', params: {} }],
    });

    expect(await answer(card.id, NEO)).toMatchObject({ value: { ok: true } });
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(instruction);
    expect(cards(entry)[0]).toMatchObject({
      state: 'answered',
      answeredBy: 'button',
      answer: [NEO],
    });
    open(entry);
    expect(cards(entry)).toHaveLength(1);
  });

  test('a finished step with no next step names that gap and its matter', async () => {
    open({ ...finished, id: 'step', title: 'Ship it', reason: 'follow_up_missing' });
    const [card] = cards(finished);
    expect(card).toMatchObject({
      cause: 'neo_ask_turn_overdue',
      subject: { params: { id: 'ask' } },
      text: '"Ship it" is finished, but its next step has been missing for a day; let Neo take it up now',
    });
    await answer(card.id, NEO);
    expect(told[0]).toContain('matter ask');
  });

  test('a step waiting for the human says what is needed, and Done sends its worker on', async () => {
    blockOnHuman(5);
    service.todoSessions.recordFollowAnchor('step', 5);
    open({ ...stuck, reason: 'idle_worker' });
    const [card] = cards(stuck);
    expect(card).toMatchObject({
      text: '"Ship it" has not moved for a day; its worker needs you; sign in to the registry; do that, then let the work continue',
      options: [DONE],
    });
    expect(codes(card)).toEqual({
      textCodes: [
        { code: 'question.overdueStep', params: { title: 'Ship it' } },
        { code: 'question.stuck.needs_you', params: {} },
        { code: 'question.stuckDetail', params: { detail: 'sign in to the registry' } },
        { code: 'question.overdueDone', params: {} },
      ],
      optionCodes: [{ code: 'question.overdueDonePress', params: {} }],
    });
    await answer(card.id, DONE);
    expect(told[0]).toContain('todo step');
    expect(told[0]).toContain('neo.todo.continue');
  });

  test('a step whose worker has replied since no longer says it needs the human', () => {
    const { report } = blockOnHuman(5);
    service.todos.updateTodo(
      service.todos.getTodo('step')!,
      { report: `Signed in, the release is building.\n\n${report}` },
      8
    );
    service.todoSessions.recordFollowAnchor('step', 8);
    open({ ...stuck, reason: 'idle_worker' });
    expect(cards(stuck)[0]).toMatchObject({
      text: '"Ship it" has not moved for a day; its worker stopped and nothing is running; let Neo take it up now',
      options: [NEO],
    });
  });

  test('a machine problem is shown in its worker words and stays with Neo', () => {
    service.todos.updateTodo(
      service.todos.getTodo('step')!,
      { state: 'blocked', blockedBy: 'environment', blockedReason: 'the registry\n is down.' },
      5
    );
    open({ ...stuck, reason: 'environment' });
    expect(cards(stuck)[0]).toMatchObject({
      text: '"Ship it" has not moved for a day; its worker hit a problem on the machine; the registry is down; let Neo take it up now',
      options: [NEO],
    });
  });

  test('a stalled wait names what it waits on', () => {
    open({ ...stuck, reason: 'pack_stuck', detail: 'no review verdict for two hours.' });
    const [card] = cards(stuck);
    expect(card).toMatchObject({
      text: '"Ship it" has not moved for a day; what it waits on has stopped moving; no review verdict for two hours; let Neo take it up now',
      options: [NEO],
    });
    expect(codes(card).textCodes).toContainEqual({
      code: 'question.stuckDetail',
      params: { detail: 'no review verdict for two hours' },
    });
  });

  test('an answered card keeps its codes in the answered list', () => {
    open(stuck);
    const card = service.todos.answerQuestion(cards(stuck)[0], [NEO], 'button', 30)!;
    expect(
      previewNeoAnsweredCard(card as Parameters<typeof previewNeoAnsweredCard>[0], [])
    ).toMatchObject({
      textCodes: codes(card).textCodes,
      picked: [{ value: NEO, code: { code: 'question.overdueNeoPress', params: {} } }],
    });
  });

  test('an answered card outside any matter is still read with its question and button codes', async () => {
    open(message);
    await answer(MESSAGE_CARD, NEO);
    const read = await invokeOperation(
      createOperationRegistry(createNeoOperations(service)),
      'neo.question.get',
      { questionId: MESSAGE_CARD },
      { source: 'rpc', principal: 'local' }
    );
    expect(read).toMatchObject({
      value: {
        question: {
          answer: [NEO],
          answeredBy: 'button',
          textCodes: [
            { code: 'question.overdueMessage', params: { title: message.title } },
            { code: 'question.overdueNeo', params: {} },
          ],
          optionCodes: [{ code: 'question.overdueNeoPress', params: {} }],
        },
      },
    });
  });

  describe('stored before the fixed kinds', () => {
    const store = (id: string, cause: string | null) =>
      service.todos.askQuestion(
        id,
        cause ? 'ask' : { sessionId: ROOT },
        {
          text: 'Neo has not moved it for a day. What should happen to it?',
          kind: 'reply',
          options: null,
          multiple: false,
          noLabel: null,
          yesLabel: null,
          ...(cause ? { todos: [], cause } : {}),
        },
        15
      );

    test.each([
      { name: 'step', entry: stuck, id: 'stored', cause: 'neo_turn_overdue:step' },
      { name: 'matter', entry: finished, id: 'stored', cause: 'neo_ask_turn_overdue:ask' },
      { name: 'message', entry: message, id: MESSAGE_CARD, cause: null },
    ])('a $name card blocks a second one and is still answerable', async (row) => {
      const { entry, id, cause } = row;
      const { text } = store(id, cause);
      open(entry);
      expect(cards(entry)).toHaveLength(1);
      expect(codes(cards(entry)[0])).toEqual({});
      expect(await answer(id, 'Leave it')).toMatchObject({
        value: { ok: true, question: { state: 'answered', answer: 'Leave it' } },
      });
      expect(told).toEqual([`The human answered "${text}": Leave it.`]);
      open(entry);
      expect(cards(entry)).toHaveLength(1);
    });

    test.each(['stored', 'new'])('a %s step card closes when its step is finished', (age) => {
      if (age === 'stored') store('stored', 'neo_turn_overdue:step');
      else open(stuck);
      finishStep(30);
      expect(cards(stuck).map(({ state }) => state)).toEqual(['retired']);
    });

    test.each(['stored', 'new'])(
      'a %s matter card keeps the matter finished until work returns',
      (age) => {
        finishStep(5);
        if (age === 'stored') store('stored', 'neo_ask_turn_overdue:ask');
        else open(finished);
        expect(
          service.todos.listStalledMatters(null, true, 'finished').map(({ id }) => id)
        ).toEqual(['ask']);
        addStep('next', 'Next', 30, ['step']);
        expect(cards(finished).map(({ state }) => state)).toEqual(['retired']);
      }
    );
  });
});
