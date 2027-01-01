import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { t } from '../../lib/i18n/index.ts';
import { useNeo } from '../useNeo.ts';
import ToastContainer from '../../islands/ToastContainer.tsx';
import { toastsSignal } from '../../lib/toast.ts';

const request = vi.hoisted(() => vi.fn());
const neoEvents = vi.hoisted(() => ({
  changed: null as (() => void) | null,
  working: null as ((event: { working: unknown[]; providerNotice?: string }) => void) | null,
  connection: null as ((state: string) => void) | null,
}));
const selectGate = vi.hoisted(() => ({ wait: null as Promise<void> | null }));
const transport = vi.hoisted(() => ({ connected: true }));
vi.mock('../../lib/connection-manager.ts', () => ({
  connectionManager: {
    getHub: async () => ({
      request,
      isConnected: () => transport.connected,
      onEvent: (
        name: string,
        callback: (event: { working: unknown[]; providerNotice?: string }) => void
      ) => {
        if (name === 'neo.working') {
          neoEvents.working = callback;
          return () => {};
        }
        if (name !== 'neo.changed') return () => {};
        neoEvents.changed = callback as () => void;
        return () => {
          neoEvents.changed = null;
        };
      },
      onConnection: (callback: (state: string) => void) => {
        neoEvents.connection = callback;
        return () => {};
      },
    }),
  },
}));
vi.mock('../../lib/session-store.ts', () => ({
  SessionStore: class {
    async select() {
      await selectGate.wait;
    }
    async destroy() {}
  },
}));
afterEach(() => {
  cleanup();
  toastsSignal.value = [];
  vi.clearAllMocks();
  neoEvents.changed = null;
  neoEvents.connection = null;
  selectGate.wait = null;
  transport.connected = true;
});

function ViewProbe() {
  const neo = useNeo();
  return (
    <>
      <button onClick={() => void neo.open()}>Open Neo</button>
      <p>
        Overview projects: {neo.snapshot?.projects.map((item) => item.id).join(',') ?? 'loading'}
      </p>
      <p>Session: {neo.sessionId ?? 'none'}</p>
      <p>Notice: {neo.snapshot?.providerNotice ?? 'none'}</p>
      <p>Working: {neo.snapshot?.working?.map((item) => item.sessionId).join(',') ?? 'none'}</p>
      {neo.error && <p role="alert">{neo.error}</p>}
    </>
  );
}

function IntakeProbe() {
  const neo = useNeo();
  return (
    <button onClick={() => void neo.send({ sessionId: 'neo:root', text: 'Project A?' })}>
      Send ask
    </button>
  );
}

describe('useNeo intake client', () => {
  it('exposes the reusable durable intake path', async () => {
    request.mockImplementation(
      async (_method: string, { name, input }: { name: string; input: { requestId?: string } }) =>
        name === 'neo.message.send'
          ? { ok: true, requestId: input.requestId, messageId: input.requestId, created: true }
          : { ok: true, sessionId: 'neo:root', projects: [] }
    );
    render(<IntakeProbe />);
    fireEvent.click(screen.getByRole('button', { name: 'Send ask' }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        'operation.invoke',
        {
          name: 'neo.message.send',
          input: { sessionId: 'neo:root', requestId: expect.any(String), content: 'Project A?' },
        },
        { timeout: 90_000 }
      )
    );
    expect(request.mock.calls.some((call) => call[0] === 'message.send')).toBe(false);
  });
});

describe('useNeo root conversation', () => {
  it('updates the provider notice even when the working list stays empty', async () => {
    request.mockResolvedValue({
      ok: true,
      sessionId: 'root',
      projects: [],
      working: [],
      providerNotice: 'waiting',
    });
    render(<ViewProbe />);
    expect(await screen.findByText('Notice: waiting')).toBeTruthy();
    act(() => neoEvents.working?.({ working: [] }));
    expect(screen.getByText('Notice: none')).toBeTruthy();
    act(() => neoEvents.working?.({ working: [], providerNotice: 'waiting again' }));
    expect(screen.getByText('Notice: waiting again')).toBeTruthy();
    act(() => neoEvents.changed?.());
    await waitFor(() =>
      expect(request.mock.calls.some(([, call]) => call.name === 'neo.snapshot')).toBe(true)
    );
    expect(screen.getByText('Notice: waiting again')).toBeTruthy();
  });

  it('shows who is working from the snapshot, then from each neo.working event, which a later refresh does not undo', async () => {
    request.mockImplementation(async () => ({
      ok: true,
      sessionId: 'root',
      projects: [],
      working: [{ sessionId: 'root', projectId: null, title: 'Neo', status: 'processing' }],
    }));
    render(<ViewProbe />);
    await waitFor(() => expect(screen.getByText('Working: root')).toBeTruthy());
    act(() =>
      neoEvents.working?.({
        working: [{ sessionId: 'holder', projectId: 'p', title: 'App', status: 'queued' }],
      })
    );
    await waitFor(() => expect(screen.getByText('Working: holder')).toBeTruthy());
    act(() => neoEvents.changed?.());
    await waitFor(() =>
      expect(
        request.mock.calls.filter(([, call]) => call.name === 'neo.snapshot')
      ).not.toHaveLength(0)
    );
    expect(screen.getByText('Working: holder')).toBeTruthy();
  });

  it('shows the snapshot neo.open returns without reading it again, then refreshes on change', async () => {
    let version = 'global';
    request.mockImplementation(async () => ({
      ok: true,
      sessionId: 'root',
      projects: [{ id: version, title: 'Project' }],
    }));
    render(<ViewProbe />);
    await waitFor(() => expect(screen.getByText('Overview projects: global')).toBeTruthy());
    expect(request.mock.calls.filter(([, call]) => call.name === 'neo.snapshot')).toHaveLength(0);
    version = 'refreshed';
    act(() => neoEvents.changed?.());
    await waitFor(() => expect(screen.getByText('Overview projects: refreshed')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Open Neo' }));
    await waitFor(() =>
      expect(request.mock.calls.filter(([, call]) => call.name === 'neo.open')).toHaveLength(2)
    );
    for (const [, call] of request.mock.calls) expect(call.input).toEqual({ answers: false });
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('reads one snapshot for a burst of changes, then one more for the latest state', async () => {
    let version = 'opened';
    const pending: (() => void)[] = [];
    request.mockImplementation(async (_method: string, { name }: { name: string }) => {
      const reply = { ok: true, sessionId: 'root', projects: [{ id: version, title: 'P' }] };
      if (name !== 'neo.snapshot') return reply;
      await new Promise<void>((resolve) => pending.push(resolve));
      return { ...reply, projects: [{ id: version, title: 'P' }] };
    });
    render(<ViewProbe />);
    await waitFor(() => expect(screen.getByText('Overview projects: opened')).toBeTruthy());
    const snapshots = () =>
      request.mock.calls.filter(([, call]) => call.name === 'neo.snapshot').length;
    for (let event = 0; event < 10; event++) {
      version = `v${event}`;
      act(() => neoEvents.changed?.());
    }
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => pending.shift()?.());
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => pending.shift()?.());
    await waitFor(() => expect(screen.getByText('Overview projects: v9')).toBeTruthy());
    expect(snapshots()).toBe(2);
  });
  it('reads again at once on reconnect and shows no error when the read lost with the old connection fails', async () => {
    let version = 'opened';
    const pending: { resolve: () => void; reject: (cause: Error) => void }[] = [];
    request.mockImplementation(async (_method: string, { name }: { name: string }) => {
      const reply = { ok: true, sessionId: 'root', projects: [{ id: version, title: 'P' }] };
      if (name !== 'neo.snapshot') return reply;
      await new Promise<void>((resolve, reject) => pending.push({ resolve, reject }));
      return { ...reply, projects: [{ id: version, title: 'P' }] };
    });
    render(<ViewProbe />);
    await waitFor(() => expect(screen.getByText('Overview projects: opened')).toBeTruthy());
    act(() => neoEvents.changed?.());
    await waitFor(() => expect(pending).toHaveLength(1));
    version = 'reconnected';
    act(() => neoEvents.connection?.('connected'));
    await waitFor(() => expect(pending).toHaveLength(2));
    await act(async () => pending[1].resolve());
    await waitFor(() => expect(screen.getByText('Overview projects: reconnected')).toBeTruthy());
    await act(async () => pending[0].reject(new Error('Request timeout')));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Overview projects: reconnected')).toBeTruthy();
  });

  it('opens the conversation on reconnect if the original open was interrupted', async () => {
    let rejectOpen = (_cause: Error) => {};
    request.mockImplementation(async (_method: string, { name }: { name: string }) => {
      if (name === 'neo.open')
        await new Promise<void>((_resolve, reject) => {
          rejectOpen = reject;
        });
      return { ok: true, sessionId: 'root', projects: [] };
    });
    render(<ViewProbe />);
    await waitFor(() =>
      expect(request.mock.calls.some(([, call]) => call.name === 'neo.open')).toBe(true)
    );
    transport.connected = false;
    await act(async () => rejectOpen(new Error('Not connected to transport')));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Session: none')).toBeTruthy();

    request.mockResolvedValue({ ok: true, sessionId: 'root', projects: [] });
    transport.connected = true;
    act(() => neoEvents.connection?.('connected'));
    expect(await screen.findByText('Session: root')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows the opened snapshot while the conversation is still loading', async () => {
    let release = () => {};
    selectGate.wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    request.mockImplementation(async () => ({
      ok: true,
      sessionId: 'root',
      projects: [{ id: 'first', title: 'Project' }],
    }));
    render(<ViewProbe />);
    await waitFor(() => expect(screen.getByText('Overview projects: first')).toBeTruthy());
    expect(screen.getByText('Session: none')).toBeTruthy();
    act(() => release());
    await waitFor(() => expect(screen.getByText('Session: root')).toBeTruthy());
  });
});

describe('useNeo question actions', () => {
  it('releases other cards before refresh and keeps an accepted answer on refresh failure', async () => {
    const refresh = Promise.withResolvers<never>();
    let submissions = 0;
    request.mockImplementation(async (_method, { name }) => {
      if (name === 'neo.snapshot') return refresh.promise;
      if (name === 'neo.question.answer') {
        submissions++;
        return { ok: true, question: { id: 'q1', answer: 'yes' } };
      }
      return { ok: true, sessionId: 'root', projects: [] };
    });
    function Probe() {
      const neo = useNeo();
      return (
        <>
          {neo.sessionId && (
            <button onClick={() => void neo.answerQuestion('q1', 'yes')}>Answer</button>
          )}
          <button disabled={!!neo.busyWork}>Next card</button>
          {neo.acceptedAnswers.has('q1') && <p>Answered</p>}
          {neo.error && <p role="alert">{neo.error}</p>}
        </>
      );
    }
    render(<Probe />);
    const answer = await screen.findByText('Answer');
    fireEvent.click(answer);
    await waitFor(() =>
      expect(request.mock.calls.some(([, call]) => call.name === 'neo.snapshot')).toBe(true)
    );
    expect(screen.getByText('Next card').hasAttribute('disabled')).toBe(false);
    expect(screen.getByText('Answered')).toBeTruthy();
    refresh.reject(new Error('Refresh failed'));
    expect((await screen.findByRole('alert')).textContent).toBe('Refresh failed');
    await act(async () => void fireEvent.click(answer));
    expect(submissions).toBe(1);
    expect(screen.getByText('Answered')).toBeTruthy();
  });

  it('keeps a refused answer out of the connection alert and tells the human it failed', async () => {
    request.mockImplementation(async (_method: string, { name }: { name: string }) =>
      name === 'neo.question.answer'
        ? { ok: false, reason: 'merge_card_scope_conflict: standalone approval' }
        : { ok: true, sessionId: 'root', projects: [] }
    );
    function AnswerProbe() {
      const neo = useNeo();
      return (
        <>
          {neo.sessionId && (
            <button onClick={() => void neo.answerQuestion('q1', ['Merge'])}>Merge</button>
          )}
          {neo.error && (
            <p role="alert" aria-label="Connection">
              {neo.error}
            </p>
          )}
          <ToastContainer />
        </>
      );
    }
    render(<AnswerProbe />);
    fireEvent.click(await screen.findByRole('button', { name: 'Merge' }));
    expect(await screen.findByText('That change did not go through.')).toBeTruthy();
    expect(screen.queryByText(/merge_card_scope_conflict/)).toBeNull();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Merge' })));
    expect(
      request.mock.calls.filter(([, call]) => call.name === 'neo.question.answer')
    ).toHaveLength(2);
    expect(screen.queryByRole('alert', { name: 'Connection' })).toBeNull();
  });
});

function HoldProbe() {
  const neo = useNeo();
  return (
    <>
      <button onClick={() => void neo.holdQuestion('q1', true)}>Hold card</button>
      {neo.error && <p role="alert">{neo.error}</p>}
    </>
  );
}

describe('useNeo hold', () => {
  it('holds a card on a plain-HTTP page where crypto.randomUUID is missing', async () => {
    const original = globalThis.crypto.randomUUID;
    Object.defineProperty(globalThis.crypto, 'randomUUID', {
      value: undefined,
      configurable: true,
    });
    try {
      request.mockImplementation(async () => ({ ok: true, sessionId: 'root', projects: [] }));
      render(<HoldProbe />);
      fireEvent.click(screen.getByRole('button', { name: 'Hold card' }));
      await waitFor(() =>
        expect(
          request.mock.calls.find(([, call]) => call.name === 'neo.question.hold')
        ).toBeTruthy()
      );
      const [, call] = request.mock.calls.find(([, call]) => call.name === 'neo.question.hold')!;
      expect(call.input).toEqual({
        questionId: 'q1',
        held: true,
        requestId: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
        ),
      });
    } finally {
      Object.defineProperty(globalThis.crypto, 'randomUUID', {
        value: original,
        configurable: true,
      });
    }
  });

  it('says the card could not be held when holding fails', async () => {
    request.mockImplementation(async (_method: string, { name }: { name: string }) => {
      if (name === 'neo.question.hold') throw 'lost';
      return { ok: true, sessionId: 'root', projects: [] };
    });
    render(<HoldProbe />);
    fireEvent.click(screen.getByRole('button', { name: 'Hold card' }));
    expect((await screen.findByRole('alert')).textContent).toBe('That card could not be held.');
  });
});

describe('useNeo combined approval', () => {
  it('reports a refused approval without exposing a protocol error or resending', async () => {
    request.mockImplementation(async (_method, { name }) =>
      name === 'neo.question.answer'
        ? { ok: false, reason: 'needs_second_confirmation' }
        : { ok: true, sessionId: 'root', projects: [] }
    );
    function Probe() {
      const neo = useNeo();
      return (
        <>
          <button
            type="button"
            onClick={() =>
              void neo.answerQuestion('q1', { answer: ['Approve'], confirmedCombined: true })
            }
          >
            Confirm
          </button>
          {neo.error && <p role="alert">{neo.error}</p>}
        </>
      );
    }
    render(<Probe />);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() =>
      expect(toastsSignal.value.map((toast) => toast.message)).toEqual([t('todo.controlFailed')])
    );
    expect(screen.queryByRole('alert')).toBeNull();
    const answers = request.mock.calls.filter(([, call]) => call.name === 'neo.question.answer');
    expect(answers.map(([, call]) => call.input)).toEqual([
      { questionId: 'q1', answer: ['Approve'], confirmedCombined: true },
    ]);
  });
});
