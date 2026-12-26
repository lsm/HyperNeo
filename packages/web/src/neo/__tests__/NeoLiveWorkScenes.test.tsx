vi.mock('../../components/SessionSchedules.tsx', () => ({ SessionSchedules: () => null }));
import { locale } from '../../lib/i18n/index.ts';
import type { NeoQuestionEntry } from '@hyperneo/shared/types/neo-ask';
import type { NeoPublication } from '@hyperneo/shared/types/neo-publication';
import type { NeoSnapshot } from '@hyperneo/shared/types/neo-snapshot';
import { NeoPublicConversation } from '../NeoPublicConversation.tsx';
import type { NeoPublicEntry } from '../public-conversation.ts';
import { signal } from '@preact/signals';
import { act, cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectionState } from '../../lib/state.ts';
import { connectionManager } from '../../lib/connection-manager.ts';
import {
  artifactPreviewStack,
  closeArtifactPreview,
  openArtifactPreview,
} from '../../lib/artifact-preview-store.ts';
import { NeoLive } from '../NeoLive.tsx';
import { testAskEntry, testMatterEntry, testMatterOwner, testTodo } from './neo-test-views.ts';

const useNeoMock = vi.hoisted(() => vi.fn());
vi.mock('../useNeo.ts', () => ({ useNeo: useNeoMock }));
vi.mock('../NeoComposer.tsx', () => ({
  NeoComposer: (props: { draft: string; onDraft: (text: string) => void }) => (
    <textarea
      aria-label="Draft"
      value={props.draft}
      onInput={(event) => props.onDraft(event.currentTarget.value)}
    />
  ),
}));
vi.mock('../NeoConversation.tsx', () => ({
  NeoConversation: (props: {
    publicConversation?: Parameters<typeof NeoPublicConversation>[0]['conversation'];
    onOpenWork?: Parameters<typeof NeoPublicConversation>[0]['onOpenWork'];
    replyLabels?: Parameters<typeof NeoPublicConversation>[0]['replyLabels'];
    questions?: Parameters<typeof NeoPublicConversation>[0]['questions'];
    cardReplyLines?: Parameters<typeof NeoPublicConversation>[0]['cardReplyLines'];
  }) =>
    props.publicConversation ? (
      <NeoPublicConversation
        conversation={props.publicConversation}
        onOpenWork={props.onOpenWork}
        replyLabels={props.replyLabels}
        questions={props.questions}
        cardReplyLines={props.cardReplyLines}
      />
    ) : (
      <p>Durable fictional answer</p>
    ),
}));
vi.mock('../../islands/ToastContainer.tsx', () => ({ default: () => null }));

beforeEach(() => {
  vi.spyOn(connectionManager, 'getHub').mockResolvedValue({
    request: vi.fn(async (_method: string, params: { name: string }) => {
      if (params.name === 'neo.matter.search') return { ok: true, results: [] };
      throw new Error('Synthetic unavailable');
    }),
  } as never);
  connectionState.value = 'connected';
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.removeItem('neo:topic-filter');
});

const root = 'neo:550e8400-e29b-41d4-a716-446655440000';

describe('NeoLive goals', () => {
  const asks = (container: Element) =>
    [...container.querySelectorAll('[data-ask]')].map((node) => node.getAttribute('data-ask'));
  const goal = (id: string, state: 'todo' | 'waiting' | 'done') => {
    const entry = testAskEntry(id, `Goal ${id}`, { state });
    entry.ask.doneWhen = `${id} target`;
    return entry;
  };

  it('lists goals in their own tab and in the Inbox only when they need the human', () => {
    locale.value = 'en';
    const { model, container } = mount();
    const held = goal('held', 'todo');
    held.questions = [
      {
        id: 'later',
        askId: 'held',
        text: 'Which budget?',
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
        heldAt: 2,
      } satisfies NeoQuestionEntry,
    ];
    act(() => {
      model.value = {
        ...model.value,
        snapshot: {
          ...model.value.snapshot,
          todoAsks: [
            goal('ended', 'done'),
            goal('moving', 'todo'),
            held,
            goal('asking', 'waiting'),
            testAskEntry('plain', 'Plain matter'),
          ],
        },
      };
    });
    expect(asks(container)).toEqual(['asking', 'held', 'plain']);
    fireEvent.click(screen.getByRole('button', { name: 'Goals' }));
    expect(asks(container)).toEqual(['asking', 'moving', 'held', 'ended']);
    expect(screen.getByText('moving target')).toBeTruthy();
  });

  it('shows a goal in the Inbox when one of its steps is stuck, not when it is held or waits', () => {
    locale.value = 'en';
    const { model, container } = mount(true, true);
    const blocked = (id: string, blockedBy: 'failure' | 'held' | 'waiting') => {
      const entry = goal(id, 'todo');
      entry.todos = [testTodo(`${id}-step`, { askId: id, state: 'blocked', blockedBy })];
      return entry;
    };
    act(() => {
      model.value = {
        ...model.value,
        snapshot: {
          ...model.value.snapshot,
          todoAsks: [
            blocked('failed', 'failure'),
            blocked('parked', 'held'),
            blocked('later', 'waiting'),
          ],
          ...({
            humanQueue: {
              counts: {},
              items: ['failed', 'later'].map((askId) => ({
                askId,
                todoId: `${askId}-step`,
                title: `Step of ${askId}`,
                owner: 'worker' as const,
                step: 'working' as const,
              })),
            },
          } satisfies Partial<NeoSnapshot>),
        },
      };
    });
    const working = container.querySelector('[data-queue-state="working"]')!;
    expect(working.textContent).toBe('Working 1');
    fireEvent.click(working);
    expect(asks(container)).toEqual(['failed']);
  });

  it('keeps the steps of a goal that moves on its own out of the Inbox queue', () => {
    locale.value = 'en';
    const { model, container } = mount(true, true);
    const step = (askId: string) => ({
      askId,
      todoId: `${askId}-step`,
      title: `Step of ${askId}`,
      owner: 'worker' as const,
      step: 'working' as const,
    });
    const city = {
      step: 'you' as const,
      askId: 'asking',
      questionId: 'city',
      text: 'Which city?',
      todos: [],
    };
    act(() => {
      model.value = {
        ...model.value,
        snapshot: {
          ...model.value.snapshot,
          todoAsks: [
            goal('moving', 'todo'),
            goal('asking', 'waiting'),
            testAskEntry('plain', 'Plain matter'),
          ],
          ...({
            humanQueue: { counts: {}, items: [step('moving'), step('plain'), city] },
          } satisfies Partial<NeoSnapshot>),
        },
      };
    });
    const state = (key: string) =>
      container.querySelector(`[data-queue-state="${key}"]`)?.textContent;
    expect(state('you')).toBe('Waiting on you 1');
    expect(state('working')).toBe('Working 1');
  });

  it('loads older finished goals from the Goals tab', async () => {
    locale.value = 'en';
    const old = goal('older', 'done');
    old.ask.status = 'done';
    const request = vi.fn(async (_method: string, input: { name: string }) =>
      input.name === 'neo.matter.history'
        ? { ok: true, entries: [testMatterEntry(old)], nextCursor: null }
        : { ok: true, results: [], schedules: [] }
    );
    vi.spyOn(connectionManager, 'getHub').mockResolvedValue({ request } as never);
    const { model, container } = mount();
    act(() => {
      model.value = {
        ...model.value,
        snapshot: {
          ...model.value.snapshot,
          historyCursor: { updatedAt: 100, id: 'last-recent' },
        },
      };
    });
    fireEvent.click(screen.getByRole('button', { name: 'Goals' }));
    fireEvent.click(screen.getByRole('button', { name: 'Show older outcomes' }));
    await waitFor(() => expect(asks(container)).toEqual(['older']));
  });

  it('returns to the chat box for a new goal', async () => {
    locale.value = 'en';
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Goals' }));
    fireEvent.click(screen.getByRole('button', { name: '+ New goal' }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Draft')));
  });
});

describe('Work search input and retry', () => {
  it.each(['open', 'answered', 'retired'] as const)(
    'opens a standalone search result using its current %s state',
    async (state) => {
      locale.value = 'en';
      const question = {
        id: 'standalone',
        sessionId: root,
        text: 'Standalone preference',
        kind: 'yesno',
        state,
        options: null,
        multiple: false,
        noLabel: null,
        yesLabel: 'Keep preference',
        todos: [],
        answer: state === 'answered' ? 'yes' : null,
        answeredBy: state === 'answered' ? 'button' : null,
        answeredAt: null,
        retiredReason: state === 'retired' ? 'Preference was superseded' : null,
        replacedBy: null,
        createdAt: 1,
      } satisfies NeoQuestionEntry;
      const request = vi.fn(async (_method: string, params: { name: string }) => {
        if (params.name === 'neo.matter.search')
          return {
            ok: true,
            results: [{ questionId: question.id, snippet: 'Preference match' }],
            nextCursor: null,
          };
        if (params.name === 'neo.question.get') return { ok: true, question };
        return { schedules: [] };
      });
      vi.spyOn(connectionManager, 'getHub').mockResolvedValue({ request } as never);
      const { model } = mount(true, true);
      act(() => {
        model.value = {
          ...model.value,
          snapshot: {
            ...model.value.snapshot,
            ...({
              standaloneQuestions: [{ ...question, state: 'open' }],
              humanQueue: {
                counts: {},
                items: [{ step: 'you', questionId: question.id, text: question.text, todos: [] }],
              },
            } satisfies Partial<NeoSnapshot>),
          },
        };
      });
      fireEvent.click(screen.getByRole('button', { name: 'Search work', exact: true }));
      fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'Preference' } });
      fireEvent.click(await screen.findByRole('button', { name: 'Preference match' }));
      if (state === 'open') {
        const inbox = await screen.findByRole('button', { name: 'Keep preference' });
        expect(inbox.closest('[data-human-queue]')).toBeTruthy();
        expect(screen.queryByRole('searchbox')).toBeNull();
      } else {
        const answer = state === 'answered' ? 'Keep preference' : 'Preference was superseded';
        const dialog = await screen.findByRole('dialog', {
          name: state === 'answered' ? 'Answered' : 'No longer needed',
        });
        expect(await within(dialog).findByText(question.text)).toBeTruthy();
        expect(within(dialog).getByText(answer)).toBeTruthy();
        expect(within(dialog).queryByRole('button', { name: 'Keep preference' })).toBeNull();
      }
    }
  );

  it('reads a closed system card from search in the language of the screen', async () => {
    locale.value = 'zh-Hans';
    const question = {
      id: 'overdue',
      text: 'Neo has not followed up on "Cache" for a day; let Neo take it up now',
      textCodes: [
        { code: 'question.overdueMessage', params: { title: 'Cache' } },
        { code: 'question.overdueNeo', params: {} },
      ],
      kind: 'choice',
      state: 'answered',
      options: ['Let Neo handle it now'],
      optionCodes: [{ code: 'question.overdueNeoPress', params: {} }],
      answer: ['Let Neo handle it now'],
    };
    const request = vi.fn(async (_method: string, params: { name: string }) => {
      if (params.name === 'neo.matter.search')
        return {
          ok: true,
          results: [{ questionId: question.id, snippet: 'Cache match' }],
          nextCursor: null,
        };
      if (params.name === 'neo.question.get') return { ok: true, question };
      return { schedules: [] };
    });
    vi.spyOn(connectionManager, 'getHub').mockResolvedValue({ request } as never);
    mount(true, true);
    fireEvent.click(screen.getByRole('button', { name: '搜索工作', exact: true }));
    fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'Cache' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Cache match' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('让 Neo 现在处理')).toBeTruthy();
    expect(
      await within(dialog).findByText('你说的“Cache”，Neo 一天了还没有跟进；可以让 Neo 现在处理')
    ).toBeTruthy();
  });

  it.each(['to do', 'ok?'])(
    'keeps short local query %s usable without a false server error',
    async (query) => {
      locale.value = 'en';
      const request = vi.fn(async (_method: string, params: { name: string }) => {
        if (params.name === 'neo.matter.search')
          throw Object.assign(new Error('query_too_short'), { code: 'INVALID_PARAMS' });
        return { schedules: [] };
      });
      vi.spyOn(connectionManager, 'getHub').mockResolvedValue({ request } as never);
      const { model } = mount();
      act(() => {
        model.value = {
          ...model.value,
          snapshot: { ...model.value.snapshot, todoAsks: [testAskEntry('short', query)] },
        };
      });
      fireEvent.click(screen.getByRole('button', { name: 'Search work', exact: true }));
      fireEvent.input(screen.getByRole('searchbox'), { target: { value: query } });
      await screen.findByRole('heading', { name: query, exact: true });
      await waitFor(() => expect(screen.queryByText('Searching work…')).toBeNull());
      expect(
        screen.queryByText('Could not search work. Close and reopen search to retry.')
      ).toBeNull();
    }
  );
  it('clears the search and filters when a card topic is tapped in the results', async () => {
    locale.value = 'en';
    const request = vi.fn(async (_method: string, params: { name: string }) => {
      if (params.name === 'neo.matter.search')
        throw Object.assign(new Error('query_too_short'), { code: 'INVALID_PARAMS' });
      return { schedules: [] };
    });
    vi.spyOn(connectionManager, 'getHub').mockResolvedValue({ request } as never);
    const protocol = testAskEntry('protocol', 'to do protocol');
    protocol.ask.topic = 'OAP';
    protocol.ask.topicKey = 'pick:oap';
    const inbox = testAskEntry('inbox', 'to do inbox');
    inbox.ask.topic = '邮件';
    inbox.ask.topicKey = 'pick:邮件';
    const { model, container } = mount();
    act(() => {
      model.value = {
        ...model.value,
        snapshot: { ...model.value.snapshot, todoAsks: [protocol, inbox] },
      };
    });
    fireEvent.click(screen.getByRole('button', { name: 'Search work', exact: true }));
    fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'to do' } });
    await screen.findByRole('heading', { name: 'to do protocol', exact: true });
    expect(container.querySelector('[data-topic-chips]')).toBeNull();
    const card = container.querySelector('[data-ask="protocol"]') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'OAP' }));
    await waitFor(() => expect(container.querySelector('[data-topic-chips]')).toBeTruthy());
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('button', { name: 'OAP 1' }).getAttribute('aria-pressed')).toBe('true');
    expect(
      [...container.querySelectorAll('[data-ask]')].map((node) => node.getAttribute('data-ask'))
    ).toEqual(['protocol']);
  });
  it('searches in the tab row and restores the tabs on close', async () => {
    locale.value = 'en';
    const protocol = testAskEntry('protocol', 'to do protocol');
    const { model, container } = mount();
    act(() => {
      model.value = {
        ...model.value,
        snapshot: { ...model.value.snapshot, todoAsks: [protocol] },
      };
    });
    fireEvent.click(screen.getByRole('button', { name: 'Search work', exact: true }));
    fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'to do' } });
    await waitFor(() =>
      expect(container.querySelector('[data-scene-group="search"]')).toBeTruthy()
    );
    expect(screen.queryByRole('button', { name: 'Goals' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Close work search' }));
    expect(screen.queryByRole('searchbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Goals' }));
    fireEvent.click(screen.getByRole('button', { name: 'Inbox' }));
    expect(container.querySelector('[data-scene-group="search"]')).toBeNull();
    expect(container.querySelector('[data-ask="protocol"]')).toBeTruthy();
  });
  it('shows the topic of a result with no loaded card as disabled', async () => {
    locale.value = 'en';
    const remote = testAskEntry('remote', 'remote protocol', { state: 'done' });
    remote.ask.topic = 'OAP';
    remote.ask.topicKey = 'pick:oap';
    const request = vi.fn(async (_method: string, params: { name: string }) => {
      if (params.name === 'neo.matter.search')
        return { ok: true, results: [{ matterId: remote.ask.id }], nextCursor: null };
      if (params.name === 'neo.matter.read') return { ok: true, entry: testMatterEntry(remote) };
      return { schedules: [] };
    });
    vi.spyOn(connectionManager, 'getHub').mockResolvedValue({ request } as never);
    const { container } = mount();
    fireEvent.click(screen.getByRole('button', { name: 'Search work', exact: true }));
    fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'remote protocol' } });
    await screen.findByRole('heading', { name: 'remote protocol', exact: true });
    const card = container.querySelector('[data-ask="remote"]') as HTMLElement;
    const topic = within(card).getByRole('button', { name: 'OAP' }) as HTMLButtonElement;
    expect(topic.disabled).toBe(true);
    fireEvent.click(topic);
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('remote protocol');
    expect(container.querySelector('[data-ask="remote"]')).toBeTruthy();
    expect(localStorage.getItem('neo:topic-filter')).toBeNull();
  });
  it('finds an unloaded Chinese card beyond the first server page', async () => {
    locale.value = 'en';
    const old = testAskEntry('old-page-two', '网页修两处', { state: 'done' });
    const request = vi.fn(
      async (_method: string, params: { name: string; input: { cursor?: string } }) => {
        if (params.name === 'neo.matter.search')
          return params.input.cursor
            ? {
                ok: true,
                results: [{ matterId: old.ask.id }, { matterId: old.ask.id }],
                nextCursor: null,
              }
            : {
                ok: true,
                results: Array.from({ length: 50 }, () => ({ matterId: 'waiting' })),
                nextCursor: '50',
              };
        if (params.name === 'neo.matter.read') return { ok: true, entry: testMatterEntry(old) };
        return { schedules: [] };
      }
    );
    vi.spyOn(connectionManager, 'getHub').mockResolvedValue({ request } as never);
    const { container } = mount();
    expect(container.querySelector('[data-ask="old-page-two"]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Search work', exact: true }));
    fireEvent.input(screen.getByRole('searchbox'), { target: { value: '网页修两处' } });
    fireEvent.click(
      await screen.findByRole('button', { name: 'Load more search results', exact: true })
    );
    await screen.findByRole('heading', { name: '网页修两处' });
    expect(container.querySelectorAll('[data-ask="old-page-two"]')).toHaveLength(1);
  });
  it.each([{ isComposing: true }, { keyCode: 229 }])(
    'keeps the CJK query when Escape dismisses composition: %j',
    (composition) => {
      locale.value = 'en';
      mount();
      fireEvent.click(screen.getByRole('button', { name: 'Search work', exact: true }));
      const input = screen.getByRole('searchbox', { name: 'Search work', exact: true });
      fireEvent.input(input, { target: { value: '数据' } });
      fireEvent.keyDown(input, { key: 'Escape', ...composition });
      expect(screen.getByRole('searchbox')).toHaveProperty('value', '数据');
      fireEvent.keyDown(input, { key: 'Escape' });
      expect(screen.queryByRole('searchbox')).toBeNull();
    }
  );

  it('shows searching instead of the previous error while retry reads are pending', async () => {
    locale.value = 'en';
    const full = testAskEntry('retry', 'Fictional retry work');
    let release!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    const read = vi
      .fn()
      .mockRejectedValueOnce(new Error('Synthetic unavailable'))
      .mockReturnValue(pending);
    const request = vi.fn((_method: string, input: { name: string }) =>
      input.name === 'neo.matter.read'
        ? read()
        : Promise.resolve({ ok: true, results: [], schedules: [] })
    );
    const hub = vi.spyOn(connectionManager, 'getHub').mockResolvedValue({ request } as never);
    try {
      const { model } = mount(true, true);
      act(() => {
        model.value = {
          ...model.value,
          snapshot: {
            ...model.value.snapshot,
            todoAsks: [
              { ...full, summary: { todoCount: 0, questionCount: 0, openQuestionCount: 0 } },
            ],
          },
        };
      });
      fireEvent.click(screen.getByRole('button', { name: 'Search work', exact: true }));
      fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'Fictional' } });
      await screen.findByText('Could not search work. Close and reopen search to retry.');
      fireEvent.click(screen.getByRole('button', { name: 'Close work search', exact: true }));
      fireEvent.click(screen.getByRole('button', { name: 'Search work', exact: true }));
      fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'Fictional' } });
      await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      expect(screen.getByText('Searching work…')).toBeTruthy();
      expect(
        screen.queryByText('Could not search work. Close and reopen search to retry.')
      ).toBeNull();
      release({ ok: true, entry: testMatterEntry(full) });
      await screen.findByRole('heading', { name: 'Fictional retry work' });
    } finally {
      release({ ok: true, entry: testMatterEntry(full) });
      hub.mockRestore();
    }
  });
});

function mount(publicMode = true, empty = false) {
  const snapshot = {
    historyCursor: undefined as NeoSnapshot['historyCursor'],
    sessionId: root,
    projects: ['a', 'b'].map((id) => ({
      id,
      title: `Fictional holder ${id}`,
      summary: 'Fictional context',
      context: 'Three fictional flowers',
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    })),
    work: [],
    needsYou: empty ? 0 : 1,
    neoUnhandled: 0,
    todoAsks: empty
      ? []
      : [testAskEntry('waiting', 'Fictional execution proposal', { state: 'waiting' })],
  };
  const model = signal({
    sessionId: root,
    snapshot,
    viewPublicConversation: publicMode
      ? {
          conversationId: root.slice(4),
          status: 'ready',
          entries: [] as NeoPublicEntry[],
          hasEarlier: false,
          hasMore: false,
        }
      : undefined,
    store: {
      sessionInfo: signal({ metadata: {} }),
      sdkMessages: signal([]),
      messagesLoaded: signal(true),
      activeSessionId: signal(root),
      loadErrorKind: signal(null),
      agentState: signal({ status: 'idle' }),
      error: signal(null),
      hasMoreMessages: signal(false),
      isWorking: signal(false),
      refresh: vi.fn(),
      destroy: vi.fn(),
    },
    busyWork: null as string | null,
    error: null,
    setError: vi.fn(),
    open: vi.fn(),
    send: vi.fn(),
    retry: vi.fn(),
    timeline: { retry: vi.fn(), loadEarlier: vi.fn() },
    answeredCards: [],
  });
  useNeoMock.mockImplementation(() => model.value);
  const view = render(<NeoLive />);
  const sheet = screen.queryByRole('button', { name: /^Your work/ });
  if (sheet) fireEvent.click(sheet);
  return { ...view, model };
}

describe('Topic chips by topic key', () => {
  const topical = () =>
    (
      [
        ['shop-p', 'Shop', 'p'],
        ['shop-q', 'Shop', 'q'],
        ['lower', 'kids', 'pick:kids'],
        ['upper', 'Kids', 'pick:kids'],
      ] as const
    ).map(([id, topic, topicKey]) => {
      const entry = testAskEntry(id, `Work ${id}`);
      entry.ask.topic = topic;
      entry.ask.topicKey = topicKey;
      return entry;
    });
  const show = () => {
    const view = mount();
    act(() => {
      view.model.value = {
        ...view.model.value,
        snapshot: { ...view.model.value.snapshot, todoAsks: topical() },
      };
    });
    return view;
  };
  const listed = (container: Element) =>
    [...container.querySelectorAll('[data-ask]')].map((node) => node.getAttribute('data-ask'));

  it('keeps same-titled projects apart, folds picks, and agrees across reload and the card button', () => {
    locale.value = 'en';
    const { container } = show();
    expect(
      within(container.querySelector('[data-topic-chips]') as HTMLElement)
        .getAllByRole('button')
        .map((chip) => chip.textContent)
    ).toEqual(['All 4', 'kids 2', 'Shop 1', 'Shop 1']);
    const [first, second] = screen.getAllByRole('button', { name: 'Shop 1' });
    fireEvent.click(first);
    expect(listed(container)).toEqual(['shop-p']);
    fireEvent.click(second);
    expect(listed(container)).toEqual(['shop-q']);
    fireEvent.click(screen.getByRole('button', { name: 'kids 2' }));
    expect(listed(container).sort()).toEqual(['lower', 'upper']);
    expect(localStorage.setItem).toHaveBeenLastCalledWith('neo:topic-filter', 'pick:kids');

    cleanup();
    vi.spyOn(localStorage, 'getItem').mockImplementation((key) =>
      key === 'neo:topic-filter' ? 'pick:kids' : null
    );
    const reloaded = show().container;
    expect(screen.getByRole('button', { name: 'kids 2' }).getAttribute('aria-pressed')).toBe(
      'true'
    );
    expect(listed(reloaded).sort()).toEqual(['lower', 'upper']);

    fireEvent.click(screen.getByRole('button', { name: 'All 4' }));
    const card = reloaded.querySelector('[data-ask="shop-q"]') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Shop' }));
    expect(listed(reloaded)).toEqual(['shop-q']);
    expect(
      screen
        .getAllByRole('button', { name: 'Shop 1' })
        .map((chip) => chip.getAttribute('aria-pressed'))
    ).toEqual(['false', 'true']);
  });
});

describe('Neo public work scenes', () => {
  it('loads older outcomes only on request and allows retry without dropping current work', async () => {
    const old = testAskEntry('older', 'Older completed work', { state: 'done' });
    old.ask.status = 'done';
    const history = vi
      .fn()
      .mockRejectedValueOnce(new Error('History unavailable'))
      .mockResolvedValue({ ok: true, entries: [testMatterEntry(old)], nextCursor: null });
    const request = vi.fn((_method: string, input: { name: string }) =>
      input.name === 'neo.matter.history'
        ? history()
        : Promise.resolve({ ok: true, results: [], schedules: [] })
    );
    const hub = vi.spyOn(connectionManager, 'getHub').mockResolvedValue({ request } as never);
    try {
      const { model, container } = mount();
      const current = model.value.snapshot.todoAsks;
      act(() => {
        model.value = {
          ...model.value,
          snapshot: {
            ...model.value.snapshot,
            historyCursor: { updatedAt: 100, id: 'last-recent' },
          },
        };
      });
      expect(history).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Show older outcomes' }));
      await waitFor(() => expect(model.value.setError).toHaveBeenCalledWith('History unavailable'));
      fireEvent.click(screen.getByRole('button', { name: 'Show older outcomes' }));
      await waitFor(() => expect(container.querySelector('[data-ask="older"]')).toBeTruthy());
      expect(container.querySelector(`[data-ask="${current[0].ask.id}"]`)).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Show older outcomes' })).toBeNull();
      expect(history).toHaveBeenCalledTimes(2);
      expect(request).toHaveBeenCalledWith(
        'operation.invoke',
        expect.objectContaining({
          name: 'neo.matter.history',
          input: { before: { updatedAt: 100, id: 'last-recent' } },
        })
      );
    } finally {
      hub.mockRestore();
    }
  });
  it('shows older outcomes under All while the queue is showing', async () => {
    const old = testAskEntry('older', 'Older completed work', { state: 'done' });
    old.ask.status = 'done';
    const request = vi.fn((_method: string, input: { name: string }) =>
      Promise.resolve(
        input.name === 'neo.matter.history'
          ? { ok: true, entries: [testMatterEntry(old)], nextCursor: null }
          : { ok: true, results: [], schedules: [] }
      )
    );
    vi.spyOn(connectionManager, 'getHub').mockResolvedValue({ request } as never);
    const { model, container } = mount();
    act(() => {
      model.value = {
        ...model.value,
        snapshot: {
          ...model.value.snapshot,
          historyCursor: { updatedAt: 100, id: 'last-recent' },
          humanQueue: {
            items: [
              {
                step: 'you',
                askId: 'waiting',
                questionId: 'q-open',
                text: 'Open card',
                todos: [],
              },
            ],
            counts: { waiting: { you: 1, working: 0, waiting: 0, held: 0 } },
          },
        } as never,
      };
    });
    const queue = container.querySelector('[data-human-queue]') as HTMLElement;
    fireEvent.click(
      within(within(queue).getByRole('group', { name: 'State' })).getByRole('button', {
        name: /^All /,
      })
    );
    fireEvent.click(screen.getByRole('button', { name: 'Show older outcomes' }));
    await waitFor(() => expect(container.querySelector('[data-ask="older"]')).toBeTruthy());
  });
  it.each([true, false])('keeps an empty Work surface accessible on desktop=%s', (desktop) => {
    vi.stubGlobal('matchMedia', () => ({ matches: desktop }));
    const { container } = mount(true, true);
    expect(container.querySelector('.neo-shell')?.classList.contains('neo-has-scenes')).toBe(true);
    const work = screen.getByRole('region', { name: 'Work scenes' });
    expect(within(work).getByRole('status').textContent).toContain('Your inbox is empty');
    expect(work.querySelectorAll('[data-scene-group]')).toHaveLength(0);
    if (!desktop) {
      expect(within(work).queryByRole('heading', { name: 'Your work' })).toBeNull();
      const tabRow = work.querySelector('[data-work-tabs]')?.parentElement;
      expect(
        within(tabRow as HTMLElement).getByRole('button', { name: 'Close work list' })
      ).toBeTruthy();
      expect(
        within(tabRow as HTMLElement).getByRole('button', { name: 'Search work' })
      ).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Close work list' }));
      expect(screen.queryByRole('region', { name: 'Work scenes' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Your work' }));
      expect(screen.getByRole('region', { name: 'Work scenes' })).toBeTruthy();
    }
  });

  it('keeps every waiting card first, newest first, across unrelated snapshot updates', () => {
    const { container, model } = mount(true, true);
    const card = (id: string, state: 'waiting' | 'doing' | 'todo' | 'done', createdAt: number) => {
      const entry = testAskEntry(id, id, { state });
      entry.ask.createdAt = createdAt;
      return entry;
    };
    const blocked = card('blocked', 'doing', 50);
    blocked.todos = [testTodo('blocked-step', { state: 'blocked' })];
    const old = card('waiting-old', 'waiting', 10);
    old.todos = [testTodo('waiting-step', { state: 'blocked' })];
    const a = card('waiting-a', 'waiting', 20);
    const b = card('waiting-b', 'waiting', 20);
    const running = card('running', 'doing', 60);
    const queued = card('queued', 'todo', 70);
    const done = card('done', 'done', 80);
    const setCards = (todoAsks: typeof model.value.snapshot.todoAsks) =>
      act(() => {
        model.value = { ...model.value, snapshot: { ...model.value.snapshot, todoAsks } };
      });
    const order = () =>
      [...container.querySelectorAll('[data-ask]')].map((node) => node.getAttribute('data-ask'));
    const expected = [
      'waiting-a',
      'waiting-b',
      'waiting-old',
      'blocked',
      'running',
      'queued',
      'done',
    ];
    setCards([blocked, old, b, running, a, queued, done]);
    expect(order()).toEqual(expected);
    setCards([
      { ...old, ask: { ...old.ask, updatedAt: 999 } },
      a,
      blocked,
      b,
      running,
      queued,
      done,
    ]);
    expect(order()).toEqual(expected);
    setCards([blocked, running, { ...b, state: 'doing' }, a, old, queued, done]);
    expect(order()).toEqual([
      'waiting-a',
      'waiting-old',
      'blocked',
      'running',
      'waiting-b',
      'queued',
      'done',
    ]);
  });

  const card = (id: string, askId: string, createdAt: number, heldAt: number | null = null) =>
    ({
      id,
      askId,
      text: `Card ${id}`,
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
      createdAt,
      heldAt,
    }) satisfies NeoQuestionEntry;
  const renderedOrder = (container: Element) =>
    [...container.querySelectorAll('[id^="neo-ref-question-"], [data-ask-todo]')].map(
      (node) => node.getAttribute('data-ask-todo') ?? node.id.replace('neo-ref-question-', '')
    );

  it('lists held cards across asks after unanswered ones and before work', () => {
    const { container, model } = mount(true, true);
    const a = testAskEntry('ask-a', 'Ask A', {
      state: 'waiting',
      todos: [testTodo('a-step', { askId: 'ask-a', state: 'blocked' })],
      questions: [card('a100', 'ask-a', 100), card('a-held20', 'ask-a', 20, 21)],
    });
    const b = testAskEntry('ask-b', 'Ask B', {
      state: 'waiting',
      todos: [testTodo('b-step', { askId: 'ask-b', state: 'blocked' })],
      questions: [card('b80', 'ask-b', 80), card('b-held90', 'ask-b', 90, 91)],
    });
    act(() => {
      model.value = { ...model.value, snapshot: { ...model.value.snapshot, todoAsks: [a, b] } };
    });
    expect(renderedOrder(container)).toEqual([
      'a100',
      'b80',
      'b-held90',
      'a-held20',
      'a-step',
      'b-step',
    ]);
  });

  it('shows the full document of a promoted card once its ask is read', async () => {
    const { model } = mount(true, true);
    const preview = `${'x'.repeat(2000)}\n\n[Document preview truncated]`;
    const full = testAskEntry('ask-doc', 'Ask with a long report', {
      state: 'waiting',
      questions: [
        {
          ...card('doc', 'ask-doc', 50),
          discardAction: true,
          document: `${'x'.repeat(2000)}TAIL-OF-REPORT`,
        },
      ],
    });
    const hub = vi.spyOn(connectionManager, 'getHub').mockResolvedValue({
      request: vi.fn(async () => ({ ok: true, entry: testMatterEntry(full) })),
    } as never);
    try {
      act(() => {
        model.value = {
          ...model.value,
          snapshot: {
            ...model.value.snapshot,
            todoAsks: [
              {
                ...full,
                questions: [{ ...full.questions[0], document: preview }],
                summary: {
                  todoCount: 0,
                  questionCount: 1,
                  openQuestionCount: 1,
                  questionRefs: [{ id: 'doc', replacedBy: null }],
                },
              },
            ],
          },
        };
      });
      const promoted = document.querySelector<HTMLElement>('[data-neo-cards]')!;
      expect(within(promoted).getByRole('button', { name: 'Cancel card' })).toBeTruthy();
      await waitFor(() => {
        fireEvent.click(within(promoted).getByRole('button', { name: 'View full report' }));
        expect(screen.getByRole('dialog').textContent).toContain('TAIL-OF-REPORT');
      });
    } finally {
      hub.mockRestore();
    }
  });

  it('lists unanswered cards across asks newest first, before held cards and work', () => {
    const { container, model } = mount(true, true);
    const a = testAskEntry('ask-a', 'Ask A', {
      state: 'waiting',
      todos: [testTodo('a-step', { askId: 'ask-a', state: 'blocked' })],
      questions: [
        card('a100', 'ask-a', 100),
        card('a10', 'ask-a', 10),
        card('a-held', 'ask-a', 120, 121),
      ],
    });
    const b = testAskEntry('ask-b', 'Ask B', {
      state: 'waiting',
      questions: [card('b80', 'ask-b', 80)],
    });
    const running = testAskEntry('running', 'Running', {
      state: 'doing',
      todos: [testTodo('run-step', { askId: 'running', state: 'doing' })],
    });
    act(() => {
      model.value = {
        ...model.value,
        snapshot: { ...model.value.snapshot, todoAsks: [b, running, a] },
      };
    });
    const order = [...container.querySelectorAll('[id^="neo-ref-question-"], [data-ask-todo]')].map(
      (node) => node.getAttribute('data-ask-todo') ?? node.id.replace('neo-ref-question-', '')
    );
    expect(order).toEqual(['a100', 'b80', 'a10', 'a-held', 'a-step', 'run-step']);
  });

  const waits = (id: string, askId: string, held = false) => ({
    step: held ? ('held' as const) : ('you' as const),
    askId,
    questionId: id,
    text: `Card ${id}`,
    todos: [],
  });

  it('lists each ask once per state as its full card, in its newest-card order', () => {
    const { container, model } = mount(true, true);
    const a = testAskEntry('ask-a', 'Ask A', {
      state: 'waiting',
      todos: [testTodo('a-step', { askId: 'ask-a', state: 'blocked' })],
      questions: [
        card('a100', 'ask-a', 100),
        card('a10', 'ask-a', 10),
        card('a-held', 'ask-a', 120, 121),
      ],
    });
    const b = testAskEntry('ask-b', 'Ask B', {
      state: 'waiting',
      questions: [card('b80', 'ask-b', 80)],
    });
    const running = testAskEntry('running', 'Running', {
      state: 'doing',
      todos: [testTodo('run-step', { askId: 'running', state: 'doing' })],
    });
    act(() => {
      model.value = {
        ...model.value,
        snapshot: {
          ...model.value.snapshot,
          todoAsks: [b, running, a],
          humanQueue: {
            items: [
              waits('a100', 'ask-a'),
              waits('b80', 'ask-b'),
              waits('a10', 'ask-a'),
              waits('a-held', 'ask-a', true),
              {
                askId: 'ask-a',
                todoId: 'a-step',
                title: 'A step',
                owner: 'worker',
                step: 'working',
              },
              {
                askId: 'running',
                todoId: 'run-step',
                title: 'Run step',
                owner: 'worker',
                step: 'working',
              },
            ],
            counts: {
              'ask-a': { you: 2, working: 1, waiting: 0, held: 1 },
              'ask-b': { you: 1, working: 0, waiting: 0, held: 0 },
              running: { you: 0, working: 1, waiting: 0, held: 0 },
            },
          },
        } as never,
      };
    });
    const queue = container.querySelector('[data-human-queue]') as HTMLElement;
    const seen: string[] = [];
    for (const name of [/^Waiting on you/, /^On hold/, /^Working/]) {
      fireEvent.click(within(queue).getByRole('button', { name }));
      seen.push(
        ...[...container.querySelectorAll('[id^="neo-ref-question-"], [data-ask-todo]')].map(
          (node) => node.getAttribute('data-ask-todo') ?? node.id.replace('neo-ref-question-', '')
        )
      );
    }
    expect(seen).toEqual([...['a100', 'a10', 'b80'], 'a-held', ...['a-step', 'run-step']]);
  });

  it('shows under Waiting on you only the cards that wait on the human', () => {
    const { model } = mount(true, true);
    const a = testAskEntry('ask-a', 'Ask A', {
      state: 'waiting',
      todos: [testTodo('a-step', { askId: 'ask-a', state: 'todo' })],
      questions: [card('a-open', 'ask-a', 100), card('a-held', 'ask-a', 120, 121)],
    });
    const running = testAskEntry('running', 'Running', {
      state: 'doing',
      todos: [testTodo('run-step', { askId: 'running', state: 'doing' })],
    });
    const done = testAskEntry('done', 'Done', { state: 'done' });
    act(() => {
      model.value = {
        ...model.value,
        snapshot: {
          ...model.value.snapshot,
          todoAsks: [a, running, done],
          humanQueue: {
            items: [
              waits('a-open', 'ask-a'),
              waits('a-held', 'ask-a', true),
              { askId: 'ask-a', todoId: 'a-step', title: 'A step', owner: null },
            ],
            counts: { 'ask-a': { you: 1, working: 1, waiting: 0, held: 1 } },
          },
        } as never,
      };
    });
    const scenes = screen.getByRole('region', { name: 'Work scenes' });
    const shown = () =>
      [...scenes.querySelectorAll('[id^="neo-ref-question-"], [data-ask-todo], [data-ask]')].map(
        (node) =>
          node.getAttribute('data-ask') ??
          node.getAttribute('data-ask-todo') ??
          node.id.replace('neo-ref-question-', '')
      );
    expect(shown()).toEqual(['ask-a', 'a-open']);
    expect(scenes.querySelector('[data-scene-group]')).toBeNull();
    fireEvent.click(within(scenes).getByRole('button', { name: /^On hold/ }));
    expect(shown()).toEqual(['ask-a', 'a-held']);
    fireEvent.click(within(scenes).getByRole('button', { name: /^Working/ }));
    expect(shown()).toEqual([]);
    fireEvent.click(
      within(within(scenes).getByRole('group', { name: 'State' })).getByRole('button', {
        name: /^All /,
      })
    );
    expect(shown()).toEqual(['ask-a', 'a-open', 'a-held', 'a-step', 'running', 'run-step', 'done']);
  });

  it('shows the full document of a queued card once its ask is read', async () => {
    const { model } = mount(true, true);
    const preview = `${'x'.repeat(2000)}\n\n[Document preview truncated]`;
    const full = testAskEntry('ask-doc', 'Ask with a long report', {
      state: 'waiting',
      questions: [{ ...card('doc', 'ask-doc', 50), document: `${'x'.repeat(2000)}TAIL-OF-REPORT` }],
    });
    vi.spyOn(connectionManager, 'getHub').mockResolvedValue({
      request: vi.fn(async () => ({ ok: true, entry: testMatterEntry(full) })),
    } as never);
    act(() => {
      model.value = {
        ...model.value,
        snapshot: {
          ...model.value.snapshot,
          todoAsks: [
            {
              ...full,
              questions: [{ ...full.questions[0], document: preview }],
              summary: {
                todoCount: 0,
                questionCount: 1,
                openQuestionCount: 1,
                questionRefs: [{ id: 'doc', replacedBy: null }],
              },
            },
          ],
          humanQueue: {
            items: [waits('doc', 'ask-doc')],
            counts: { 'ask-doc': { you: 1, working: 0, waiting: 0, held: 0 } },
          },
        } as never,
      };
    });
    const queue = document.querySelector('[data-human-queue]') as HTMLElement;
    await waitFor(() => {
      fireEvent.click(within(queue).getByRole('button', { name: 'View full report' }));
      expect(screen.getByRole('dialog').textContent).toContain('TAIL-OF-REPORT');
    });
    expect(document.querySelectorAll('[id="neo-ref-question-doc"]')).toHaveLength(1);
  });

  it('keeps a queued card answerable under All once its ask is read', async () => {
    const { model } = mount(true, true);
    const full = testAskEntry('ask-q', 'Ask with a card', {
      state: 'waiting',
      questions: [card('q-all', 'ask-q', 50)],
    });
    const request = vi.fn(async () => ({ ok: true, entry: testMatterEntry(full) }));
    vi.spyOn(connectionManager, 'getHub').mockResolvedValue({ request } as never);
    act(() => {
      model.value = {
        ...model.value,
        snapshot: {
          ...model.value.snapshot,
          todoAsks: [
            {
              ...full,
              summary: {
                todoCount: 0,
                questionCount: 1,
                openQuestionCount: 1,
                questionRefs: [{ id: 'q-all', replacedBy: null }],
              },
            },
          ],
          humanQueue: {
            items: [waits('q-all', 'ask-q')],
            counts: { 'ask-q': { you: 1, working: 0, waiting: 0, held: 0 } },
          },
        } as never,
      };
    });
    const scenes = screen.getByRole('region', { name: 'Work scenes' });
    fireEvent.click(
      within(within(scenes).getByRole('group', { name: 'State' })).getByRole('button', {
        name: /^All /,
      })
    );
    await waitFor(() => expect(request).toHaveBeenCalled());
    await act(async () => {
      await request.mock.results[0]?.value;
    });
    const question = scenes.querySelector('#neo-ref-question-q-all') as HTMLElement | null;
    expect(question?.textContent).toContain('Awaiting your answer');
  });

  it('keeps the empty legacy scene list collapsed without a public Work placeholder', () => {
    const { container } = mount(false, true);
    expect(screen.queryByText('Your inbox is empty')).toBeNull();
    expect(container.querySelector('.neo-has-scenes')).toBeNull();
    expect(container.querySelector('.neo-scene-list')?.childElementCount).toBe(0);
  });

  it('keeps the Work column when the last ask disappears and reuses it for new work', () => {
    const { container, model } = mount();
    const entries = model.value.snapshot.todoAsks;
    act(() => {
      model.value = { ...model.value, snapshot: { ...model.value.snapshot, todoAsks: [] } };
    });
    expect(container.querySelector('.neo-shell')?.classList.contains('neo-has-scenes')).toBe(true);
    expect(
      within(screen.getByRole('region', { name: 'Work scenes' })).getByRole('status').textContent
    ).toContain('Your inbox is empty');
    act(() => {
      model.value = { ...model.value, snapshot: { ...model.value.snapshot, todoAsks: entries } };
    });
    expect(screen.queryByText('Your inbox is empty')).toBeNull();
    expect(screen.getByRole('region', { name: 'Needs your attention' })).toBeTruthy();
  });

  it('reads the daemon counts instead of judging the loaded asks', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    const { model } = mount();
    const set = (counts: { needsYou?: number; neoUnhandled?: number }) =>
      act(() => {
        model.value = { ...model.value, snapshot: { ...model.value.snapshot, ...counts } };
      });
    set({ needsYou: 4, neoUnhandled: 2 });
    expect(screen.getByRole('button', { name: /^Your work, 4 need/, hidden: true })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Needs your attention · 4' })).toBeTruthy();
    expect(screen.queryByText(/Waiting on Neo/)).toBeNull();
  });

  it('keeps a blocked ask with no card out of the human list', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    const { model } = mount();
    act(() => {
      model.value = {
        ...model.value,
        snapshot: {
          ...model.value.snapshot,
          needsYou: 0,
          neoUnhandled: 1,
          todoAsks: [
            testAskEntry('blocked', 'Blocked work', {
              state: 'doing',
              todos: [testTodo('b', { state: 'blocked' })],
            }),
          ],
        },
      };
    });
    expect(screen.queryByRole('region', { name: 'Needs your attention' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Your work', hidden: true })).toBeTruthy();
    expect(screen.queryByText(/Waiting on Neo to check or unblock/)).toBeNull();
  });

  it('shows no pending check banner and only work scene groups in legacy mode', () => {
    const { container } = mount(false);
    expect(screen.getByRole('region', { name: 'Work scenes' })).toBeTruthy();
    expect(container.textContent).not.toContain('Checking with');
    expect(screen.queryByRole('button', { name: 'Stop waiting' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Recent outcomes' })).toBeNull();
  });
});

function mountCard(state: NeoQuestionEntry['state'] = 'open', replacement = false) {
  const view = mount();
  const question: NeoQuestionEntry = {
    id: 'q1',
    askId: 'waiting',
    text: 'Choose a sign-off',
    kind: 'choice',
    options: ['Approve', 'Revise'],
    multiple: false,
    noLabel: null,
    yesLabel: null,
    todos: [],
    state,
    answer: state === 'answered' ? ['Approve'] : null,
    answeredBy: state === 'answered' ? 'button' : null,
    answeredAt: null,
    retiredReason: 'No longer needed',
    replacedBy: replacement ? 'q2' : null,
    replyTo: ['30000000-0000-4000-8000-000000000001'],
    createdAt: 1,
  };
  const publication: NeoPublication = {
    conversationId: root.slice(4),
    publicationId: '20000000-0000-4000-8000-000000000001',
    sequence: 1,
    createdAt: '2026-10-24T12:00:00Z',
    shortText: 'I replied · View card · Choose a sign-off',
    fullText: 'Do not copy these options into chat',
    links: [],
    cardReply: {
      sourceMessageIds: ['30000000-0000-4000-8000-000000000001'],
      askId: 'waiting',
      questionId: 'q1',
      mutationId: '40000000-0000-4000-8000-000000000001',
    },
  };
  const questions = [
    question,
    ...(replacement
      ? [
          {
            ...question,
            id: 'q2',
            text: 'Replacement sign-off',
            state: 'open' as const,
            replacedBy: null,
          },
        ]
      : []),
  ];
  const entry = testAskEntry('waiting', 'Sign-off card', { questions });
  const open = questions.find((item) => item.state === 'open');
  act(() => {
    view.model.value = {
      ...view.model.value,
      snapshot: { ...view.model.value.snapshot, todoAsks: [entry] },
      viewPublicConversation: {
        ...view.model.value.viewPublicConversation!,
        entries: [
          { kind: 'publication', key: 'card-reply', publication, replyTo: null },
          ...(open
            ? [{ kind: 'question' as const, key: 'card', at: 2, entry, question: open }]
            : []),
        ],
      },
    };
  });
  return view;
}

it.each(['yesno', 'choice'] as const)(
  'follows a standalone replacement and reloads the closed %s card',
  async (kind) => {
    locale.value = 'en';
    const { model } = mountCard('retired');
    const entry = model.value.viewPublicConversation!.entries[0];
    if (entry.kind !== 'publication') throw new Error('Expected a publication');
    const publication = entry.publication;
    const { askId: _askId, ...cardReply } = publication.cardReply!;
    const entries: NeoPublicEntry[] = [{ ...entry, publication: { ...publication, cardReply } }];
    const question: Extract<NeoQuestionEntry, { sessionId: string }> = {
      ...model.value.snapshot.todoAsks[0].questions[0],
      askId: undefined,
      sessionId: root,
      id: 'q2',
      kind,
      state: 'open',
      yesLabel: 'Run the check',
    };
    const closed = {
      ...question,
      state: 'answered',
      answeredBy: 'button',
      answer: kind === 'yesno' ? 'yes' : ['Approve'],
    };
    let answered = false;
    const request = vi.fn(
      async (_method: string, { name, input }: { name: string; input: { questionId: string } }) => {
        if (name !== 'neo.question.get') return { schedules: [] };
        if (input.questionId === 'q1')
          return {
            ok: true,
            question: { ...question, id: 'q1', state: 'retired', replacedBy: 'q2' },
          };
        return { ok: true, question: answered ? closed : question };
      }
    );
    vi.spyOn(connectionManager, 'getHub').mockResolvedValue({ request } as never);
    function show(standaloneQuestions: (typeof question)[]) {
      act(() => {
        model.value = {
          ...model.value,
          snapshot: {
            ...model.value.snapshot,
            todoAsks: [],
            ...({ standaloneQuestions } satisfies Partial<NeoSnapshot>),
          },
          viewPublicConversation: {
            ...model.value.viewPublicConversation!,
            entries,
          },
        };
      });
    }
    show([]);
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        'operation.invoke',
        expect.objectContaining({ name: 'neo.question.get', input: { questionId: 'q2' } })
      )
    );
    show([question]);
    const row = await waitFor(() => {
      const row = document.querySelector<HTMLElement>('[data-chat-question="q2"]');
      expect(row).toBeTruthy();
      return row!;
    });
    expect(
      within(row).getByRole('button', { name: kind === 'yesno' ? 'Run the check' : /Approve/ })
    ).toBeTruthy();
    answered = true;
    show([]);
    expect(
      await screen.findByText(kind === 'yesno' ? 'You chose: Run the check' : 'You chose: Approve')
    ).toBeTruthy();
  }
);

const openChatCard = () =>
  fireEvent.click(
    within(document.querySelector<HTMLElement>('[data-chat-question]')!).getByRole('button', {
      name: 'Sign-off card',
    })
  );

describe('card reply notice navigation', () => {
  it.each([true, false])('opens the exact paged done todo with owner loaded=%s', async (loaded) => {
    const { model } = mount();
    const todos = Array.from({ length: 25 }, (_, index) =>
      testTodo(`d${index + 1}`, { state: 'done' })
    );
    const full = testAskEntry('finished', 'Completed reference card', {
      state: 'done',
      todos,
      doneCount: 25,
    });
    const request = vi.fn(
      async (_method: string, params: { name: string; input: { offset?: number } }) => {
        if (params.name === 'neo.matter.read') return { ok: true, entry: testMatterEntry(full) };
        if (params.name === 'neo.matter.doneTodos') {
          const offset = params.input.offset ?? 0;
          return {
            ok: true,
            todos: todos.slice(offset, offset + 20).map(testMatterOwner),
            doneCount: 25,
            nextOffset: offset === 0 ? 20 : null,
          };
        }
        return { ok: true, results: [], schedules: [] };
      }
    );
    const hub = vi.spyOn(connectionManager, 'getHub').mockResolvedValue({ request } as never);
    try {
      act(() => {
        model.value = {
          ...model.value,
          snapshot: {
            ...model.value.snapshot,
            todoAsks: loaded
              ? [
                  {
                    ...full,
                    todos: [],
                    summary: { todoCount: 25, questionCount: 0, openQuestionCount: 0 },
                  },
                ]
              : [],
          },
          viewPublicConversation: {
            ...model.value.viewPublicConversation!,
            entries: [
              {
                kind: 'ask',
                key: 'done-quote',
                ask: {
                  conversationId: root.slice(4),
                  requestId: '20000000-0000-4000-8000-000000000006',
                  askOrigin: { sessionId: root, messageId: 'quoted-done' },
                  content: 'Discuss this completed work',
                  replyTo: { kind: 'todo', id: 'd25', excerpt: 'Completed target quote' },
                  sequence: 1,
                  createdAt: '2026-10-24T12:00:00Z',
                },
              },
            ],
          },
        };
      });
      fireEvent.click(screen.getByRole('button', { name: /Completed target quote/ }));
      const dialog = await screen.findByRole('dialog', { name: 'Completed reference card' });
      await waitFor(() => expect(document.activeElement?.id).toBe('neo-ref-todo-d25'));
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(
        request.mock.calls
          .filter(([, params]) => params.name === 'neo.matter.doneTodos')
          .map(([, params]) => params.input.offset)
      ).toEqual([0, 20]);
    } finally {
      hub.mockRestore();
    }
  });

  it.each([
    ['an uncovered todo in progress', 'garage', 'Working 1'],
    ['a finished todo of an open ask', 'oil', null],
  ])('opens a quoted reference to %s from the queue', async (_name, todoId, chip) => {
    const { model } = mount();
    const oil = testTodo('oil', { title: 'Fictional oil', state: 'done' });
    vi.spyOn(connectionManager, 'getHub').mockResolvedValue({
      request: vi.fn(async (_method: string, params: { name: string }) =>
        params.name === 'neo.matter.doneTodos'
          ? { ok: true, todos: [testMatterOwner(oil)], doneCount: 1, nextOffset: null }
          : params.name === 'neo.matter.read'
            ? {
                ok: true,
                entry: testMatterEntry(testAskEntry('tax', 'Fictional tax', { state: 'waiting' })),
              }
            : { ok: true, results: [], schedules: [] }
      ),
    } as never);
    act(() => {
      model.value = {
        ...model.value,
        snapshot: {
          ...model.value.snapshot,
          todoAsks: [
            testAskEntry('car', 'Fictional car service', {
              state: 'doing',
              todos: [testTodo('garage', { title: 'Fictional garage', state: 'doing' }), oil],
              doneCount: 1,
            }),
          ],
          humanQueue: {
            items: [
              {
                step: 'you',
                askId: 'tax',
                questionId: 'qt',
                text: 'Fictional tax?',
                todos: [],
              },
              {
                askId: 'car',
                todoId: 'garage',
                title: 'Fictional garage',
                owner: 'worker',
                step: 'working',
              },
            ],
            counts: {
              tax: { you: 1, working: 0, waiting: 0, held: 0 },
              car: { you: 0, working: 1, waiting: 0, held: 0 },
            },
          },
        } as never,
        viewPublicConversation: {
          ...model.value.viewPublicConversation!,
          entries: [
            {
              kind: 'ask',
              key: 'todo-quote',
              ask: {
                conversationId: root.slice(4),
                requestId: '20000000-0000-4000-8000-000000000007',
                askOrigin: { sessionId: root, messageId: 'quoted-todo' },
                content: 'About this step',
                replyTo: { kind: 'todo', id: todoId, excerpt: 'Quoted step target' },
                sequence: 1,
                createdAt: '2026-10-24T12:00:00Z',
              },
            },
          ],
        },
      };
    });
    fireEvent.click(screen.getByRole('button', { name: /Quoted step target/ }));
    await waitFor(() => expect(document.activeElement?.id).toBe(`neo-ref-todo-${todoId}`));
    if (chip)
      expect(screen.getByRole('button', { name: chip }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(
      within(screen.getByRole('group', { name: 'State' })).getByRole('button', {
        name: 'Working 1',
      })
    );
    for (const id of ['neo-ref-ask-car', 'neo-ref-todo-garage', `neo-ref-todo-${todoId}`])
      expect(document.querySelectorAll(`[id="${id}"]`)).toHaveLength(1);
  });

  it('counts only the reference card it lists under Needs your attention', async () => {
    const { model } = mount();
    const oil = testTodo('oil', { title: 'Fictional oil', state: 'done' });
    vi.spyOn(connectionManager, 'getHub').mockResolvedValue({
      request: vi.fn(async (_method: string, params: { name: string }) =>
        params.name === 'neo.matter.doneTodos'
          ? { ok: true, todos: [testMatterOwner(oil)], doneCount: 1, nextOffset: null }
          : { ok: true, results: [], schedules: [] }
      ),
    } as never);
    act(() => {
      model.value = {
        ...model.value,
        snapshot: {
          ...model.value.snapshot,
          needsYou: 5,
          todoAsks: [
            testAskEntry('car', 'Fictional car service', {
              state: 'waiting',
              todos: [oil],
              doneCount: 1,
            }),
          ],
          humanQueue: {
            items: [{ step: 'you', askId: 'car', questionId: 'qc', text: 'Car?', todos: [] }],
            counts: { car: { you: 1, working: 0, waiting: 0, held: 0 } },
          },
        } as never,
        viewPublicConversation: {
          ...model.value.viewPublicConversation!,
          entries: [
            {
              kind: 'ask',
              key: 'oil-quote',
              ask: {
                conversationId: root.slice(4),
                requestId: '20000000-0000-4000-8000-000000000008',
                askOrigin: { sessionId: root, messageId: 'quoted-oil' },
                content: 'About the oil',
                replyTo: { kind: 'todo', id: 'oil', excerpt: 'Quoted oil target' },
                sequence: 1,
                createdAt: '2026-10-24T12:00:00Z',
              },
            },
          ],
        },
      };
    });
    fireEvent.click(screen.getByRole('button', { name: /Quoted oil target/ }));
    await waitFor(() => expect(document.activeElement?.id).toBe('neo-ref-todo-oil'));
    const group = screen.getByRole('region', { name: 'Needs your attention' });
    expect(group.querySelector('h2')?.textContent).toBe('Needs your attention · 1');
  });

  it.each(['topic', 'tab'] as const)('drops a %s that hides an opened reference', async (hider) => {
    const { model } = mount();
    const trip = testAskEntry('trip', 'Fictional trip', { state: 'doing' });
    trip.ask.topic = 'Travel';
    trip.ask.topicKey = 'Travel';
    const tax = testAskEntry('tax', 'Fictional tax', {
      state: 'doing',
      todos: [testTodo('tax-step', { title: 'tax step', state: 'doing' })],
    });
    tax.ask.topic = 'Money';
    tax.ask.topicKey = 'Money';
    const progress = (askId: string) => ({
      askId,
      todoId: `${askId}-step`,
      title: `${askId} step`,
      owner: 'worker' as const,
      step: 'working' as const,
    });
    act(() => {
      model.value = {
        ...model.value,
        snapshot: {
          ...model.value.snapshot,
          todoAsks: [trip, tax],
          humanQueue:
            hider === 'topic'
              ? undefined
              : {
                  items: [progress('trip'), progress('tax')],
                  counts: {
                    trip: { you: 0, working: 1, waiting: 0, held: 0 },
                    tax: { you: 0, working: 1, waiting: 0, held: 0 },
                  },
                },
        } as never,
        viewPublicConversation: {
          ...model.value.viewPublicConversation!,
          entries: [
            {
              kind: 'ask',
              key: 'tax-quote',
              ask: {
                conversationId: root.slice(4),
                requestId: '20000000-0000-4000-8000-000000000009',
                askOrigin: { sessionId: root, messageId: 'quoted-tax' },
                content: 'About the tax step',
                replyTo: { kind: 'todo', id: 'tax-step', excerpt: 'Quoted tax target' },
                sequence: 1,
                createdAt: '2026-10-24T12:00:00Z',
              },
            },
          ],
        },
      };
    });
    const hide = hider === 'topic' ? 'Travel 1' : 'Goals';
    fireEvent.click(screen.getByRole('button', { name: hide }));
    fireEvent.click(screen.getByRole('button', { name: /Quoted tax target/ }));
    await waitFor(() => expect(document.activeElement?.id).toBe('neo-ref-todo-tax-step'));
    expect(screen.getByRole('button', { name: hide }).getAttribute('aria-pressed')).toBe('false');
  });

  it.each([
    [null, false],
    ['Money', false],
    ['Money', true],
    ['Travel', true],
  ])(
    'opens a child todo quote on its own full todo, saved topic %s, searching %s',
    async (topic, searching) => {
      vi.spyOn(localStorage, 'getItem').mockImplementation((key) =>
        key === 'neo:topic-filter' ? topic : null
      );
      const { model } = mount();
      const card = {
        id: 'qp',
        askId: 'trip',
        text: 'Parent card?',
        kind: 'yesno',
        options: null,
        multiple: false,
        noLabel: 'No',
        yesLabel: 'Agree',
        todos: ['hotel'],
        state: 'open',
        answer: null,
        answeredBy: null,
        answeredAt: null,
        retiredReason: null,
        replacedBy: null,
        createdAt: 1,
      };
      act(() => {
        model.value = {
          ...model.value,
          snapshot: {
            ...model.value.snapshot,
            todoAsks: [
              {
                ...testAskEntry('trip', 'Fictional trip', {
                  state: 'waiting',
                  questions: [card as never],
                }),
                ask: {
                  ...testAskEntry('trip', 'Fictional trip').ask,
                  topic: 'Travel',
                  topicKey: 'Travel',
                },
              },
              {
                ...testAskEntry('hotel-ask', 'Fictional hotel booking', {
                  state: 'doing',
                  todos: [testTodo('hotel', { title: 'Fictional hotel', state: 'doing' })],
                }),
                ask: {
                  ...testAskEntry('hotel-ask', 'Fictional hotel booking').ask,
                  topic: 'Money',
                  topicKey: 'Money',
                },
              },
            ],
            humanQueue: {
              items: [
                {
                  step: 'you',
                  askId: 'trip',
                  questionId: 'qp',
                  text: 'Parent card?',
                  todos: [{ id: 'hotel', title: 'Fictional hotel' }],
                },
              ],
              counts: { trip: { you: 1, working: 0, waiting: 0, held: 0 } },
            },
          } as never,
          viewPublicConversation: {
            ...model.value.viewPublicConversation!,
            entries: [
              {
                kind: 'ask',
                key: 'hotel-quote',
                ask: {
                  conversationId: root.slice(4),
                  requestId: '20000000-0000-4000-8000-000000000010',
                  askOrigin: { sessionId: root, messageId: 'quoted-hotel' },
                  content: 'About the hotel',
                  replyTo: { kind: 'todo', id: 'hotel', excerpt: 'Quoted hotel target' },
                  sequence: 1,
                  createdAt: '2026-10-24T12:00:00Z',
                },
              },
            ],
          },
        };
      });
      if (searching) {
        fireEvent.click(screen.getByRole('button', { name: 'Search work', exact: true }));
        fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'Fictional' } });
      }
      fireEvent.click(screen.getByRole('button', { name: /Quoted hotel target/ }));
      await waitFor(() => expect(document.activeElement?.id).toBe('neo-ref-todo-hotel'));
      const child = document.activeElement?.closest('[data-ask="hotel-ask"]') as HTMLElement;
      expect(
        within(child).getByRole('button', { name: 'Step actions: Fictional hotel' })
      ).toBeTruthy();
      expect(document.querySelectorAll('[id="neo-ref-todo-hotel"]')).toHaveLength(1);
    }
  );

  it('holds and takes back cards found by work search', async () => {
    const { model } = mount();
    const holdQuestion = vi.fn();
    const card = (id: string, text: string, heldAt: number | null) => ({
      id,
      askId: 'trip',
      text,
      kind: 'yesno',
      options: null,
      multiple: false,
      noLabel: 'No',
      yesLabel: 'Agree',
      todos: [],
      state: 'open',
      answer: null,
      answeredBy: null,
      answeredAt: null,
      retiredReason: null,
      replacedBy: null,
      createdAt: 1,
      ...(heldAt ? { heldAt } : {}),
    });
    act(() => {
      model.value = {
        ...model.value,
        holdQuestion,
        snapshot: {
          ...model.value.snapshot,
          todoAsks: [
            testAskEntry('trip', 'Fictional searchable trip', {
              state: 'waiting',
              questions: [
                card('qh', 'Held question?', 5),
                card('qw', 'Waiting question?', null),
              ] as never,
            }),
          ],
          humanQueue: {
            items: [
              { step: 'held', askId: 'trip', questionId: 'qh', text: 'Held question?', todos: [] },
              {
                step: 'you',
                askId: 'trip',
                questionId: 'qw',
                text: 'Waiting question?',
                todos: [],
              },
            ],
            counts: { trip: { you: 1, working: 0, waiting: 0, held: 1 } },
          },
        },
      } as never;
    });
    fireEvent.click(screen.getByRole('button', { name: 'Search work', exact: true }));
    fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'searchable' } });
    const held = (await screen.findByText('Held question?')).closest('[data-ask-question]');
    expect(within(held as HTMLElement).getByText('On hold')).toBeTruthy();
    fireEvent.click(within(held as HTMLElement).getByRole('button', { name: 'Take back' }));
    expect(holdQuestion).toHaveBeenCalledWith('qh', false);
    const waiting = (await screen.findByText('Waiting question?')).closest('[data-ask-question]');
    fireEvent.click(within(waiting as HTMLElement).getByRole('button', { name: 'Hold' }));
    expect(holdQuestion).toHaveBeenCalledWith('qw', true);
  });

  it('reports a failed queue refresh after a stale card and retries on request', async () => {
    const { model } = mount();
    const refresh = vi
      .fn()
      .mockRejectedValueOnce(new Error('Snapshot offline'))
      .mockResolvedValue(undefined);
    const setError = vi.fn();
    const card = (state: string) => ({
      id: 'q1',
      askId: 'trip',
      text: 'Stale card?',
      kind: 'yesno',
      options: null,
      multiple: false,
      noLabel: 'No',
      yesLabel: 'Agree',
      todos: [],
      state,
      answer: null,
      answeredBy: null,
      answeredAt: null,
      retiredReason: null,
      replacedBy: null,
      createdAt: 1,
    });
    vi.spyOn(connectionManager, 'getHub').mockResolvedValue({
      request: vi.fn(async (_method: string, params: { name: string }) =>
        params.name === 'neo.matter.read'
          ? {
              ok: true,
              entry: testMatterEntry(
                testAskEntry('trip', 'Fictional trip', {
                  state: 'waiting',
                  questions: [card('answered') as never],
                })
              ),
            }
          : { ok: true, results: [], schedules: [] }
      ),
    } as never);
    act(() => {
      model.value = {
        ...model.value,
        refresh,
        setError,
        snapshot: {
          ...model.value.snapshot,
          todoAsks: [
            {
              ...testAskEntry('trip', 'Fictional trip', {
                state: 'waiting',
                questions: [card('open') as never],
              }),
              summary: { todoCount: 0, questionCount: 1, openQuestionCount: 1 },
            },
          ],
          humanQueue: {
            items: [
              { step: 'you', askId: 'trip', questionId: 'q1', text: 'Stale card?', todos: [] },
            ],
            counts: { trip: { you: 1, working: 0, waiting: 0, held: 0 } },
          },
        },
      } as never;
    });
    await waitFor(() => expect(setError).toHaveBeenCalledWith('Snapshot offline'));
    const alert = await screen.findByText('Couldn’t refresh the queue.');
    fireEvent.click(
      within(alert.closest('[role="alert"]') as HTMLElement).getByRole('button', { name: 'Retry' })
    );
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText('Couldn’t refresh the queue.')).toBeNull());
  });

  it('reaches the ask actions and todo controls from a queue group', () => {
    const { model } = mount();
    act(() => {
      model.value = {
        ...model.value,
        snapshot: {
          ...model.value.snapshot,
          todoAsks: [
            testAskEntry('trip', 'Fictional trip', {
              state: 'doing',
              todos: [testTodo('hotel', { title: 'Fictional hotel', state: 'doing' })],
            }),
          ],
          humanQueue: {
            items: [
              {
                askId: 'trip',
                todoId: 'hotel',
                title: 'Fictional hotel',
                owner: 'worker',
                step: 'working',
              },
            ],
            counts: { trip: { you: 0, working: 1, waiting: 0, held: 0 } },
          },
        } as never,
      };
    });
    fireEvent.click(screen.getByRole('button', { name: 'Working 1' }));
    const queue = screen.getByRole('region', { name: 'Fictional trip' });
    expect(within(queue).getByRole('button', { name: 'Matter actions' })).toBeTruthy();
    expect(
      within(queue).getByRole('button', { name: 'Step actions: Fictional hotel' })
    ).toBeTruthy();
  });

  it('keeps listing an open ask the queue holds nothing for', () => {
    const { model } = mount();
    act(() => {
      model.value = {
        ...model.value,
        snapshot: {
          ...model.value.snapshot,
          todoAsks: [
            testAskEntry('tax', 'Fictional tax', { state: 'doing' }),
            testAskEntry('empty', 'Fictional empty ask', { state: 'todo' }),
          ],
          humanQueue: {
            items: [
              {
                askId: 'tax',
                todoId: 'tax-step',
                title: 'tax step',
                owner: 'worker',
                step: 'working',
              },
            ],
            counts: { tax: { you: 0, working: 1, waiting: 0, held: 0 } },
          },
        } as never,
      };
    });
    expect(document.querySelector('[data-ask="empty"]')).toBeNull();
    expect(document.querySelector('article[data-ask="tax"]')).toBeNull();
    fireEvent.click(
      within(screen.getByRole('group', { name: 'State' })).getByRole('button', { name: /^All / })
    );
    expect(document.querySelector('[data-ask="empty"]')).toBeTruthy();
  });

  it('ignores a saved topic and makes topic badges read-only when queue filters are shown', () => {
    vi.spyOn(localStorage, 'getItem').mockImplementation((key) =>
      key === 'neo:topic-filter' ? 'Travel' : null
    );
    const { model, container } = mount();
    const trip = testAskEntry('trip', 'Fictional trip', { state: 'doing' });
    trip.ask.topic = 'Travel';
    trip.ask.topicKey = 'Travel';
    const tax = testAskEntry('tax', 'Fictional tax', { state: 'doing' });
    tax.ask.topic = 'Money';
    tax.ask.topicKey = 'Money';
    const progress = (askId: string) => ({
      askId,
      todoId: `${askId}-step`,
      title: `${askId} step`,
      owner: 'worker' as const,
      step: 'working' as const,
    });
    act(() => {
      model.value = {
        ...model.value,
        snapshot: {
          ...model.value.snapshot,
          todoAsks: [trip, tax],
          humanQueue: {
            items: [progress('trip'), progress('tax')],
            counts: {
              trip: { you: 0, working: 1, waiting: 0, held: 0 },
              tax: { you: 0, working: 1, waiting: 0, held: 0 },
            },
          },
        } as never,
      };
    });
    expect(container.querySelector('[data-topic-chips]')).toBeNull();
    const states = within(screen.getByRole('group', { name: 'State' }));
    const asks = within(screen.getByRole('group', { name: 'Matter' }));
    fireEvent.click(states.getByRole('button', { name: 'Working 2' }));
    const badge = screen.getByRole('button', { name: 'Travel', exact: true }) as HTMLButtonElement;
    expect(badge.disabled).toBe(true);
    expect(screen.getByRole('region', { name: 'Fictional tax' })).toBeTruthy();
    fireEvent.click(asks.getByRole('button', { name: 'Fictional trip 1' }));
    expect(screen.getByRole('region', { name: 'Fictional trip' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Fictional tax' })).toBeNull();
  });

  it.each(['pending', 'failed'])(
    'keeps a %s card read stable while editing the draft',
    async (state) => {
      let resolve!: (value: unknown) => void;
      let reject!: (cause: Error) => void;
      const pending = new Promise((yes, no) => {
        resolve = yes;
        reject = no;
      });
      const read = vi.fn(() => pending);
      const request = vi.fn((_method: string, params: { name: string }) =>
        params.name === 'neo.matter.read'
          ? read()
          : Promise.resolve({ ok: true, results: [], schedules: [] })
      );
      const hub = vi.spyOn(connectionManager, 'getHub').mockResolvedValue({ request } as never);
      try {
        const { model, container } = mountCard('open');
        const full = model.value.snapshot.todoAsks[0];
        act(() => {
          model.value = {
            ...model.value,
            snapshot: {
              ...model.value.snapshot,
              todoAsks: [
                {
                  ...full,
                  questions: [],
                  summary: { todoCount: 0, questionCount: 1, openQuestionCount: 1 },
                },
              ],
            },
            viewPublicConversation: { ...model.value.viewPublicConversation!, entries: [] },
          };
        });
        fireEvent.click(container.querySelector('[data-ask="waiting"] [data-ask-details-toggle]')!);
        await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
        if (state === 'failed') {
          await act(async () => reject(new Error('Full card unavailable')));
          expect(await screen.findByText('Full card unavailable')).toBeTruthy();
        }
        await act(async () => {
          fireEvent.input(screen.getByRole('textbox', { name: 'Draft' }), {
            target: { value: 'Unsent draft' },
          });
        });
        expect(read).toHaveBeenCalledTimes(1);
        if (state === 'pending') {
          await act(async () => resolve({ ok: true, entry: testMatterEntry(full) }));
          expect(await screen.findByRole('button', { name: /Approve/ })).toBeTruthy();
        } else expect(screen.getByText('Full card unavailable')).toBeTruthy();
      } finally {
        hub.mockRestore();
      }
    }
  );
  it('keeps question reply quotes readable when their card is summarized', async () => {
    const { model } = mountCard('open');
    const full = model.value.snapshot.todoAsks[0];
    act(() => {
      model.value = {
        ...model.value,
        snapshot: {
          ...model.value.snapshot,
          todoAsks: [
            {
              ...full,
              questions: [],
              summary: {
                todoCount: 0,
                questionCount: 1,
                openQuestionCount: 1,
                questionRefs: [{ id: 'q1', replacedBy: null }],
              },
            },
          ],
        },
        viewPublicConversation: {
          ...model.value.viewPublicConversation!,
          entries: [
            {
              kind: 'ask',
              key: 'question-reply',
              ask: {
                conversationId: root.slice(4),
                requestId: 'reply',
                askOrigin: { sessionId: root, messageId: 'reply' },
                sequence: 1,
                createdAt: '2026-10-24T12:00:00Z',
                content: 'My sign-off reply',
                replyTo: { kind: 'question', id: 'q1' },
              },
            },
          ],
        },
      };
    });
    expect(await screen.findByRole('button', { name: 'Neo Sign-off card' })).toBeTruthy();
    expect(screen.queryByText('Original message unavailable')).toBeNull();
  });

  it.each([
    [900, false],
    [900, true],
    [2600, false],
    [2600, true],
  ] as const)(
    'opens a card without discarding preview at %s reference=%s',
    async (width, reference) => {
      vi.stubGlobal('matchMedia', (media: string) => ({
        matches: width >= Number(media.match(/min-width:\s*(\d+)/)?.[1] ?? 99999),
      }));
      const hub = vi.spyOn(connectionManager, 'getHub').mockRejectedValue(new Error('offline'));
      try {
        const { container } = mountCard();
        const work = container.querySelector<HTMLElement>('.neo-scene-list')!;
        act(() =>
          openArtifactPreview(
            reference
              ? { kind: 'reference', source: { kind: 'todo', id: 'todo' }, reference: 'report.md' }
              : { kind: 'artifact', artifactId: 'synthetic' },
            'Document'
          )
        );
        const preview = screen.getByRole('dialog');
        expect(work.hidden).toBe(width < 2400);
        openChatCard();
        await waitFor(() => expect(document.activeElement?.id).toBe('neo-ref-question-q1'));
        expect(work.hidden).toBe(false);
        if (reference || width >= 2400)
          expect(artifactPreviewStack.value.at(-1)?.kind).toBe(
            reference ? 'reference' : 'artifact'
          );
        else
          expect(
            screen.getByRole('tab', { name: 'Your work · 1' }).getAttribute('aria-selected')
          ).toBe('true');
        expect(screen.getAllByRole('button', { name: /Approve/ }).length).toBeGreaterThan(0);
        const back = screen.queryByRole('button', { name: 'Back to chat' });
        expect(!!back).toBe(reference && width < 2400);
        if (back) {
          fireEvent.click(back);
          expect(container.querySelector('[data-card-reply-focus]')).toBeNull();
        }
        expect(screen.getByRole('dialog')).toBe(preview);
      } finally {
        act(() => closeArtifactPreview());
        hub.mockRestore();
      }
    }
  );

  it.each([true, false])('opens and returns to chat position on desktop=%s', async (desktop) => {
    vi.stubGlobal('matchMedia', () => ({ matches: desktop }));
    const { container } = mountCard();
    if (!desktop) fireEvent.click(screen.getByRole('button', { name: 'Close work list' }));
    const rail = container.querySelector<HTMLElement>(desktop ? '.neo-chat-rail' : '.neo-scroll')!;
    rail.scrollTop = 175;
    openChatCard();
    await waitFor(() => expect(document.activeElement?.id).toBe('neo-ref-question-q1'));
    expect(screen.getAllByRole('button', { name: /Approve/ }).length).toBeGreaterThan(0);
    expect(container.querySelector('[data-card-reply-focus]')).toBeTruthy();
    if (desktop) {
      expect(screen.queryByRole('button', { name: 'Back to chat' })).toBeNull();
      return;
    }
    rail.scrollTop = 900;
    fireEvent.click(screen.getByRole('button', { name: 'Back to chat' }));
    await waitFor(() => expect(rail.scrollTop).toBe(175));
  });
  it('shows the open card once in Chinese, quoting the message, with no notice', () => {
    const previous = locale.value;
    try {
      locale.value = 'zh-Hans';
      const { container } = mountCard();
      const row = container.querySelector<HTMLElement>('[data-chat-question="q1"]')!;
      expect(row.textContent).toContain('回复：你的消息');
      expect(container.textContent).not.toContain('我给你回了');
      expect(container.textContent).not.toContain('I replied');
      expect(container.querySelector('[data-card-reply-line]')).toBeNull();
    } finally {
      locale.value = previous;
    }
  });

  it('re-reads the card when its question leaves the snapshot and shows the choice', async () => {
    const { model, container } = mountCard();
    const answered = {
      ...model.value.snapshot.todoAsks[0],
      questions: model.value.snapshot.todoAsks[0].questions.map((question) => ({
        ...question,
        state: 'answered' as const,
        answer: ['Approve'],
        answeredBy: 'button' as const,
      })),
    };
    const request = vi.fn(async (_method: string, params: { name: string }) =>
      params.name === 'neo.matter.read'
        ? { ok: true, entry: testMatterEntry(answered) }
        : { ok: true, results: [], schedules: [] }
    );
    const hub = vi.spyOn(connectionManager, 'getHub').mockResolvedValue({ request } as never);
    try {
      act(() => {
        model.value = {
          ...model.value,
          snapshot: { ...model.value.snapshot, todoAsks: [] },
          viewPublicConversation: {
            ...model.value.viewPublicConversation!,
            entries: model.value.viewPublicConversation!.entries.filter(
              (entry) => entry.kind !== 'question'
            ),
          },
        };
      });
      expect(container.querySelector('[data-card-reply-line]')?.textContent).toBe(
        'Asked: Choose a sign-off'
      );
      await waitFor(() =>
        expect(
          [...container.querySelector('[data-card-reply-line]')!.children].map(
            (part) => part.textContent
          )
        ).toEqual(['Asked: Choose a sign-off', 'You chose: Approve'])
      );
      expect(
        request.mock.calls.filter(([, params]) => params.name === 'neo.matter.read')
      ).toHaveLength(1);
    } finally {
      hub.mockRestore();
    }
  });
});
