import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NeoPublicConversation } from '../NeoPublicConversation.tsx';
import {
  projectNeoPublicConversation,
  type NeoPublicConversation as Conversation,
} from '../public-conversation.ts';
import { useNeoTimeline } from '../useNeoTimeline.ts';

const io = vi.hoisted(() => ({
  request: vi.fn(),
  listeners: new Set<() => void>(),
  names: [] as string[],
  connection: null as null | ((state: string) => void),
}));
vi.mock('../../lib/connection-manager.ts', () => ({
  connectionManager: {
    getHub: async () => ({
      request: io.request,
      onEvent: (name: string, callback: () => void) => {
        io.names.push(name);
        io.listeners.add(callback);
        return () => io.listeners.delete(callback);
      },
      onConnection: (callback: (state: string) => void) => {
        io.connection = callback;
        return () => {
          io.connection = null;
        };
      },
    }),
  },
}));
const conversationId = '10000000-0000-4000-8000-000000000001';
const root = `neo:${conversationId}`;
const id = (number: number) => `20000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const encode = (index: number) => Buffer.from(String(index)).toString('base64url');
const rows = Array.from({ length: 51 }, (_, index) => {
  const sequence = index + 1;
  const askOrigin = { sessionId: root, messageId: id(sequence) };
  const common = {
    conversationId,
    sequence,
    createdAt: '2026-10-02T00:00:00Z',
    askOrigin,
  };
  return [
    {
      kind: 'human',
      timeMs: sequence * 2,
      stableId: sequence,
      key: JSON.stringify([conversationId, 'ask', id(sequence)]),
      ask: {
        ...common,
        requestId: id(sequence),
        content: [{ type: 'text', text: `Fictional request ${sequence}` }],
      },
    },
    {
      kind: 'publication',
      timeMs: sequence * 2 + 1,
      stableId: sequence,
      key: JSON.stringify([conversationId, 'publication', id(sequence)]),
      publication: {
        ...common,
        publicationId: id(sequence),
        producerInput: askOrigin,
        shortText: `Fictional reply ${sequence}`,
        fullText: `Fictional reply ${sequence}\n\n## Full reply ${sequence}\n\nRetained Markdown.`,
        links: [],
      },
      replyPreview: null,
      sourceKey: null,
    },
  ];
}).flat();
function timeline(input: { cursor?: string; limit: number }) {
  const end = input.cursor
    ? Number(Buffer.from(input.cursor, 'base64url').toString())
    : rows.length;
  const start = Math.max(0, end - input.limit);
  return {
    conversationId,
    rows: rows.slice(start, end),
    firstCursor: encode(start),
    lastCursor: encode(end),
    hasMore: start > 0,
  };
}
function Probe() {
  const { asks, publications, ...timelineState } = useNeoTimeline(root);
  return (
    <NeoPublicConversation
      conversation={projectNeoPublicConversation(root, asks, publications, timelineState.rows)}
      onRetry={timelineState.retry}
      onLoadEarlier={timelineState.loadEarlier}
    />
  );
}
const empty: Conversation = {
  conversationId,
  status: 'ready',
  entries: [],
  hasEarlier: false,
};
beforeEach(() => {
  io.request.mockImplementation(async (_method, args) => timeline(args.input));
});
afterEach(() => {
  cleanup();
  expect(io.listeners.size).toBe(0);
  io.names.length = 0;
  vi.resetAllMocks();
});

describe('NeoPublicConversation saved pagination', () => {
  it('opens on the newest page and loads earlier pages on request', async () => {
    const { container } = render(<Probe />);
    await screen.findByText('Fictional reply 51');
    expect(screen.queryByText('Fictional request 1')).toBeNull();
    expect(container.querySelectorAll('[data-public-entry]')).toHaveLength(50);
    const entry = container.querySelector(
      `[data-public-entry='${JSON.stringify([conversationId, 'publication', id(51)])}']`
    );
    for (const count of [70, 90, 102]) {
      fireEvent.click(
        await screen.findByRole('button', {
          name: 'Load earlier saved conversation',
        })
      );
      await waitFor(() =>
        expect(container.querySelectorAll('[data-public-entry]')).toHaveLength(count)
      );
    }
    await waitFor(() => expect(container.textContent).toContain('Fictional request 1'), {
      timeout: 5000,
    });
    const keys = [...container.querySelectorAll('[data-public-entry]')].map((item) =>
      item.getAttribute('data-public-entry')
    );
    expect(new Set(keys).size).toBe(102);
    expect(
      container.querySelector(
        `[data-public-entry='${JSON.stringify([conversationId, 'publication', id(51)])}']`
      )
    ).toBe(entry);
    expect(screen.queryByRole('button', { name: 'Load earlier saved conversation' })).toBeNull();
    expect(
      io.request.mock.calls.map((call) => [
        call[1].name,
        call[1].input.direction,
        call[1].input.limit,
        call[1].input.cursor === undefined,
      ])
    ).toEqual([
      ['neo.conversation.timeline.read', 'older', 50, true],
      ['neo.conversation.timeline.read', 'older', 20, false],
      ['neo.conversation.timeline.read', 'older', 20, false],
      ['neo.conversation.timeline.read', 'older', 20, false],
    ]);
  });

  it('refreshes on a publication edit and re-reads rows below the newest page', async () => {
    const { container } = render(<Probe />);
    await screen.findByText('Fictional reply 51');
    for (const count of [70, 90, 102]) {
      fireEvent.click(
        await screen.findByRole('button', { name: 'Load earlier saved conversation' })
      );
      await waitFor(() =>
        expect(container.querySelectorAll('[data-public-entry]')).toHaveLength(count)
      );
    }
    expect(io.names).toContain('neo.publications.changed');
    const edited = rows.findIndex((row) => row.key.includes(id(1)) && row.kind === 'publication');
    const original = rows[edited];
    rows[edited] = {
      ...original,
      publication: { ...original.publication, shortText: 'Edited reply 1' },
    } as typeof original;
    io.request.mockClear();
    for (const listener of io.listeners) listener();
    await screen.findByText('Edited reply 1');
    expect(io.request.mock.calls.length).toBeGreaterThan(1);
    rows[edited] = original;
  });

  it('retains entries after a failed earlier page and loads it once ready again', async () => {
    const { container } = render(<Probe />);
    await screen.findByText('Fictional reply 51');
    io.request.mockImplementation(async (_method, args) => {
      if (args.input.limit === 20) throw new Error('Fictional unavailable page');
      return timeline(args.input);
    });
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Load earlier saved conversation',
      })
    );
    await screen.findByRole('button', { name: 'Retry saved conversation' });
    expect(container.querySelectorAll('[data-public-entry]')).toHaveLength(50);
    io.request.mockImplementation(async (_method, args) => timeline(args.input));
    fireEvent.click(screen.getByRole('button', { name: 'Retry saved conversation' }));
    for (const count of [70, 90, 102]) {
      const button = await screen.findByRole('button', {
        name: 'Load earlier saved conversation',
      });
      await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(button);
      await waitFor(() =>
        expect(container.querySelectorAll('[data-public-entry]')).toHaveLength(count)
      );
    }
  });

  it('keeps the loaded pages when a retry fails again', async () => {
    const { container } = render(<Probe />);
    await screen.findByText('Fictional reply 51');
    fireEvent.click(await screen.findByRole('button', { name: 'Load earlier saved conversation' }));
    await waitFor(() => expect(container.querySelectorAll('[data-public-entry]')).toHaveLength(70));
    io.request.mockImplementation(async () => {
      throw new Error('Fictional unavailable read');
    });
    for (const listener of io.listeners) listener();
    fireEvent.click(await screen.findByRole('button', { name: 'Retry saved conversation' }));
    await waitFor(() => expect(io.request).toHaveBeenCalledTimes(3));
    await screen.findByRole('button', { name: 'Retry saved conversation' });
    expect(container.querySelectorAll('[data-public-entry]')).toHaveLength(70);
  });

  it('runs a reconnect that arrived while a read was failing', async () => {
    let fail: (error: Error) => void = () => {};
    io.request.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        })
    );
    render(<Probe />);
    await waitFor(() => expect(io.request).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(io.connection).not.toBeNull());
    io.connection?.('connected');
    fail(new Error('Fictional dropped read'));
    await screen.findByText('Fictional reply 51');
    expect(io.request).toHaveBeenCalledTimes(2);
  });

  it('shows a loading state while an earlier page is being read', async () => {
    render(<Probe />);
    await screen.findByText('Fictional reply 51');
    let release: () => void = () => {};
    io.request.mockImplementationOnce(
      (_method, args) =>
        new Promise((resolve) => {
          release = () => resolve(timeline(args.input));
        })
    );
    const button = (await screen.findByRole('button', {
      name: 'Load earlier saved conversation',
    })) as HTMLButtonElement;
    fireEvent.click(button);
    await waitFor(() => expect(button.disabled).toBe(true));
    release();
    await waitFor(() => expect(button.disabled).toBe(false));
  });

  it('shows earlier history only when the owner can load it', () => {
    const { rerender } = render(
      <NeoPublicConversation conversation={{ ...empty, hasEarlier: true }} onRetry={vi.fn()} />
    );
    expect(screen.queryByRole('button', { name: 'Load earlier saved conversation' })).toBeNull();
    const earlier = vi.fn();
    rerender(
      <NeoPublicConversation
        conversation={{ ...empty, hasEarlier: true }}
        onLoadEarlier={earlier}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Load earlier saved conversation' }));
    expect(earlier).toHaveBeenCalledTimes(1);
    rerender(
      <NeoPublicConversation
        conversation={{ ...empty, status: 'loading', hasEarlier: true }}
        onLoadEarlier={earlier}
      />
    );
    expect(
      (
        screen.getByRole('button', {
          name: 'Load earlier saved conversation',
        }) as HTMLButtonElement
      ).disabled
    ).toBe(true);
  });
});
