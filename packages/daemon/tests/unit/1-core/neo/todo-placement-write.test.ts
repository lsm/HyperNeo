import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { SDKUserMessage } from '@hyperneo/shared/sdk';
import type { NeoAsk } from '@hyperneo/shared/types/neo-ask';
import { codingMatterKey } from '../../../../src/lib/neo/packs/coding/ask-prs.ts';
import type { NeoPack } from '../../../../src/lib/neo/pack-contract.ts';
import { recordNeoTodoAdmission } from '../../../../src/lib/neo/todo-add-operation.ts';
import type { NeoTodoPlacement } from '../../../../src/lib/neo/todo-placement.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoConversationAskRepository } from '../../../../src/storage/repositories/neo-conversation-ask-repository.ts';
import { NeoRepository } from '../../../../src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { SDKMessageRepository } from '../../../../src/storage/repositories/sdk-message-repository.ts';
import type { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTestDb, createTestSession } from '../../../helpers/database';
import { createTodoCheckPacks, pendingTodoCheck } from '../../helpers/todo-check-packs.ts';

const conversation = '8c0f3c1e-6f0e-4b5c-9a55-0a3b0b7f1d11';
const neo = `neo:${conversation}`;
const worker = { adapter: 'hyperneo', id: 'worker' };
const bind = { verb: 'bind', ref: worker } as const;
type Planned = Exclude<NeoTodoPlacement, { kind: 'refuse' }>;
type Draft = Parameters<typeof recordNeoTodoAdmission>[4];
let app: Awaited<ReturnType<typeof createTestDb>>;

beforeEach(async () => {
  app = await createTestDb();
  await app.createSession(createTestSession(neo));
});
afterEach(() => app.close());

function setup(route: string) {
  const db: Database = app.getDatabase();
  const repo = new NeoRepository(db);
  repo.reserveBinding({ sessionId: neo, kind: 'neo', projectId: null });
  repo.conversationId();
  const store = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  const installed: NeoPack[] = createTodoCheckPacks(db);
  const packs = installed.map((pack) => ({
    ...pack,
    ...(pack.id === 'coding' ? { matterKey: () => codingMatterKey } : {}),
    ...(pack.todos && route === 'fallback'
      ? { todos: { ...pack.todos, writerAdd: undefined } }
      : {}),
  }));
  const sent: string[] = [];
  const matter = (id: string, patch: Partial<NeoAsk> = {}) =>
    store.openMatter({
      id,
      sessionId: neo,
      projectId: null,
      topic: 'Release',
      originMessageId: `neo-track:${id}`,
      title: id,
      request: id,
      createdAt: 1,
      ...patch,
    });
  const step = (id: string, askId: string, named: Record<string, unknown> | null = null) =>
    store.addTodo(
      id,
      askId,
      { title: id, doneWhen: 'Finished', check: null, named, instruction: null },
      1
    );
  const finished = (id: string, askId: string, at = 2) =>
    store.updateTodo(step(id, askId), { state: 'done' }, at);
  const add = (planned: Planned, after: string[], draft: Partial<Draft> = {}) => {
    const full: Draft = {
      title: 'Fix the notes',
      instruction: 'Fix them.',
      check: pendingTodoCheck,
      named: null,
      priority: 'normal',
      plan: false,
      after,
      ...draft,
    };
    return recordNeoTodoAdmission(
      store,
      sessions,
      {
        advance: async () => {},
        refreshIdentity: async (id) => {
          sent.push(`identity ${id}`);
        },
        proceed: async (id, text) => {
          sent.push(`${id} in ${store.getTodo(id)?.askId}: ${text}`);
          return { ok: true, todo: store.getTodo(id)! };
        },
      },
      {
        placement: { request: { sessionId: neo, title: full.title, after, goal: false }, planned },
      },
      full,
      packs
    );
  };
  const written = () =>
    db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM neo_matters) AS matters,
          (SELECT COUNT(*) FROM neo_todos) AS todos,
          (SELECT COUNT(*) FROM neo_todo_sessions) AS workers`
      )
      .get();
  return { db, repo, store, sessions, sent, matter, step, finished, add, written };
}

const opens = (title = 'Fix the notes') =>
  ({
    kind: 'open',
    matter: {
      sessionId: neo,
      originMessageId: 'todo:old',
      projectId: null,
      topic: 'Release',
      title,
      request: 'Follows old (old).',
    },
    after: [],
  }) satisfies Planned;
const joins = (matterId: string, after: string[] = []): Planned => ({
  kind: 'join',
  matterId,
  after,
});
const changed = { ok: false, reason: expect.stringMatching(/^placement_changed: /) };

describe.each(['writer', 'fallback'])('a placed todo through the %s', (route) => {
  test('joins the matter of its live step and waits for that step', async () => {
    const { matter, step, add, store } = setup(route);
    matter('a');
    step('live', 'a');
    const added = await add(joins('a', ['live']), ['live']);
    expect(added).toMatchObject({ ok: true, todo: { askId: 'a', dependsOn: ['live'] } });
    expect(store.listTodos('a')).toHaveLength(2);
  });

  test('opens one matter for a finished step and sends its bound worker there', async () => {
    const { matter, finished, add, store, sessions, sent } = setup(route);
    matter('a');
    finished('old', 'a');
    const added = await add(opens(), ['old'], { target: bind });
    if (!added.ok || !added.todo) throw new Error('the todo was not added');
    const opened = store.listOpenMatters().find(({ id }) => id !== 'a')!;
    expect(opened).toMatchObject({ ...opens().matter, status: 'open', parentId: null });
    expect(added.todo).toMatchObject({ askId: opened.id, dependsOn: [], state: 'doing' });
    expect(sessions.readRef(added.todo.id)).toEqual(worker);
    expect(sent).toEqual([
      `identity ${added.todo.id}`,
      `${added.todo.id} in ${opened.id}: Fix them.`,
    ]);
  });

  test('writes and binds nothing when the matter settles before the insert', async () => {
    const { matter, finished, add, store, sent, written } = setup(route);
    const a = matter('a');
    finished('recent', 'a', Date.now());
    store.settleMatter(a, 'done', 'Released', Date.now());
    const before = written();
    expect(await add(joins('a', ['recent']), ['recent'], { target: bind })).toEqual(changed);
    expect(written()).toEqual(before);
    expect(sent).toEqual([]);
  });

  test('opens no second matter when another follower opened it first', async () => {
    const { matter, finished, add, store, sent, written } = setup(route);
    matter('a');
    finished('old', 'a');
    const first = await add(opens(), ['old']);
    if (!first.ok || !first.todo) throw new Error('the first follower was not added');
    const before = written();
    expect(await add(opens(), ['old'], { target: bind })).toEqual(changed);
    expect(written()).toEqual(before);
    expect(sent).toEqual([]);

    const { askId } = first.todo;
    expect(await add(joins(askId), ['old'])).toMatchObject({ ok: true, todo: { askId } });

    store.settleMatter(store.getMatter(askId)!, 'done', 'Fixed', 3);
    const settled = written();
    expect(await add(joins(askId), ['old'])).toEqual(changed);
    expect(await add(opens(), ['old'])).toEqual(changed);
    expect(written()).toEqual(settled);
  });

  test('writes nothing when the destination turns into an unapproved session request', async () => {
    const { matter, step, add, written } = setup(route);
    matter('a');
    step('live', 'a');
    step('request', 'a', { requestFrom: 'worker' });
    const before = written();
    expect(await add(joins('a', ['live']), ['live'])).toEqual(changed);
    expect(written()).toEqual(before);
  });

  test('opens no matter when the todo itself is refused', async () => {
    const { matter, finished, add, written } = setup(route);
    matter('a');
    finished('old', 'a');
    const before = written();
    expect(
      await add(opens(), ['old'], { check: { ...pendingTodoCheck, kind: 'unknown' } })
    ).toMatchObject({ ok: false, reason: expect.stringMatching(/^check_/) });
    expect(written()).toEqual(before);
  });

  test('leaves no matter or todo behind when the bind fails', async () => {
    const { db, matter, finished, add, sent, written } = setup(route);
    matter('a');
    finished('old', 'a');
    db.exec(`CREATE TRIGGER refuse_bind BEFORE INSERT ON neo_todo_sessions
      BEGIN SELECT RAISE(ABORT, 'synthetic bind failure'); END`);
    const before = written();
    await expect(add(opens(), ['old'], { target: bind })).rejects.toThrow('synthetic bind failure');
    expect(written()).toEqual(before);
    expect(sent).toEqual([]);
  });

  test('joins the open matter that already names the same pull request', async () => {
    const { matter, finished, add } = setup(route);
    matter('a');
    finished('old', 'a');
    matter('pull', { title: 'Review synthetic/proof#7' });
    const title = 'Fix synthetic/proof#7';
    expect(await add(opens(title), ['old'], { title })).toEqual(changed);
    expect(await add(joins('pull'), ['old'], { title })).toMatchObject({
      ok: true,
      todo: { askId: 'pull' },
    });
  });

  test('counts a consumed human message or an accepted proposal as agreement', async () => {
    const { db, store, repo, matter, step, add } = setup(route);
    const human = crypto.randomUUID();
    const queued = crypto.randomUUID();
    for (const [messageId, status] of [
      [human, 'consumed'],
      [queued, 'enqueued'],
    ] as const) {
      const asked = new NeoConversationAskRepository(db).append({
        conversationId: repo.conversationId(),
        requestId: messageId,
        askOrigin: { sessionId: neo, messageId },
        content: 'Release it',
      });
      expect(asked.accepted).toBe(true);
      new SDKMessageRepository(db).saveUserMessage(
        neo,
        {
          type: 'user',
          uuid: messageId as SDKUserMessage['uuid'],
          session_id: neo,
          parent_tool_use_id: null,
          message: { role: 'user', content: 'Release it' },
          inputKind: 'human',
        } as SDKUserMessage,
        status,
        'human'
      );
      matter(messageId, { originMessageId: messageId });
      step(`step ${messageId}`, messageId);
    }
    const question = {
      kind: 'yesno' as const,
      text: 'Release?',
      options: null,
      multiple: false,
      yesLabel: null,
      noLabel: null,
    };
    store.askQuestion('card', { sessionId: neo }, question, 1);
    store.matterProposals.writeMatterProposal({
      questionId: 'card',
      draft: {
        projectId: null,
        title: 'Proposed',
        topic: null,
        request: 'Release',
        sourcePlan: null,
      },
    });
    store.answerQuestion(store.getQuestion('card')!, 'yes', 'button', 2);
    const proposed = store.listOpenMatters().find(({ title }) => title === 'Proposed')!;
    step(`step ${proposed.id}`, proposed.id);
    matter('unagreed', { originMessageId: null });
    step('step unagreed', 'unagreed');

    for (const id of [human, proposed.id])
      expect(await add(joins(id, [`step ${id}`]), [`step ${id}`])).toMatchObject({
        ok: true,
        todo: { askId: id },
      });
    for (const id of [queued, 'unagreed'])
      expect(await add(joins(id, [`step ${id}`]), [`step ${id}`])).toEqual(changed);
  });
});
