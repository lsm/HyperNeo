import type { MessageHub } from '@hyperneo/shared';
import { act, cleanup, renderHook, waitFor } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activityStore, followActivity } from '../../lib/activity-store';
import { createDeferred } from '../../lib/timeout';
import { useActivityRefresh } from '../useActivityRefresh';

const schedule = {
  kind: 'schedule.changed',
  scheduleId: 'schedule',
  target: { adapter: 'hyperneo', id: 'session' },
  at: 1,
};

function sessionConnection() {
  const events = new Map<string, (event: unknown) => void>();
  let onConnection: (state: string) => void;
  const request = vi.fn();
  followActivity({
    request,
    joinChannel: async () => {},
    leaveChannel: async () => {},
    onEvent: (method: string, listener: (event: unknown) => void) => {
      events.set(method, listener);
      return () => events.delete(method);
    },
    onConnection: (listener: (state: string) => void) => {
      onConnection = listener;
      return () => {};
    },
  } as unknown as MessageHub);
  return {
    request,
    connect: () => onConnection('connected'),
    disconnect: () => onConnection('disconnected'),
    mark: (from: string, cursor: string, mark = schedule) =>
      events.get('work.activity')?.({ from, cursor, events: [], marks: [mark] }),
  };
}

describe('useActivityRefresh', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('keeps the timer until the current connection lists its own kind', async () => {
    vi.useFakeTimers();
    const hub = sessionConnection();
    const read = vi.fn().mockResolvedValue('schedules');
    const apply = vi.fn();
    const tick = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    renderHook(() => useActivityRefresh({ kind: 'schedule', read, apply, fallbackMs: 100 }));

    hub.request.mockResolvedValueOnce({ cursor: 'a', events: [] });
    await act(async () => hub.connect());
    await tick(100);
    expect(apply).toHaveBeenCalledTimes(2);

    hub.request.mockResolvedValueOnce({ cursor: 'a', events: [], markKinds: ['desktop'] });
    hub.disconnect();
    await act(async () => hub.connect());
    await tick(100);
    expect(apply).toHaveBeenCalledTimes(3);

    hub.request.mockResolvedValueOnce({ cursor: 'a', events: [], markKinds: ['schedule'] });
    hub.disconnect();
    await act(async () => hub.connect());
    await tick(300);
    expect(apply).toHaveBeenCalledTimes(3);

    await act(async () => hub.mark('a', 'b'));
    expect(apply).toHaveBeenCalledTimes(4);
    hub.disconnect();
    await tick(100);
    expect(apply).toHaveBeenCalledTimes(5);
  });

  it('resumes mark-only pages on reconnect and rereads after a replacement snapshot', async () => {
    const hub = sessionConnection();
    const read = vi.fn().mockResolvedValue('schedules');
    const apply = vi.fn();
    const readCards = vi.fn().mockResolvedValue('cards');
    const showCards = vi.fn();
    const match = (mark: { kind: string; target?: { id: string } }) =>
      mark.target?.id === 'session';
    hub.request.mockResolvedValueOnce({ cursor: 'a', events: [], markKinds: ['schedule'] });
    await act(async () => hub.connect());
    renderHook(() => useActivityRefresh({ kind: 'schedule', match, read, apply }));
    renderHook(() =>
      useActivityRefresh({ kind: 'neo.changed', read: readCards, apply: showCards })
    );
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));

    hub.request
      .mockResolvedValueOnce({
        cursor: 'b',
        events: [],
        marks: [{ ...schedule, target: { adapter: 'hyperneo', id: 'other-session' } }],
        more: true,
        markKinds: ['schedule'],
      })
      .mockResolvedValueOnce({ cursor: 'c', events: [], marks: [schedule], more: false });
    hub.disconnect();
    await act(async () => hub.connect());
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
    expect(hub.request).toHaveBeenNthCalledWith(2, 'operation.invoke', {
      name: 'work.activity.read',
      input: { cursor: 'a', limit: 100, marks: true },
    });
    expect(hub.request).toHaveBeenCalledTimes(3);
    expect(apply).toHaveBeenLastCalledWith('schedules');
    expect(read).toHaveBeenCalledTimes(2);
    expect(showCards).toHaveBeenCalledTimes(2);

    hub.request
      .mockResolvedValueOnce({
        cursor: 'replacement',
        snapshot: true,
        events: [],
        markKinds: ['schedule'],
      })
      .mockResolvedValueOnce({ cursor: 'replacement', events: [] });
    hub.disconnect();
    await act(async () => hub.connect());
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(3));
    expect(showCards).toHaveBeenCalledTimes(3);
  });

  it('registers before reading and applies only the newest result in a burst', async () => {
    const hub = sessionConnection();
    hub.request.mockResolvedValueOnce({ cursor: 'a', events: [], markKinds: ['schedule'] });
    await act(async () => hub.connect());
    await waitFor(() => expect(activityStore.markKinds.peek()).toContain('schedule'));
    const first = createDeferred<string>();
    const newest = createDeferred<string>();
    const read = vi
      .fn()
      .mockImplementationOnce(() => {
        hub.mark('a', 'b', { ...schedule, scheduleId: 'other' });
        hub.mark('b', 'c');
        hub.mark('c', 'd');
        return first.promise;
      })
      .mockReturnValueOnce(newest.promise);
    const match = (mark: { kind: string; scheduleId?: string }) => mark.scheduleId === 'schedule';
    const apply = vi.fn();
    const view = renderHook(() => useActivityRefresh({ kind: 'schedule', match, read, apply }));

    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => first.resolve('old'));
    expect(apply).toHaveBeenCalledTimes(0);
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => newest.resolve('new'));
    expect(apply).toHaveBeenCalledExactlyOnceWith('new');

    await act(async () => hub.mark('d', 'e', { ...schedule, scheduleId: 'other' }));
    expect(read).toHaveBeenCalledTimes(2);
    view.unmount();
    await act(async () => hub.mark('e', 'f'));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('uses inline callbacks without refreshing when the view rerenders', async () => {
    const hub = sessionConnection();
    hub.request.mockResolvedValueOnce({ cursor: 'a', events: [], markKinds: ['schedule'] });
    await act(async () => hub.connect());
    await waitFor(() => expect(activityStore.markKinds.peek()).toContain('schedule'));

    const read = vi.fn(async (scheduleId: string) => scheduleId);
    const view = renderHook(
      ({ scheduleId }) => {
        const [shown, show] = useState('');
        useActivityRefresh({
          kind: 'schedule',
          match: (mark) => mark.kind === 'schedule.changed' && mark.scheduleId === scheduleId,
          read: () => read(scheduleId),
          apply: (value) => show(value),
        });
        return shown;
      },
      { initialProps: { scheduleId: 'first' } }
    );
    await waitFor(() => expect(view.result.current).toBe('first'));
    expect(read).toHaveBeenCalledTimes(1);

    view.rerender({ scheduleId: 'second' });
    await act(async () => hub.mark('a', 'b', { ...schedule, scheduleId: 'first' }));
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => hub.mark('b', 'c', { ...schedule, scheduleId: 'second' }));
    await waitFor(() => expect(view.result.current).toBe('second'));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('reads the new scope and drops late results for the previous scope', async () => {
    sessionConnection();
    const previous = createDeferred<string>();
    const read = vi.fn((scope: string) =>
      scope === 'first' ? previous.promise : Promise.resolve(scope)
    );
    const apply = vi.fn();
    const view = renderHook(
      ({ scope }) =>
        useActivityRefresh({ kind: 'schedule', scope, read: () => read(scope), apply }),
      { initialProps: { scope: 'first' } }
    );
    view.rerender({ scope: 'second' });
    await waitFor(() => expect(apply).toHaveBeenCalledExactlyOnceWith('second'));
    await act(async () => previous.resolve('first'));
    expect(apply).toHaveBeenCalledExactlyOnceWith('second');
  });

  it('publishes only the latest result when a refresh requests another read', async () => {
    sessionConnection();
    const first = createDeferred<string>();
    const apply = vi.fn();
    const run = vi
      .fn(async (publish: (value: string) => void) => publish('current'))
      .mockImplementationOnce(async (publish) => publish(await first.promise));
    const view = renderHook(() => useActivityRefresh({ kind: 'schedule', run, apply }));
    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    await act(async () => view.result.current());
    await act(async () => first.resolve('superseded'));
    await waitFor(() => expect(apply).toHaveBeenCalledExactlyOnceWith('current'));
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('retries a read that failed while the view was offline', async () => {
    const hub = sessionConnection();
    const page = { cursor: 'a', events: [], markKinds: ['schedule'] };
    hub.request.mockResolvedValue(page);
    await act(async () => hub.connect());
    await waitFor(() => expect(activityStore.markKinds.peek()).toContain('schedule'));
    hub.disconnect();

    const offline = createDeferred<string>();
    const read = vi.fn().mockReturnValueOnce(offline.promise).mockResolvedValueOnce('schedules');
    const apply = vi.fn();
    renderHook(() => useActivityRefresh({ kind: 'schedule', read, apply }));
    await act(async () => offline.reject(new Error('Offline')));
    expect(apply).not.toHaveBeenCalled();

    await act(async () => hub.connect());
    await waitFor(() => expect(apply).toHaveBeenCalledExactlyOnceWith('schedules'));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('retries an in-flight read when reconnect does not replay the consumed mark', async () => {
    const hub = sessionConnection();
    hub.request.mockResolvedValueOnce({ cursor: 'a', events: [], markKinds: ['schedule'] });
    await act(async () => hub.connect());
    await waitFor(() => expect(activityStore.markKinds.peek()).toContain('schedule'));

    const interrupted = createDeferred<string>();
    const read = vi
      .fn()
      .mockResolvedValueOnce('before change')
      .mockReturnValueOnce(interrupted.promise)
      .mockResolvedValueOnce('after reconnect');
    const apply = vi.fn();
    renderHook(() => useActivityRefresh({ kind: 'schedule', read, apply }));
    await waitFor(() => expect(apply).toHaveBeenCalledExactlyOnceWith('before change'));
    await act(async () => hub.mark('a', 'b'));
    expect(read).toHaveBeenCalledTimes(2);

    hub.disconnect();
    hub.request.mockResolvedValueOnce({ cursor: 'b', events: [], markKinds: ['schedule'] });
    await act(async () => hub.connect());
    await waitFor(() => expect(activityStore.markKinds.peek()).toContain('schedule'));
    await act(async () => interrupted.reject(new Error('Interrupted')));
    await waitFor(() => expect(apply).toHaveBeenLastCalledWith('after reconnect'));
    expect(read).toHaveBeenCalledTimes(3);
  });
});
