import type { NeoAskEntry, NeoQuestionEntry, NeoTodoEntry } from '@hyperneo/shared/types/neo-ask';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectionManager } from '../../lib/connection-manager.ts';
import { locale, t } from '../../lib/i18n/index.ts';
import { toastsSignal } from '../../lib/toast.ts';
import * as clipboard from '../../lib/utils.ts';
import { NeoAskTodos, QuestionBox, neoQuestionAnswerLabel } from '../NeoAskTodos.tsx';
import { neoAskEntriesInOrder, neoAskEntryGroup, neoDonePageMerge } from '../neo-asks.ts';
import { neoRelativeTime } from '../neo-time.ts';
import guidanceQuestions from './fixtures/question-guidance.json';

type AttachedQuestionEntry = NeoQuestionEntry & { askId: string };

beforeEach(() => {
  locale.value = 'zh-Hans';
  sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  toastsSignal.value = [];
  locale.value = 'en';
});

const todo = (id: string, patch: Partial<NeoTodoEntry> = {}): NeoTodoEntry => ({
  id,
  desktopApps: [{ bundleId: 'com.google.Chrome', name: 'Chrome' }],
  askId: 'ask',
  position: 0,
  priority: 'normal',
  dependsOn: null,
  title: `Todo ${id}`,
  doneWhen: 'PR 合进 main',
  check: null,
  instruction: 'Do it',
  named: null,
  state: 'todo',
  reason: null,
  blockedReason: null,
  nextAction: null,
  blockedBy: null,
  replacedBy: null,
  addedAfterStart: false,
  approvedAt: null,
  approvalQuestionId: null,
  report: null,
  evidence: null,
  createdAt: 1,
  updatedAt: 1,
  startedAt: null,
  finishedAt: null,
  status: '没开始',
  link: null,
  remoteLink: null,
  ...patch,
});

const question = (id: string, patch: Partial<AttachedQuestionEntry>): AttachedQuestionEntry => ({
  id,
  askId: 'ask',
  text: `Question ${id}`,
  kind: 'reply',
  options: null,
  multiple: false,
  noLabel: null,
  yesLabel: null,
  todos: [],
  state: 'open',
  answer: null,
  answeredBy: null,
  answeredAt: null,
  retiredReason: null,
  replacedBy: null,
  createdAt: 1,
  ...patch,
});

const entry = (patch: Partial<NeoAskEntry>): NeoAskEntry => ({
  ask: {
    id: 'ask',
    projectId: null,
    parentId: null,
    sessionId: 'neo',
    originMessageId: null,
    topic: null,
    title: 'iOS 卡片照网页第二版改',
    request: 'x',
    status: 'open',
    outcome: null,
    createdAt: 1,
    updatedAt: 1,
    settledAt: null,
  },
  state: 'todo',
  todos: [],
  doneCount: patch.todos?.filter((todo) => todo.state === 'done').length ?? 0,
  questions: [],
  ...patch,
});

const toggleAll = (app: ReturnType<typeof render>) => {
  const dialog = app.queryByRole('dialog');
  fireEvent.click(
    dialog
      ? within(dialog).getByRole('button', { name: 'Close modal' })
      : app.getByRole('button', { name: /^(All|全部) ·/ })
  );
};

describe('NeoAskTodos', () => {
  it('uses creation facts, hides row times, and shows lifecycle time only in expanded details', () => {
    const at = Date.now() - 120_000;
    const value = entry({
      todos: [todo('timed', { createdAt: at, startedAt: at + 30_000, finishedAt: at + 60_000 })],
      questions: [question('timed', { createdAt: at })],
    });
    value.ask.createdAt = at;
    value.ask.updatedAt = Date.now();
    const app = render(<NeoAskTodos entry={value} onAnswer={vi.fn()} />);
    const status = app.container.querySelector('[data-ask-status]')!;
    expect(status.querySelector('time')).toBeNull();
    expect(status.getAttribute('title')).toBe(
      `创建于 · ${neoRelativeTime(at, Date.now(), 'zh-Hans')!.full}`
    );
    expect(app.container.querySelector('[data-ask-question] time')?.getAttribute('datetime')).toBe(
      new Date(at).toISOString()
    );
    const row = app.container.querySelector('[data-ask-todo]')!;
    expect(row.querySelector('time')).toBeNull();
    fireEvent.click(
      within(row as HTMLElement).getByRole('button', { name: /显示详情|Show details/ })
    );
    expect(row.querySelector('[data-todo-details] time')?.getAttribute('datetime')).toBe(
      new Date(at + 60_000).toISOString()
    );
    expect(row.textContent).toContain('完成于');
  });

  it.each([
    { finishedAt: null, startedAt: 2_000, createdAt: 1_000, expected: 2_000 },
    { finishedAt: NaN, startedAt: 0, createdAt: 1_000, expected: 1_000 },
    { finishedAt: null, startedAt: null, createdAt: 0, expected: null },
  ])('uses the next valid lifecycle fact in expanded details %o', (dates) => {
    const app = render(
      <NeoAskTodos
        entry={entry({ todos: [todo('dates', { ...dates, updatedAt: Date.now() })] })}
        onAnswer={vi.fn()}
      />
    );
    const row = app.container.querySelector('[data-ask-todo]')!;
    fireEvent.click(
      within(row as HTMLElement).getByRole('button', { name: /显示详情|Show details/ })
    );
    expect(row.querySelector('time')?.getAttribute('datetime') ?? null).toBe(
      dates.expected ? new Date(dates.expected).toISOString() : null
    );
  });

  it('omits the completion line when a todo has an empty completion string', () => {
    locale.value = 'en';
    const app = render(
      <NeoAskTodos
        entry={entry({
          todos: [todo('internal', { doneWhen: '' })],
        })}
        onAnswer={vi.fn()}
      />
    );
    expect(app.getAllByText('Todo internal').length).toBeGreaterThan(0);
    expect(app.queryByText(/^Done when:/)).toBeNull();
    expect(app.queryByRole('button', { name: /Open current file/ })).toBeNull();
  });
  it('loads todo bodies only after opening a summary without open questions', async () => {
    locale.value = 'en';
    const summary = entry({
      summary: { todoCount: 1, questionCount: 1, openQuestionCount: 0 },
      todos: [todo('one', { instruction: null })],
      questions: [],
    });
    const answer = vi.fn();
    const load = vi.fn().mockResolvedValue({
      ...summary,
      summary: undefined,
      questions: [question('choice', { kind: 'choice', options: ['Ship', 'Wait'] })],
      todos: [todo('one', { instruction: 'Full task instructions', report: 'Full worker report' })],
    });
    const app = render(<NeoAskTodos entry={summary} onAnswer={answer} onLoadDetails={load} />);
    expect(load).not.toHaveBeenCalled();
    expect(app.queryByRole('button', { name: 'Ship' })).toBeNull();
    fireEvent.click(app.getByRole('button', { name: /Show details.*Todo one/i }));
    await waitFor(() => expect(app.getByText('Full worker report')).toBeTruthy());
    expect(app.getByText('Full task instructions')).toBeTruthy();
    expect(load).toHaveBeenCalledWith('ask');
    fireEvent.click(app.getByRole('button', { name: 'Ship' }));
    expect(answer).toHaveBeenCalledWith('choice', ['Ship']);
  });
  it('shows Confirm and Cancel on a yes/no card without labels', async () => {
    locale.value = 'zh-Hans';
    const summary = entry({
      summary: { todoCount: 0, questionCount: 1, openQuestionCount: 1 },
      todos: [],
    });
    const answer = vi.fn();
    const load = vi.fn().mockResolvedValue({
      ...summary,
      summary: undefined,
      questions: [question('propose', { kind: 'yesno' })],
      todos: [],
    });
    const app = render(<NeoAskTodos entry={summary} onAnswer={answer} onLoadDetails={load} />);
    await waitFor(() => expect(app.getByRole('button', { name: '确定' })).toBeTruthy());
    fireEvent.click(app.getByRole('button', { name: '取消' }));
    expect(answer).toHaveBeenCalledWith('propose', 'no');
  });
  it('loads every open question above todos while the summary stays collapsed', async () => {
    locale.value = 'en';
    const summary = entry({
      summary: { todoCount: 1, questionCount: 4, openQuestionCount: 2 },
      todos: [todo('one', { instruction: null })],
    });
    const answer = vi.fn();
    const load = vi.fn().mockResolvedValue({
      ...summary,
      summary: undefined,
      questions: [
        question('choice', { kind: 'choice', options: ['Ship', 'Wait'] }),
        question('confirm', { kind: 'yesno', yesLabel: 'Proceed', noLabel: 'Stop' }),
        question('old', { state: 'answered', answer: 'Old answer' }),
        question('retired', { state: 'retired' }),
      ],
      todos: [todo('one', { report: 'Hidden worker report' })],
    });
    const app = render(<NeoAskTodos entry={summary} onAnswer={answer} onLoadDetails={load} />);
    await waitFor(() => expect(app.getByRole('button', { name: 'Ship' })).toBeTruthy());
    expect(load).toHaveBeenCalledExactlyOnceWith('ask');
    expect(app.container.querySelector('[data-ask-details]')).toBeNull();
    expect(app.queryByText('Hidden worker report')).toBeNull();
    expect(app.queryByText('Question old')).toBeNull();
    expect(app.queryByText('Question retired')).toBeNull();
    expect(
      [...app.container.querySelectorAll('[data-ask-question], [data-ask-todo]')].map(
        (node) => node.getAttribute('data-ask-question') ?? node.getAttribute('data-ask-todo')
      )
    ).toEqual(['choice', 'confirm', 'one']);
    fireEvent.click(app.getByRole('button', { name: 'Ship' }));
    fireEvent.click(app.getByRole('button', { name: 'Proceed' }));
    expect(answer.mock.calls).toEqual([
      ['choice', ['Ship']],
      ['confirm', 'yes'],
    ]);
    toggleAll(app);
    toggleAll(app);
    expect(app.getByRole('button', { name: 'Ship' })).toBeTruthy();
    expect(app.getByRole('button', { name: 'Stop' })).toBeTruthy();
    load.mockResolvedValueOnce({
      ...summary,
      summary: undefined,
      ask: { ...summary.ask, updatedAt: 2 },
      questions: [question('choice', { state: 'answered', answer: ['Ship'] })],
    });
    app.rerender(
      <NeoAskTodos
        entry={{
          ...summary,
          ask: { ...summary.ask, updatedAt: 2 },
          summary: { todoCount: 1, questionCount: 1, openQuestionCount: 0 },
        }}
        onAnswer={answer}
        onLoadDetails={load}
      />
    );
    await waitFor(() => expect(app.queryByRole('button', { name: 'Ship' })).toBeNull());
    expect(app.container.querySelector('[data-ask-details]')).toBeNull();
  });

  it('loads questions arriving on a later summary revision without expanding', async () => {
    locale.value = 'en';
    const summary = entry({ summary: { todoCount: 0, questionCount: 0, openQuestionCount: 0 } });
    const load = vi.fn().mockResolvedValue({
      ...summary,
      summary: undefined,
      questions: [question('new', { kind: 'choice', options: ['Continue', 'Pause'] })],
    });
    const app = render(<NeoAskTodos entry={summary} onAnswer={vi.fn()} onLoadDetails={load} />);
    expect(load).not.toHaveBeenCalled();
    app.rerender(
      <NeoAskTodos
        entry={{
          ...summary,
          ask: { ...summary.ask, updatedAt: 2 },
          summary: { todoCount: 0, questionCount: 1, openQuestionCount: 1 },
        }}
        onAnswer={vi.fn()}
        onLoadDetails={load}
      />
    );
    await waitFor(() => expect(app.getByRole('button', { name: 'Continue' })).toBeTruthy());
    expect(app.container.querySelector('[data-ask-details]')).toBeNull();
  });

  it.each([
    ['en', 'Matter actions', 'Copy link', 'open', 'https://cards.example.test'],
    ['zh-Hans', '更多操作', '复制链接', 'done', 'http://127.0.0.1:43210'],
    ['en', 'Matter actions', 'Copy link', 'dropped', 'https://other.example.test:9443'],
  ] as const)(
    'copies the card link (%s, %s, %s, %s, %s)',
    async (language, menu, label, status, origin) => {
      vi.stubGlobal('location', new URL(`${origin}/neo?key=synthetic#card`));
      locale.value = language;
      const copy = vi.spyOn(clipboard, 'copyToClipboard').mockResolvedValue(true);
      const data = entry({});
      data.ask.status = status;
      data.ask.title = 'Review [iOS] \\ API\nnext step';
      const url = location.href;
      const answer = vi.fn();
      const app = render(<NeoAskTodos entry={data} onAnswer={answer} disabled />);
      try {
        fireEvent.click(app.getByRole('button', { name: menu }));
        fireEvent.click(app.getByRole('menuitem', { name: label }));
        await waitFor(() =>
          expect(copy).toHaveBeenCalledWith(
            `[Review \\[iOS\\] \\\\ API next step](${origin}/ask/ask.md)`
          )
        );
        await waitFor(() => expect(app.queryByRole('menuitem', { name: label })).toBeNull());
        expect(location.href).toBe(url);
        expect(answer).not.toHaveBeenCalled();
      } finally {
        copy.mockRestore();
        vi.unstubAllGlobals();
      }
    }
  );

  it('copies a plain Unicode card title verbatim', async () => {
    const copy = vi.spyOn(clipboard, 'copyToClipboard').mockResolvedValue(true);
    const data = entry({});
    const app = render(<NeoAskTodos entry={data} onAnswer={vi.fn()} />);
    try {
      fireEvent.click(app.getByRole('button', { name: '更多操作' }));
      fireEvent.click(app.getByRole('menuitem', { name: '复制链接' }));
      await waitFor(() =>
        expect(copy).toHaveBeenCalledWith(
          `[${data.ask.title}](${location.origin}/ask/${data.ask.id}.md)`
        )
      );
    } finally {
      copy.mockRestore();
    }
  });

  it('copies a quote after expanding and reopening a collapsed card', async () => {
    locale.value = 'en';
    const copy = vi.spyOn(clipboard, 'copyToClipboard').mockResolvedValue(true);
    const data = entry({});
    data.ask.outcome = '> Ready **to send**.\n>\n> Thank you.';
    const app = render(<NeoAskTodos entry={data} onAnswer={vi.fn()} />);
    try {
      expect(app.queryByRole('button', { name: 'Copy quote' })).toBeNull();
      toggleAll(app);
      await waitFor(() => expect(app.getByRole('button', { name: 'Copy quote' })).toBeTruthy());
      fireEvent.click(app.getByRole('button', { name: 'Copy quote' }));
      await waitFor(() => expect(copy).toHaveBeenLastCalledWith('Ready to send.\n\nThank you.'));
      toggleAll(app);
      expect(app.queryByRole('button', { name: 'Copy quote' })).toBeNull();
      toggleAll(app);
      await waitFor(() =>
        expect(app.getAllByRole('button', { name: 'Copy quote' })).toHaveLength(1)
      );
    } finally {
      copy.mockRestore();
    }
  });

  it('shows what a goal is done when', () => {
    locale.value = 'en';
    const data = entry({});
    const app = render(<NeoAskTodos entry={data} onAnswer={vi.fn()} />);
    expect(app.queryByText('Done when:')).toBeNull();
    app.rerender(
      <NeoAskTodos
        entry={{ ...data, ask: { ...data.ask, doneWhen: '100 people use it' } }}
        onAnswer={vi.fn()}
      />
    );
    expect(app.getByText('100 people use it')).toBeTruthy();
  });

  it.each(['open', 'done', 'dropped'] as const)('offers ask Reply for a %s card', (status) => {
    locale.value = 'en';
    const data = entry({});
    data.ask.status = status;
    const reply = vi.fn();
    const settle = vi.fn();
    const app = render(
      <NeoAskTodos entry={data} onAnswer={vi.fn()} onReplyAsk={reply} onSettle={settle} />
    );
    fireEvent.click(app.getByRole('button', { name: 'Matter actions' }));
    expect(app.queryByRole('menuitem', { name: 'Mark done' }) !== null).toBe(status === 'open');
    fireEvent.click(app.getByRole('menuitem', { name: 'Reply', exact: true }));
    expect(reply).toHaveBeenCalledOnce();
    expect(settle).not.toHaveBeenCalled();
  });

  it('shows the topic at left and filters by its key when tapped', () => {
    const data = entry({ state: 'waiting' });
    data.ask.topic = '家长控制';
    data.ask.topicKey = 'p';
    const onTopic = vi.fn();
    const app = render(<NeoAskTodos entry={data} onAnswer={vi.fn()} onTopic={onTopic} />);
    const topic = app.getByRole('button', { name: '家长控制' });
    expect(topic.hasAttribute('data-topic-swatch')).toBe(true);
    expect(topic.style.borderColor).toBe('var(--neo-teal)');
    expect(topic.style.color).toBe('var(--neo-teal)');
    fireEvent.click(topic);
    expect(onTopic).toHaveBeenCalledWith('p');
  });

  it('shows no topic when the ask has none', () => {
    const app = render(<NeoAskTodos entry={entry({})} onAnswer={vi.fn()} onTopic={vi.fn()} />);
    expect(app.container.querySelector('[data-topic-swatch]')).toBeNull();
  });

  it.each([
    ['waiting', '等你', 'text-warning', true],
    ['doing', '在做', 'text-[var(--neo-teal)]', false],
    ['todo', '没开始', 'text-fg-faint', false],
    ['done', '做完', 'text-success', false],
    ['dropped', '放弃了', 'text-fg-faint', false],
  ] as const)('shows the %s state as a colored word with no dot', (state, word, tone, bold) => {
    const app = render(<NeoAskTodos entry={entry({ state })} onAnswer={vi.fn()} />);
    const label = app.getByText(word);
    expect(label.closest('[data-ask-status]')).toBeTruthy();
    expect(label.className).toContain(tone);
    expect(label.className).not.toContain('rounded-full');
    expect(app.container.querySelector('[data-ask-status] .rounded-full')).toBeNull();
    expect(label.className.includes('font-semibold')).toBe(bold);
  });

  it('disables ask Reply while the card is unavailable', () => {
    locale.value = 'en';
    const reply = vi.fn();
    const app = render(
      <NeoAskTodos entry={entry({})} disabled onAnswer={vi.fn()} onReplyAsk={reply} />
    );
    fireEvent.click(app.getByRole('button', { name: 'Matter actions' }));
    expect((app.getByRole('menuitem', { name: 'Reply' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(app.getByRole('menuitem', { name: 'Reply' }));
    expect(reply).not.toHaveBeenCalled();
  });

  it('renders settled discussion document and PR links without completing execution', async () => {
    locale.value = 'en';
    const original = entry({
      todos: [todo('execute', { title: 'Implement positioning', state: 'todo' })],
    });
    const outcome =
      'Decision: beginner gardeners.\n\n[Positioning document](https://example.test/positioning.md) · [Implementation PR](https://github.com/example/project/pull/8)';
    const app = render(
      <NeoAskTodos entry={{ ...original, ask: { ...original.ask, outcome } }} onAnswer={vi.fn()} />
    );
    toggleAll(app);
    await waitFor(() =>
      expect(app.getByRole('link', { name: 'Positioning document' }).getAttribute('href')).toBe(
        'https://example.test/positioning.md'
      )
    );
    expect(app.getByRole('link', { name: 'Implementation PR' }).getAttribute('href')).toBe(
      'https://github.com/example/project/pull/8'
    );
    expect(
      app.container.querySelector('[data-ask-todo="execute"]')?.getAttribute('data-todo-state')
    ).toBe('todo');
  });

  it('keeps retired focused discussion navigation on the card without a header pill', () => {
    locale.value = 'en';
    const onOpen = vi.fn();
    const focusedSession = {
      adapter: 'hyperneo',
      id: 'discussion',
      name: 'Positioning discussion',
      label: 'HyperNeo · Positioning discussion',
      provider: 'Anthropic',
      link: '/session/discussion',
    };
    const original = entry({
      questions: [question('prepared', { state: 'retired', retiredReason: 'Discuss directly' })],
    });
    const app = render(
      <NeoAskTodos
        entry={{ ...original, ask: { ...original.ask, ...{ focusedSession } } }}
        onOpen={onOpen}
        onAnswer={vi.fn()}
      />
    );
    expect(app.container.querySelector('[data-ask-question]')).toBeNull();
    expect(app.getByText('Positioning discussion · Anthropic')).toBeTruthy();
    expect(app.container.querySelector('[data-ask-focused-session] button')).toBeNull();
    const open = app.getByRole('button', { name: 'Open session: Positioning discussion' });
    expect(open.textContent).toBe('Open');
    expect(open.querySelector('svg')).toBeTruthy();
    fireEvent.click(open);
    expect(onOpen).toHaveBeenCalledWith('/session/discussion', focusedSession.label);
  });

  it.each(['question', 'todo'])('does not duplicate the visible %s session opener', (surface) => {
    locale.value = 'en';
    const source = {
      adapter: 'hyperneo',
      id: 'source',
      name: 'Session source',
      label: 'HyperNeo · Session source',
      provider: 'Anthropic',
      link: '/session/source',
    };
    const value = entry({
      questions: surface === 'question' ? [question('q', { sourceSession: source })] : [],
      todos: surface === 'todo' ? [todo('t', { link: source.link })] : [],
    });
    const onOpen = vi.fn();
    const app = render(
      <NeoAskTodos
        entry={{ ...value, ask: { ...value.ask, focusedSession: source } }}
        onAnswer={vi.fn()}
        onOpen={onOpen}
      />
    );
    expect(app.container.querySelector('[data-ask-focused-session] button')).toBeNull();
    const opens = app.getAllByRole('button', { name: /^Open / });
    expect(opens).toHaveLength(1);
    fireEvent.click(opens[0]);
    expect(onOpen.mock.calls[0][0]).toBe('/session/source');
  });

  it('does not add a session opener for a card shown in the promoted list', () => {
    locale.value = 'en';
    const source = {
      adapter: 'hyperneo',
      id: 'source',
      name: 'Session source',
      label: 'HyperNeo · Session source',
      provider: 'Anthropic',
      link: '/session/source',
    };
    const value = entry({
      state: 'waiting',
      questions: [question('q', { state: 'open', sourceSession: source })],
    });
    const app = render(
      <NeoAskTodos
        entry={{ ...value, ask: { ...value.ask, focusedSession: source } }}
        hideOpenCards
        onAnswer={vi.fn()}
        onOpen={vi.fn()}
      />
    );
    expect(app.queryAllByRole('button', { name: /^Open / })).toHaveLength(0);
  });

  it.each(['codex://threads/worker', 'https://claude.ai/code/synthetic-bridge', '/session/worker'])(
    'opens a question source through the existing opener: %s',
    async (link) => {
      locale.value = 'en';
      const onOpen = vi.fn();
      const onAnswer = vi.fn();
      const sourceSession = {
        adapter: 'codex-desktop',
        id: 'worker',
        name: 'Review worker',
        label: 'Codex · Review worker',
        provider: 'Codex',
        link,
      };
      const app = render(
        <NeoAskTodos
          entry={entry({
            questions: [
              question('source', {
                kind: 'yesno',
                noLabel: 'Wait',
                yesLabel: 'Approve',
                ...{ sourceSession },
              }),
            ],
          })}
          onOpen={onOpen}
          onAnswer={onAnswer}
        />
      );
      const body = app.container.querySelector('#neo-ref-question-source')!;
      expect(body.textContent).not.toContain('Review worker');
      expect(body.textContent).not.toContain('Codex');
      const open = app.getByRole('button', { name: 'Open session: Review worker', exact: true });
      expect(open.textContent).toBe('Open');
      expect(open.querySelector('svg')).toBeTruthy();
      fireEvent.click(open);
      expect(onOpen).toHaveBeenCalledWith(link, 'Codex · Review worker');
      fireEvent.click(app.getByRole('button', { name: 'Approve', exact: true }));
      expect(onAnswer).toHaveBeenCalledWith('source', 'yes');
    }
  );

  it('keeps the same Desktop link subscription when a card snapshot refreshes', async () => {
    locale.value = 'en';
    const source = {
      adapter: 'claude-desktop',
      id: 'worker',
      name: 'Review worker',
      label: 'Claude Desktop · Review worker',
      provider: 'Claude',
      link: null,
    };
    const request = vi.fn(async () => source);
    const unsubscribe = vi.fn();
    const onEvent = vi.fn(() => unsubscribe);
    const hub = vi
      .spyOn(connectionManager, 'getHub')
      .mockResolvedValue({ request, onEvent, onConnection: () => () => {} } as never);
    const card = (text: string) => (
      <NeoAskTodos
        entry={entry({ questions: [question('source', { text, sourceSession: { ...source } })] })}
        onAnswer={vi.fn()}
        onOpen={vi.fn()}
      />
    );
    try {
      const app = render(card('First snapshot'));
      const button = await app.findByRole('button', { name: 'Open session: Review worker' });
      expect(button.hasAttribute('disabled')).toBe(false);
      app.rerender(card('Updated snapshot'));
      await app.findByText('Updated snapshot');
      expect(request).toHaveBeenCalledTimes(1);
      expect(onEvent).toHaveBeenCalledTimes(1);
      expect(unsubscribe).not.toHaveBeenCalled();
    } finally {
      hub.mockRestore();
    }
  });

  it.each([
    { link: null, opener: true },
    { link: 'codex://threads/worker', opener: false },
  ])('omits the source header when navigation is unavailable: %j', ({ link, opener }) => {
    locale.value = 'en';
    const onAnswer = vi.fn();
    const app = render(
      <NeoAskTodos
        entry={entry({
          questions: [
            question('source', {
              kind: 'yesno',
              yesLabel: 'Approve',
              noLabel: 'Wait',
              sourceSession: {
                adapter: 'claude-code',
                id: 'worker',
                name: 'Terminal worker',
                label: 'Claude Code · Terminal worker',
                provider: 'Claude',
                link,
              },
            }),
          ],
        })}
        onOpen={opener ? vi.fn() : undefined}
        onAnswer={onAnswer}
      />
    );
    const header = app.container.querySelector('[data-question-source]');
    expect(header).toBeNull();
    expect(app.queryByRole('button', { name: /^Open session:/ })).toBeNull();
    fireEvent.click(app.getByRole('button', { name: 'Approve', exact: true }));
    expect(onAnswer).toHaveBeenCalledWith('source', 'yes');
  });

  it('copies the attach command of a background session that has no link', async () => {
    locale.value = 'en';
    const copy = vi.spyOn(clipboard, 'copyToClipboard').mockResolvedValue(true);
    const app = render(
      <NeoAskTodos
        entry={entry({
          questions: [
            question('source', {
              sourceSession: {
                adapter: 'claude-code',
                id: 'worker',
                name: 'Background worker',
                label: 'Claude · Background worker',
                provider: 'Claude',
                link: null,
                attach: '1a2b3c4d',
              },
            }),
          ],
        })}
        onOpen={vi.fn()}
        onAnswer={vi.fn()}
      />
    );
    fireEvent.click(app.getByRole('button', { name: 'Copy attach command' }));
    expect(copy).toHaveBeenCalledWith('claude attach 1a2b3c4d');
    await waitFor(() =>
      expect(toastsSignal.value.at(-1)?.message).toContain('claude attach 1a2b3c4d')
    );
    copy.mockRestore();
  });

  it('shows a short localized opener even when the source title is broken', () => {
    const onOpen = vi.fn();
    const app = render(
      <NeoAskTodos
        entry={entry({
          questions: [
            question('source', {
              kind: 'reply',
              sourceSession: {
                adapter: 'codex-desktop',
                id: 'worker',
                name: '( · Codex',
                label: 'Codex · ( · Codex',
                provider: 'Codex',
                link: 'codex://threads/worker',
              },
            }),
          ],
        })}
        onOpen={onOpen}
        onAnswer={vi.fn()}
      />
    );
    expect(app.container.textContent).not.toContain('( · Codex');
    const open = app.getByRole('button', { name: '打开会话：( · Codex', exact: true });
    expect(open.textContent).toBe('打开');
    fireEvent.click(open);
    expect(onOpen).toHaveBeenCalledWith('codex://threads/worker', 'Codex · ( · Codex');
  });

  it('names the destination by its ID when the source has no title', () => {
    locale.value = 'en';
    const app = render(
      <NeoAskTodos
        entry={entry({
          questions: [
            question('source', {
              kind: 'reply',
              sourceSession: {
                adapter: 'hyperneo',
                id: 'worker-without-title',
                name: null,
                label: 'HyperNeo · worker-without-title',
                provider: 'Anthropic',
                link: '/session/worker-without-title',
              },
            }),
          ],
        })}
        onOpen={vi.fn()}
        onAnswer={vi.fn()}
      />
    );
    const open = app.getByRole('button', {
      name: 'Open session: worker-without-title',
      exact: true,
    });
    expect(open.textContent).toBe('Open');
    expect(app.container.querySelector('[data-question-source]')?.textContent).toBe('Open');
  });

  it('offers no session opener for a question without one source', () => {
    locale.value = 'en';
    const app = render(
      <NeoAskTodos
        entry={entry({ questions: [question('general', {})] })}
        onOpen={vi.fn()}
        onAnswer={vi.fn()}
      />
    );
    expect(app.queryByRole('button', { name: /^Open session:/ })).toBeNull();
  });

  it.each(guidanceQuestions)('renders the concise guidance example: $title', async (fixture) => {
    const app = render(
      <NeoAskTodos
        entry={entry({ questions: [question('guidance', { text: fixture.text })] })}
        onAnswer={vi.fn()}
      />
    );
    const body = app.container.querySelector('#neo-ref-question-guidance')!;
    await waitFor(() => expect(body.querySelector('strong')?.textContent).toBe(fixture.keyChoice));
    expect(body.querySelector('p')?.textContent).toBe(fixture.title);
    expect(body.querySelectorAll('ul li')).toHaveLength(fixture.bullets);
    expect(body.querySelectorAll('table tr')).toHaveLength(fixture.tableRows);
    expect(body.textContent).not.toContain('**');
  });

  const detailed = () =>
    entry({
      todos: ['a', 'b', 'c'].map((id) =>
        todo(id, {
          status: `Working on ${id}: ${'A long status line. '.repeat(15)}`,
          report: `Report ${id}: ${'Detailed synthetic report. '.repeat(12)}`,
          evidence: `Evidence ${id}: ${'Observed synthetic result. '.repeat(12)}`,
        })
      ),
    });

  it('shows no computer switch on a todo without its own approved apps', () => {
    locale.value = 'en';
    const app = render(
      <NeoAskTodos
        entry={entry({ todos: [todo('b', { state: 'doing', desktopApps: undefined })] })}
        onAnswer={vi.fn()}
        onDesktopControl={vi.fn()}
      />
    );
    expect(app.container.querySelector('[data-todo-desktop]')).toBeNull();
    expect(app.queryByRole('button', { name: 'Step actions: Todo b' })).toBeNull();
  });

  it('lights the computer unless the human turned it off and switches it from the menu', () => {
    locale.value = 'en';
    const onDesktopControl = vi.fn();
    const app = render(
      <NeoAskTodos
        entry={entry({
          todos: [
            todo('a', { state: 'doing', named: { desktopControl: false } }),
            todo('b', { state: 'doing' }),
            todo('c', { state: 'done' }),
            todo('d', {
              state: 'doing',
              worker: {
                id: 'remote',
                adapter: 'hyperneo',
                name: null,
                label: 'Remote',
                daemon: 'other',
              },
            }),
          ],
        })}
        onAnswer={vi.fn()}
        onDesktopControl={onDesktopControl}
      />
    );
    const lit = [...app.container.querySelectorAll('[data-todo-desktop]')];
    expect(
      lit.map((icon) => icon.closest('[data-ask-todo]')?.getAttribute('data-ask-todo'))
    ).toEqual(['b']);
    expect(lit[0].getAttribute('title')).toBe(
      'Can use Chrome, 1Password on this computer. Click to stop.'
    );
    expect(app.queryByRole('checkbox')).toBeNull();
    fireEvent.click(lit[0]);
    expect(onDesktopControl).not.toHaveBeenCalled();
    fireEvent.click(app.getByRole('button', { name: 'Cancel' }));
    expect(onDesktopControl).not.toHaveBeenCalled();
    fireEvent.click(lit[0]);
    fireEvent.click(app.getByRole('button', { name: 'Stop allowing' }));
    expect(onDesktopControl).toHaveBeenLastCalledWith('b', false);
    fireEvent.click(app.getByRole('button', { name: 'Step actions: Todo a' }));
    fireEvent.click(app.getByText('Let it use this computer'));
    expect(onDesktopControl).toHaveBeenLastCalledWith('a', true);
    fireEvent.click(app.getByRole('button', { name: 'Step actions: Todo b' }));
    expect(app.getByText('Stop letting it use this computer')).toBeTruthy();
    expect(app.queryByRole('button', { name: 'Step actions: Todo d' })).toBeNull();
  });

  it('expands a todo by tapping its row, with no arrow', () => {
    locale.value = 'en';
    const data = detailed();
    const app = render(<NeoAskTodos entry={data} onAnswer={vi.fn()} />);
    const header = app.getByRole('button', { name: 'Show details: Todo a' });
    expect(header.querySelector('svg')).toBeNull();
    fireEvent.click(header);
    expect(app.getByText(data.todos[0].report!.trim())).toBeTruthy();
    expect(header.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(header);
    expect(app.queryByText(data.todos[0].report!.trim())).toBeNull();
  });

  it('leaves the trailing column to Open alone', () => {
    locale.value = 'en';
    const data = detailed();
    data.todos[0] = {
      ...data.todos[0],
      link: '/session/synthetic',
      worker: {
        id: 'synthetic',
        adapter: 'codex-desktop',
        name: 'Synthetic worker',
        label: 'Codex · Synthetic worker',
      },
    };
    const onOpen = vi.fn();
    const app = render(<NeoAskTodos entry={data} onAnswer={vi.fn()} onOpen={onOpen} />);
    const row = app.container.querySelector('[data-ask-todo="a"]')!;
    expect(row.classList.contains('grid-cols-[1rem_minmax(0,1fr)_auto]')).toBe(true);
    const trailing = row.lastElementChild!;
    expect(trailing.querySelectorAll('button')).toHaveLength(1);
    fireEvent.click(app.getByRole('button', { name: 'Open Todo a' }));
    expect(onOpen).toHaveBeenCalledWith('/session/synthetic', 'Codex · Synthetic worker');
    expect(app.queryByText(data.todos[0].report!.trim())).toBeNull();
  });

  it('opens All without bulk-expanding todos or changing the card disclosures', () => {
    locale.value = 'en';
    const data = detailed();
    const app = render(<NeoAskTodos entry={data} onAnswer={vi.fn()} />);
    fireEvent.click(app.getByRole('button', { name: 'Show details: Todo a' }));
    toggleAll(app);
    const dialog = app.getByRole('dialog');
    expect(within(dialog).getByText(data.todos[0].report!.trim())).toBeTruthy();
    expect(within(dialog).queryByText(data.todos[1].report!.trim())).toBeNull();
    toggleAll(app);
    expect(app.queryByRole('dialog')).toBeNull();
    expect(app.getByRole('button', { name: 'Hide details: Todo a' })).toBeTruthy();
  });

  it('remembers each card within the session across switches and remounts without auto-opening new todos', () => {
    locale.value = 'en';
    const data = detailed();
    const other = { ...data, ask: { ...data.ask, id: 'other', title: 'Other card' } };
    const app = render(<NeoAskTodos entry={data} onAnswer={vi.fn()} />);
    fireEvent.click(app.getByRole('button', { name: 'Show details: Todo a' }));
    app.rerender(<NeoAskTodos entry={other} onAnswer={vi.fn()} />);
    expect(app.queryByText(data.todos[0].report!.trim())).toBeNull();
    fireEvent.click(app.getByRole('button', { name: 'Show details: Todo b' }));
    app.rerender(<NeoAskTodos entry={data} onAnswer={vi.fn()} />);
    expect(app.getByText(data.todos[0].report!.trim())).toBeTruthy();
    expect(app.queryByText(data.todos[1].report!.trim())).toBeNull();
    app.unmount();
    const again = render(
      <NeoAskTodos
        entry={{ ...data, todos: [...data.todos, todo('new', { report: 'Fresh report' })] }}
        onAnswer={vi.fn()}
      />
    );
    expect(again.getByText(data.todos[0].report!.trim())).toBeTruthy();
    expect(
      again.getByRole('button', { name: 'Show details: Todo new' }).getAttribute('aria-expanded')
    ).toBe('false');
    expect(again.queryByText('Fresh report')).toBeNull();
  });

  it('omits report and evidence duplicates of each other or the displayed status', () => {
    locale.value = 'en';
    const app = render(
      <NeoAskTodos
        entry={entry({
          todos: [
            todo('a', { status: 'Doing', report: ' Same details ', evidence: 'Same details' }),
            todo('b', { status: 'Done', report: ' Done ', evidence: '  ' }),
          ],
        })}
        onAnswer={vi.fn()}
      />
    );
    fireEvent.click(app.getByRole('button', { name: 'Show details: Todo a' }));
    expect(app.getAllByText('Same details')).toHaveLength(1);
    expect(app.getAllByText('Done')).toHaveLength(1);
  });

  it('gives a todo with nothing more to show no hint and no toggle', () => {
    locale.value = 'en';
    const app = render(
      <NeoAskTodos
        entry={entry({
          todos: [
            todo('a', { report: 'More here' }),
            todo('b', { instruction: null }),
            todo('c', { instruction: null }),
          ],
        })}
        onAnswer={vi.fn()}
      />
    );
    const plain = app.container.querySelector('[data-ask-todo="b"]')!;
    expect(plain.querySelector('[data-todo-hint]')).toBeNull();
    expect(app.queryByRole('button', { name: 'Show details: Todo b' })).toBeNull();
    expect(app.getByRole('button', { name: 'Show details: Todo a' })).toBeTruthy();
    expect(app.container.querySelector('[data-ask-details-toggle]')).toBeTruthy();
  });

  it('keeps Open separate from the disclosure in Chinese', () => {
    const data = detailed();
    data.todos[0].link = '/session/worker';
    const onOpen = vi.fn();
    const app = render(<NeoAskTodos entry={data} onAnswer={vi.fn()} onOpen={onOpen} />);
    fireEvent.click(app.getByRole('button', { name: '打开 Todo a' }));
    expect(onOpen).toHaveBeenCalledWith('/session/worker', 'Todo a');
    expect(app.queryByText(data.todos[0].report!.trim())).toBeNull();
    fireEvent.click(app.getByRole('button', { name: '显示详情：Todo a' }));
    expect(app.getByText(data.todos[0].report!.trim())).toBeTruthy();
  });

  it.each(['open', 'answered', 'retired'] as const)(
    'renders safe question Markdown in the %s state with the real chat renderer',
    async (state) => {
      const text = [
        'First line',
        'Second line with **bold decision** and `inline code`.',
        '',
        '- First item',
        '- Second item',
        '',
        '| Option | Result |',
        '| --- | --- |',
        '| One | Ready |',
        '',
        '[Safe link](https://example.com/verify)',
        '',
        '```text',
        'synthetic code',
        '```',
        '',
        '<script>window.questionInjected = true</script>',
        '<b data-question-injected>Raw HTML</b>',
      ].join('\n');
      const app = render(
        <NeoAskTodos
          entry={entry({
            questions: [
              question('markdown', {
                text,
                state,
                answer: state === 'answered' ? 'Synthetic answer' : null,
                answeredAt: state === 'answered' ? 1 : null,
                retiredReason: state === 'retired' ? 'Synthetic retirement' : null,
              }),
            ],
          })}
          onAnswer={vi.fn()}
        />
      );
      if (state !== 'open')
        fireEvent.click(app.container.querySelector('[data-ask-details-toggle]')!);
      const body = app.baseElement.querySelector('#neo-ref-question-markdown')!;
      await waitFor(() => expect(body.querySelector('table')).toBeTruthy());
      expect(body.querySelector('strong')?.textContent).toBe('bold decision');
      expect(body.querySelectorAll('ul li')).toHaveLength(2);
      expect(body.querySelector('br')).toBeTruthy();
      expect(body.querySelector('code')?.textContent).toBe('inline code');
      expect(body.querySelector('pre code')?.textContent).toContain('synthetic code');
      expect(body.querySelector('a[href="https://example.com/verify"]')).toBeTruthy();
      expect(body.querySelector('script, [data-question-injected]')).toBeNull();
      if (state === 'answered') expect(body.textContent).toContain('Synthetic answer');
      if (state === 'retired') expect(body.textContent).toContain('Synthetic retirement');
    }
  );

  it('labels each answered question once, with its answer and answered time', () => {
    const earlier = new Date(2026, 0, 2, 9, 5).getTime();
    const today = Date.now();
    const app = render(
      <NeoAskTodos
        entry={entry({
          questions: [
            question('old', { state: 'answered', answer: 'yes', answeredAt: earlier }),
            question('new', { state: 'answered', answer: 'yes', answeredAt: today }),
          ],
        })}
        onAnswer={vi.fn()}
      />
    );
    fireEvent.click(app.container.querySelector('[data-ask-details-toggle]')!);
    const line = (id: string) =>
      app.baseElement.querySelector(`#neo-ref-question-${id}`)?.textContent ?? '';
    expect(line('old')).toContain(neoRelativeTime(earlier, Date.now(), 'zh-Hans')!.label);
    expect(line('old')).toMatch(/1月|Jan/);
    expect(app.baseElement.querySelectorAll('#neo-ref-question-new .neo-time-line')).toHaveLength(
      0
    );
    expect(app.baseElement.querySelector('#neo-ref-question-new > .neo-question-time')).toBeNull();
    const answer = app.baseElement.querySelector('#neo-ref-question-new [data-question-answer]')!;
    expect(answer.textContent).toContain('→');
    expect(answer.querySelector('[data-answered-time] time')?.getAttribute('datetime')).toBe(
      new Date(today).toISOString()
    );
  });

  it('puts no on the left and yes on the right, and offers a chat reply', () => {
    const onAnswer = vi.fn();
    const onReply = vi.fn();
    const app = render(
      <NeoAskTodos
        entry={entry({
          state: 'waiting',
          questions: [
            question('q', {
              kind: 'yesno',
              text: '改成新开 Claude Code 会话？',
              noLabel: '先不做',
              yesLabel: '新开 Claude Code 会话',
            }),
          ],
        })}
        onAnswer={onAnswer}
        onReply={onReply}
      />
    );
    const buttons = [...app.container.querySelectorAll('[data-ask-question] button')].map(
      (button) => button.textContent
    );
    expect(buttons).toEqual(['在聊天里回复', '先不做', '新开 Claude Code 会话']);
    fireEvent.click(app.getByRole('button', { name: '新开 Claude Code 会话' }));
    expect(onAnswer).toHaveBeenCalledWith('q', 'yes');
    fireEvent.click(app.getByRole('button', { name: '在聊天里回复' }));
    expect(onReply).toHaveBeenCalledWith(expect.objectContaining({ id: 'q' }));
  });

  it('answers a single choice at once and a multiple choice on confirm', () => {
    const onAnswer = vi.fn();
    const app = render(
      <NeoAskTodos
        entry={entry({
          questions: [
            question('one', {
              kind: 'choice',
              options: ['Keep', 'Cards'],
              optionLabels: ['1', '2'],
            }),
            question('many', {
              kind: 'choice',
              options: ['iPhone', 'iPad'],
              optionLabels: ['1', '2'],
              multiple: true,
            }),
          ],
        })}
        onAnswer={onAnswer}
      />
    );
    fireEvent.click(app.getByRole('button', { name: 'Cards' }));
    expect(onAnswer).toHaveBeenCalledWith('one', ['Cards']);
    fireEvent.click(app.getByRole('checkbox', { name: 'iPad' }));
    fireEvent.click(app.getByRole('button', { name: '确定' }));
    expect(onAnswer).toHaveBeenLastCalledWith('many', ['iPad']);
  });

  it('shows an option detail under it and tags the recommended option', () => {
    const onAnswer = vi.fn();
    const app = render(
      <NeoAskTodos
        entry={entry({
          questions: [
            question('hotel', {
              kind: 'choice',
              options: ['Park Hyatt', 'Hotel Gracery'],
              optionDetails: { 'Hotel Gracery': '离车站 12 分钟，每晚 ¥1,600' },
              recommended: 'Hotel Gracery',
            }),
          ],
        })}
        onAnswer={onAnswer}
      />
    );
    expect(
      [...app.container.querySelectorAll('[data-choice-option]')].map(
        (button) => button.textContent
      )
    ).toEqual(['1Park Hyatt', '2Hotel Gracery推荐离车站 12 分钟，每晚 ¥1,600']);
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.click(app.getByRole('button', { name: /Hotel Gracery/ }));
    expect(onAnswer).toHaveBeenCalledWith('hotel', ['Hotel Gracery']);
  });

  it('numbers each option with the daemon label on single and multiple choice', () => {
    const options = ['先只改服务器', '服务器和客户端一起改'];
    const app = render(
      <NeoAskTodos
        entry={entry({
          questions: [
            question('one', { kind: 'choice', options, optionLabels: ['1', '2'] }),
            question('many', {
              kind: 'choice',
              options,
              optionLabels: ['1', '2'],
              multiple: true,
            }),
          ],
        })}
        onAnswer={() => {}}
      />
    );
    for (const id of ['one', 'many']) {
      const card = app.container.querySelector(`[data-ask-question="${id}"]`)!;
      expect(
        [...card.querySelectorAll('[data-choice-number]')].map((number) => number.textContent)
      ).toEqual(['1', '2']);
    }
    expect(app.getByRole('button', { name: '先只改服务器' })).toBeTruthy();
  });

  it('keeps hostile option details as plain text', () => {
    const app = render(
      <NeoAskTodos
        entry={entry({
          questions: [
            question('one', {
              kind: 'choice',
              options: ['Keep'],
              optionDetails: { Keep: '<img src=x onerror=alert(1)>' },
            }),
          ],
        })}
        onAnswer={() => {}}
      />
    );
    expect(app.container.querySelector('img')).toBeNull();
    expect(app.container.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('shows each choice exactly as written and wraps long options inside the card', () => {
    const long = [
      '保留现在的列表布局，只把每一行的间距、字号和状态标签重新调整一遍，让长标题在手机上也能完整显示而不被截断',
      'Switch every card to the compact table layout with sortable columns, sticky headers, and a much longer description',
      'https://example.test/a-very-long-unbroken-option-token-that-must-still-wrap-inside-the-card',
    ];
    const app = render(
      <NeoAskTodos
        entry={entry({
          questions: [
            question('one', { kind: 'choice', options: long, optionLabels: ['1', '2', '3'] }),
            question('many', {
              kind: 'choice',
              options: long,
              optionLabels: ['1', '2', '3'],
              multiple: true,
            }),
          ],
        })}
        onAnswer={() => {}}
      />
    );
    const one = app.container.querySelector('[data-ask-question="one"]')!;
    const buttons = [...one.querySelectorAll('[data-choice-option]')];
    expect(buttons.map((button) => button.textContent)).toEqual(
      long.map((option, index) => `${index + 1}${option}`)
    );
    for (const button of buttons) {
      expect(button.className).not.toMatch(/shrink-0|truncate|whitespace-nowrap|line-clamp/);
      expect(button.className).toContain('min-w-0');
      expect(button.className).toContain('max-w-full');
      expect(button.className).toContain('[overflow-wrap:anywhere]');
    }
    const many = app.container.querySelector('[data-ask-question="many"]')!;
    expect(
      [...many.querySelectorAll('[data-choice-option]')].map((label) => label.textContent)
    ).toEqual(long.map((option, index) => `${index + 1}${option}`));
  });

  it('draws each todo state with its line and opens a session', () => {
    const onOpen = vi.fn();
    const app = render(
      <NeoAskTodos
        entry={entry({
          state: 'doing',
          todos: [
            todo('a', { state: 'done', status: '#102 已合并', link: '/session/w' }),
            todo('b', { state: 'doing', status: '#103 开着，等 CI' }),
            todo('d', { state: 'removed', status: '换成「Todo e」' }),
            todo('e', { addedAfterStart: true }),
            todo('f', {
              state: 'doing',
              status: '在做',
              statusCodes: [{ code: 'todo.doing', params: {} }],
            }),
          ],
        })}
        onAnswer={() => {}}
        onOpen={onOpen}
      />
    );
    expect(app.getByText('在做')).toBeTruthy();
    expect(app.queryByText('#102 已合并')).toBeNull();
    expect(app.container.querySelector('[aria-label="待办"]')?.textContent).not.toContain('Todo d');
    expect(app.queryByText('新')).toBeNull();
    expect(app.container.querySelector('[data-ask-todo="f"] [data-todo-status]')).toBeNull();
    expect(app.container.querySelector('[data-ask-todo="b"] [data-todo-status]')).toBeTruthy();
    toggleAll(app);
    expect(app.getByText('#102 已合并')).toBeTruthy();
    fireEvent.click(app.getByRole('button', { name: '打开 Todo a' }));
    expect(onOpen).toHaveBeenCalledWith('/session/w', 'Todo a');
  });

  it('shows a blocked todo with its reason in warning and its next action below', () => {
    const app = render(
      <NeoAskTodos
        entry={entry({
          state: 'waiting',
          todos: [
            todo('a', {
              state: 'blocked',
              blockedReason: 'CI 一直红',
              nextAction: '修好测试再推',
              blockedBy: 'failure',
              status: '卡住了：CI 一直红',
            }),
            todo('b', { state: 'blocked', blockedReason: '等人', status: '卡住了：等人' }),
          ],
        })}
        onAnswer={() => {}}
      />
    );
    const reason = app.getByText('卡住了：CI 一直红');
    expect(reason.className).toContain('text-warning');
    fireEvent.click(app.getByRole('button', { name: '显示详情：Todo a' }));
    const rowA = app.container.querySelector('[data-ask-todo="a"]')!;
    expect(rowA.querySelector('[data-todo-next-action]')?.textContent).toBe('下一步：修好测试再推');
    expect(rowA.textContent).not.toContain('check');
    const rowB = app.container.querySelector('[data-ask-todo="b"]')!;
    expect(rowB.querySelector('[data-todo-next-action]')).toBeNull();
    expect(app.getByText('卡住了：等人').className).toContain('text-warning');
  });

  it('shows no next action for a todo waiting on its check', () => {
    const app = render(
      <NeoAskTodos
        entry={entry({
          state: 'doing',
          todos: [
            todo('a', {
              state: 'blocked',
              blockedBy: 'check',
              status: 'Waiting for its result',
              statusCodes: [{ code: 'todo.waitingResult', params: {} }],
              nextAction: 'fix a wrong check with neo.todo.edit',
            }),
          ],
        })}
        onAnswer={() => {}}
      />
    );
    const row = app.container.querySelector('[data-ask-todo="a"]')!;
    expect(row.querySelector('[data-todo-next-action]')).toBeNull();
    expect(row.textContent).toContain('等结果');
    expect(row.textContent).not.toContain('neo.todo.edit');
  });

  it('keeps a non-blocked status muted and shows no next action', () => {
    const app = render(
      <NeoAskTodos
        entry={entry({
          state: 'doing',
          todos: [todo('a', { state: 'doing', nextAction: 'stale', status: '在做' })],
        })}
        onAnswer={() => {}}
      />
    );
    const row = app.container.querySelector('[data-ask-todo="a"]')!;
    expect(row.querySelector('[data-todo-next-action]')).toBeNull();
    expect(row.querySelector('.text-warning')).toBeNull();
  });

  it.each([new Error('stop_failed: offline'), 'settle rejected'])(
    'shows a failed Mark done on its own card and allows retry: %s',
    async (failure) => {
      const onSettle = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(undefined);
      const app = render(<NeoAskTodos entry={entry({})} onAnswer={() => {}} onSettle={onSettle} />);
      fireEvent.click(app.getByRole('button', { name: '更多操作' }));
      fireEvent.click(app.getByRole('menuitem', { name: '标记做完' }));
      await waitFor(() =>
        expect(app.getByRole('alert').textContent).toContain(
          failure instanceof Error ? failure.message : '事项没能关闭，请重试。'
        )
      );
      await waitFor(() => expect(app.queryByRole('menu')).toBeNull());
      fireEvent.click(app.getByRole('button', { name: '更多操作' }));
      fireEvent.click(await app.findByRole('menuitem', { name: '标记做完' }));
      await waitFor(() => expect(app.queryByRole('alert')).toBeNull());
      expect(onSettle).toHaveBeenCalledTimes(2);
    }
  );

  it('marks an open ask done or drops it from its menu', () => {
    const dropLabel = '放弃此事项';
    const onSettle = vi.fn();
    const app = render(<NeoAskTodos entry={entry({})} onAnswer={() => {}} onSettle={onSettle} />);
    fireEvent.click(app.getByRole('button', { name: '更多操作' }));
    expect(app.getByRole('menuitem', { name: dropLabel })).toBeTruthy();
    fireEvent.click(app.getByRole('menuitem', { name: '标记做完' }));
    expect(onSettle).toHaveBeenCalledWith('done');
    cleanup();
    const settled = render(
      <NeoAskTodos
        entry={entry({ ask: { ...entry({}).ask, status: 'done' } })}
        onAnswer={() => {}}
        onSettle={onSettle}
      />
    );
    fireEvent.click(settled.getByRole('button', { name: '更多操作' }));
    expect(settled.getByRole('menuitem', { name: '复制链接' })).toBeTruthy();
    expect(settled.queryByRole('menuitem', { name: '标记做完' })).toBeNull();
    expect(settled.queryByRole('menuitem', { name: dropLabel })).toBeNull();
  });

  it('moves removed todos into Details, one line each with what replaced them', () => {
    const app = render(
      <NeoAskTodos
        entry={entry({
          state: 'doing',
          todos: [
            todo('d', { state: 'removed', status: '换成「Todo e」' }),
            todo('e', { state: 'doing' }),
          ],
        })}
        onAnswer={() => {}}
      />
    );
    expect(app.queryByText('Todo d')).toBeNull();
    toggleAll(app);
    const line = app.getByRole('list', { name: '已移除' }).querySelector('li')!;
    expect(line.textContent).toBe('Todo d — 换成「Todo e」');
    expect(line.id).toBe('neo-ref-todo-d');
  });

  it('shows All for active work without closed history', () => {
    const app = render(
      <NeoAskTodos entry={entry({ todos: [todo('a', { state: 'doing' })] })} onAnswer={() => {}} />
    );
    expect(app.queryByRole('button', { name: /^全部 ·/ })).toBeTruthy();
  });

  it('shows a retired question in Details with why it is no longer needed', async () => {
    const app = render(
      <NeoAskTodos
        entry={entry({
          questions: [
            question('q', {
              text: 'Allow a placeholder key?',
              state: 'retired',
              retiredReason: 'the root cause was found',
            }),
          ],
        })}
        onAnswer={() => {}}
      />
    );
    expect(app.queryByText('Allow a placeholder key?')).toBeNull();
    toggleAll(app);
    await waitFor(() =>
      expect(app.getByRole('list', { name: '不再需要' }).textContent).toContain(
        'Allow a placeholder key?'
      )
    );
    expect(app.getByRole('list', { name: '不再需要' }).textContent).toContain(
      '不再需要: the root cause was found'
    );
  });

  it('keeps answered questions in Details', async () => {
    const app = render(
      <NeoAskTodos
        entry={entry({
          state: 'done',
          todos: [todo('a', { state: 'done' })],
          questions: [
            question('q', {
              kind: 'choice',
              text: '先做哪一件？',
              options: ['Todo a'],
              state: 'answered',
              todos: ['a'],
              answer: ['Todo a'],
              answeredBy: 'button',
            }),
          ],
        })}
        onAnswer={() => {}}
      />
    );
    expect(app.queryByText('已回答')).toBeNull();
    toggleAll(app);
    await waitFor(() => expect(app.getByText('先做哪一件？')).toBeTruthy());
    expect(app.getByText('→ Todo a')).toBeTruthy();
  });
});

describe('combined delete approval', () => {
  const confirmText = 'Delete “Example Item” and confirm with “Yes”';
  const action = {
    kind: 'delete' as const,
    app: 'Example',
    summary: 'Worker wording',
    call: { tool: 'click', args: {} },
  };
  const combined = {
    ...action,
    confirm: {
      item: 'Example Item',
      texts: ['Delete Example Item?'],
      buttons: ['Cancel', 'Yes'],
      press: 'Yes',
    },
    confirmText,
  };
  function show(card?: NeoQuestionEntry['action']) {
    const onAnswer = vi.fn();
    const app = render(
      <NeoAskTodos
        entry={entry({
          questions: [
            question('delete', { kind: 'choice', options: ['Allow', 'Decline'], action: card }),
          ],
        })}
        onAnswer={onAnswer}
      />
    );
    return {
      onAnswer,
      approve: app.getByRole('button', { name: 'Allow' }),
      decline: app.getByRole('button', { name: 'Decline' }),
    };
  }
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps the card open and explains how to approve on an older Desktop', async () => {
    locale.value = 'en';
    const invoke = vi.fn().mockRejectedValue('Command plugin:approval|confirm not allowed by ACL');
    const confirm = vi.fn().mockReturnValue(true);
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
    vi.stubGlobal('confirm', confirm);
    const { onAnswer, approve, decline } = show(combined);
    fireEvent.click(approve);
    await waitFor(() =>
      expect(toastsSignal.value.map((toast) => toast.message)).toEqual([
        'Update HyperNeo Desktop or open this card in a browser to approve both clicks.',
      ])
    );
    expect(confirm).not.toHaveBeenCalled();
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.click(decline);
    expect(onAnswer.mock.calls).toEqual([['delete', ['Decline']]]);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('keeps Cancel open and sends one confirmed answer across two taps', async () => {
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    vi.stubGlobal('confirm', confirm);
    const { onAnswer, approve } = show(combined);
    fireEvent.click(approve);
    expect(confirm).toHaveBeenCalledWith(confirmText);
    expect(onAnswer).not.toHaveBeenCalled();
    await waitFor(() => expect(approve.hasAttribute('disabled')).toBe(false));
    const pending = Promise.withResolvers<void>();
    onAnswer.mockReturnValue(pending.promise);
    fireEvent.click(approve);
    await waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(1));
    fireEvent.click(approve);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(onAnswer.mock.calls).toEqual([
      ['delete', { answer: ['Allow'], confirmedCombined: true }],
    ]);
    pending.resolve();
  });

  it.each([undefined, action])('keeps a single tap for ordinary cards: %j', (card) => {
    const confirm = vi.fn().mockReturnValue(false);
    vi.stubGlobal('confirm', confirm);
    const { onAnswer, approve } = show(card);
    fireEvent.click(approve);
    expect(confirm).not.toHaveBeenCalled();
    expect(onAnswer.mock.calls).toEqual([['delete', ['Allow']]]);
  });

  it('does not approve without daemon text and lets the user decline directly', () => {
    const confirm = vi.fn().mockReturnValue(true);
    vi.stubGlobal('confirm', confirm);
    const { onAnswer, approve, decline } = show({ ...combined, confirmText: undefined });
    fireEvent.click(approve);
    fireEvent.click(decline);
    expect(confirm).not.toHaveBeenCalled();
    expect(onAnswer.mock.calls).toEqual([['delete', ['Decline']]]);
  });

  it('waits for the desktop dialog and accepts only an explicit confirmation', async () => {
    const pending = Promise.withResolvers<boolean>();
    const invoke = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(true);
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
    const { onAnswer, approve } = show(combined);
    fireEvent.click(approve);
    fireEvent.click(approve);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(
      'plugin:approval|confirm',
      expect.objectContaining({ message: confirmText })
    );
    expect(onAnswer).not.toHaveBeenCalled();
    pending.resolve(false);
    await waitFor(() => expect(approve.hasAttribute('disabled')).toBe(false));
    expect(toastsSignal.value).toEqual([]);
    fireEvent.click(approve);
    await waitFor(() =>
      expect(onAnswer.mock.calls).toEqual([
        ['delete', { answer: ['Allow'], confirmedCombined: true }],
      ])
    );
  });
});

describe('neoQuestionAnswerLabel', () => {
  it('says a pressed button in the language the open card used', () => {
    const card = question('q', {
      kind: 'choice',
      options: ['Let Neo handle it now'],
      optionCodes: [{ code: 'question.overdueNeoPress', params: {} }],
      answeredBy: 'button',
    });
    expect(neoQuestionAnswerLabel({ ...card, answer: 'Let Neo handle it now' }, [])).toBe(
      '让 Neo 现在处理'
    );
    expect(neoQuestionAnswerLabel({ ...card, answer: ['Let Neo handle it now'] }, [])).toBe(
      '让 Neo 现在处理'
    );
    expect(neoQuestionAnswerLabel({ ...card, answer: 'Leave it', answeredBy: 'chat' }, [])).toBe(
      'Leave it'
    );
  });

  it('says chat answers in the human words and an empty multiple choice as none', () => {
    expect(
      neoQuestionAnswerLabel(
        question('q', { kind: 'yesno', answer: '用新会话', answeredBy: 'chat' }),
        []
      )
    ).toBe('用新会话');
    expect(neoQuestionAnswerLabel(question('q', { kind: 'choice', answer: [] }), [])).toBe(
      '都不要'
    );
    expect(
      neoQuestionAnswerLabel(
        question('q', {
          kind: 'choice',
          options: ['Keep', 'Cards', 'Table'],
          optionLabels: ['1', '2', '3'],
          answer: ['Keep', 'Table'],
          answeredBy: 'chat',
        }),
        []
      )
    ).toBe('Keep、Table');
    expect(
      neoQuestionAnswerLabel(
        question('old', { kind: 'choice', multiple: true, options: ['a'], answer: ['a'] }),
        [todo('a')]
      )
    ).toBe('Todo a');
    expect(
      neoQuestionAnswerLabel(
        question('q', { kind: 'yesno', answer: 'yes', answeredBy: 'button' }),
        []
      )
    ).toBe('确定');
  });
});

describe('NeoAskTodos open cards', () => {
  it('localizes the discard capability declared by the server', () => {
    const protectedChoice = question('protected', {
      kind: 'choice',
      options: ['Keep working'],
      cause: 'button-only',
    });
    const onDiscard = vi.fn();
    const view = render(
      <QuestionBox question={protectedChoice} onAnswer={vi.fn()} onDiscard={onDiscard} />
    );
    const remove = t('question.daemonRemove');
    expect(view.getByRole('button', { name: 'Keep working' })).toBeDefined();
    expect(view.queryByRole('button', { name: remove })).toBeNull();

    view.rerender(
      <QuestionBox
        question={{ ...protectedChoice, discardAction: true }}
        onAnswer={vi.fn()}
        onDiscard={onDiscard}
      />
    );
    fireEvent.click(view.getByRole('button', { name: remove }));
    const dialog = view.getByRole('dialog', { name: remove });
    expect(
      within(dialog).getByText(t('question.retired', { question: protectedChoice.text }))
    ).toBeDefined();
    expect(onDiscard).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: t('question.confirm') }));
    expect(onDiscard).toHaveBeenCalledOnce();
  });

  it('says what one yes covers on a proposal that drives apps', async () => {
    const proposal = question('desktop-proposal', {
      kind: 'yesno',
      yesLabel: 'Go',
      textCodes: [
        {
          code: 'question.proposalNoSourcePlanApps',
          params: { request: 'Order paper', appNames: 'Chrome (https://shop.example)' },
        },
      ],
    });
    const onAnswer = vi.fn();
    const view = render(<QuestionBox question={proposal} onAnswer={onAnswer} />);
    expect(view.getByText(t('question.desktopTask'))).toBeDefined();
    expect(view.queryByRole('radio')).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Go' }));
    expect(onAnswer).toHaveBeenLastCalledWith('yes');

    view.rerender(
      <QuestionBox question={{ ...proposal, id: 'plain', textCodes: [] }} onAnswer={onAnswer} />
    );
    expect(view.queryByText(t('question.desktopTask'))).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Go' }));
    expect(onAnswer).toHaveBeenLastCalledWith('yes');
  });

  it('shows the newest unanswered card first and held cards last', () => {
    const app = render(
      <NeoAskTodos
        entry={entry({
          state: 'waiting',
          questions: [
            question('held-old', { state: 'open', createdAt: 10, heldAt: 11 }),
            question('open-old', { state: 'open', createdAt: 20 }),
            question('open-new', { state: 'open', createdAt: 30 }),
          ],
        })}
        onAnswer={vi.fn()}
      />
    );
    expect(
      [...app.container.querySelectorAll('[id^="neo-ref-question-"]')].map((node) => node.id)
    ).toEqual([
      'neo-ref-question-open-new',
      'neo-ref-question-open-old',
      'neo-ref-question-held-old',
    ]);
  });

  it('breaks equal card times by card id', () => {
    const app = render(
      <NeoAskTodos
        entry={entry({
          state: 'waiting',
          questions: [
            question('tie-b', { state: 'open', createdAt: 5 }),
            question('tie-a', { state: 'open', createdAt: 5 }),
          ],
        })}
        onAnswer={vi.fn()}
      />
    );
    expect(
      [...app.container.querySelectorAll('[id^="neo-ref-question-"]')].map((node) => node.id)
    ).toEqual(['neo-ref-question-tie-a', 'neo-ref-question-tie-b']);
  });
});

describe('neoAskEntryGroup', () => {
  it('puts waiting asks first and finished ones last', () => {
    expect(neoAskEntryGroup({ state: 'waiting' })).toBe('attention');
    expect(neoAskEntryGroup({ state: 'doing' })).toBe('running');
    expect(neoAskEntryGroup({ state: 'dropped' })).toBe('outcomes');
  });

  it('keeps waiting cards above blocked work', () => {
    const blocked = entry({ state: 'doing', todos: [todo('b', { state: 'blocked' })] });
    const waiting = entry({ state: 'waiting' });
    expect(neoAskEntryGroup(blocked)).toBe('running');
    expect(neoAskEntryGroup({ ...blocked, state: 'done' })).toBe('outcomes');
    expect(neoAskEntryGroup({ ...blocked, state: 'dropped' })).toBe('outcomes');
    expect(neoAskEntriesInOrder([waiting, blocked, entry({ state: 'doing' })])).toEqual([
      waiting,
      blocked,
      expect.objectContaining({ state: 'doing' }),
    ]);
  });

  it('puts the newest unanswered card first, whatever its ask was created', () => {
    const waitingOn = (id: string, askedAt: number, cardAt: number, heldAt: number | null = null) =>
      entry({
        ask: { ...entry({}).ask, id, createdAt: askedAt },
        state: 'waiting',
        questions: [
          question(`${id}-card`, { askId: id, state: 'open', createdAt: cardAt, heldAt }),
        ],
      });
    const stale = waitingOn('new-ask-stale-card', 50, 60);
    const fresh = waitingOn('old-ask-fresh-card', 10, 90);
    const held = waitingOn('held-newest', 80, 95, 96);
    expect(neoAskEntriesInOrder([held, stale, fresh]).map((item) => item.ask.id)).toEqual([
      'old-ask-fresh-card',
      'new-ask-stale-card',
      'held-newest',
    ]);
  });

  it('orders asks holding only held cards by their newest held card', () => {
    const heldOn = (id: string, askedAt: number, cardAt: number) =>
      entry({
        ask: { ...entry({}).ask, id, createdAt: askedAt },
        state: 'waiting',
        questions: [
          question(`${id}-card`, { askId: id, state: 'open', createdAt: cardAt, heldAt: cardAt }),
        ],
      });
    const older = heldOn('older-ask-newer-held-card', 10, 90);
    const newer = heldOn('newer-ask-older-held-card', 20, 60);
    expect(neoAskEntriesInOrder([newer, older]).map((item) => item.ask.id)).toEqual([
      'older-ask-newer-held-card',
      'newer-ask-older-held-card',
    ]);
  });
});

describe('neoDonePageMerge', () => {
  const done = (n: number) => todo(`d${n}`, { state: 'done' });
  const ids = (todos: readonly NeoTodoEntry[]) => todos.map((item) => item.id);

  it('restarts from the first page without dropping done todos paged past it', () => {
    const paged = Array.from({ length: 22 }, (_, n) => done(n + 1));
    const page = Array.from({ length: 20 }, (_, n) => done(n));
    const merged = neoDonePageMerge(paged, paged, page, true);
    expect(ids(merged.paged)).toEqual([
      ...Array.from({ length: 20 }, (_, n) => `d${n}`),
      'd20',
      'd21',
      'd22',
    ]);
    expect(merged.stalled).toBe(false);
  });
});

describe('All items dialog', () => {
  it('keeps only unfinished todos on the card and opens held items with one full-width control', async () => {
    locale.value = 'en';
    const app = render(
      <NeoAskTodos
        entry={entry({
          todos: [
            todo('active'),
            todo('done', { state: 'done' }),
            todo('removed', { state: 'removed' }),
          ],
          doneCount: 1,
          questions: [
            question('answered', { state: 'answered', answer: 'Yes', answeredBy: 'chat' }),
          ],
        })}
        onAnswer={vi.fn()}
      />
    );
    expect(app.container.querySelector('[data-ask-todo="done"]')).toBeNull();
    expect(app.container.querySelector('[data-ask-todo="active"]')).toBeTruthy();
    fireEvent.click(app.getByRole('button', { name: 'All · 4' }));
    expect(await app.findByRole('dialog')).toBeTruthy();
    expect(app.getByRole('dialog').querySelector('[data-ask-todo="done"]')).toBeTruthy();
    expect(app.getByRole('dialog').querySelector('[data-ask-todo="removed"]')).toBeTruthy();
    fireEvent.click(app.getByRole('button', { name: 'Close modal' }));
    expect(app.queryByRole('dialog')).toBeNull();
    expect(app.getByRole('button', { name: 'All · 4' })).toBeTruthy();
  });
});

describe('done todos on a card', () => {
  beforeEach(() => {
    locale.value = 'en';
  });
  const done = (id: string) => todo(id, { state: 'done', status: 'Done', title: `Done ${id}` });
  const rows = (app: ReturnType<typeof render>) =>
    [
      ...(
        app.baseElement.querySelector('[data-testid^="neo-ask-all-"]') ?? app.container
      ).querySelectorAll('[data-ask-todo]'),
    ].map((row) => row.getAttribute('data-ask-todo'));

  it.each([2, 5])('closes %i completed todos with All and reopens cached rows', async (count) => {
    const onLoadDone = vi.fn();
    const app = render(
      <NeoAskTodos
        entry={entry({
          todos: [todo('a'), ...Array.from({ length: count }, (_, i) => done(`d${i}`))],
          doneCount: count,
        })}
        onAnswer={vi.fn()}
        onLoadDone={onLoadDone}
      />
    );
    expect(rows(app)).toEqual(['a']);
    toggleAll(app);
    expect(rows(app)).toHaveLength(count + 1);
    toggleAll(app);
    expect(rows(app)).toEqual(['a']);
    toggleAll(app);
    expect(rows(app)).toHaveLength(count + 1);
    expect(onLoadDone).not.toHaveBeenCalled();
  });

  it('keeps every completed todo in All, including small lists', () => {
    const few = render(
      <NeoAskTodos
        entry={entry({ todos: [todo('a'), done('d1'), done('d2')], doneCount: 2 })}
        onAnswer={vi.fn()}
      />
    );
    expect(rows(few)).toEqual(['a']);
    toggleAll(few);
    expect(rows(few)).toEqual(['a', 'd1', 'd2']);
    cleanup();
    const many = render(
      <NeoAskTodos
        entry={entry({
          todos: [todo('a'), done('d1'), done('d2'), done('d3'), done('d4')],
          doneCount: 4,
        })}
        onAnswer={vi.fn()}
      />
    );
    expect(rows(many)).toEqual(['a']);
    toggleAll(many);
    expect(rows(many)).toEqual(['a', 'd1', 'd2', 'd3', 'd4']);
    expect(many.queryByRole('button', { name: /done — show more/ })).toBeNull();
  });

  it('pages the rest when the snapshot sent only some of the done todos', async () => {
    const onLoadDone = vi.fn().mockResolvedValueOnce({
      ok: true,
      todos: [done('d2'), done('d3'), done('d4'), done('d5')],
      doneCount: 5,
      nextOffset: null,
    });
    const app = render(
      <NeoAskTodos
        entry={entry({ todos: [todo('a'), done('d1')], doneCount: 5 })}
        onAnswer={vi.fn()}
        onLoadDone={onLoadDone}
      />
    );
    toggleAll(app);
    fireEvent.click(app.getByRole('button', { name: '4 done — show more' }));
    await waitFor(() => expect(rows(app)).toEqual(['a', 'd1', 'd2', 'd3', 'd4', 'd5']));
    expect(onLoadDone).toHaveBeenCalledWith('ask', 1);
  });

  it('keeps each done todo once when the done list shifts between pages', async () => {
    const onLoadDone = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        todos: [done('d1'), done('d2')],
        doneCount: 5,
        nextOffset: 2,
      })
      .mockResolvedValueOnce({ ok: true, todos: [done('d2')], doneCount: 5, nextOffset: null })
      .mockResolvedValueOnce({
        ok: true,
        todos: [done('d0'), done('d1'), done('d2'), done('d3'), done('d4')],
        doneCount: 5,
        nextOffset: null,
      });
    const app = render(
      <NeoAskTodos
        entry={entry({ todos: [todo('a')], doneCount: 5 })}
        onAnswer={vi.fn()}
        onLoadDone={onLoadDone}
      />
    );
    toggleAll(app);
    await waitFor(() => expect(rows(app)).toEqual(['a', 'd1', 'd2']));
    fireEvent.click(app.getByRole('button', { name: '3 done — show more' }));
    await waitFor(() => expect(onLoadDone).toHaveBeenCalledTimes(2));
    expect(rows(app)).toEqual(['a', 'd1', 'd2']);
    fireEvent.click(app.getByRole('button', { name: '3 done — show more' }));
    await waitFor(() => expect(rows(app)).toEqual(['a', 'd0', 'd1', 'd2', 'd3', 'd4']));
    expect(onLoadDone).toHaveBeenLastCalledWith('ask', 0);
  });

  it('lets the snapshot win over a paged done todo it now lists another way', async () => {
    const onLoadDone = vi.fn().mockResolvedValueOnce({
      ok: true,
      todos: [done('d1'), done('d2')],
      doneCount: 5,
      nextOffset: 2,
    });
    const app = render(
      <NeoAskTodos
        entry={entry({ todos: [todo('a')], doneCount: 5 })}
        onAnswer={vi.fn()}
        onLoadDone={onLoadDone}
      />
    );
    toggleAll(app);
    await waitFor(() => expect(rows(app)).toEqual(['a', 'd1', 'd2']));
    app.rerender(
      <NeoAskTodos
        entry={entry({ todos: [todo('a'), todo('d1', { state: 'doing' })], doneCount: 4 })}
        onAnswer={vi.fn()}
        onLoadDone={onLoadDone}
      />
    );
    expect(rows(app)).toEqual(['a', 'd1', 'd2']);
  });

  it('says when done todos could not be read and lets the reader try again', async () => {
    const onLoadDone = vi
      .fn()
      .mockRejectedValueOnce(new Error('Not connected'))
      .mockResolvedValueOnce({ ok: false, reason: 'not_found: no such ask.' });
    const app = render(
      <NeoAskTodos
        entry={entry({ todos: [todo('a')], doneCount: 3 })}
        onAnswer={vi.fn()}
        onLoadDone={onLoadDone}
      />
    );
    toggleAll(app);
    await waitFor(() =>
      expect(app.getByRole('alert').textContent).toBe('Couldn’t load the done todos.')
    );
    fireEvent.click(app.getByRole('button', { name: '3 done — show more' }));
    await waitFor(() =>
      expect(app.getByRole('alert').textContent).toBe(
        'Couldn’t load the done todos: not_found: no such ask.'
      )
    );
    expect(rows(app)).toEqual(['a']);
  });

  it('pages done todos the snapshot left out through neo.matter.doneTodos', async () => {
    const onLoadDone = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        todos: [done('d1'), done('d2')],
        doneCount: 3,
        nextOffset: 2,
      })
      .mockResolvedValueOnce({ ok: true, todos: [done('d3')], doneCount: 3, nextOffset: null });
    const app = render(
      <NeoAskTodos
        entry={entry({ todos: [todo('a')], doneCount: 3 })}
        onAnswer={vi.fn()}
        onLoadDone={onLoadDone}
      />
    );
    toggleAll(app);
    await waitFor(() => expect(rows(app)).toEqual(['a', 'd1', 'd2']));
    expect(onLoadDone).toHaveBeenLastCalledWith('ask', 0);
    fireEvent.click(app.getByRole('button', { name: '1 done — show more' }));
    await waitFor(() => expect(rows(app)).toEqual(['a', 'd1', 'd2', 'd3']));
    expect(onLoadDone).toHaveBeenLastCalledWith('ask', 2);
    expect(app.queryByRole('button', { name: /done — show more/ })).toBeNull();
  });
});

describe('NeoAskTodos in English', () => {
  it('labels the card, todos and actions in English', () => {
    locale.value = 'en';
    const first = todo('a', { status: 'Not started', link: 'claude://claude.ai/epitaxy/local_1' });
    const base = entry({});
    const app = render(
      <NeoAskTodos
        entry={{
          ...base,
          ask: { ...base.ask, title: 'Ship it' },
          state: 'waiting',
          todos: [first],
        }}
        onAnswer={vi.fn()}
        onOpen={vi.fn()}
        onSettle={vi.fn()}
      />
    );
    expect(app.getByText('Waiting on you')).toBeTruthy();
    expect(app.getByRole('button', { name: 'Open Todo a' }).textContent).toContain('Open');
    expect(app.getByRole('button', { name: 'Matter actions' })).toBeTruthy();
    expect(app.container.textContent).not.toMatch(/[\u4e00-\u9fff]/);
  });
});

describe('Settled question previews', () => {
  it.each(['answered', 'retired'] as const)(
    'keeps a long %s question bounded until Read all opens it',
    async (state) => {
      locale.value = 'en';
      const text =
        '## A settled decision\n\n' +
        'Long synthetic context. '.repeat(60) +
        '\n\n**Final detail**';
      const view = render(
        <NeoAskTodos
          entry={entry({
            questions: [
              question('long', {
                text,
                state,
                answer: state === 'answered' ? 'Keep the decision' : null,
                answeredAt: state === 'answered' ? 1 : null,
                retiredReason: 'No longer needed',
              }),
            ],
          })}
          onAnswer={vi.fn()}
        />
      );
      fireEvent.click(view.container.querySelector('[data-ask-details-toggle]')!);
      const row = view.baseElement.querySelector('#neo-ref-question-long')!;
      await waitFor(() => expect(row.textContent).toContain('A settled decision'));
      expect(row.textContent).not.toContain('Final detail');
      expect(row.querySelector('.neo-markdown')!.textContent!.length).toBeLessThan(350);
      expect(row.textContent).toContain(
        state === 'answered' ? 'Keep the decision' : 'No longer needed'
      );
      fireEvent.click(view.getByRole('button', { name: 'Read all', exact: true }));
      const dialog = (await view.findAllByRole('dialog')).at(-1)!;
      await waitFor(() => expect(dialog.querySelector('strong')?.textContent).toBe('Final detail'));
      expect(dialog.textContent).toContain('Long synthetic context. '.repeat(60).trim());
      fireEvent.click(within(dialog).getByRole('button', { name: /close/i }));
      await waitFor(() => expect(dialog.isConnected).toBe(false));
      expect(row.textContent).not.toContain('Final detail');
    }
  );

  it('keeps short questions inline and uses a localized full-text control', async () => {
    const view = render(
      <NeoAskTodos
        entry={entry({
          questions: [
            question('short', { text: '**Brief question**', state: 'answered', answer: 'Yes' }),
            question('long', { text: '长问题。'.repeat(120), state: 'retired' }),
          ],
        })}
        onAnswer={vi.fn()}
      />
    );
    fireEvent.click(view.container.querySelector('[data-ask-details-toggle]')!);
    await waitFor(() =>
      expect(view.baseElement.querySelector('#neo-ref-question-short strong')?.textContent).toBe(
        'Brief question'
      )
    );
    expect(view.getAllByRole('button', { name: '阅读全文', exact: true })).toHaveLength(1);
  });
});

describe('Question full-version document', () => {
  it.each(['en', 'zh-Hans'] as const)(
    'distinguishes full reports from home versions in %s',
    async (language) => {
      locale.value = language;
      const reportLabel = language === 'en' ? 'View full report' : '查看完整内容';
      const versionsLabel = language === 'en' ? 'View full versions' : '查看完整版本';
      for (const state of ['open', 'answered', 'retired'] as const) {
        for (const home of [false, true]) {
          const document = 'Literal report <script>unsafe()</script>';
          const view = render(
            <NeoAskTodos
              entry={entry({
                questions: [
                  question('label', {
                    text: 'Synthetic question',
                    state,
                    document,
                    confirm: home ? { path: 'direction.md', sha256: 'a'.repeat(64) } : null,
                  }),
                ],
              })}
              onAnswer={() => {}}
            />
          );
          if (state !== 'open')
            fireEvent.click(view.container.querySelector('[data-ask-details-toggle]')!);
          const label = home ? versionsLabel : reportLabel;
          expect(
            view.queryByRole('button', { name: home ? reportLabel : versionsLabel, exact: true })
          ).toBeNull();
          fireEvent.click(view.getByRole('button', { name: label, exact: true }));
          const dialog = (await view.findAllByRole('dialog')).at(-1)!;
          expect(dialog.textContent).toContain(label);
          expect(dialog.querySelector('pre')?.textContent).toBe(document);
          expect(dialog.querySelector('script')).toBeNull();
          cleanup();
        }
      }
    }
  );

  it('labels unbound home conflict versions as a full report', () => {
    locale.value = 'en';
    const view = render(
      <NeoAskTodos
        entry={entry({
          questions: [
            question('conflict', {
              text: 'Home sync conflict: direction.md',
              kind: 'choice',
              options: ['Keep local', 'Use remote'],
              document: 'Local version\nLocal full text\nRemote version\nRemote full text',
              confirm: null,
            }),
          ],
        })}
        onAnswer={() => {}}
      />
    );
    expect(view.getByRole('button', { name: 'View full report', exact: true })).toBeTruthy();
    expect(view.queryByRole('button', { name: 'View full versions', exact: true })).toBeNull();
  });
  it.each(['open', 'answered', 'retired'] as const)(
    'keeps the %s card short and opens literal full text',
    async (state) => {
      locale.value = 'en';
      const document =
        'Local version\n' +
        'Full original line  \n'.repeat(80) +
        '<script>unsafe()</script>\nRemote version';
      const view = render(
        <NeoAskTodos
          entry={entry({
            questions: [
              question('document', {
                text: 'direction.md: compact diff',
                confirm: { path: 'direction.md', sha256: 'a'.repeat(64) },
                state,
                document,
              } as Partial<AttachedQuestionEntry>),
            ],
          })}
          onAnswer={() => {}}
        />
      );
      if (state !== 'open')
        fireEvent.click(view.container.querySelector('[data-ask-details-toggle]')!);
      expect(view.queryAllByRole('dialog')).toHaveLength(state === 'open' ? 0 : 1);
      fireEvent.click(view.getByRole('button', { name: 'View full versions' }));
      const dialog = (await view.findAllByRole('dialog')).at(-1)!;
      expect(dialog.querySelector('pre')?.textContent).toBe(document);
      expect(dialog.querySelector('script')).toBeNull();
      expect(dialog.textContent).toContain('Remote version');
      fireEvent.click(within(dialog).getByRole('button', { name: /close/i }));
      await waitFor(() => expect(dialog.isConnected).toBe(false));
    }
  );
});

it('shows adapter-based worker identity and the next record name after rename', () => {
  const data = entry({ todos: [todo('a')] });
  const worker = {
    id: 'thread-1',
    adapter: 'codex-desktop',
    name: 'Claude something',
    label: 'Codex · Claude something',
  };
  Object.assign(data.todos[0], { worker });
  const app = render(<NeoAskTodos entry={data} onAnswer={vi.fn()} />);
  const line = app.container.querySelector('[data-worker-label]')!;
  expect(line.getAttribute('title')).toBe('Codex · Claude something');
  expect(line.textContent).toMatch(/^Codex · (本机|This computer)$/);
  app.rerender(
    <NeoAskTodos
      entry={{
        ...data,
        todos: [
          Object.assign(
            { ...data.todos[0] },
            { worker: { ...worker, name: 'renamed', label: 'Codex · renamed' } }
          ),
        ],
      }}
      onAnswer={vi.fn()}
    />
  );
  expect(app.container.querySelector('[data-worker-label]')?.getAttribute('title')).toBe(
    'Codex · renamed'
  );
});

it.each([
  { language: 'en' as const, label: 'Relayed by Synthetic relay' },
  { language: 'zh-Hans' as const, label: '经 Synthetic relay 转达' },
])('shows relay words and provenance under the answer in $language', ({ language, label }) => {
  locale.value = language;
  const words = '  pick B  ';
  const value = entry({
    questions: [
      question('relayed', {
        kind: 'choice',
        options: ['Alpha', 'Beta'],
        state: 'answered',
        answer: ['Beta'],
        answeredBy: 'chat',
        answerProvenance: {
          words,
          via: 'synthetic-sender',
          viaName: 'Synthetic relay',
          where: 'A local discussion',
          when: 'Monday evening ET',
          at: 1,
        },
      }),
    ],
  });
  const app = render(<NeoAskTodos entry={value} onAnswer={vi.fn()} />);
  toggleAll(app);
  expect(app.getByText(label)).toBeTruthy();
  expect(app.getByText('A local discussion')).toBeTruthy();
  expect(app.getByText('Monday evening ET')).toBeTruthy();
  expect(app.getByText('pick B').textContent).toBe(words);
  expect(app.getByText(/Beta/)).toBeTruthy();
});

it('shows the exact chat words underneath the recorded choice without relay metadata', () => {
  const words = '  Use Beta this time.  ';
  const app = render(
    <NeoAskTodos
      entry={entry({
        questions: [
          question('from-chat', {
            kind: 'choice',
            options: ['Alpha', 'Beta'],
            state: 'answered',
            answer: ['Beta'],
            answeredBy: 'chat',
            answerProvenance: {
              words,
              via: 'neo-chat',
              viaName: 'Neo',
              where: 'message-from-chat',
              when: '2026-01-02T00:00:00.000Z',
              at: 1767312000000,
            },
          }),
        ],
      })}
      onAnswer={vi.fn()}
    />
  );
  toggleAll(app);
  expect(app.getByText('Use Beta this time.').textContent).toBe(words);
  expect(app.getByText(/Beta$/)).toBeTruthy();
  expect(
    app.queryByText(/Relayed by|经 Neo 转达|message-from-chat|2026-01-02T00:00:00.000Z/)
  ).toBeNull();
});

it('counts only the unfinished todos on the card', () => {
  const app = render(
    <NeoAskTodos
      entry={entry({
        summary: { todoCount: 28, questionCount: 0, openQuestionCount: 0 },
        doneCount: 26,
        todos: [todo('one'), todo('two'), todo('done', { state: 'done' })],
      })}
      onAnswer={vi.fn()}
    />
  );
  expect(app.container.querySelector('[data-ask-status]')?.textContent).toContain('· 2 个待办');
  expect(app.container.textContent).not.toContain('28 个待办');
});

describe('opening a session that has only a local app link', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['this computer under a network name', { sameMachine: true }, undefined, null],
    ['an attached daemon on this computer', { sameMachine: true }, 'worker', null],
    ['another computer', {}, undefined, 'mac.test'],
    ['an attached daemon elsewhere', {}, 'worker', 'worker'],
  ])('names the other computer only when it is one: %s', async (_, viewed, daemon, named) => {
    locale.value = 'en';
    vi.stubGlobal('location', { ...window.location, hostname: 'mac.test' });
    const link = 'codex://threads/abc';
    const worker = { adapter: 'codex-desktop', id: 'abc', name: 'W', label: 'Codex · W', daemon };
    const request = vi.fn(async () => ({ ...worker, provider: 'Codex', link, ...viewed }));
    const hub = vi.spyOn(connectionManager, 'getHub').mockResolvedValue({ request } as never);
    const onOpen = vi.fn();
    try {
      const app = render(
        <NeoAskTodos
          entry={entry({ todos: [todo('a', { state: 'doing', link, worker })] })}
          onAnswer={vi.fn()}
          onOpen={onOpen}
        />
      );
      fireEvent.click(app.getByRole('button', { name: 'Open Todo a' }));
      expect(onOpen).toHaveBeenCalledExactlyOnceWith(link, 'Codex · W');
      await new Promise((done) => setTimeout(done));
      expect(toastsSignal.value.map(({ message }) => message)).toEqual(
        named ? [t('session.onOtherMachine', { name: named })] : []
      );
    } finally {
      hub.mockRestore();
    }
  });
});
