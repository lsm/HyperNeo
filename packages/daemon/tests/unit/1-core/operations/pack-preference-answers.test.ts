import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { MessageHub, Session } from '@hyperneo/shared';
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
let promptUpdated: (() => void) | undefined;
const human: OperationCaller = { source: 'rpc', principal: 'local' };
const agent: OperationCaller = {
  source: 'mcp',
  sessionId: 'neo:10000000-0000-4000-8000-000000000003',
  role: 'neo',
};
const values = [
  {
    pack: 'coding',
    scope: { kind: 'repo', key: 'synthetic/one' },
    key: 'mergePolicy',
    value: 'review_bot',
  },
  {
    pack: 'coding',
    scope: { kind: 'repo', key: 'synthetic/one' },
    key: 'reviewBot',
    value: 'synthetic-bot',
  },
  {
    pack: 'coding',
    scope: { kind: 'repo', key: 'synthetic/two' },
    key: 'mergePolicy',
    value: 'ci_only',
  },
];
beforeEach(async () => {
  db = await createTestDb();
  promptUpdated = undefined;
  await db.createSession(createTestSession('neo:10000000-0000-4000-8000-000000000003'));
  service = createNeoService(
    db,
    {
      updateSession: async (id: string, updates: Partial<Session>) => {
        await db.updateSession(id, updates);
        promptUpdated?.();
      },
    } as SessionManager,
    { event: mock(() => {}) } as unknown as MessageHub,
    new InternalEventBus<DaemonInternalEventMap>()
  );
  service.deliverForward = async () => {};
  service.repo.reserveBinding({
    sessionId: 'neo:10000000-0000-4000-8000-000000000003',
    kind: 'neo',
    projectId: null,
  });
  service.todos.openMatter({
    id: 'ask',
    projectId: null,
    sessionId: 'neo:10000000-0000-4000-8000-000000000003',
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
async function propose() {
  const reply = await invoke('pack.preferences.ask', {
    askId: 'ask',
    requestId: 'synthetic-request',
    values,
  });
  expect(reply).toMatchObject({ value: { ok: true } });
  expect(typeof (reply as { value: { questionId: string } }).value.questionId).toBe('string');
  return (reply as { value: { questionId: string } }).value.questionId;
}
const option = (questionId: string, index: number) =>
  service.todos.getQuestion(questionId)!.options![index];
const chat = (questionId: string, content: string) =>
  invoke(
    'neo.message.send',
    {
      sessionId: 'neo:10000000-0000-4000-8000-000000000003',
      requestId: crypto.randomUUID(),
      content,
      replyTo: { kind: 'question', id: questionId },
    },
    human
  );
const saved = async () => {
  const result = await invoke('pack.preferences.list', {});
  if (result.kind !== 'completed') return result;
  const value = result.value as { preferences: { key: string }[] };
  return {
    ...result,
    value: { preferences: value.preferences.filter((row) => row.key !== 'watchedRepos') },
  };
};

describe('immutable human settings proposals', () => {
  test('the retired coding session strategy cannot open a new settings card', async () => {
    const choice = (value: string) => ({
      pack: 'coding',
      scope: { kind: 'repo', key: 'synthetic/repo' },
      key: 'sessionStrategy',
      value,
    });
    const reply = await invoke('pack.preferences.ask', {
      askId: 'ask',
      requestId: 'retired-strategy',
      alternatives: [[choice('long_lived')], [choice('per_task')]],
    });
    expect(reply).not.toMatchObject({ kind: 'completed', value: { ok: true } });
  });

  test('delegation choices do not repeat labels and explain the unsaved default', async () => {
    db.updateGlobalSettings({ language: 'en' });
    const choice = (value: string) => ({
      pack: 'delegation',
      scope: { kind: 'global', key: '' },
      key: 'signIn',
      value,
    });
    const ask = (requestId: string) =>
      invoke('pack.preferences.ask', {
        askId: 'ask',
        requestId,
        alternatives: [[choice('self')], [choice('saved')]],
        hold: false,
      });
    const reply = await ask('delegation-unsaved');
    const question = service.todos.getQuestion(
      (reply as { value: { questionId: string } }).value.questionId
    )!;
    expect(question.text).toContain('- User signs in\n');
    expect(question.text).not.toContain('User signs in: User signs in');
    expect(question.text).toContain('Work continues using the default until you answer.');
    await invoke(
      'neo.question.answer',
      { questionId: question.id, answer: question.options![0] },
      human
    );
    const saved = await ask('delegation-saved');
    const next = service.todos.getQuestion(
      (saved as { value: { questionId: string } }).value.questionId
    )!;
    expect(next.text).not.toContain('Work continues using the default until you answer.');
    expect(next.options?.at(-1)).toBe('Keep current settings');
  });

  test('a settings choice explains each option without a table', async () => {
    db.updateGlobalSettings({ language: 'en' });
    const declaration = {
      scope: 'global' as const,
      type: { kind: 'enum' as const, values: ['one', 'two'] },
      default: 'one',
      ask: 'Choose a setting',
      label: { en: 'Setting', 'zh-Hans': '设置' },
      question: { en: 'Which setting?', 'zh-Hans': '选择哪个设置？' },
      valueLabels: {
        one: { en: 'One', 'zh-Hans': '一' },
        two: { en: 'Two', 'zh-Hans': '二' },
      },
      valueDescriptions: {
        one: { en: 'First behavior', 'zh-Hans': '第一个行为' },
        two: { en: 'Second behavior', 'zh-Hans': '第二个行为' },
      },
    };
    service.filePacks = [
      {
        id: 'synthetic',
        describe: 'Synthetic',
        instructions: () => null,
        preferences: { mode: declaration },
      },
    ];
    const choice = (value: string) => ({
      pack: 'synthetic',
      scope: { kind: 'global', key: '' },
      key: 'mode',
      value,
    });
    const reply = await invoke('pack.preferences.ask', {
      askId: 'ask',
      requestId: 'described-choice',
      alternatives: [[choice('one')], [choice('two')]],
    });
    const question = service.todos.getQuestion(
      (reply as { value: { questionId: string } }).value.questionId
    )!;
    expect(question.text).toContain('Which setting?');
    expect(question.text).toContain('First behavior');
    expect(question.text).toContain('Second behavior');
    expect(question.text).not.toContain('| --- |');
    expect(question.options).toEqual(['One', 'Two', 'Use the default for now']);

    db.updateGlobalSettings({ language: 'system' });
    db.getDatabase()
      .prepare(`INSERT INTO neo_conversation_asks
      (conversation_id, request_id, payload_json, created_at) VALUES (?, ?, ?, ?)`)
      .run(
        'synthetic',
        'last-human',
        JSON.stringify({ content: '请使用中文' }),
        new Date().toISOString()
      );
    const chinese = await invoke('pack.preferences.ask', {
      askId: 'ask',
      requestId: 'chinese-choice',
      alternatives: [[choice('one')], [choice('two')]],
      hold: false,
    });
    const translated = service.todos.getQuestion(
      (chinese as { value: { questionId: string } }).value.questionId
    )!;
    expect(translated.text).toContain('选择哪个设置？');
    expect(translated.text).toContain('第一个行为');
    expect(translated.text).toContain('回答之前，工作将继续使用默认设置。');
    expect(translated.options).toEqual(['一', '二', '暂时使用默认设置']);
  });

  test.each([undefined, false])(
    'a settings card stands alone and holds no other work (hold=%s)',
    async (hold) => {
      await service.todos.editMatter(service.todos.getMatter('ask')!, 'topic', 'Research', 2);
      service.todos.addTodo(
        'work',
        'ask',
        { title: 'Work', doneWhen: 'Done', check: null, instruction: 'Do it', named: null },
        1
      );
      const before = service.todos.getMatter('ask');
      const reply = await invoke('pack.preferences.ask', {
        askId: 'ask',
        requestId: 'own-ask',
        values,
        hold,
      });
      const { questionId } = (reply as { value: { questionId: string } }).value;
      const question = service.todos.getQuestion(questionId);
      expect(question).toMatchObject({ state: 'open', sessionId: agent.sessionId, todos: [] });
      expect(question).not.toHaveProperty('askId');
      expect(service.todos.getMatter('ask')).toEqual(before);
      expect(service.todos.listQuestions('ask')).toEqual([]);
      const retry = { requestId: 'own-ask', values, hold };
      expect(await invoke('pack.preferences.ask', retry)).toEqual(reply);
    }
  );

  test.each([
    [0, 'done'],
    [1, 'dropped'],
  ] as const)('answering option %s settles the legacy card ask %s', async (index, status) => {
    const questionId = await propose();
    const askId = attachLegacyApproval(
      db.getDatabase(),
      service.todos,
      questionId,
      agent.sessionId!
    );
    expect(await propose()).toBe(questionId);
    await invoke('neo.question.answer', { questionId, answer: option(questionId, index) }, human);
    expect(service.todos.getMatter(askId)?.status).toBe(status);
    expect(service.todos.getMatter('ask')?.status).toBe('open');
  });

  test('renders global and project settings without losing false, zero or literal paths', async () => {
    db.updateGlobalSettings({ language: 'en' });
    service.filePacks = [
      {
        id: 'synthetic',
        describe: 'Synthetic',
        instructions: () => null,
        preferences: {
          flag: {
            scope: 'project',
            type: { kind: 'boolean' },
            default: true,
            ask: 'Flag?',
            label: { en: 'Enabled', 'zh-Hans': '启用' },
            valueLabels: {
              false: { en: 'Off', 'zh-Hans': '关闭' },
              true: { en: 'On', 'zh-Hans': '开启' },
            },
          },
          count: {
            scope: 'project',
            type: { kind: 'number' },
            default: 1,
            ask: 'Count?',
            label: { en: 'Count', 'zh-Hans': '数量' },
            valueLabels: {},
          },
        },
      },
    ];
    const proposal = [
      { pack: 'coding', scope: { kind: 'global', key: '' }, key: 'mergePolicy', value: 'human' },
      {
        pack: 'synthetic',
        scope: { kind: 'project', key: 'Synthetic' },
        key: 'flag',
        value: false,
      },
      { pack: 'synthetic', scope: { kind: 'project', key: 'Synthetic' }, key: 'count', value: 0 },
      {
        pack: 'coding',
        scope: { kind: 'repo', key: 'synthetic/one' },
        key: 'humanSignoff',
        value: ['docs/a|b/**', 'docs/`draft`/**', 'docs\\windows/**'],
      },
    ];
    const result = await invoke('pack.preferences.ask', {
      askId: 'ask',
      requestId: 'literal-settings',
      values: proposal,
    });
    expect(result).toMatchObject({ value: { ok: true } });
    const questionId = (result as { value: { questionId: string } }).value.questionId;
    const text = service.todos.getQuestion(questionId)!.text;
    expect(text.split('\n').slice(2)).toEqual([
      '- Set “Merge policy” for all repositories to “Human approval”.',
      '- Set “Enabled” for project `Synthetic` to “Off”.',
      '- Set “Count” for project `Synthetic` to `0`.',
      '- Set “Human sign-off paths or labels” for `synthetic/one` to `docs/a|b/**`, `` docs/`draft`/** ``, `docs\\windows/**`.',
    ]);
    await invoke('neo.question.answer', { questionId, answer: option(questionId, 0) }, human);
    expect(await saved()).toMatchObject({
      value: {
        preferences: expect.arrayContaining(
          proposal.map((value) => expect.objectContaining(value))
        ),
      },
    });
  });
  test('one human tap applies exactly the bound proposal atomically with human provenance', async () => {
    const questionId = await propose();
    expect(await saved()).toMatchObject({ value: { preferences: [] } });
    const question = service.todos.getQuestion(questionId)!;
    expect(question.text).not.toContain(JSON.stringify(values[0]));
    expect(
      db
        .getDatabase()
        .prepare('SELECT values_json FROM neo_pack_preference_proposals WHERE question_id=?')
        .get(questionId)
    ).toEqual({ values_json: JSON.stringify(values) });
    expect(await invoke('pack.preferences.applyAnswer', { questionId })).toMatchObject({
      value: { ok: false },
    });
    const updated = Promise.withResolvers<void>();
    promptUpdated = updated.resolve;
    expect(
      await invoke('neo.question.answer', { questionId, answer: option(questionId, 0) }, human)
    ).toMatchObject({ value: { ok: true } });
    expect(await saved()).toMatchObject({
      value: {
        preferences: values.map((value) => ({
          ...value,
          setBy: 'human',
          setAt: expect.any(Number),
        })),
      },
    });
    await updated.promise;
    expect(
      db.getSession('neo:10000000-0000-4000-8000-000000000003')?.config.systemPrompt
    ).toContain(
      '"scope":{"kind":"repo","key":"synthetic/one"},"key":"reviewBot","value":"synthetic-bot"'
    );
    await invoke('pack.preferences.set', { ...values[0], value: 'human' }, human);
    expect(await invoke('pack.preferences.applyAnswer', { questionId })).toMatchObject({
      value: { ok: true },
    });
    expect(await invoke('pack.preferences.get', values[0])).toMatchObject({
      value: { preference: { value: 'human' } },
    });
  });
  const proposalCard = {
    en: {
      text: [
        'Apply these settings?',
        '',
        '- Set “Merge policy” for `synthetic/one` to “CI and review bot approval”.',
        '- Set “Review bot” for `synthetic/one` to `synthetic-bot`.',
        '- Set “Merge policy” for `synthetic/two` to “CI passes”.',
      ].join('\n'),
      options: ['Apply these settings', 'Keep current settings'],
    },
    'zh-Hans': {
      text: [
        '应用这些设置？',
        '',
        '- 把 `synthetic/one` 的「合并规则」设为「CI 通过且审查机器人批准」。',
        '- 把 `synthetic/one` 的「审查机器人」设为：`synthetic-bot`。',
        '- 把 `synthetic/two` 的「合并规则」设为「CI 通过」。',
      ].join('\n'),
      options: ['应用这些设置', '保留当前设置'],
    },
  };
  const setting = (en: string, zh: string) => ({ code: 'question.setting', params: { en, zh } });
  test.each(['en', 'zh-Hans'] as const)(
    'stores one sentence per change in %s and codes both languages',
    async (language) => {
      db.updateGlobalSettings({ language });
      const questionId = await propose();
      const question = service.todos.getQuestion(questionId)!;
      const card = proposalCard[language];
      expect(question).toMatchObject({ kind: 'choice', multiple: false, ...card });
      const { en, 'zh-Hans': zh } = proposalCard;
      const codes = {
        textCodes: [setting(en.text, zh.text)],
        optionCodes: en.options.map((option, index) => setting(option, zh.options[index])),
      };
      expect(neoSystemCardCodes(question, [])).toEqual(codes);
      expect(neoSystemCardCodes({ ...question, subject: undefined }, [])).toEqual({});
      db.updateGlobalSettings({ language: language === 'en' ? 'zh-Hans' : 'en' });
      expect(await propose()).toBe(questionId);
      expect(service.todos.getQuestion(questionId)!.text).toBe(question.text);
      expect(
        await invoke('neo.question.answer', { questionId, answer: option(questionId, 0) }, human)
      ).toMatchObject({ value: { ok: true } });
      expect(await saved()).toMatchObject({
        value: { preferences: values.map((v) => ({ ...v, setBy: 'human' })) },
      });
    }
  );

  const routing = (key: string, value: unknown) => ({
    pack: 'model-routing',
    scope: { kind: 'global', key: '' },
    key,
    value,
  });
  const routes = [
    {
      kind: 'review',
      repos: ['synthetic/one'],
      lines: [
        { provider: 'p1', model: 'm1', harness: 'h1', effort: 'high', stopAtPercent: 80 },
        { provider: 'p2', model: 'm2', daemon: 'mini' },
      ],
    },
  ];
  const rules = [
    {
      line: { provider: 'p1', model: 'm1', daemon: 'local' },
      only: { kinds: ['review'], repos: ['synthetic/one'] },
      never: { projects: ['demo'] },
    },
  ];
  const onHold = [
    { reason: 'limit', line: { provider: 'p1', model: 'm1' }, action: 'move', afterMinutes: 30 },
    { reason: 'network', action: 'wait', afterMinutes: 0 },
  ];

  test('reads routes, line rules and hold rules as sentences and applies them unchanged', async () => {
    db.updateGlobalSettings({ language: 'en' });
    const proposal = [
      routing('routes', routes),
      routing('rules', rules),
      routing('onHold', onHold),
    ];
    const reply = await invoke('pack.preferences.ask', {
      requestId: 'routing',
      values: proposal,
    });
    const { questionId } = (reply as { value: { questionId: string } }).value;
    const question = service.todos.getQuestion(questionId)!;
    expect(question.text.split('\n').slice(2)).toEqual([
      '- Set “Which lines does each kind of work prefer?” to `review` work in `synthetic/one` uses `m1` from `p1` on `h1` at `high` effort up to 80% usage, then `m2` from `p2` on machine `mini`.',
      '- Set “Where may each line be used?” to `m1` from `p1` on this machine only for `review` work in `synthetic/one`, never for any work in project `demo`.',
      '- Set “When a worker is held on a line, how long should it wait before Neo hears?” to tell Neo after 30 minutes when `m1` from `p1` reaches a usage limit; keep waiting when a line has a network problem.',
    ]);
    const [text] = neoSystemCardCodes(question, []).textCodes!;
    expect(text.params.zh.split('\n').slice(2)).toEqual([
      '- 把「各类工作优先用哪些模型线路？」设为：`synthetic/one` 的 `review` 工作用 `p1` 的 `m1`（工具 `h1`，思考等级 `high`，用量上限 80%），然后 `p2` 的 `m2`（机器 `mini`）。',
      '- 把「每条线路可以用在哪里？」设为：`p1` 的 `m1`（本机） 只用于 `synthetic/one` 的 `review` 工作，不用于 项目 `demo` 的任何工作。',
      '- 把「工作者被某条线路挡住时，等多久再告诉 Neo？」设为：`p1` 的 `m1` 用量到上限时，30 分钟后告诉 Neo；线路网络出问题时，一直等待。',
    ]);
    await invoke('neo.question.answer', { questionId, answer: option(questionId, 0) }, human);
    for (const value of proposal)
      expect(await invoke('pack.preferences.get', value)).toMatchObject({
        value: { preference: { value: value.value, setBy: 'human' } },
      });
  });

  test('offers structured alternatives without raw JSON and applies the picked one', async () => {
    db.updateGlobalSettings({ language: 'zh-Hans' });
    const reply = await invoke('pack.preferences.ask', {
      requestId: 'routing-choice',
      alternatives: [[routing('onHold', onHold)], [routing('onHold', [])]],
    });
    const { questionId } = (reply as { value: { questionId: string } }).value;
    const question = service.todos.getQuestion(questionId)!;
    expect(question.options).toEqual([
      'p1 的 m1 用量到上限时，30 分钟后告诉 Neo；线路网络出问题时，一直等待',
      '无',
      '暂时使用默认设置',
    ]);
    expect(question.text).not.toMatch(/[{[]|object Object/);
    const codes = neoSystemCardCodes(question, []);
    expect(codes.textCodes![0].params.zh).toBe(question.text);
    expect(codes.optionCodes![2].params).toEqual({
      en: 'Use the default for now',
      zh: '暂时使用默认设置',
    });
    await invoke('neo.question.answer', { questionId, answer: option(questionId, 0) }, human);
    expect(await invoke('pack.preferences.get', routing('onHold', null))).toMatchObject({
      value: { preference: { value: onHold } },
    });
  });

  test('labels every merge choice and empty sign-off paths without raw enum names', async () => {
    db.updateGlobalSettings({ language: 'zh-Hans' });
    const proposal = [
      ...values.slice(0, 1),
      { ...values[0], scope: { kind: 'repo', key: 'synthetic/two' }, value: 'human' },
      { ...values[0], key: 'humanSignoff', value: [] },
    ];
    const reply = await invoke('pack.preferences.ask', {
      askId: 'ask',
      requestId: 'labels',
      values: proposal,
    });
    const id = (reply as { value: { questionId: string } }).value.questionId;
    const text = service.todos.getQuestion(id)!.text;
    expect(text).toContain('把 `synthetic/two` 的「合并规则」设为「人工批准」。');
    expect(text).toContain('的「人工审批路径或标签」设为「无额外人工审批路径或标签」。');
    expect(text).not.toContain('review_bot');
    expect(text).not.toContain('humanSignoff');
    expect(text).not.toContain('[]');
  });

  test('agent post-answer payload injection and rebinding are refused', async () => {
    const questionId = await propose();
    await invoke('neo.question.answer', { questionId, answer: option(questionId, 0) }, human);
    const before = await saved();
    expect(
      await invoke('pack.preferences.applyAnswer', {
        questionId,
        values: [{ ...values[0], value: 'ci_only' }],
      })
    ).toMatchObject({ kind: 'failed', code: 'invalid_input' });
    expect(
      await invoke('pack.preferences.ask', {
        askId: 'ask',
        requestId: 'synthetic-request',
        values: [{ ...values[0], value: 'ci_only' }],
      })
    ).toMatchObject({ value: { ok: false } });
    expect(await invoke('pack.preferences.set', { ...values[0], value: 'ci_only' })).toMatchObject({
      kind: 'failed',
      code: 'forbidden',
    });
    expect(await saved()).toEqual(before);
  });
  test.each(['button keep', 'B', 'yes', 'Please change the proposal'])(
    'human %s never writes settings',
    async (answer) => {
      const questionId = await propose();
      if (answer === 'button keep')
        await invoke('neo.question.answer', { questionId, answer: option(questionId, 1) }, human);
      else await chat(questionId, answer);
      expect(service.todos.getQuestion(questionId)?.state).toBe(
        answer === 'button keep' ? 'answered' : 'open'
      );
      expect(await invoke('pack.preferences.applyAnswer', { questionId })).toMatchObject({
        value: { ok: false },
      });
      expect(await saved()).toMatchObject({ value: { preferences: [] } });
    }
  );
  test.each(['1', 'the apply option'])(
    'a human chat %s leaves the proposal open without applying it',
    async (words) => {
      const questionId = await propose();
      await chat(questionId, words === '1' ? words : option(questionId, 0));
      expect(await invoke('neo.question.get', { questionId })).toMatchObject({
        value: { answeredByHuman: false, question: { state: 'open' } },
      });
      expect(await saved()).toMatchObject({
        value: { preferences: [] },
      });
    }
  );

  test('agents cannot answer; legacy/unbound human yes has no settings effect', async () => {
    const questionId = await propose();
    expect(
      await invoke('neo.question.answer', { questionId, answer: option(questionId, 0) })
    ).toMatchObject({
      kind: 'failed',
      code: 'forbidden',
    });
    const legacy = service.todos.askQuestion(
      'legacy',
      'ask',
      {
        text: 'Legacy',
        kind: 'yesno',
        options: null,
        multiple: false,
        noLabel: 'No',
        yesLabel: 'Yes',
      },
      1
    );
    service.todos.answerQuestion(legacy, 'yes', 'button', 2);
    expect(await invoke('pack.preferences.applyAnswer', { questionId: 'legacy' })).toMatchObject({
      value: { ok: false },
    });
    expect(await saved()).toMatchObject({ value: { preferences: [] } });
  });
  test.each(['button', 'chat', 'applyAnswer'])(
    'a yes/no proposal answered yes saves nothing by %s',
    async (surface) => {
      const questionId = 'legacy-settings';
      openHumanCard(
        service.todos,
        questionId,
        'ask',
        {
          text: 'Apply these settings?',
          kind: 'yesno',
          options: null,
          multiple: false,
          noLabel: 'Keep current settings',
          yesLabel: 'Apply these settings',
        },
        1
      );
      db.getDatabase()
        .prepare(
          'INSERT INTO neo_pack_preference_proposals (question_id, request_id, values_json, question_text) VALUES (?, ?, ?, ?)'
        )
        .run(questionId, 'legacy', JSON.stringify(values), 'Apply these settings?');
      if (surface === 'chat') await chat(questionId, 'yes');
      else await invoke('neo.question.answer', { questionId, answer: 'yes' }, human);
      if (surface === 'applyAnswer')
        expect(await invoke('pack.preferences.applyAnswer', { questionId })).toMatchObject({
          value: { ok: false },
        });
      expect(await saved()).toMatchObject({ value: { preferences: [] } });
    }
  );
  test('invalid values leave neither question nor proposal; retry preserves question identity', async () => {
    expect(
      await invoke('pack.preferences.ask', {
        askId: 'ask',
        requestId: 'synthetic-request',
        values: [{ ...values[0], value: 'invalid' }],
      })
    ).toMatchObject({ value: { ok: false } });
    expect(service.todos.standaloneQuestions()).toEqual([]);
    expect(service.todos.listOpenMatters().map(({ id }) => id)).toEqual(['ask']);
    const id = await propose();
    expect(await propose()).toBe(id);
    expect(service.todos.standaloneQuestions().map((question) => question.id)).toEqual([id]);
    expect(service.todos.listOpenMatters().map((ask) => ask.id)).toEqual(['ask']);
  });
  test.each([1, 0, 'retired'] as const)(
    'retry after %s reports a closed question and a new request reaches the human',
    async (answer) => {
      const questionId = await propose();
      if (answer === 'retired')
        service.todos.retireQuestion(service.todos.getQuestion(questionId)!, 'superseded', null, 2);
      else
        await invoke(
          'neo.question.answer',
          { questionId, answer: option(questionId, answer) },
          human
        );
      expect(
        await invoke('pack.preferences.ask', {
          askId: 'ask',
          requestId: 'synthetic-request',
          values,
        })
      ).toMatchObject({ value: { ok: false, reason: 'question_closed' } });
      const next = await invoke('pack.preferences.ask', {
        askId: 'ask',
        requestId: 'replacement-request',
        values,
      });
      expect(next).toMatchObject({ value: { ok: true } });
      const nextId = (next as { value: { questionId: string } }).value.questionId;
      expect(nextId).not.toBe(questionId);
      expect(service.todos.getQuestion(nextId)?.state).toBe('open');
    }
  );
  test('question/proposal creation rolls back together and changed question text cannot authorize old values', async () => {
    db.getDatabase().exec(
      `CREATE TRIGGER synthetic_proposal_failure BEFORE INSERT ON neo_pack_preference_proposals BEGIN SELECT RAISE(ABORT,'synthetic_failure'); END`
    );
    expect(
      await invoke('pack.preferences.ask', { askId: 'ask', requestId: 'fail', values })
    ).toMatchObject({ kind: 'failed' });
    expect(service.todos.listOpenMatters().map(({ id }) => id)).toEqual(['ask']);
    db.getDatabase().exec('DROP TRIGGER synthetic_proposal_failure');
    const questionId = await propose();
    db.getDatabase()
      .prepare("UPDATE neo_questions SET text='Different proposal' WHERE id=?")
      .run(questionId);
    expect(
      await invoke('neo.question.answer', { questionId, answer: option(questionId, 0) }, human)
    ).toMatchObject({ kind: 'failed' });
    expect(service.todos.getQuestion(questionId)?.state).toBe('open');
    expect(await saved()).toMatchObject({ value: { preferences: [] } });
  });

  test('stored proposal fields cannot be edited, and application failure rolls back the human answer and all values', async () => {
    const questionId = await propose();
    expect(() =>
      db
        .getDatabase()
        .prepare(
          "UPDATE neo_pack_preference_proposals SET values_json = '[]' WHERE question_id = ?"
        )
        .run(questionId)
    ).toThrow();
    db.getDatabase().exec(
      `CREATE TRIGGER synthetic_write_failure BEFORE INSERT ON neo_pack_preferences WHEN NEW.scope_key='synthetic/two' BEGIN SELECT RAISE(ABORT,'synthetic_failure'); END`
    );
    expect(
      await invoke('neo.question.answer', { questionId, answer: option(questionId, 0) }, human)
    ).toMatchObject({ kind: 'failed' });
    expect(service.todos.getQuestion(questionId)?.state).toBe('open');
    expect(await saved()).toMatchObject({ value: { preferences: [] } });
  });

  test('a choice between alternatives applies only the option the human picks', async () => {
    db.updateGlobalSettings({ language: 'en' });
    const strategy = (value: string) => ({
      pack: 'coding',
      scope: { kind: 'repo', key: 'synthetic/one' },
      key: 'mergePolicy',
      value,
    });
    const ask = (requestId: string) =>
      invoke('pack.preferences.ask', {
        askId: 'ask',
        requestId,
        alternatives: [[strategy('review_bot')], [strategy('ci_only')], [strategy('human')]],
      });
    const reply = await ask('strategy');
    expect(reply).toMatchObject({ value: { ok: true } });
    const questionId = (reply as { value: { questionId: string } }).value.questionId;
    expect(await ask('strategy')).toEqual(reply);
    expect(service.todos.getQuestion(questionId)!.text).toContain(
      'How are pull requests reviewed?'
    );
    expect(service.todos.getQuestion(questionId)!.text).toContain('synthetic/one');
    db.updateGlobalSettings({ language: 'zh-Hans' });
    const translated = (await ask('strategy-chinese')) as { value: { questionId: string } };
    expect(service.todos.getQuestion(translated.value.questionId)!.text).toContain(
      '如何审查拉取请求？'
    );
    expect(service.todos.getQuestion(translated.value.questionId)!.text).toContain('synthetic/one');
    db.updateGlobalSettings({ language: 'en' });
    expect(service.todos.getQuestion(questionId)).toMatchObject({
      kind: 'choice',
      multiple: false,
      options: [
        'CI and review bot approval',
        'CI passes',
        'Human approval',
        'Use the default for now',
      ],
    });
    expect(await invoke('pack.preferences.applyAnswer', { questionId })).toMatchObject({
      value: { ok: false },
    });
    expect(await saved()).toMatchObject({ value: { preferences: [] } });
    await invoke('neo.question.answer', { questionId, answer: option(questionId, 1) }, human);
    expect(await saved()).toMatchObject({
      value: { preferences: [{ ...strategy('ci_only'), setBy: 'human' }] },
    });

    const kept = (await ask('strategy-kept')) as { value: { questionId: string } };
    await invoke(
      'neo.question.answer',
      { questionId: kept.value.questionId, answer: option(kept.value.questionId, 3) },
      human
    );
    expect(await saved()).toMatchObject({
      value: { preferences: [{ ...strategy('ci_only'), setBy: 'human' }] },
    });
  });

  test('a six-option choice keeps the final button available after a chat reply', async () => {
    const choice = (count: number) =>
      invoke('pack.preferences.ask', {
        askId: 'ask',
        requestId: `letters-${count}`,
        alternatives: Array.from({ length: count }, (_, index) => [
          { ...values[2], value: index % 2 ? 'ci_only' : 'human' },
          { ...values[2], key: 'humanSignoff', value: [`docs/${index}/**`] },
        ]),
      });
    expect(await choice(6)).toMatchObject({ kind: 'failed' });
    const reply = (await choice(5)) as { value: { questionId: string } };
    const questionId = reply.value.questionId;
    expect(service.todos.getQuestion(questionId)!.options).toHaveLength(6);
    expect(service.todos.getQuestion(questionId)!.text).toContain('Choose one of these settings?');
    expect(service.todos.getQuestion(questionId)!.text).not.toContain('| --- |');
    await chat(questionId, '6');
    expect(service.todos.getQuestion(questionId)).toMatchObject({ state: 'open', answer: null });
    await invoke('neo.question.answer', { questionId, answer: option(questionId, 5) }, human);
    expect(service.todos.getQuestion(questionId)).toMatchObject({
      state: 'answered',
      answer: ['Use the default for now'],
    });
    expect(await saved()).toMatchObject({ value: { preferences: [] } });
  });
});
