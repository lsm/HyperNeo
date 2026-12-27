import type { AgentProcessingState, ChatMessage, SessionState } from '@hyperneo/shared';
import type { NeoAnsweredCard } from '@hyperneo/shared/types/neo-answered-card';
import type { NeoConversationAsk } from '@hyperneo/shared/types/neo-conversation-ask';
import type { NeoPublication } from '@hyperneo/shared/types/neo-publication';
import { signal } from '@preact/signals';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  artifactPreviewStack,
  artifactPreviewWorkspace,
  closeArtifactPreview,
} from '../../lib/artifact-preview-store.ts';
import type { SessionStore } from '../../lib/session-store.ts';
import { locale } from '../../lib/i18n/index.ts';
import { connectionState } from '../../lib/state.ts';
import { connectionManager } from '../../lib/connection-manager.ts';
import { NeoConversation } from '../NeoConversation.tsx';
import { NeoPublicConversation, PendingAsk, publicAskText } from '../NeoPublicConversation.tsx';
import { neoCardReplyLines } from '../public-conversation.ts';
import { projectFixture as projectNeoPublicConversation } from './timeline-fixture.ts';
import type { NeoAskEntry } from '@hyperneo/shared/types/neo-ask';
import { neoMessageAnchor } from '../reply-context.ts';

const clipboard = vi.hoisted(() => vi.fn(async () => true));
const initialConnectionState = connectionState.value;
vi.mock('../../lib/utils.ts', async (original) => ({
  ...(await original<typeof import('../../lib/utils.ts')>()),
  copyToClipboard: clipboard,
}));
const conversationId = '10000000-0000-4000-8000-000000000001';
const root = `neo:${conversationId}`;
const holder = 'neo:holder:fictional';
const original = { sessionId: root, messageId: 'original' };
const photo = {
  type: 'image' as const,
  source: { type: 'base64' as const, media_type: 'image/png' as const, data: 'YWJj' },
};
const ask = (fields: Partial<NeoConversationAsk> = {}): NeoConversationAsk => ({
  conversationId,
  requestId: 'original',
  askOrigin: original,
  content: 'Compare **fictional sources**.',
  sequence: 1,
  createdAt: '2026-09-30T12:00:00Z',
  ...fields,
});
const publication = (fields: Partial<NeoPublication> = {}): NeoPublication => ({
  conversationId,
  publicationId: '20000000-0000-4000-8000-000000000001',
  askOrigin: original,
  producerInput: { sessionId: holder, messageId: 'neo-consult:fictional:request' },
  shortText:
    '## Evidence\n\n| Source | Finding |\n| --- | --- |\n| A | Different |\n\n> Reported evidence, not verified completion.\n\n```text\nFictional detail\n```',
  fullText:
    '## Evidence\n\n| Source | Finding |\n| --- | --- |\n| A | Different |\n\n> Reported evidence, not verified completion.\n\n```text\nFictional detail\n```',
  links: [
    { kind: 'project', id: 'fictional', label: 'Source context' },
    { kind: 'consultation', id: 'fictional-check', label: 'Read comparison' },
    { kind: 'work', id: 'fictional-work', label: 'Read work detail' },
  ],
  sequence: 1,
  createdAt: '2026-09-30T12:00:01Z',
  ...fields,
});
const conversation = (asks = [ask()], publications = [publication()]) =>
  projectNeoPublicConversation(
    root,
    {
      conversationId,
      status: 'ready',
      items: asks,
      hasEarlier: false,
    },
    {
      conversationId,
      status: 'ready',
      items: publications,
      hasEarlier: false,
    }
  );

it('does not invent a path by parsing Markdown across short and full fields', () => {
  const text = '_~/report.md';
  render(
    <NeoPublicConversation
      conversation={conversation([], [publication({ shortText: text, fullText: text, links: [] })])}
    />
  );
  expect(screen.queryByRole('list', { name: 'Files in this message' })).toBeNull();
});

it('does not auto-link bare or relative PR filenames in a public reply', async () => {
  const text = 'Review `CLAUDE.md` and `docs/guide.md`. The report is `/reports/review.md`.';
  render(
    <NeoPublicConversation
      conversation={conversation([], [publication({ shortText: text, fullText: text, links: [] })])}
    />
  );
  expect(await screen.findByText('CLAUDE.md')).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Open preview: CLAUDE.md' })).toBeNull();
  const files = screen.getByRole('list', { name: 'Files in this message' });
  expect(Array.from(files.querySelectorAll('button'), (button) => button.title)).toEqual([
    '/reports/review.md',
  ]);
  expect(screen.queryByRole('link', { name: 'Open preview: docs/guide.md' })).toBeNull();
  expect(
    await screen.findByRole('link', { name: 'Open preview: /reports/review.md' })
  ).toBeTruthy();
});

afterEach(() => {
  cleanup();
  closeArtifactPreview();
  locale.value = 'en';
  connectionState.value = initialConnectionState;
  vi.clearAllMocks();
});

describe('message preview references', () => {
  const previewContext = {
    artifactId: 'registered-report',
    snapshot: 'a'.repeat(64),
    displayName: 'Synthetic report',
    state: 'available' as const,
  };
  it.each([false, true])('opens an exact available reference from pending: %s', (pending) => {
    if (pending)
      render(
        <PendingAsk
          ask={{
            requestId: 'bound',
            sessionId: root,
            text: 'About this report',
            images: [],
            createdAt: '2026-10-25T12:00:00Z',
            state: 'sending',
            previewContext,
          }}
        />
      );
    else
      render(<NeoPublicConversation conversation={conversation([ask({ previewContext })], [])} />);
    const button = screen.getByRole('button', { name: /Preview.*Synthetic report.*aaaaaaaa/ });
    fireEvent.click(button);
    expect(artifactPreviewStack.value.at(-1)).toEqual({
      kind: 'artifact',
      artifactId: previewContext.artifactId,
    });
    fireEvent.click(button);
    expect(
      artifactPreviewWorkspace.state.value.files.filter(
        (file) => file.artifactId === previewContext.artifactId
      )
    ).toHaveLength(1);
  });
  it('shows an unavailable snapshot without opening a replacement', () => {
    render(
      <NeoPublicConversation
        conversation={conversation(
          [ask({ previewContext: { ...previewContext, state: 'unavailable' } })],
          []
        )}
      />
    );
    const button = screen.getByRole('button', {
      name: /Preview unavailable.*Synthetic report.*aaaaaaaa/,
    });
    expect(button.hasAttribute('disabled')).toBe(true);
    fireEvent.click(button);
    expect(artifactPreviewStack.value).toHaveLength(0);
  });
});

describe('publication session Open', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({ matches: query === '(pointer: coarse)' }))
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['worker', 'hyperneo', '/session/worker'],
    ['codex-desktop:thread', 'codex-desktop', 'codex://threads/thread'],
  ])('opens exactly the named session %s using its card link', async (session, adapter, link) => {
    const request = vi.fn(async () => ({
      id: session,
      adapter,
      name: 'Named worker',
      label: 'Named worker',
      provider: adapter,
      link,
      sameMachine: true,
    }));
    const read = vi.spyOn(connectionManager, 'getHub').mockResolvedValue({
      request,
      onEvent: () => () => {},
      onConnection: () => () => {},
    } as never);
    try {
      const onOpen = vi.fn();
      const { container } = render(
        <NeoPublicConversation
          conversation={conversation([], [publication({ session, links: [] })])}
          onOpenSession={onOpen}
        />
      );
      const button = await screen.findByRole('button', { name: 'Open session: Named worker' });
      expect(button.textContent).toBe('Open');
      expect(button.querySelector('svg')).toBeTruthy();
      expect(button.closest('[data-public-entry]')).toBeTruthy();
      expect(
        container.querySelectorAll('[data-public-entry] button[aria-label^="Open session:"]')
      ).toHaveLength(1);
      expect(request).toHaveBeenCalledWith('operation.invoke', {
        name: 'neo.session.link',
        input: { session },
      });
      fireEvent.click(button);
      if (!link.startsWith('/session/')) {
        await waitFor(() =>
          expect(button.getAttribute('title')).toBe('Remote Control is on. Tap Open again.')
        );
        expect(onOpen).not.toHaveBeenCalled();
        fireEvent.click(button);
      }
      await waitFor(() => expect(onOpen).toHaveBeenCalledExactlyOnceWith(link, 'Named worker'));
      expect(request).toHaveBeenLastCalledWith(
        'operation.invoke',
        { name: 'neo.session.follow', input: { session } },
        { timeout: 60_000 }
      );
    } finally {
      read.mockRestore();
    }
  });
  it('closes the reserved tab and shows the native refusal', async () => {
    const session = 'claude-desktop:session';
    const request = vi.fn(async (_method: string, { name }: { name: string }) =>
      name === 'neo.session.follow'
        ? { adapter: 'claude-desktop', link: null, remoteControl: 'refused' }
        : {
            id: session,
            adapter: 'claude-desktop',
            name: 'Named worker',
            label: 'Named worker',
            provider: 'claude-desktop',
            link: null,
          }
    );
    const read = vi.spyOn(connectionManager, 'getHub').mockResolvedValue({
      request,
      onEvent: () => () => {},
      onConnection: () => () => {},
    } as never);
    const tab = { close: vi.fn(), location: { replace: vi.fn() } };
    const openTab = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    try {
      const onOpen = vi.fn();
      render(
        <NeoPublicConversation
          conversation={conversation([], [publication({ session, links: [] })])}
          onOpenSession={onOpen}
        />
      );
      const button = await screen.findByRole('button', { name: 'Open session: Named worker' });
      fireEvent.click(button);
      expect(openTab).toHaveBeenCalledExactlyOnceWith('about:blank', '_blank');
      expect((await screen.findByRole('status')).textContent).toContain('Claude Desktop refused');
      expect(tab.close).toHaveBeenCalledTimes(1);
      expect(tab.location.replace).not.toHaveBeenCalled();
      expect(onOpen).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      openTab.mockRestore();
    }
  });
  it.each(['event', 'reconnect'])(
    'opens the confirmed HTTPS link after a %s refresh',
    async (trigger) => {
      const ref = { adapter: 'claude-desktop', id: 'session' };
      const session = 'claude-desktop:session';
      const remoteLink = 'https://claude.ai/code/session_ready';
      let remoteControl: 'off' | 'on' = 'off';
      let linkChanged: (value: typeof ref) => void = () => {};
      let connectionChanged: (state: 'connected') => void = () => {};
      const request = vi.fn(async (_method: string, { name }: { name: string }) => ({
        ...ref,
        name: 'Named worker',
        label: 'Named worker',
        provider: 'Claude',
        remoteControl,
        link: name === 'neo.session.follow' ? remoteLink : null,
      }));
      const onEvent = (_name: string, listener: typeof linkChanged) => {
        linkChanged = listener;
        return () => {};
      };
      const onConnection = (listener: typeof connectionChanged) => {
        connectionChanged = listener;
        return () => {};
      };
      const read = vi
        .spyOn(connectionManager, 'getHub')
        .mockResolvedValue({ request, onEvent, onConnection } as never);
      const tab = { close: vi.fn(), location: { replace: vi.fn() } };
      const openTab = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
      try {
        const onOpen = vi.fn();
        render(
          <NeoPublicConversation
            conversation={conversation([], [publication({ session, links: [] })])}
            onOpenSession={onOpen}
          />
        );
        const button = await screen.findByRole('button', { name: 'Open session: Named worker' });
        expect(button.textContent).toBe('Open · Remote Control off');
        remoteControl = 'on';
        if (trigger === 'event') linkChanged(ref);
        else connectionChanged('connected');
        await waitFor(() => expect(button.textContent).toBe('Open'));
        fireEvent.click(button);
        await waitFor(() =>
          expect(tab.location.replace).toHaveBeenCalledExactlyOnceWith(remoteLink)
        );
        expect(openTab).toHaveBeenCalledTimes(1);
        expect(onOpen).not.toHaveBeenCalled();
        expect(request).toHaveBeenCalledTimes(3);
      } finally {
        read.mockRestore();
        openTab.mockRestore();
      }
    }
  );
  it('retries activation when a refresh says Remote Control went off after following', async () => {
    const ref = { adapter: 'claude-desktop', id: 'session' };
    const session = 'claude-desktop:session';
    const source = {
      ...ref,
      name: 'Named worker',
      label: 'Named worker',
      provider: 'Claude',
      remoteControl: 'on',
      link: 'https://claude.ai/code/session_stale',
    };
    let linkChanged: (value: typeof ref) => void = () => {};
    const follow = vi
      .fn()
      .mockResolvedValueOnce({ ...source, link: 'https://claude.ai/code/session_ready' })
      .mockResolvedValueOnce({ ...source, remoteControl: 'connecting', link: null });
    const request = async (_method: string, { name }: { name: string }) =>
      name === 'neo.session.follow' ? follow() : source;
    const onEvent = (_name: string, listener: typeof linkChanged) => {
      linkChanged = listener;
      return () => {};
    };
    const read = vi
      .spyOn(connectionManager, 'getHub')
      .mockResolvedValue({ request, onEvent, onConnection: () => () => {} } as never);
    const tab = { close: vi.fn(), location: { replace: vi.fn() } };
    const openTab = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    try {
      const onOpen = vi.fn();
      render(
        <NeoPublicConversation
          conversation={conversation([], [publication({ session, links: [] })])}
          onOpenSession={onOpen}
        />
      );
      const button = await screen.findByRole('button', { name: 'Open session: Named worker' });
      fireEvent.click(button);
      await waitFor(() =>
        expect(tab.location.replace).toHaveBeenCalledExactlyOnceWith(
          'https://claude.ai/code/session_ready'
        )
      );
      linkChanged(ref);
      await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
      fireEvent.click(button);
      await waitFor(() => expect(button.textContent).toBe('Open · Connecting'));
      expect(follow).toHaveBeenCalledTimes(2);
      expect(tab.close).toHaveBeenCalledTimes(1);
      expect(tab.location.replace).toHaveBeenCalledTimes(1);
      expect(onOpen).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      openTab.mockRestore();
    }
  });
  it.each([
    ['on', undefined],
    ['refused', 'Claude Desktop has no free slot for this session.'],
  ] as const)('refreshes the approval message when recovery reports %s', async (state, detail) => {
    const ref = { adapter: 'claude-desktop', id: 'session' };
    const source = {
      ...ref,
      name: 'Named worker',
      label: 'Named worker',
      provider: 'Claude',
      link: null,
    };
    const approval = 'Claude Desktop is waiting for archive approval.';
    let refreshed = false;
    let linkChanged: (value: typeof ref) => void = () => {};
    const onEvent = (_name: string, listener: typeof linkChanged) => {
      linkChanged = listener;
      return () => {};
    };
    const request = async (_method: string, { name }: { name: string }) =>
      name === 'neo.session.follow'
        ? { ok: false, reason: 'session_unavailable', detail: approval }
        : refreshed
          ? { ...source, remoteControl: state, remoteControlDetail: detail }
          : source;
    const read = vi.spyOn(connectionManager, 'getHub').mockResolvedValue({
      request,
      onEvent,
      onConnection: () => () => {},
    } as never);
    const tab = { close: vi.fn() };
    const openTab = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    try {
      render(
        <NeoPublicConversation
          conversation={conversation(
            [],
            [publication({ session: 'claude-desktop:session', links: [] })]
          )}
          onOpenSession={vi.fn()}
        />
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Open session: Named worker' }));
      await screen.findByText(approval);
      refreshed = true;
      linkChanged(ref);
      await waitFor(() => expect(screen.queryByText(approval)).toBeNull());
      if (detail) await screen.findByText(detail);
    } finally {
      read.mockRestore();
      openTab.mockRestore();
    }
  });
  it('does not infer a session from origins or work links', () => {
    const read = vi.spyOn(connectionManager, 'getHub');
    try {
      render(<NeoPublicConversation conversation={conversation()} onOpenSession={vi.fn()} />);
      expect(screen.queryByRole('button', { name: /^Open session:/ })).toBeNull();
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });
  it.each([
    null,
    { ok: false, reason: 'session_unavailable' },
    {
      id: 'missing',
      adapter: 'codex-desktop',
      name: null,
      label: 'Named worker',
      provider: 'Codex',
      link: null,
    },
  ])(
    'leaves an unavailable session visible without inventing another target: %s',
    async (result) => {
      const read = vi.spyOn(connectionManager, 'getHub').mockResolvedValue({
        request: async () => result,
        onEvent: () => () => {},
        onConnection: () => () => {},
      } as never);
      try {
        const onOpen = vi.fn();
        render(
          <NeoPublicConversation
            conversation={conversation([], [publication({ session: 'missing', links: [] })])}
            onOpenSession={onOpen}
          />
        );
        await screen.findByText('This chat didn’t open.');
        const button = screen.getByRole('button', { name: 'Open session: missing' });
        expect(button.getAttribute('title')).toBe('This chat didn’t open.');
        expect(button.hasAttribute('disabled')).toBe(true);
        fireEvent.click(button);
        expect(onOpen).not.toHaveBeenCalled();
      } finally {
        read.mockRestore();
      }
    }
  );
});

describe('durable public conversation presentation', () => {
  it('renders authored Markdown, attachment photos, timestamps and acceptance without SDK messages', async () => {
    const value = ask({
      content: [
        {
          type: 'text',
          text: 'Compare **fictional sources**.\n\n### Attached file: notes.txt\n\n```text\nUnchanged attached text\n```',
        },
        photo,
      ],
    });
    const { container } = render(<NeoPublicConversation conversation={conversation([value])} />);
    await waitFor(() => expect(container.querySelector('table')).toBeTruthy());
    const article = document.getElementById(neoMessageAnchor(root, 'original'))!;
    expect(within(article).getByRole('img', { name: 'Attached photo 1' }).getAttribute('src')).toBe(
      'data:image/png;base64,YWJj'
    );
    expect(within(article).getByRole('img', { name: 'Message accepted' }).title).toContain(
      'does not mean work is complete'
    );
    expect(article.querySelector('strong')?.textContent).toBe('fictional sources');
    expect(article.querySelector('pre code')).toBeNull();
    const card = within(article).getByRole('button', { name: 'Open file: notes.txt' });
    expect(card.closest('.neo-message-bubble')).toBeNull();
    fireEvent.click(card);
    const reader = await screen.findByRole('dialog', { name: 'notes.txt' });
    expect(reader.querySelector('pre')?.textContent).toBe('Unchanged attached text');
    fireEvent.click(within(reader).getByRole('button', { name: 'Close modal' }));
    expect(article.querySelector('time')?.dateTime).toBe(new Date(value.createdAt).toISOString());
    expect(article.querySelector('time')?.closest('.neo-message-bubble')).toBeNull();
    expect(within(article).getByText('You').closest('.neo-message-bubble')).toBeNull();
    expect(container.querySelectorAll('[aria-label="Message accepted"]')).toHaveLength(1);
    expect(container.querySelectorAll('article')).toHaveLength(2);
  });

  it('marks an ask Neo never got and hands it back for editing', () => {
    const failed = ask({
      content: [{ type: 'text', text: 'drop it' }, photo],
      delivery: { state: 'failed' },
    });
    const onEditUndelivered = vi.fn();
    render(
      <NeoPublicConversation
        conversation={conversation([failed], [])}
        onEditUndelivered={onEditUndelivered}
      />
    );
    expect(screen.queryByLabelText('Message accepted')).toBeNull();
    fireEvent.click(
      screen.getByRole('button', { name: 'more — Not delivered: Neo never got this message.' })
    );
    expect(screen.getByText('Not delivered: Neo never got this message.')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Edit and send again'));
    expect(onEditUndelivered).toHaveBeenCalledWith(failed);
    expect(screen.queryByLabelText('Edit and send again')).toBeNull();
    expect(localStorage.setItem).toHaveBeenCalledWith(
      'neo:restored-undelivered',
      JSON.stringify([failed.requestId])
    );
    vi.mocked(localStorage.getItem).mockReturnValueOnce(JSON.stringify([failed.requestId]));
    cleanup();
    render(
      <NeoPublicConversation
        conversation={conversation([failed], [])}
        onEditUndelivered={onEditUndelivered}
      />
    );
    expect(screen.queryByLabelText('Edit and send again')).toBeNull();
  });

  it('keeps the edit action when the composer refuses the photos', () => {
    const failed = ask({ delivery: { state: 'failed' } });
    render(
      <NeoPublicConversation
        conversation={conversation([failed], [])}
        onEditUndelivered={() => false}
      />
    );
    fireEvent.click(screen.getByLabelText('Edit and send again'));
    expect(screen.getByLabelText('Edit and send again')).toBeTruthy();
  });

  it('shows no edit action on a delivered ask', () => {
    render(
      <NeoPublicConversation conversation={conversation([ask()], [])} onEditUndelivered={vi.fn()} />
    );
    expect(screen.getByLabelText('Message accepted')).toBeTruthy();
    expect(screen.queryByLabelText('Edit and send again')).toBeNull();
  });

  it.each(['Short ending.', 'A long ending that fills the available line. '.repeat(16)])(
    'keeps collapsed and expanded controls right-aligned for %s without body toggles',
    async (ending) => {
      const value = publication({
        shortText: `Preview ${ending}`,
        fullText: `Full details\n\n${ending}`,
      });
      const { container } = render(
        <NeoPublicConversation conversation={conversation([], [value])} />
      );
      const more = await screen.findByRole('button', { name: /more$/ });
      expect(getComputedStyle(more).getPropertyValue('float')).toBe('right');
      expect(more.closest('.neo-markdown, p')).toBeNull();
      fireEvent.click(await screen.findByText((value.shortText ?? '').trim()));
      expect(container.querySelector('[data-publication-details]')).toBeNull();
      fireEvent.click(more);
      const less = await screen.findByRole('button', { name: /less$/ });
      expect(getComputedStyle(less).getPropertyValue('float')).toBe('right');
      expect(less.closest('.neo-markdown, p')).toBeNull();
      fireEvent.click(await screen.findByText(ending.trim(), { exact: true }));
      expect(container.querySelector('[data-publication-details]')).toBeTruthy();
      expect(less.getAttribute('aria-expanded')).toBe('true');
    }
  );

  it.each(['7', '7.', '7)'])(
    'keeps numeric reply %s readable with disclosure on a separate row',
    async (shortText) => {
      const value = publication({ shortText, fullText: 'Full numeric reply details.' });
      const { container } = render(
        <NeoPublicConversation conversation={conversation([], [value])} />
      );
      const body = await screen.findByText(shortText, { exact: true });
      expect(body.tagName).toBe('P');
      const more = screen.getByRole('button', { name: 'more', exact: true });
      expect(more.closest('p')).toBeNull();
      expect(body.textContent).toBe(shortText);
      fireEvent.click(more);
      expect(await screen.findByText(value.fullText!)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'less', exact: true }));
      expect(container.querySelector('[data-publication-details]')).toBeNull();
      expect(screen.getByText(shortText, { exact: true }).textContent).toBe(shortText);
    }
  );

  it('copies the stored text, not the display text, for a publication with media', async () => {
    const value = publication({
      shortText: '/tmp/shot.png',
      fullText: '/tmp/shot.png',
      display: { shortText: '', fullText: '' },
    });
    render(<NeoPublicConversation conversation={conversation([], [value])} />);
    const copy = await screen.findByRole('button', { name: 'Copy Neo’s message' });
    expect(copy.hasAttribute('disabled')).toBe(false);
    fireEvent.click(copy);
    await waitFor(() => expect(clipboard).toHaveBeenLastCalledWith('/tmp/shot.png'));
  });

  it('copies the whole Markdown message while Details copy stays block-only', async () => {
    const value = publication({ shortText: 'The comparison is ready. Nothing has been executed.' });
    const { container } = render(
      <NeoPublicConversation conversation={conversation([], [value])} />
    );
    expect(container.querySelector('details')).toBeNull();
    const more = await screen.findByRole('button', { name: /^more$/ });
    expect(more.closest('p')).toBeNull();
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('table')).toBeNull();
    fireEvent.click(more);
    await waitFor(() => expect(container.querySelector('table')).toBeTruthy());
    expect(container.querySelector('blockquote')?.textContent).toContain('not verified completion');
    expect(container.querySelector('pre code')?.textContent).toContain('Fictional detail');
    expect(screen.queryByRole('button', { name: /^more$/ })).toBeNull();
    expect(container.querySelector('[data-publication-details] table')).toBeTruthy();
    const copyDetails = screen.getByRole('button', { name: 'Copy details' });
    expect(copyDetails.closest('[data-publication-details]')).toBeTruthy();
    expect(copyDetails.parentElement?.textContent).toBe('Details');
    fireEvent.click(copyDetails);
    await waitFor(() => expect(clipboard).toHaveBeenLastCalledWith(value.fullText));
    const copyMessage = screen.getByRole('button', { name: 'Copy Neo’s message' });
    fireEvent.click(copyMessage);
    await waitFor(() =>
      expect(clipboard).toHaveBeenLastCalledWith(`${value.shortText}\n\n${value.fullText}`)
    );
    const less = await screen.findByRole('button', { name: /^less$/ });
    expect(less.closest('[data-publication-details]')).toBeTruthy();
    fireEvent.click(less);
    expect(container.querySelector('[data-publication-details]')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Copy details' })).toBeNull();
    expect(await screen.findByRole('button', { name: /^more$/ })).toBeTruthy();
    fireEvent.click(copyMessage);
    await waitFor(() =>
      expect(clipboard).toHaveBeenLastCalledWith(`${value.shortText}\n\n${value.fullText}`)
    );
    expect(container.querySelector('script')).toBeNull();
  });

  it.each([
    ['Only **short** source', '', 'Only **short** source'],
    [undefined, 'Only **full** source', 'Only **full** source'],
    ['Same **source**', 'Same **source**', 'Same **source**'],
  ])('copies single-part source once: %s', async (shortText, fullText, expected) => {
    render(
      <NeoPublicConversation
        conversation={conversation([], [publication({ shortText, fullText })])}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Copy Neo’s message' }));
    await waitFor(() => expect(clipboard).toHaveBeenLastCalledWith(expected));
  });

  it('renders a verbatim publication in full with no more control and copies the whole content', async () => {
    const value = publication({
      verbatim: true,
      shortText: undefined,
      fullText:
        '## Sent as is\n\nThe entire message arrives uncollapsed.\n\n| Source | Finding |\n| --- | --- |\n| A | Different |\n\n> Reported evidence, not verified completion.\n\n```text\nFictional detail\n```',
    });
    const { container } = render(
      <NeoPublicConversation conversation={conversation([], [value])} />
    );
    await waitFor(() => expect(container.querySelector('table')).toBeTruthy());
    expect(container.querySelector('blockquote')?.textContent).toContain('not verified completion');
    expect(container.querySelector('pre code')?.textContent).toContain('Fictional detail');
    expect(screen.queryByRole('button', { name: /^more$/ })).toBeNull();
    expect(container.querySelector('[data-publication-details]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Copy Neo’s message' }));
    await waitFor(() => expect(clipboard).toHaveBeenLastCalledWith(value.fullText));
  });

  it('renders a verbatim publication in full even when a short text arrives too', async () => {
    const value = publication({
      verbatim: true,
      shortText: 'A short preview that must not collapse the message.',
      fullText: 'The entire message arrives uncollapsed, from first line to last line.',
    });
    const { container } = render(
      <NeoPublicConversation conversation={conversation([], [value])} />
    );
    await waitFor(() => expect(container.textContent).toContain('from first line to last line'));
    expect(screen.queryByRole('button', { name: /^more$/ })).toBeNull();
    expect(container.querySelector('[data-publication-details]')).toBeNull();
  });

  it('shows, copies and quotes a message with text codes in the language on screen', async () => {
    const quote = vi.fn();
    const stored = '"Ship it" has not moved for a day; this question still needs your answer';
    const value = publication({
      shortText: stored,
      fullText: stored,
      links: [],
      textCodes: [
        { code: 'question.overdueStep', params: { title: 'Ship it' } },
        { code: 'question.overdueWaiting', params: {} },
      ],
    });
    render(<NeoPublicConversation conversation={conversation([], [value])} onQuote={quote} />);
    expect(await screen.findByText(stored)).toBeTruthy();
    act(() => {
      locale.value = 'zh-Hans';
    });
    const chinese = '“Ship it”已经一天没有进展；这个问题还在等你回答';
    expect(await screen.findByText(chinese)).toBeTruthy();
    expect(screen.queryByText(stored)).toBeNull();
    expect(document.querySelector('[data-publication-details]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '复制 Neo 的消息' }));
    await waitFor(() => expect(clipboard).toHaveBeenLastCalledWith(chinese));
    fireEvent.click(screen.getByRole('button', { name: '回复 Neo 的消息' }));
    expect(quote).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: chinese }));
  });

  it.each(['ask', 'publication'])(
    'preserves native right-click on a text %s and the Reply button',
    (kind) => {
      const quote = vi.fn();
      const { container } = render(
        <NeoPublicConversation
          conversation={
            kind === 'ask' ? conversation([ask()], []) : conversation([], [publication()])
          }
          onQuote={quote}
        />
      );
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      fireEvent(container.querySelector('[data-public-entry]')!, event);
      expect(event.defaultPrevented).toBe(false);
      expect(screen.queryByRole('menu')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /Reply to .*message/ }));
      expect(quote).toHaveBeenCalledOnce();
    }
  );

  it('offers select, copy and reply on a touch long press, and copying flips the footer icon', async () => {
    const quote = vi.fn();
    const value = publication({ shortText: 'Short.', links: [] });
    const { container } = render(
      <NeoPublicConversation conversation={conversation([], [value])} onQuote={quote} />
    );
    const entry = container.querySelector('[data-public-entry]')!;
    fireEvent.touchStart(entry, { touches: [{ clientX: 10, clientY: 10 }] });
    await screen.findByRole('menu', { name: 'Message actions' }, { timeout: 3000 });
    const menu = screen.getByRole('menu', { name: 'Message actions' });
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent)
    ).toEqual(['Select text', 'Copy', 'Reply']);
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Copy' }));
    await waitFor(() =>
      expect(clipboard).toHaveBeenLastCalledWith(`${value.shortText}\n\n${value.fullText}`)
    );
    await waitFor(() => expect(screen.getByTitle('Copied!')).toBeTruthy());
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.touchStart(entry, { touches: [{ clientX: 10, clientY: 10 }] });
    await screen.findByRole('menu', { name: 'Message actions' }, { timeout: 3000 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reply' }));
    expect(quote).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ author: 'Neo', text: value.shortText })
    );
  });

  it('leaves the native menu alone on a message with no text to copy', () => {
    const { container } = render(
      <NeoPublicConversation conversation={conversation([ask({ content: [photo] })], [])} />
    );
    fireEvent.contextMenu(container.querySelector('[data-public-entry]')!, {
      clientX: 1,
      clientY: 1,
    });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('shows each message status with what it means', () => {
    render(
      <NeoPublicConversation
        conversation={conversation([ask()], [])}
        statuses={new Map([['original', 'working' as const]])}
      />
    );
    const status = screen.getByText('Working');
    expect(status.getAttribute('title')).toBe('Neo is working on this message now.');
  });

  it.each(['received', 'queued', 'working', 'read', 'answered', 'failed'] as const)(
    'renders daemon status %s without guessing from an unrelated active turn',
    (messageStatus) => {
      connectionState.value = 'connected';
      const state: AgentProcessingState = {
        status: 'processing',
        messageId: 'unrelated-system-input',
        phase: 'thinking',
      };
      const store = {
        sdkMessages: signal([]),
        agentState: signal(state),
        activeSessionId: signal(root),
        sessionState: signal({ sessionInfo: { id: root }, agentState: state } as SessionState),
        isRecovering: signal(false),
        hasMoreMessages: signal(false),
        error: signal(null),
        refresh: vi.fn(),
      } as unknown as SessionStore;
      const { container } = render(
        <NeoConversation
          store={store}
          sessionId={root}
          publicConversation={conversation([ask({ messageStatus })], [])}
        />
      );
      const shown = container.querySelector('[data-message-status]');
      expect(shown?.getAttribute('data-message-status')).toBe(messageStatus);
      expect(shown?.textContent).toBe(messageStatus[0].toUpperCase() + messageStatus.slice(1));
    }
  );

  it('revises one stable bubble and opens the saved versions without changing copy or reply', async () => {
    const onQuote = vi.fn();
    const initial = publication({ shortText: 'Original summary', fullText: 'Original **detail**' });
    const view = render(
      <NeoPublicConversation conversation={conversation([ask()], [initial])} onQuote={onQuote} />
    );
    const bubble = view.container.querySelector('.neo-message-assistant')!;
    const originalTime = bubble.querySelector('time')!.dateTime;
    expect(screen.queryByRole('button', { name: /Edited/ })).toBeNull();
    const revised = {
      ...initial,
      revisionId: '30000000-0000-4000-8000-000000000003',
      editedAt: '2026-09-30T12:10:00Z',
      shortText: 'Latest summary',
      fullText: 'Latest **detail**',
      revisions: [
        {
          revisionId: initial.publicationId,
          shortText: initial.shortText,
          fullText: initial.fullText,
          createdAt: initial.createdAt,
          producerInput: initial.producerInput,
        },
        {
          revisionId: '30000000-0000-4000-8000-000000000002',
          shortText: 'Middle summary',
          fullText: 'Middle detail',
          createdAt: '2026-09-30T12:05:00Z',
          producerInput: initial.producerInput,
        },
      ],
    };
    view.rerender(
      <NeoPublicConversation conversation={conversation([ask()], [revised])} onQuote={onQuote} />
    );
    expect(view.container.querySelector('.neo-message-assistant')).toBe(bubble);
    expect(view.container.querySelectorAll('article')).toHaveLength(2);
    expect(bubble.querySelector('time')!.dateTime).toBe(originalTime);
    await screen.findByText('Latest summary');
    expect(screen.queryByRole('region', { name: 'Revision history' })).toBeNull();
    const edited = screen.getByRole('button', { name: 'more — Edited: show revision history' });
    fireEvent.click(edited);
    expect(edited.getAttribute('aria-expanded')).toBe('true');
    const history = screen.getByRole('region', { name: 'Revision history' });
    expect(edited.getAttribute('aria-controls')).toBe(history.id);
    await waitFor(() => expect(within(history).getByText('Middle detail')).toBeTruthy());
    await waitFor(() => expect(history.querySelectorAll('strong')).toHaveLength(2));
    expect(
      within(history)
        .getAllByRole('listitem')
        .map((item) => item.textContent)
    ).toEqual([
      expect.stringContaining('Original detail'),
      expect.stringContaining('Middle detail'),
      expect.stringContaining('Latest detail'),
    ]);
    expect(within(history).getByText('Original', { selector: 'span' })).toBeTruthy();
    expect(within(history).getByText('Current')).toBeTruthy();
    expect([...history.querySelectorAll('time')].map((time) => time.dateTime)).toEqual([
      new Date(initial.createdAt).toISOString(),
      '2026-09-30T12:05:00.000Z',
      '2026-09-30T12:10:00.000Z',
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Copy Neo’s message' }));
    await waitFor(() =>
      expect(clipboard).toHaveBeenCalledWith('Latest summary\n\nLatest **detail**')
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reply to Neo’s message' }));
    expect(onQuote).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Latest summary', anchor: bubble.id })
    );
    fireEvent.click(edited);
    expect(edited.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('region', { name: 'Revision history' })).toBeNull();
  });

  it('keeps legacy edited messages readable without inventing missing versions', () => {
    render(
      <NeoPublicConversation
        conversation={conversation(
          [ask()],
          [
            publication({
              editedAt: '2026-09-30T12:05:00Z',
              shortText: 'Saved reply',
              fullText: 'Saved reply',
            }),
          ]
        )}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: /Edited/ }));
    const history = screen.getByRole('region', { name: 'Revision history' });
    expect(within(history).getAllByRole('listitem')).toHaveLength(1);
    expect(within(history).getByText('Current')).toBeTruthy();
    expect(within(history).queryByText('Original')).toBeNull();
  });

  it('leaves references as text when the scene owner is absent instead of creating inert controls', () => {
    render(<NeoPublicConversation conversation={conversation()} />);
    const refs = screen.getByRole('list', { name: 'Related Neo scenes' });
    expect(within(refs).getByText('Read work detail')).toBeTruthy();
    expect(within(refs).queryAllByRole('button')).toEqual([]);
  });

  it('labels every producer as Neo without holder names or private session ids', () => {
    const reply = publication({
      publicationId: '20000000-0000-4000-8000-000000000002',
      producerInput: { sessionId: root, messageId: original.messageId },
      sequence: 2,
    });
    const { container } = render(
      <NeoPublicConversation conversation={conversation([], [publication(), reply])} />
    );
    expect(screen.getAllByText('Neo', { exact: true })).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Neo', exact: true })).toBeNull();
    expect(screen.queryByText('Fictional holder name')).toBeNull();
    expect(screen.queryByText('Context holder')).toBeNull();
    expect(container.textContent).not.toContain(holder);
  });

  it('does not quote the original ask inside a reply', () => {
    render(<NeoPublicConversation conversation={conversation()} />);
    expect(screen.queryByRole('button', { name: 'Return to your request' })).toBeNull();
    expect(screen.queryByText('Original request is outside this view.')).toBeNull();
  });

  it('retains stable entry nodes across reloads with the same durable ids', () => {
    const first = conversation();
    const { container, rerender } = render(<NeoPublicConversation conversation={first} />);
    const entries = Array.from(container.querySelectorAll('article'));
    rerender(<NeoPublicConversation conversation={conversation([ask()], [publication()])} />);
    expect(container.querySelectorAll('article')[0]).toBe(entries[0]);
    expect(container.querySelectorAll('article')[1]).toBe(entries[1]);
    rerender(<NeoPublicConversation conversation={conversation([], [publication()])} />);
    expect(container.querySelector('article')).toBe(entries[1]);
  });

  it.each(['foreign-root', 'duplicate-publication'])(
    'does not claim retained messages after the %s projection gate rejects',
    (reason) => {
      const value =
        reason === 'foreign-root'
          ? projectNeoPublicConversation(
              'native-execution-session',
              {
                conversationId,
                status: 'ready',
                items: [],
                hasEarlier: false,
              },
              {
                conversationId,
                status: 'ready',
                items: [],
                hasEarlier: false,
              }
            )
          : conversation([], [publication(), publication()]);
      expect(value.status).toBe('unavailable');
      expect(value.entries).toEqual([]);
      const store = {
        sdkMessages: signal([]),
        agentState: signal({ status: 'idle' }),
        hasMoreMessages: signal(false),
        error: signal(null),
        refresh: vi.fn(),
      } as unknown as SessionStore;
      const { container } = render(
        <NeoConversation store={store} sessionId={root} publicConversation={value} />
      );
      expect(screen.getByRole('status').textContent).toBe('Saved conversation is unavailable.');
      expect(container.querySelectorAll('[data-public-entry]')).toHaveLength(0);
      expect(screen.queryByText(/Showing retained messages/)).toBeNull();
    }
  );

  it('does not insert a transient loading row above retained messages during a refresh', async () => {
    const { rerender } = render(<NeoPublicConversation conversation={conversation()} />);
    expect(screen.queryByRole('status')).toBeNull();
    rerender(<NeoPublicConversation conversation={{ ...conversation(), status: 'loading' }} />);
    expect(await screen.findByText('Fictional detail')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
    rerender(
      <NeoPublicConversation conversation={{ ...conversation([], []), status: 'loading' }} />
    );
    expect(screen.getByRole('status').textContent).toContain('Loading saved');
  });

  it.each(['loading', 'unavailable'] as const)(
    'shows %s state while preserving retained rows and honest window limits',
    async (status) => {
      render(
        <NeoPublicConversation conversation={{ ...conversation(), status, hasEarlier: true }} />
      );
      if (status === 'loading') expect(screen.queryByRole('status')).toBeNull();
      else expect(screen.getByRole('status').textContent).toContain('unavailable');
      expect(screen.getByText('Showing part of your saved conversation.')).toBeTruthy();
      expect(await screen.findByText('Fictional detail')).toBeTruthy();
      if (status === 'unavailable')
        expect(screen.getByRole('status').textContent).toContain('Showing retained messages.');
      expect(screen.queryByText('Work complete')).toBeNull();
    }
  );

  it('keeps image-only asks visible and disables copying absent text', () => {
    render(<NeoPublicConversation conversation={conversation([ask({ content: [photo] })], [])} />);
    expect(screen.getByRole('img', { name: 'Attached photo 1' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy your message' }).hasAttribute('disabled')).toBe(
      true
    );
    expect(screen.getByRole('img', { name: 'Message accepted' })).toBeTruthy();
  });

  it('treats scene labels as text, not markup or external paths', () => {
    const label = '<img src=x onerror=alert(1)>';
    const { container } = render(
      <NeoPublicConversation
        conversation={conversation(
          [],
          [publication({ links: [{ kind: 'work', id: 'fictional', label }] })]
        )}
      />
    );
    expect(screen.getByText(label)).toBeTruthy();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('a')).toBeNull();
  });

  it('uses the optional native conversation seam without showing SDK execution text or fabricated messages', async () => {
    const messages = [
      {
        type: 'assistant',
        uuid: 'execution',
        message: { role: 'assistant', content: 'Private execution transcript' },
      },
      { type: 'result', uuid: 'finished' },
    ] as unknown as ChatMessage[];
    const store = {
      sdkMessages: signal(messages),
      agentState: signal({ status: 'idle' }),
      hasMoreMessages: signal(false),
      error: signal(null),
      refresh: vi.fn(),
    } as unknown as SessionStore;
    const { rerender } = render(
      <NeoConversation store={store} sessionId={root} publicConversation={conversation()} />
    );
    expect(await screen.findByText('Fictional detail')).toBeTruthy();
    expect(screen.queryByText('Private execution transcript')).toBeNull();
    expect(store.sdkMessages.value).toBe(messages);
    rerender(<NeoConversation store={store} sessionId={root} />);
    expect(screen.queryByText('Private execution transcript')).toBeNull();
    expect(screen.queryByText('Fictional detail')).toBeNull();
  });

  it.each([false, true])(
    'uses only durable history limits in public mode (partial=%s)',
    (partial) => {
      const store = {
        sdkMessages: signal([]),
        agentState: signal({ status: 'idle' }),
        hasMoreMessages: signal(true),
        error: signal(null),
        refresh: vi.fn(),
      } as unknown as SessionStore;
      const value = { ...conversation([], []), hasEarlier: partial, hasMore: partial };
      const view = render(
        <NeoConversation store={store} sessionId={root} publicConversation={value} />
      );
      expect(screen.queryByText(/Showing recent conversation/)).toBeNull();
      expect(screen.queryByRole('link', { name: 'Open full history ↗' })).toBeNull();
      expect(!!screen.queryByText('Showing part of your saved conversation.')).toBe(partial);
      expect(store.hasMoreMessages.value).toBe(true);
      view.rerender(<NeoConversation store={store} sessionId={root} />);
      expect(screen.queryByText(/Showing recent conversation/)).toBeNull();
      expect(screen.queryByRole('link', { name: 'Open full history ↗' })).toBeNull();
      expect(screen.queryByText('Showing part of your saved conversation.')).toBeNull();
    }
  );

  it('keeps the same native question owner and local selection when the public view reloads', () => {
    const pendingQuestion = {
      toolUseId: 'fictional-choice',
      askedAt: 1,
      questions: [
        {
          question: 'Which draft?',
          header: 'Draft',
          multiSelect: false,
          options: [{ label: 'Keep draft', description: 'No execution' }],
        },
      ],
    };
    const store = {
      sdkMessages: signal([]),
      agentState: signal({ status: 'waiting_for_input', pendingQuestion }),
      hasMoreMessages: signal(false),
      error: signal(null),
      refresh: vi.fn(),
    } as unknown as SessionStore;
    const { rerender } = render(
      <NeoConversation store={store} sessionId={root} publicConversation={conversation()} />
    );
    const option = screen.getByRole('button', { name: /Keep draft/ });
    const submit = screen.getByRole('button', { name: 'Send answer' });
    expect(submit.hasAttribute('disabled')).toBe(true);
    fireEvent.click(option);
    expect(submit.hasAttribute('disabled')).toBe(false);
    rerender(
      <NeoConversation
        store={store}
        sessionId={root}
        publicConversation={conversation([], [publication()])}
      />
    );
    expect(screen.getAllByRole('button', { name: /Keep draft/ })).toHaveLength(1);
    expect(screen.getByRole('button', { name: /Keep draft/ })).toBe(option);
    expect(screen.getByRole('button', { name: 'Send answer' })).toBe(submit);
    expect(submit.hasAttribute('disabled')).toBe(false);
  });

  it('selects only authored text blocks while preserving their contents', () => {
    expect(publicAskText('13.')).toBe('13.');
    expect(
      publicAskText([{ type: 'text', text: 'First' }, photo, { type: 'text', text: 'Second' }])
    ).toBe('First\n\nSecond');
    expect(publicAskText([photo])).toBe('');
  });
});

it('reveals a durable replacement without replaying arrival, while history still arrives', () => {
  const store = {
    agentState: signal({ status: 'idle' }),
    error: signal(null),
  } as unknown as SessionStore;
  const view = render(
    <NeoConversation
      store={store}
      sessionId={root}
      publicConversation={conversation([], [])}
      pendingAsks={[
        {
          requestId: 'new-send',
          sessionId: root,
          text: 'A new thought',
          images: [],
          state: 'sending',
          createdAt: '2026-11-06T12:00:00Z',
        },
      ]}
    />
  );
  view.rerender(
    <NeoConversation
      store={store}
      sessionId={root}
      pendingAsks={[]}
      publicConversation={conversation(
        [
          ask({
            requestId: 'new-send',
            askOrigin: { sessionId: root, messageId: 'new-send' },
            content: 'A new thought',
          }),
          ask({
            requestId: 'history',
            askOrigin: { sessionId: root, messageId: 'history' },
            sequence: 2,
            content: 'An older message',
          }),
        ],
        []
      )}
    />
  );
  expect(
    view.container.querySelector('[data-message-ref="new-send"]')?.classList.contains('neo-arrive')
  ).toBe(false);
  expect(
    view.container.querySelector('[data-message-ref="history"]')?.classList.contains('neo-arrive')
  ).toBe(true);
});

describe('PendingAsk', () => {
  const pending = (state: 'sending' | 'accepted' | 'failed') => ({
    requestId: 'pending-1',
    sessionId: root,
    text: 'Re-run the research',
    images: [],
    createdAt: '2026-10-07T13:58:00.000Z',
    state,
    ...(state === 'failed' ? { reason: 'Neo is busy.' } : {}),
  });

  it('shows a spinner while sending and the double check once accepted', () => {
    const view = render(<PendingAsk ask={pending('sending')} />);
    expect(screen.getByRole('img', { name: 'Sending' })).toBeTruthy();
    view.rerender(<PendingAsk ask={pending('accepted')} />);
    expect(screen.queryByRole('img', { name: 'Sending' })).toBeNull();
    expect(screen.getByRole('img', { name: 'Message accepted' })).toBeTruthy();
  });

  it('marks a failed ask with a reason on tap, a red border, and icon-only Retry and Edit', () => {
    const onRetry = vi.fn();
    const onEdit = vi.fn();
    const { container } = render(
      <PendingAsk ask={pending('failed')} onRetry={onRetry} onEdit={onEdit} />
    );
    expect(container.querySelector('.neo-message-bubble')?.className).toContain('!border-danger');
    expect(screen.queryByText('Not sent: Neo is busy.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'more — Not sent: Neo is busy.' }));
    expect(screen.getByText('Not sent: Neo is busy.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(onRetry).toHaveBeenCalledWith('pending-1');
    expect(onEdit).toHaveBeenCalledWith('pending-1');
  });
});

describe('session notice rows', () => {
  const notice = (n: number, kind: 'needs_you' | 'finished', link?: string) => ({
    key: `claude-desktop::s${n}`,
    ref: { adapter: 'claude-desktop', id: `s${n}` },
    title: `Session ${n}`,
    kind,
    at: 1_790_000_000_000 + n,
    ...(link ? { link } : {}),
  });

  it('shows each session with its own Open link, and the rest behind a more button', () => {
    const notices = [
      notice(1, 'needs_you', 'claude://resume?session=s1'),
      notice(2, 'finished', 'javascript:alert(1)'),
      ...[3, 4, 5, 6, 7].map((n) => notice(n, 'finished')),
    ];
    render(
      <NeoPublicConversation
        conversation={{
          conversationId: 'c1',
          status: 'ready',
          hasEarlier: false,
          entries: [
            {
              kind: 'notices',
              key: 'notices:1',
              group: { id: 'g1', at: notices[0].at, line: '', notices },
            },
          ],
        }}
      />
    );
    const row = screen.getByRole('note');
    expect(row.textContent).toContain('Claude · Session 1 needs you');
    expect(
      within(row)
        .getAllByRole('link')
        .map((a) => a.getAttribute('href'))
    ).toEqual(['claude://resume?session=s1']);
    expect(row.textContent).not.toContain('Session 6');
    fireEvent.click(within(row).getByRole('button', { name: '2 more' }));
    expect(row.textContent).toContain('Session 7 finished');
  });

  it('mutes a session from its row, and offers to unmute one already muted', () => {
    const onMute = vi.fn();
    const notices = [notice(1, 'finished'), notice(2, 'needs_you')];
    render(
      <NeoPublicConversation
        mute={{ muted: new Set([notices[1].key]), onMute }}
        conversation={{
          conversationId: 'c1',
          status: 'ready',
          hasEarlier: false,
          entries: [
            {
              kind: 'notices',
              key: 'notices:1',
              group: { id: 'g1', at: notices[0].at, line: '', notices },
            },
          ],
        }}
      />
    );
    const row = screen.getByRole('note');
    fireEvent.click(within(row).getByRole('button', { name: 'Mute Session 1' }));
    fireEvent.click(within(row).getByRole('button', { name: 'Unmute Session 2' }));
    expect(onMute.mock.calls).toEqual([
      [notices[0].key, true],
      [notices[1].key, false],
    ]);
  });

  it('gives each session its own row with Mute first, Open last and the time only once', () => {
    const notices = [
      notice(1, 'finished', 'claude://resume?session=s1'),
      notice(2, 'needs_you', 'claude://resume?session=s2'),
    ];
    const { container } = render(
      <NeoPublicConversation
        mute={{ muted: new Set(), onMute: vi.fn() }}
        conversation={{
          conversationId: 'c1',
          status: 'ready',
          hasEarlier: false,
          entries: [
            {
              kind: 'notices',
              key: 'notices:1',
              group: { id: 'g1', at: notices[0].at, line: '', notices },
            },
          ],
        }}
      />
    );
    const rows = [...container.querySelectorAll('[data-notice]')];
    expect(rows).toHaveLength(2);
    for (const [index, row] of rows.entries()) {
      const controls = [...row.querySelectorAll('a, button')];
      expect(controls.map((control) => control.textContent)).toEqual(['Mute', 'Open']);
      expect(row.querySelectorAll('time')).toHaveLength(index === 0 ? 1 : 0);
    }
  });
});

it('shows an open card question in the chat, answered and held from there', async () => {
  const onAnswer = vi.fn();
  const onHold = vi.fn();
  const onReply = vi.fn();
  const onOpenWork = vi.fn();
  const question = {
    id: 'q-chat',
    text: 'Send the fictional draft?',
    kind: 'yesno',
    state: 'open',
    createdAt: Date.parse('2026-09-30T12:00:00.500Z'),
  };
  const projected = projectNeoPublicConversation(
    root,
    {
      conversationId,
      status: 'ready',
      items: [ask()],
      hasEarlier: false,
    },
    {
      conversationId,
      status: 'ready',
      items: [publication()],
      hasEarlier: false,
    },
    [],
    [],
    [
      {
        ask: { id: 'ask-card', title: 'Fictional draft card' },
        state: 'waiting',
        todos: [],
        doneCount: 0,
        inConversation: true,
        questions: [question],
      } as never,
    ]
  );
  const { container } = render(
    <NeoPublicConversation
      conversation={projected}
      onOpenWork={onOpenWork}
      questions={{ disabled: false, onAnswer, onHold, onReply }}
    />
  );
  const row = container.querySelector('[data-chat-question="q-chat"]') as HTMLElement;
  await waitFor(() => expect(row.textContent).toContain('Send the fictional draft?'));
  expect(container.querySelector('#neo-ref-question-q-chat')).toBeNull();
  const order = [...container.querySelectorAll('[data-chat-question], article')];
  expect(order.indexOf(row)).toBe(1);

  fireEvent.click(within(row).getByRole('button', { name: 'Confirm' }));
  expect(onAnswer).toHaveBeenCalledWith('q-chat', 'yes');
  fireEvent.click(within(row).getByRole('button', { name: 'Hold' }));
  expect(onHold).toHaveBeenCalledWith('q-chat', true);
  fireEvent.click(within(row).getByRole('button', { name: 'Fictional draft card' }));
  expect(onOpenWork).toHaveBeenCalledWith('neo-ref-question-q-chat');
});

describe('card reply inside the card', () => {
  const reply = (publicationId: string, sequence: number) =>
    publication({
      publicationId,
      sequence,
      shortText: 'I replied · View card · Send the fictional draft?',
      fullText: 'I replied · View card · Send the fictional draft?',
      links: [],
      cardReply: {
        sourceMessageIds: ['original'],
        askId: 'ask-card',
        questionId: 'q-chat',
        mutationId: publicationId,
      },
    });
  const question = (fields: Record<string, unknown> = {}) => ({
    id: 'q-chat',
    askId: 'ask-card',
    text: 'Send the fictional draft?',
    kind: 'choice',
    options: ['Send', 'Wait'],
    multiple: false,
    state: 'open',
    answer: null,
    replacedBy: null,
    replyTo: ['original'],
    createdAt: Date.parse('2026-09-30T12:00:02Z'),
    ...fields,
  });
  const card = (questions: unknown[]) =>
    ({
      ask: { id: 'ask-card', title: 'Fictional draft card' },
      state: 'waiting',
      todos: [],
      doneCount: 0,
      inConversation: true,
      questions,
    }) as unknown as NeoAskEntry;
  const show = (
    asks: NeoConversationAsk[],
    publications: NeoPublication[],
    cards: NeoAskEntry[],
    read: ReadonlyMap<string, NeoAskEntry> = new Map(),
    answeredCards?: NeoAnsweredCard[],
    onOpenWork?: (anchor: string) => void
  ) => {
    const projected = projectNeoPublicConversation(
      root,
      {
        conversationId,
        status: 'ready',
        items: asks,
        hasEarlier: false,
      },
      {
        conversationId,
        status: 'ready',
        items: publications,
        hasEarlier: false,
      },
      [],
      [],
      cards,
      answeredCards
    );
    return render(
      <NeoPublicConversation
        conversation={projected}
        cardReplyLines={neoCardReplyLines(projected.entries, cards, read)}
        onOpenWork={onOpenWork}
        questions={{ disabled: false, onAnswer: vi.fn(), onHold: vi.fn() }}
      />
    );
  };

  it('shows one answer at answer time, opens it in Work and keeps the publication quote anchor', () => {
    const onOpenWork = vi.fn();
    const answered = card([question({ state: 'answered', answer: 'Send' })]);
    const { container } = show(
      [ask()],
      [reply('p1', 1)],
      [],
      new Map([['ask-card', answered]]),
      [
        {
          questionId: 'q-chat',
          askId: 'ask-card',
          answeredAt: Date.parse('2026-09-30T12:00:04Z'),
          answeredBy: 'button',
          kind: 'choice',
          text: 'Send the fictional draft?',
          picked: [{ index: 1, value: 'Send' }],
          more: 0,
        },
      ],
      onOpenWork
    );
    const line = container.querySelector('[data-chat-answer="q-chat"]') as HTMLElement;
    expect(line.tagName).toBe('BUTTON');
    expect([...line.children].map((part) => part.textContent)).toEqual([
      'Asked: Send the fictional draft?',
      'You chose: Send',
    ]);
    expect(screen.getAllByText('You chose: Send')).toHaveLength(1);
    const anchor = container.querySelector('[data-message-ref="p1"]');
    expect(anchor?.textContent).toBe('');
    expect(anchor?.compareDocumentPosition(line)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    fireEvent.click(line);
    expect(onOpenWork).toHaveBeenCalledWith('neo-ref-question-q-chat');
  });

  it('quotes the human message on the open card and shows no notice', () => {
    const { container } = show([ask()], [reply('p1', 1)], [card([question()])]);
    const row = container.querySelector('[data-chat-question="q-chat"]') as HTMLElement;
    expect(within(row).getByRole('button', { name: /Re: Compare/ })).toBeTruthy();
    expect(container.textContent).not.toContain('I replied');
    expect(container.querySelector('[data-card-reply-line]')).toBeNull();
    expect(container.querySelectorAll('article')).toHaveLength(1);
  });

  it.each([
    ['is not loaded', []],
    ['has only a photo', [ask({ content: [photo] })]],
  ])('says "your message" when the quoted message %s', (_case, asks) => {
    const { container } = show(asks, [reply('p1', 1)], [card([question()])]);
    const row = container.querySelector('[data-chat-question="q-chat"]') as HTMLElement;
    expect(within(row).getByRole('button', { name: 'Re: your message' })).toBeTruthy();
  });

  it.each([
    [{ state: 'answered', answer: 'Send' }, 'You chose: Send'],
    [
      {
        state: 'answered',
        answer: 'Send',
        optionCodes: [{ code: 'question.overdueNeoPress', params: {} }],
      },
      'You chose: Let Neo handle it now',
    ],
    [{ state: 'answered', answer: [], multiple: true }, 'You chose: None'],
    [{ state: 'retired' }, 'Withdrawn'],
    [{ heldAt: 5 }, 'Set aside'],
  ])('leaves one faint line once the card closes: %o', (fields, line) => {
    const closed = question(fields);
    const cards = closed.state === 'open' ? [card([closed])] : [];
    const { container } = show(
      [ask()],
      [reply('p1', 1)],
      cards,
      new Map([['ask-card', card([closed])]])
    );
    const lines = [...container.querySelectorAll('[data-card-reply-line]')];
    expect(lines.map((item) => [...item.children].map((part) => part.textContent))).toEqual([
      ['Asked: Send the fictional draft?', line],
    ]);
    expect(container.querySelector('[data-chat-question]')).toBeNull();
  });

  it.each([
    ['open', [card([question()])]],
    ['closed', []],
  ])('lets an older quote of the notice land on it while the card is %s', (_state, cards) => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const quoting = ask({
      requestId: 'quoting',
      askOrigin: { sessionId: root, messageId: 'quoting' },
      sequence: 2,
      createdAt: '2026-09-30T12:00:05Z',
      replyTo: { kind: 'message', id: 'p1', author: 'neo', excerpt: 'Old notice' },
    });
    const { container } = show([ask(), quoting], [reply('p1', 1)], cards as NeoAskEntry[]);
    fireEvent.click(within(container as HTMLElement).getByRole('button', { name: /Old notice/ }));
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(scroll.mock.contexts[0]).toBe(container.querySelector('[data-message-ref="p1"]'));
  });

  it('asks in the language of the screen when the closed card has text codes', () => {
    const closed = question({
      state: 'answered',
      answer: 'Send',
      textCodes: [
        { code: 'question.overdueMessage', params: { title: 'Cache' } },
        { code: 'question.overdueNeo', params: {} },
      ],
    });
    const { container } = show(
      [ask()],
      [reply('p1', 1)],
      [],
      new Map([['ask-card', card([closed])]])
    );
    expect(container.querySelector('[data-card-reply-line]')?.firstChild?.textContent).toBe(
      'Asked: Neo has not followed up on "Cache" for a day; let Neo take it up now'
    );
  });

  it('shows only the title while the card is unread, once per question', () => {
    const { container } = show(
      [ask()],
      [reply('p1', 1), reply('p2', 2)],
      [],
      new Map([['ask-card', card([])]])
    );
    const lines = [...container.querySelectorAll('[data-card-reply-line]')];
    expect(lines.map((item) => item.textContent)).toEqual(['Asked: Send the fictional draft?']);
  });
});

describe('card under a Neo publication', () => {
  const card = (questionId: string, sequence: number, createdAt?: string) =>
    publication({
      publicationId: `p${sequence}`,
      sequence,
      createdAt: createdAt ?? '2026-09-30T12:00:01Z',
      shortText: 'Please review the plan.',
      fullText: 'Please review the plan.',
      links: [],
      card: { askId: 'ask-card', questionId },
    });
  const question = (id: string, fields: Partial<NeoAskEntry['questions'][number]> = {}) =>
    ({
      id,
      askId: 'ask-card',
      text: 'Proceed with the plan?',
      kind: 'yesno',
      state: 'open',
      answer: null,
      replacedBy: null,
      createdAt: Date.parse('2026-09-30T12:00:00Z'),
      ...fields,
    }) as NeoAskEntry['questions'][number];
  const entry = (...questions: NeoAskEntry['questions']) =>
    ({
      ask: { id: 'ask-card', title: 'Review the plan' },
      state: 'waiting',
      todos: [],
      doneCount: 0,
      inConversation: true,
      questions,
    }) as unknown as NeoAskEntry;
  const onAnswer = vi.fn();
  const onOpenWork = vi.fn();
  const show = (
    publications: NeoPublication[],
    cards: NeoAskEntry[],
    read: NeoAskEntry[] = [],
    answers: NeoAnsweredCard[] = []
  ) => {
    const projected = projectNeoPublicConversation(
      root,
      {
        conversationId,
        status: 'ready',
        items: [ask()],
        hasEarlier: false,
      },
      {
        conversationId,
        status: 'ready',
        items: publications,
        hasEarlier: false,
      },
      [],
      [],
      cards,
      answers
    );
    return render(
      <NeoPublicConversation
        conversation={projected}
        cardReplyLines={neoCardReplyLines(
          projected.entries,
          cards,
          new Map(read.map((item) => [item.ask.id, item]))
        )}
        onOpenWork={onOpenWork}
        questions={{ disabled: false, onAnswer, onHold: vi.fn() }}
      />
    ).container;
  };
  const message = (container: Element, id: string) =>
    within(container.querySelector<HTMLElement>(`[data-message-ref="${id}"]`) as HTMLElement);

  it('puts a single set of controls under the highest sequence and opens the replacement from the older chip', () => {
    const open = entry(question('current'));
    const read = entry(
      question('first', { state: 'retired', replacedBy: 'current' }),
      question('second', { state: 'retired', replacedBy: 'current' })
    );
    const container = show(
      [card('first', 1, '2026-09-30T12:00:05Z'), card('second', 2)],
      [open],
      [read]
    );
    expect(screen.getAllByRole('button', { name: 'Confirm' })).toHaveLength(1);
    fireEvent.click(message(container, 'p2').getByRole('button', { name: 'Confirm' }));
    expect(onAnswer).toHaveBeenCalledWith('current', 'yes');
    fireEvent.click(
      message(container, 'p1').getByRole('button', { name: /Review the plan.*Open/ })
    );
    expect(onOpenWork).toHaveBeenCalledWith('neo-ref-question-current');
  });

  it('keeps the original row and quote anchor when the newest publication is a card reply', () => {
    const { card: reference, ...plain } = card('current', 2);
    const quoted: NeoPublication = {
      ...plain,
      cardReply: { ...reference!, sourceMessageIds: ['original'], mutationId: 'notice' },
    };
    const container = show(
      [card('current', 1), quoted],
      [entry(question('current', { replyTo: ['original'] }))]
    );
    const row = within(container.querySelector<HTMLElement>('[data-chat-question="current"]')!);
    expect(row.getByRole('button', { name: 'Confirm' })).toBeTruthy();
    expect(row.getByRole('button', { name: /Re: Compare/ })).toBeTruthy();
    expect(message(container, 'p1').queryByRole('button', { name: 'Confirm' })).toBeNull();
    expect(container.querySelector('[data-message-ref="p2"]')?.textContent).toBe('');
  });

  it.each([
    [{ state: 'answered', answer: 'yes', answeredBy: 'button' }, 'You chose: Confirm'],
    [{ heldAt: 10 }, 'Set aside'],
    [{ state: 'retired' }, 'Withdrawn'],
  ] as const)('shows just the newest result for %o', (fields, result) => {
    const { card: reference, ...plain } = card('current', 1);
    const quoted: NeoPublication = {
      ...plain,
      cardReply: { ...reference!, sourceMessageIds: ['original'], mutationId: 'notice' },
    };
    const container = show([quoted, card('current', 2)], [], [entry(question('current', fields))]);
    expect(message(container, 'p2').getByText('Asked: Proceed with the plan?')).toBeTruthy();
    expect(message(container, 'p2').getByText(result)).toBeTruthy();
    expect(container.querySelector('[data-message-ref="p1"]')?.textContent).toBe('');
    expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
  });

  it('yields to the answer record and leaves an unreadable card silent', () => {
    const container = show(
      [card('current', 1), card('missing', 2)],
      [],
      [],
      [
        {
          questionId: 'current',
          askId: 'ask-card',
          answeredAt: Date.parse('2026-09-30T12:00:05Z'),
          answeredBy: 'button',
          kind: 'yesno',
          text: 'Proceed with the plan?',
          picked: [{ value: 'yes' }],
          more: 0,
        },
      ]
    );
    expect(screen.getAllByText(/Asked:/)).toHaveLength(1);
    expect(message(container, 'p2').queryByText(/Asked:/)).toBeNull();
  });
});

describe('publication session Open from a computer browser', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([true, false])(
    'opens a session on this computer in the Claude app on every click (app %s)',
    async (app) => {
      vi.stubGlobal(
        'matchMedia',
        vi.fn(() => ({ matches: false }))
      );
      const assign = vi.fn(() => {
        if (app) window.dispatchEvent(new Event('blur'));
      });
      vi.stubGlobal('location', { ...window.location, assign });
      const request = vi.fn(async () => ({
        id: 'local_abc',
        adapter: 'claude-desktop',
        name: 'Named worker',
        label: 'Named worker',
        provider: 'claude-desktop',
        link: null,
        sameMachine: true,
        remoteControl: 'refused',
        remoteControlDetail: 'Remote Control gave no link.',
      }));
      const read = vi.spyOn(connectionManager, 'getHub').mockResolvedValue({
        request,
        onEvent: () => () => {},
        onConnection: () => () => {},
      } as never);
      const openTab = vi
        .spyOn(window, 'open')
        .mockReturnValue({ close: vi.fn(), location: { replace: vi.fn() } } as unknown as Window);
      try {
        render(
          <NeoPublicConversation
            conversation={conversation(
              [],
              [publication({ session: 'claude-desktop:local_abc', links: [] })]
            )}
            onOpenSession={vi.fn()}
          />
        );
        const button = await screen.findByRole('button', { name: 'Open session: Named worker' });
        expect(screen.queryByText('Remote Control gave no link.')).toBeNull();
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        for (let click = 1; click <= 2; click++) {
          fireEvent.click(button);
          await vi.advanceTimersByTimeAsync(1500);
          expect(assign).toHaveBeenCalledTimes(click);
          expect(assign).toHaveBeenLastCalledWith('claude://claude.ai/epitaxy/local_abc');
        }
        vi.useRealTimers();
        const missing = 'Claude Desktop did not come to the front.';
        await waitFor(() => expect(!!screen.queryByText(missing, { exact: false })).toBe(!app));
        expect(openTab).not.toHaveBeenCalled();
        expect(
          request.mock.calls.some(
            (call: unknown[]) => (call[1] as { name?: string })?.name === 'neo.session.follow'
          )
        ).toBe(false);
      } finally {
        read.mockRestore();
        openTab.mockRestore();
      }
    }
  );

  it.each([
    ['claude-desktop', true, null, 'https://claude.ai/code/session_1', true],
    ['claude-desktop', undefined, null, 'https://claude.ai/code/session_1', true],
    ['codex-desktop', true, 'codex://threads/abc', 'codex://threads/abc', false],
  ])(
    'asks for Remote Control only when it is needed (%s, same computer %s)',
    async (adapter, sameMachine, link, followed, phone) => {
      vi.stubGlobal(
        'matchMedia',
        vi.fn(() => ({ matches: phone }))
      );
      const source = { id: 'abc', adapter, name: 'Worker', label: 'Worker', link, sameMachine };
      const request = vi.fn(async (_method: string, { name }: { name: string }) =>
        name === 'neo.session.follow' ? { ...source, link: followed } : source
      );
      const read = vi.spyOn(connectionManager, 'getHub').mockResolvedValue({
        request,
        onEvent: () => () => {},
        onConnection: () => () => {},
      } as never);
      const openTab = vi
        .spyOn(window, 'open')
        .mockReturnValue({ close: vi.fn(), location: { replace: vi.fn() } } as unknown as Window);
      const onOpen = vi.fn();
      try {
        render(
          <NeoPublicConversation
            conversation={conversation([], [publication({ session: `${adapter}:abc`, links: [] })])}
            onOpenSession={onOpen}
          />
        );
        fireEvent.click(await screen.findByRole('button', { name: 'Open session: Worker' }));
        const follows = () => request.mock.calls.filter(([, { name }]) => name.endsWith('follow'));
        if (phone) await waitFor(() => expect(follows()).toHaveLength(1));
        else {
          expect(onOpen).toHaveBeenCalledExactlyOnceWith(followed, 'Worker');
          expect(follows()).toHaveLength(0);
        }
      } finally {
        read.mockRestore();
        openTab.mockRestore();
      }
    }
  );
});
