import { createNeoIntakeOperation } from '../../../../src/lib/neo/intake.ts';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { GlobalSettings, MessageHub } from '@hyperneo/shared';
import { createNeoOperations } from '../../helpers/neo-service.ts';
import { createNeoService } from '../../helpers/neo-service.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry.ts';
import {
  InternalEventBus,
  type DaemonInternalEventMap,
} from '../../../../src/lib/internal-event-bus.ts';
import type { SessionManager } from '../../../../src/lib/session/session-manager.ts';
import { createTestDb, createTestSession } from '../../../helpers/database.ts';
import { attachLegacyApproval } from '../../../helpers/legacy-approval-card.ts';
import { openHumanCard } from '../../../../src/lib/neo/human-card.ts';
import { neoSystemCardCodes } from '../../../../src/lib/neo/system-cards.ts';
let db: Awaited<ReturnType<typeof createTestDb>>;
let service: ReturnType<typeof createNeoService>;
let published: GlobalSettings[];
const human: OperationCaller = { source: 'rpc', principal: 'local' };
const agent: OperationCaller = {
  source: 'mcp',
  sessionId: 'neo:10000000-0000-4000-8000-000000000002',
  role: 'neo',
};
const edit = { add: ['Ask before publishing.'], remove: ['Old synthetic rule.'] };
const APPLY = 'Apply these rule changes';
const KEEP = 'Keep current rules';
beforeEach(async () => {
  db = await createTestDb();
  await db.createSession(createTestSession('neo:10000000-0000-4000-8000-000000000002'));
  published = [];
  service = createNeoService(
    db,
    {} as SessionManager,
    { event: mock(() => {}) } as unknown as MessageHub,
    new InternalEventBus<DaemonInternalEventMap>(),
    (settings) => published.push(settings)
  );
  service.deliverForward = async () => {};
  service.repo.reserveBinding({
    sessionId: 'neo:10000000-0000-4000-8000-000000000002',
    kind: 'neo',
    projectId: null,
  });
  db.updateGlobalSettings({ neo: { standingRules: ['Old synthetic rule.', 'Keep this rule.'] } });
  service.todos.openMatter({
    id: 'ask',
    projectId: null,
    sessionId: 'neo:10000000-0000-4000-8000-000000000002',
    originMessageId: null,
    title: 'Settings',
    request: 'Synthetic proposal',
    createdAt: 1,
  });
});
afterEach(() => {
  service.dispose();
  db.close();
});
const invoke = (name: string, input: unknown, caller = agent) =>
  invokeOperation(createOperationRegistry(createNeoOperations(service)), name, input, caller);
const saved = () => db.getGlobalSettings().neo?.standingRules;
async function propose(requestId = 'request', change = edit) {
  const result = await invoke('neo.rule.ask', { askId: 'ask', requestId, ...change });
  expect(result).toMatchObject({ value: { ok: true } });
  return (result as { value: { questionId: string } }).value.questionId;
}
describe('human-approved standing rules', () => {
  test('the card lists each change on its own line and translates through the card table', async () => {
    const question = service.todos.getQuestion(await propose('plain-text'))!;
    expect(question.text).toBe(
      'Change your standing rules?\n− #1 Old synthetic rule.\n→ Ask before publishing.'
    );
    expect(neoSystemCardCodes(question, [])).toEqual({
      textCodes: [
        {
          code: 'question.ruleChange',
          params: { changes: '\n− #1 Old synthetic rule.\n→ Ask before publishing.' },
        },
      ],
      optionCodes: [
        { code: 'question.ruleApply', params: {} },
        { code: 'question.ruleKeep', params: {} },
      ],
    });
    expect(neoSystemCardCodes({ ...question, subject: undefined }, [])).toEqual({
      optionCodes: expect.any(Array),
    });
  });
  test('a merge numbers removed rules by their original positions', async () => {
    const rules = Array.from({ length: 14 }, (_, i) => `Saved text ${i}.`);
    db.updateGlobalSettings({ neo: { standingRules: rules } });
    const id = await propose('merge', { remove: [rules[13], rules[11]], add: ['Combined.'] });
    expect(service.todos.getQuestion(id)?.text).toBe(
      'Change your standing rules?\n− #12 Saved text 11.\n− #14 Saved text 13.\n→ Combined.'
    );
  });
  test('Apply only adds what the card showed even if a kept rule disappears', async () => {
    const change = { ...edit, add: [...edit.add, 'Keep this rule.', ...edit.add] };
    const questionId = await propose('duplicates', change);
    expect(service.todos.getQuestion(questionId)?.text).toBe(
      'Change your standing rules?\n− #1 Old synthetic rule.\n→ Ask before publishing.'
    );
    await invoke('neo.rule.save', { remove: ['Keep this rule.'] }, human);
    expect(await propose('duplicates', change)).toBe(questionId);
    await invoke('neo.question.answer', { questionId, answer: APPLY }, human);
    expect(saved()).toEqual(edit.add);
  });
  test('adding only a kept rule does not open an empty proposal', async () => {
    expect(
      await invoke('neo.rule.ask', { requestId: 'kept', add: ['Keep this rule.'] })
    ).toMatchObject({
      value: { ok: false, reason: 'no_rule_changes' },
    });
  });
  test('a warmed settings cache exposes the human-approved rule answer', async () => {
    const questionId = await propose('cache-rule-answer');
    expect(saved()).toContain('Old synthetic rule.');
    await invoke('neo.question.answer', { questionId, answer: APPLY }, human);
    expect(saved()).toContain('Ask before publishing.');
    expect(saved()).not.toContain('Old synthetic rule.');
  });
  test('direct rule saves belong to the local user even after a historical chat approval', async () => {
    const questionId = await propose('historical-approval');
    const messageId = crypto.randomUUID();
    const sessionId = agent.sessionId!;
    await invoke(
      'neo.message.send',
      {
        sessionId,
        requestId: messageId,
        content: '1',
        replyTo: { kind: 'question', id: questionId },
      },
      human
    );
    db.getSDKMessageRepo().markDeliveryConsumedByUuid(sessionId, messageId);
    db.getDatabase()
      .prepare(
        "UPDATE neo_questions SET state='answered', answer=?, answered_by='chat', answered_at=1 WHERE id=?"
      )
      .run(JSON.stringify([APPLY]), questionId);
    expect(await invoke('neo.rule.save', { ...edit, messageId })).toMatchObject({
      value: { ok: false, reason: 'This action needs the user.' },
    });
    expect(saved()).toEqual(['Old synthetic rule.', 'Keep this rule.']);
    expect(await invoke('neo.rule.save', edit, human)).toMatchObject({
      value: { ok: true, standingRules: ['Keep this rule.', ...edit.add] },
    });
  });

  test.each(['button', 'applyAnswer'])(
    '%s approval retains its actual question reference',
    async (surface) => {
      const questionId = await propose('question-reference');
      if (surface === 'applyAnswer')
        db.updateGlobalSettings({ neo: { standingRules: ['Keep this rule.'] } });
      expect(
        await invoke('neo.question.answer', { questionId, answer: APPLY }, human)
      ).toMatchObject({ value: { ok: true } });
      if (surface === 'applyAnswer') {
        db.updateGlobalSettings({
          neo: { standingRules: ['Old synthetic rule.', 'Keep this rule.'] },
        });
        expect(await invoke('neo.rule.applyAnswer', { questionId })).toMatchObject({
          value: { ok: true },
        });
      }
      expect(await invoke('neo.snapshot', {})).not.toHaveProperty('value.standingRuleSources');
      expect(await invoke('neo.snapshot', {}, human)).toMatchObject({
        value: { standingRuleSources: { [edit.add[0]]: { questionId } } },
      });
    }
  );

  test('a system-turn proposal changes nothing until human yes, then applies the exact edit', async () => {
    expect(await invoke('neo.rule.save', { add: edit.add, from: edit.add[0] })).toMatchObject({
      value: { ok: false },
    });
    const id = await propose();
    const text = service.todos.getQuestion(id)!.text;
    for (const rule of [...edit.add, ...edit.remove]) expect(text).toContain(rule);
    expect(saved()).toEqual(['Old synthetic rule.', 'Keep this rule.']);
    expect(await invoke('neo.rule.applyAnswer', { questionId: id })).toMatchObject({
      value: { ok: false },
    });
    expect(await invoke('neo.question.answer', { questionId: id, answer: APPLY })).toMatchObject({
      kind: 'failed',
      code: 'forbidden',
    });
    expect(
      await invoke('neo.question.answer', { questionId: id, answer: APPLY }, human)
    ).toMatchObject({ value: { ok: true } });
    expect(await invoke('neo.question.get', { questionId: id })).toMatchObject({
      value: { answeredByHuman: true },
    });
    expect(saved()).toEqual(['Keep this rule.', ...edit.add]);
    await invoke('neo.rule.save', { add: ['A later human rule.'], remove: edit.add }, human);
    expect(await invoke('neo.rule.applyAnswer', { questionId: id })).toMatchObject({
      value: { ok: true },
    });
    expect(saved()).toEqual(['Keep this rule.', 'A later human rule.']);
  });
  test('button consent publishes current settings to connected clients once', async () => {
    const id = await propose();
    const result = await invoke('neo.question.answer', { questionId: id, answer: APPLY }, human);
    expect(result).toMatchObject({ value: { ok: true } });
    expect(published.map((settings) => settings.neo?.standingRules)).toEqual([
      ['Keep this rule.', ...edit.add],
    ]);
    expect(await invoke('neo.rule.applyAnswer', { questionId: id })).toMatchObject({
      value: { ok: true },
    });
    expect(published).toHaveLength(1);
  });
  test('post-answer payload injection and proposal rebinding are refused', async () => {
    const id = await propose();
    await invoke('neo.question.answer', { questionId: id, answer: APPLY }, human);
    const before = saved();
    expect(
      await invoke('neo.rule.applyAnswer', { questionId: id, add: ['Tampered.'] })
    ).toMatchObject({ kind: 'failed', code: 'invalid_input' });
    expect(
      await invoke('neo.rule.ask', { askId: 'ask', requestId: 'request', add: ['Tampered.'] })
    ).toMatchObject({ value: { ok: false } });
    expect(saved()).toEqual(before);
    expect(() =>
      db
        .getDatabase()
        .prepare("UPDATE neo_rule_proposals SET edit_json='{}' WHERE question_id=?")
        .run(id)
    ).toThrow();
  });
  test('the card offers applying or keeping the current rules', async () => {
    const id = await propose();
    expect(service.todos.getQuestion(id)).toMatchObject({
      kind: 'choice',
      options: [APPLY, KEEP],
      multiple: false,
    });
  });
  test.each([APPLY, '1'])(
    'chat %s leaves the proposal open without applying it',
    async (content) => {
      const before = saved();
      const id = await propose();
      await invoke(
        'neo.message.send',
        {
          sessionId: agent.sessionId,
          requestId: crypto.randomUUID(),
          content,
          replyTo: { kind: 'question', id },
        },
        human
      );
      expect(service.todos.getQuestion(id)).toMatchObject({ state: 'open', answer: null });
      expect(saved()).toEqual(before);
    }
  );
  test.each(['button keep', '2', 'yes', 'Change the wording'])(
    'human %s leaves rules unchanged',
    async (answer) => {
      const before = saved();
      const id = await propose();
      if (answer === 'button keep')
        await invoke('neo.question.answer', { questionId: id, answer: KEEP }, human);
      else
        await invoke(
          'neo.message.send',
          {
            sessionId: agent.sessionId,
            requestId: crypto.randomUUID(),
            content: answer,
            replyTo: { kind: 'question', id },
          },
          human
        );
      expect(service.todos.getQuestion(id)?.state).toBe(
        answer === 'button keep' ? 'answered' : 'open'
      );
      expect(await invoke('neo.rule.applyAnswer', { questionId: id })).toMatchObject({
        value: { ok: false },
      });
      expect(saved()).toEqual(before);
    }
  );
  test.each(['button', 'chat', 'applyAnswer', 'rule-save'])(
    'a yes/no proposal answered yes applies nothing by %s',
    async (surface) => {
      const questionId = 'legacy-rule';
      const text = `Apply these standing-rule changes?\n\n${JSON.stringify(edit)}`;
      openHumanCard(
        service.todos,
        questionId,
        'ask',
        {
          text,
          kind: 'yesno',
          options: null,
          multiple: false,
          noLabel: KEEP,
          yesLabel: APPLY,
        },
        1
      );
      db.getDatabase()
        .prepare(
          'INSERT INTO neo_rule_proposals (question_id, request_id, edit_json, question_text) VALUES (?, ?, ?, ?)'
        )
        .run(questionId, 'legacy', JSON.stringify(edit), text);
      const before = saved();
      const messageId = crypto.randomUUID();
      if (surface === 'button' || surface === 'applyAnswer')
        await invoke('neo.question.answer', { questionId, answer: 'yes' }, human);
      else
        await invoke(
          'neo.message.send',
          {
            sessionId: agent.sessionId,
            requestId: messageId,
            content: 'yes',
            replyTo: { kind: 'question', id: questionId },
          },
          human
        );
      if (surface === 'applyAnswer')
        expect(await invoke('neo.rule.applyAnswer', { questionId })).toMatchObject({
          value: { ok: false },
        });
      if (surface === 'rule-save') {
        db.getSDKMessageRepo().markDeliveryConsumedByUuid(agent.sessionId!, messageId);
        expect(await invoke('neo.rule.save', { ...edit, messageId })).toMatchObject({
          value: { ok: false },
        });
      }
      expect(saved()).toEqual(before);
    }
  );
  describe('standalone and legacy attached rule cards', () => {
    const cardAsk = (questionId: string) =>
      service.todos.getMatter(service.todos.getQuestion(questionId)!.askId)!;
    const ask = async (requestId: string, change: object = {}) =>
      (
        (await invoke('neo.rule.ask', { requestId, ...edit, ...change })) as {
          value: { questionId: string };
        }
      ).value.questionId;
    const addTodo = (askId: string) =>
      service.todos.addTodo(
        `todo-${askId}`,
        askId,
        { title: 'Work', doneWhen: 'Done', check: null, instruction: 'Do it', named: null },
        1
      );

    test.each(['ask', 'unknown-ask', undefined])('whatever askId says (%s)', async (askId) => {
      await service.todos.editMatter(service.todos.getMatter('ask')!, 'topic', 'Research', 2);
      addTodo('ask');
      const before = service.todos.getMatter('ask');
      const questionId = await ask('own-ask', askId ? { askId } : {});
      const question = service.todos.getQuestion(questionId);
      expect(question).toMatchObject({ state: 'open', sessionId: agent.sessionId, todos: [] });
      expect(question).not.toHaveProperty('askId');
      expect(service.todos.getMatter('ask')).toEqual(before);
      expect(service.todos.listQuestions('ask')).toEqual([]);
      expect(await ask('own-ask')).toBe(questionId);
      expect(await ask('another')).not.toBe(questionId);
    });

    test('from the local door it belongs to the root Neo session', async () => {
      const reply = await invoke('neo.rule.ask', { requestId: 'door', ...edit }, human);
      const { questionId } = (reply as { value: { questionId: string } }).value;
      expect(service.todos.getQuestion(questionId)?.sessionId).toBe(agent.sessionId!);
    });

    test.each([
      [APPLY, 'button', 'done'],
      ['1', 'chat', 'open'],
      [KEEP, 'button', 'dropped'],
      ['2', 'chat', 'open'],
      ['Change the wording', 'chat', 'open'],
    ])('%s by %s leaves the legacy ask %s', async (answer, surface, status) => {
      const questionId = await ask('settles');
      attachLegacyApproval(db.getDatabase(), service.todos, questionId, agent.sessionId!);
      expect(await ask('settles')).toBe(questionId);
      if (surface === 'button') await invoke('neo.question.answer', { questionId, answer }, human);
      else
        await invoke(
          'neo.message.send',
          {
            sessionId: agent.sessionId,
            requestId: crypto.randomUUID(),
            content: answer,
            replyTo: { kind: 'question', id: questionId },
          },
          human
        );
      expect(service.todos.getQuestion(questionId)?.state).toBe(
        status === 'open' ? 'open' : 'answered'
      );
      expect(cardAsk(questionId).status).toBe(status as 'open');
      expect(service.todos.getMatter('ask')?.status).toBe('open');
    });

    test('an apply that current rules prevent settles only once it is applied', async () => {
      const questionId = await ask('stale');
      attachLegacyApproval(db.getDatabase(), service.todos, questionId, agent.sessionId!);
      db.updateGlobalSettings({ neo: { standingRules: ['Keep this rule.'] } });
      await invoke('neo.question.answer', { questionId, answer: APPLY }, human);
      expect(cardAsk(questionId).status).toBe('open');
      db.updateGlobalSettings({
        neo: { standingRules: ['Old synthetic rule.', 'Keep this rule.'] },
      });
      expect(await invoke('neo.rule.applyAnswer', { questionId })).toMatchObject({
        value: { ok: true },
      });
      expect(cardAsk(questionId).status).toBe('done');
    });

    test('work added to it keeps it open', async () => {
      const questionId = await ask('with-work');
      attachLegacyApproval(db.getDatabase(), service.todos, questionId, agent.sessionId!);
      const todo = addTodo(cardAsk(questionId).id);
      await invoke('neo.question.answer', { questionId, answer: APPLY }, human);
      expect(saved()).toEqual(['Keep this rule.', ...edit.add]);
      expect(cardAsk(questionId).status).toBe('open');
      expect(service.todos.getTodo(todo.id)?.state).toBe('todo');
    });
  });
  test('with twenty rules a proposal must replace one, and keeps the other nineteen', async () => {
    const rules = Array.from({ length: 20 }, (_, i) => `Synthetic rule ${i}.`);
    db.updateGlobalSettings({ neo: { standingRules: rules } });
    expect(
      await invoke('neo.rule.ask', { askId: 'ask', requestId: 'over', add: edit.add })
    ).toMatchObject({ value: { ok: false, reason: expect.stringContaining('At most 20') } });
    const id = await propose('replace', { add: edit.add, remove: [rules[0]] });
    service.todos.answerQuestion(service.todos.getQuestion(id)!, [APPLY], 'button', 2);
    expect(saved()).toEqual([...rules.slice(1), ...edit.add]);
  });
  test('pending retries keep identity, closed retries require a new request', async () => {
    const id = await propose();
    expect(await propose()).toBe(id);
    await invoke('neo.question.answer', { questionId: id, answer: KEEP }, human);
    expect(
      await invoke('neo.rule.ask', { askId: 'ask', requestId: 'request', ...edit })
    ).toMatchObject({ value: { ok: false, reason: 'question_closed' } });
    expect(await propose('new-request')).not.toBe(id);
  });
  test('a human yes that would pass twenty rules changes nothing', async () => {
    const id = await propose('cap-change', {
      add: [...edit.add, 'One more rule.'],
      remove: edit.remove,
    });
    const current = [
      'Old synthetic rule.',
      ...Array.from({ length: 19 }, (_, i) => `Other rule ${i}.`),
    ];
    db.updateGlobalSettings({ neo: { standingRules: current } });
    await invoke('neo.question.answer', { questionId: id, answer: APPLY }, human);
    expect(saved()).toEqual(current);
    expect(service.todos.getQuestion(id)?.state).toBe('answered');
    expect(await invoke('neo.rule.applyAnswer', { questionId: id })).toMatchObject({
      value: { ok: false, reason: expect.stringContaining('At most 20') },
    });
  });
  test('an unbound human yes and a changed question body cannot authorize rule edits', async () => {
    const before = saved();
    const id = await propose();
    db.getDatabase()
      .prepare("UPDATE neo_questions SET text='A different change' WHERE id=?")
      .run(id);
    expect(
      await invoke('neo.question.answer', { questionId: id, answer: APPLY }, human)
    ).toMatchObject({ kind: 'failed' });
    expect(service.todos.getQuestion(id)?.state).toBe('open');
    service.todos.askQuestion(
      'unbound',
      'ask',
      {
        text: 'Unbound question',
        kind: 'yesno',
        options: null,
        multiple: false,
        noLabel: 'No',
        yesLabel: 'Yes',
      },
      1
    );
    await invoke('neo.question.answer', { questionId: 'unbound', answer: 'yes' }, human);
    expect(await invoke('neo.rule.applyAnswer', { questionId: 'unbound' })).toMatchObject({
      value: { ok: false },
    });
    expect(saved()).toEqual(before);
  });
  test('a chat reply to a stale proposal leaves it open and notifies Neo', async () => {
    const first = await propose('first', edit);
    const second = await propose('second', edit);
    await invoke('neo.question.answer', { questionId: first, answer: APPLY }, human);
    const before = saved();
    const notified: string[] = [];
    const operation = createNeoIntakeOperation(db, service.repo, (sessionId) =>
      notified.push(sessionId)
    );
    const requestId = crypto.randomUUID();
    const input = {
      sessionId: 'neo:10000000-0000-4000-8000-000000000002',
      requestId,
      content: '1',
      replyTo: { kind: 'question', id: second },
    };
    const send = () =>
      invokeOperation(createOperationRegistry([operation]), 'neo.message.send', input, human);
    expect(await send()).toMatchObject({ value: { ok: true, created: true } });
    expect(notified).toEqual(['neo:10000000-0000-4000-8000-000000000002']);
    expect(
      db
        .getSDKMessageRepo()
        .getStoredPromptsByUuid('neo:10000000-0000-4000-8000-000000000002', requestId)
    ).toHaveLength(1);
    expect(service.todos.getQuestion(second)).toMatchObject({
      state: 'open',
      answer: null,
      answeredBy: null,
    });
    expect(await invoke('neo.rule.applyAnswer', { questionId: second })).toMatchObject({
      value: { ok: false },
    });
    expect(saved()).toEqual(before);
    expect(await send()).toMatchObject({ value: { ok: true, created: false } });
  });
  test('application failure rolls back consent and all rule edits', async () => {
    const before = saved();
    const id = await propose();
    db.getDatabase().exec(
      "CREATE TRIGGER synthetic_rules_failure BEFORE INSERT ON global_settings BEGIN SELECT RAISE(ABORT,'synthetic_failure'); END"
    );
    expect(
      await invoke('neo.question.answer', { questionId: id, answer: APPLY }, human)
    ).toMatchObject({ kind: 'failed' });
    expect(service.todos.getQuestion(id)?.state).toBe('open');
    expect(saved()).toEqual(before);
  });
});
