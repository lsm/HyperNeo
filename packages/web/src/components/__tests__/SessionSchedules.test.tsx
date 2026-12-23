import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionScheduleView } from '@hyperneo/shared/types/session-schedule';
import { SessionSchedules } from '../SessionSchedules.tsx';
import { activityStore } from '../../lib/activity-store.ts';
import { connectionState } from '../../lib/state.ts';
import { locale } from '../../lib/i18n/index.ts';

const request = vi.hoisted(() => vi.fn());
vi.mock('../../lib/connection-manager.ts', () => ({
  connectionManager: { getHub: async () => ({ request }) },
}));
const row: SessionScheduleView = {
  id: 's1',
  target: { adapter: 'hyperneo', id: 'root' },
  sourceKind: 'goal',
  sourceId: 'g1',
  sourceLabel: 'Ship guide',
  note: null,
  cadence: { kind: 'every', everyMs: 3600000 },
  nudgeEvery: 4,
  dueCount: 2,
  status: 'active',
  nextRunAt: 1792580400000,
  pendingJobId: 'job',
  factsDigest: null,
  lastRunAt: 1792576800000,
  lastOutcome: 'skipped_busy',
  lastSkipReason: 'busy',
  lastMessageId: null,
  createdBySession: 'root',
  createdAt: 1792570000000,
  updatedAt: 1792576800000,
};
let rows: SessionScheduleView[];
const originalConnection = connectionState.value;
const originalLocale = locale.value;
beforeEach(() => {
  connectionState.value = 'connected';
  locale.value = 'en';
  rows = [{ ...row }];
  request.mockReset().mockImplementation(async (_method, { name, input }) => {
    if (name === 'schedule.session.list') return { ok: true, schedules: rows };
    if (name === 'schedule.session.runs') return { ok: true, runs: [] };
    if (name === 'goal.journal.list') return { accepted: true, entries: [] };
    if (name === 'goal.session.get')
      return {
        accepted: true,
        goal: {
          title: 'Ship guide',
          metrics: {},
          nextSteps: [],
          worksNote: null,
          mandateRef: null,
          description: 'Publish for adopters.',
          doneTest: 'Guide is public',
        },
      };
    rows = rows.map((item) =>
      item.id === input.scheduleId
        ? {
            ...item,
            status: name.endsWith('pause') ? 'paused' : 'active',
          }
        : item
    );
    return { ok: true };
  });
});
afterEach(() => {
  cleanup();
  connectionState.value = originalConnection;
  locale.value = originalLocale;
});
async function open() {
  await screen.findByText('Ship guide');
}

describe('SessionSchedules', () => {
  it.each([true, false])(
    'edits only the displayed revision in the original zone (daily=%s)',
    async (daily) => {
      const zone = 'Asia/Tokyo';
      const at = new Date(2035, 5, 1, 9, 30, 15).getTime();
      const cadence = daily
        ? { kind: 'cron', cron: '15 9 * * *', timezone: zone }
        : { kind: 'once', at };
      const reminder = {
        ...row,
        sourceKind: 'direct_reminder',
        note: 'Original note',
        cadence,
        nextRunAt: at,
      };
      const edit = { scheduleId: row.id, updatedAt: row.updatedAt, pendingJobId: row.pendingJobId };
      const saves: unknown[] = [];
      let issued: unknown;
      request.mockImplementation(async (_method, { name, input }) => {
        if (name === 'schedule.session.list')
          return { ok: true, scope: 'owner', schedules: [reminder] };
        if (name === 'schedule.session.runs') return { ok: true, runs: [] };
        if (name === 'schedule.reminder.preview') {
          issued = {
            ...input,
            title: 'Updated',
            dates: daily ? [at, at + 86400000] : [at],
            proof: 'issued',
          };
          return { ok: true, preview: issued };
        }
        saves.push(input);
        return { ok: true, created: false, schedule: reminder };
      });
      render(<SessionSchedules sessionId="neo:current" inline />);
      fireEvent.click(await screen.findByRole('button', { name: 'Run history for Ship guide' }));
      expect(await screen.findByText('Original note')).toBeTruthy();
      fireEvent.click(await screen.findByRole('button', { name: 'Edit reminder' }));
      const field = screen.getByLabelText('Reminder text') as HTMLTextAreaElement;
      expect(field.value).toBe('Original note');
      expect((screen.getByLabelText('When') as HTMLInputElement).value).toBe(
        daily ? '09:15' : '2035-06-01T09:30'
      );
      fireEvent.input(field, { target: { value: 'Updated' } });
      if (daily) fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Save changes' }));
      await waitFor(() => expect(saves).toHaveLength(1));
      expect(issued).toMatchObject({ owner: 'neo:current', note: 'Updated', cadence, edit });
      await waitFor(() => expect(saves).toEqual([{ preview: issued, confirmRecurring: daily }]));
      expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    }
  );

  it('cannot save an edit when a server previews a new reminder instead', async () => {
    const at = Date.now() + 3600000;
    const reminder = {
      ...row,
      sourceKind: 'direct_reminder',
      note: 'Original',
      cadence: { kind: 'once', at },
      nextRunAt: at,
    };
    request.mockImplementation(async (_method, { name, input }) => {
      if (name === 'schedule.session.list')
        return { ok: true, scope: 'owner', schedules: [reminder] };
      if (name === 'schedule.session.runs') return { ok: true, runs: [] };
      return { ok: true, preview: { ...input, edit: undefined, title: 'Original', dates: [at] } };
    });
    render(<SessionSchedules sessionId="neo:current" inline />);
    fireEvent.click(await screen.findByRole('button', { name: 'Run history for Ship guide' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit reminder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(request.mock.calls.some(([, op]) => op.name === 'schedule.reminder.save')).toBe(false);
  });
  it('requires explicit confirmation even for a single scheduled task', async () => {
    const saves: unknown[] = [];
    request.mockImplementation(async (_method, { name, input }) => {
      if (name === 'schedule.session.list') return { ok: true, scope: 'owner', schedules: [] };
      if (name === 'schedule.reminder.preview')
        return { ok: true, preview: { ...input, title: 'Write report', dates: [1000] } };
      saves.push(input);
      return { ok: true, created: false, schedule: row };
    });
    render(<SessionSchedules sessionId="neo:current" inline />);
    fireEvent.click(await screen.findByRole('button', { name: 'New reminder or task' }));
    fireEvent.click(screen.getByLabelText('Task'));
    fireEvent.input(screen.getByLabelText('Task instructions'), {
      target: { value: 'Write report' },
    });
    fireEvent.input(screen.getByLabelText('When'), { target: { value: '2035-06-01T09:15' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    const save = await screen.findByRole('button', { name: 'Schedule task' });
    expect(saves).toHaveLength(0);
    fireEvent.click(save);
    await waitFor(() =>
      expect(saves).toMatchObject([
        { preview: { task: true }, confirmTask: true, confirmRecurring: false },
      ])
    );
  });

  it('opens the existing Matter from its scheduled task title', async () => {
    rows = [{ ...row, sourceKind: 'scheduled_task', matterId: 'scheduled-matter' }];
    const onMatter = vi.fn();
    render(<SessionSchedules sessionId="neo:root" inline onMatter={onMatter} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Ship guide' }));
    expect(onMatter).toHaveBeenCalledWith('scheduled-matter');
  });

  it.each([false, true])(
    'only asks for daily confirmation and retries the same issued reminder (daily=%s)',
    async (daily) => {
      const saves: unknown[] = [];
      let issued: unknown;
      request.mockImplementation(async (_method, { name, input }) => {
        if (name === 'schedule.session.list') return { ok: true, scope: 'owner', schedules: [] };
        if (name === 'schedule.reminder.preview') {
          issued = {
            ...input,
            title: 'Call home',
            proof: 'server',
            dates: daily ? [1000, 2000] : [1000],
          };
          return { ok: true, preview: issued };
        }
        if (name === 'schedule.reminder.save') {
          saves.push(input);
          if (saves.length === 1) throw new Error('lost response');
          return { ok: true, created: false, schedule: row };
        }
        throw new Error(name);
      });
      render(<SessionSchedules sessionId="neo:current" inline />);
      fireEvent.click(await screen.findByRole('button', { name: 'New reminder or task' }));
      fireEvent.input(screen.getByLabelText('Reminder text'), { target: { value: 'Call home' } });
      if (daily) fireEvent.click(screen.getByLabelText('Daily'));
      fireEvent.input(screen.getByLabelText('When'), {
        target: { value: daily ? '09:15' : '2035-06-01T09:15' },
      });
      if (daily) fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
      const name = daily ? 'Save daily reminder' : 'Save reminder';
      const save = await screen.findByRole('button', { name });
      if (!daily) {
        fireEvent.click(save);
        await screen.findByRole('alert');
      }
      expect(issued).toMatchObject({
        owner: 'neo:current',
        note: 'Call home',
        cadence: daily
          ? { kind: 'cron', cron: '15 9 * * *' }
          : { kind: 'once', at: new Date(2035, 5, 1, 9, 15).getTime() },
      });
      expect(screen.getByText('Call home')).toBeTruthy();
      act(() => {
        connectionState.value = 'disconnected';
      });
      expect(save.hasAttribute('disabled')).toBe(true);
      fireEvent.submit(save.closest('form')!);
      expect(saves).toHaveLength(daily ? 0 : 1);
      act(() => {
        connectionState.value = 'connected';
      });
      await waitFor(() => expect(save.hasAttribute('disabled')).toBe(false));
      if (daily) {
        fireEvent.click(save);
        await screen.findByRole('alert');
      }
      fireEvent.click(save);
      await screen.findByRole('button', { name: 'New reminder or task' });
      expect(saves).toEqual(Array(2).fill({ preview: issued, confirmRecurring: daily }));
    }
  );

  it('undo ends only the newly saved revision and stays disabled offline', async () => {
    const saved = {
      ...row,
      sourceKind: 'direct_reminder',
      sourceLabel: 'Call home',
      lastRunAt: null,
    };
    const ends: unknown[] = [];
    rows = [];
    request.mockImplementation(async (_method, { name, input }) => {
      if (name === 'schedule.session.list') return { ok: true, scope: 'owner', schedules: rows };
      if (name === 'schedule.reminder.preview')
        return { ok: true, preview: { ...input, title: input.note, dates: [1000] } };
      if (name === 'schedule.reminder.save') {
        rows = [saved];
        return { ok: true, created: true, schedule: saved };
      }
      if (name === 'schedule.reminder.end') {
        ends.push(input);
        rows = [{ ...saved, status: 'done', pendingJobId: null }];
        return { ok: true };
      }
      throw new Error(name);
    });
    render(<SessionSchedules sessionId="neo:current" inline />);
    fireEvent.click(await screen.findByRole('button', { name: 'New reminder or task' }));
    fireEvent.input(screen.getByLabelText('Reminder text'), { target: { value: 'Call home' } });
    fireEvent.input(screen.getByLabelText('When'), { target: { value: '2035-06-01T09:15' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save reminder' }));
    const undo = await screen.findByRole('button', { name: 'Undo' });
    act(() => {
      connectionState.value = 'disconnected';
    });
    expect(undo.hasAttribute('disabled')).toBe(true);
    fireEvent.click(undo);
    expect(ends).toEqual([]);
    act(() => {
      connectionState.value = 'connected';
    });
    await waitFor(() => expect(undo.hasAttribute('disabled')).toBe(false));
    fireEvent.click(undo);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull());
    expect(ends).toEqual([
      { scheduleId: saved.id, updatedAt: saved.updatedAt, pendingJobId: saved.pendingJobId },
    ]);
  });

  it('keeps target-only lists read-only for reminder creation', async () => {
    render(<SessionSchedules sessionId="neo:current" inline />);
    await open();
    expect(screen.queryByRole('button', { name: 'New reminder or task' })).toBeNull();
  });

  it.each([true, false])(
    'keeps cached rows read-only until reconnect succeeds (inline %s)',
    async (inline) => {
      render(<SessionSchedules sessionId="root" inline={inline} />);
      await open();
      const pause = () => screen.getByRole('button', { name: 'Pause' });
      expect(pause().hasAttribute('disabled')).toBe(false);
      let stale!: () => void;
      request.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            stale = () => resolve({ ok: true, schedules: [] });
          })
      );
      fireEvent(window, new Event('focus'));
      await waitFor(() => expect(stale).toBeTypeOf('function'));
      act(() => {
        connectionState.value = 'disconnected';
      });
      await screen.findByText(/Offline/);
      expect(pause().hasAttribute('disabled')).toBe(true);
      fireEvent.click(pause());
      expect(request).toHaveBeenCalledTimes(2);
      request.mockRejectedValueOnce(new Error('Read unavailable'));
      act(() => {
        connectionState.value = 'connected';
      });
      await screen.findByText(/Read unavailable/);
      await act(async () => stale());
      expect(pause().hasAttribute('disabled')).toBe(true);
      rows = [{ ...row, sourceLabel: 'Updated' }];
      fireEvent.click(screen.getByRole('button', { name: 'Refresh schedules' }));
      await screen.findByText('Updated');
      expect(pause().hasAttribute('disabled')).toBe(false);
      expect(screen.queryByText(/Offline/)).toBeNull();
    }
  );

  it('discards overdue confirmation across a disconnect', async () => {
    const at = Date.now() - 1000;
    rows = [{ ...row, status: 'paused', sourceKind: 'reminder', cadence: { kind: 'once', at } }];
    render(<SessionSchedules sessionId="root" />);
    await open();
    request.mockResolvedValueOnce({ ok: false, reason: 'overdue', overdueAt: at });
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await screen.findByRole('dialog');
    act(() => {
      connectionState.value = 'reconnecting';
    });
    await screen.findByText(/Offline/);
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => {
      connectionState.value = 'connected';
    });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Resume' }).hasAttribute('disabled')).toBe(false)
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(
      request.mock.calls.filter(([, input]) => input.name === 'schedule.session.resume')
    ).toHaveLength(1);
  });

  it('resets the following midnight when tomorrow starts with a clock gap', async () => {
    vi.stubEnv('TZ', 'America/Santiago');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(new Date(2024, 8, 7, 12).getTime());
    try {
      rows = [{ ...row, lastOutcome: null, nextRunAt: new Date(2024, 8, 9, 0, 30).getTime() }];
      render(<SessionSchedules sessionId="root" inline />);
      await open();
      expect(screen.getByRole('heading', { name: 'Later · 1' })).toBeTruthy();
    } finally {
      clock.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('keeps unresolved outcomes visible and folds settled groups in local day order', async () => {
    const day = new Date(2026, 2, 8);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(day.getTime());
    const make = (id: string, date: number, hour: number): SessionScheduleView => ({
      ...row,
      id,
      sourceLabel: id,
      lastOutcome: null,
      lastSkipReason: null,
      nextRunAt: new Date(2026, 2, date, hour).getTime(),
    });
    try {
      rows = [
        make('Afternoon', 8, 14),
        make('Next week', 15, 9),
        make('Morning', 8, 9),
        make('Midnight', 9, 0),
        { ...row, id: 'waiting' },
        { ...make('Settled', 7, 9), status: 'done', lastOutcome: 'fired' },
        {
          ...make('Unconfirmed', 7, 9),
          status: 'done',
          lastOutcome: 'skipped_delivery_unconfirmed',
        },
        { ...make('On hold', 7, 9), status: 'paused' },
      ];
      const { container } = render(<SessionSchedules sessionId="root" inline />);
      await open();
      const visible = () =>
        Array.from(container.querySelectorAll('[data-schedule]'), (el) =>
          el.getAttribute('data-schedule')
        );
      expect(visible()).toEqual([
        'Unconfirmed',
        'waiting',
        'Morning',
        'Afternoon',
        'Midnight',
        'Next week',
      ]);
      expect(screen.getByRole('heading', { name: 'Today · 2' })).toBeTruthy();
      expect(screen.getByRole('heading', { name: 'Tomorrow · 1' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Run history for Unconfirmed' }));
      await screen.findByRole('region', { name: 'Run history' });
      rows = rows.map((item) =>
        item.id === 'Morning' ? { ...item, sourceLabel: 'Updated' } : item
      );
      fireEvent(window, new Event('focus'));
      await screen.findByText('Updated');
      expect(screen.queryByText('Settled')).toBeNull();
      const paused = screen.getByRole('button', { name: 'Paused · 1' });
      fireEvent.click(paused);
      expect(visible().at(-1)).toBe('On hold');
      fireEvent.click(paused);
      fireEvent.click(screen.getByRole('button', { name: 'Finished · 1' }));
      expect(visible().at(-1)).toBe('Settled');
    } finally {
      clock.mockRestore();
    }
  });

  it('reads only this session and folds cadence, next/last run, reason and quiet facts', async () => {
    const { container } = render(<SessionSchedules sessionId="root" />);
    await open();
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'schedule.session.list',
      input: { target: { adapter: 'hyperneo', id: 'root' } },
    });
    expect(screen.getByText('Hourly')).toBeTruthy();
    expect(screen.queryByText(/Nudge/)).toBeNull();
    expect(screen.getByText(/Skipped · Session busy/)).toBeTruthy();
    expect([...container.querySelectorAll('time')].map((time) => time.dateTime)).toEqual([
      new Date(row.nextRunAt!).toISOString(),
      new Date(row.lastRunAt!).toISOString(),
    ]);
  });
  it('reports a direct notification as recorded in both the summary and history', async () => {
    const at = row.lastRunAt!;
    rows = [
      {
        ...row,
        sourceKind: 'direct_reminder',
        dueCount: 0,
        lastOutcome: 'fired',
        lastSkipReason: null,
      },
    ];
    request
      .mockResolvedValueOnce({ ok: true, scope: 'owner', schedules: rows })
      .mockResolvedValueOnce({
        ok: true,
        runs: [
          { periodAt: at, firedAt: at, dueAt: at, outcome: 'fired', skipReason: null },
          { periodAt: at, firedAt: at - 1, dueAt: at, outcome: 'skipped_busy', skipReason: 'busy' },
        ],
      });
    render(<SessionSchedules sessionId="root" inline />);
    const summary = await screen.findByRole('button', { name: 'Run history for Ship guide' });
    expect(screen.getByText(/^Reminder ·/)).toBeTruthy();
    expect(summary.textContent).toContain('Recorded in chat');
    fireEvent.click(summary);
    const history = await screen.findByRole('region', { name: 'Run history' });
    fireEvent.click(await within(history).findByRole('button', { name: /Recorded in chat/ }));
    expect(history.textContent).toContain('Session busy');
    expect(screen.queryByText(/Delivered/)).toBeNull();
  });
  it('shows exact and bounded missed counts only for runs that recorded them', async () => {
    const at = row.lastRunAt!;
    const fired = { dueAt: at, outcome: 'fired', skipReason: null };
    request
      .mockResolvedValueOnce({
        ok: true,
        scope: 'owner',
        schedules: [{ ...row, sourceKind: 'direct_reminder' }],
      })
      .mockResolvedValueOnce({
        ok: true,
        runs: [
          { ...fired, firedAt: at + 300000, missed: { count: 3, atLeast: false } },
          { ...fired, firedAt: at + 200000, missed: { count: 100, atLeast: true } },
          { ...fired, firedAt: at + 100000 },
        ],
      });
    render(<SessionSchedules sessionId="root" inline />);
    fireEvent.click(await screen.findByRole('button', { name: 'Run history for Ship guide' }));
    const history = await screen.findByRole('region', { name: 'Run history' });
    expect(await within(history).findByText('Missed runs · 3')).toBeTruthy();
    expect(within(history).getByText('Missed runs · 100+')).toBeTruthy();
    expect(within(history).getAllByText(/Missed runs/)).toHaveLength(2);
  });
  it('folds only attempts with the same recorded period under the newest result', async () => {
    const at = 1792576800000;
    const retry = at + 60000;
    const busy = { firedAt: at, dueAt: at, outcome: 'skipped_busy', skipReason: 'busy' };
    const delivered = { firedAt: retry, dueAt: retry, outcome: 'fired', skipReason: null };
    request
      .mockResolvedValueOnce({ ok: true, scope: 'owner', schedules: rows })
      .mockResolvedValueOnce({
        ok: true,
        runs: [
          { ...delivered, periodAt: at },
          busy,
          { ...busy, periodAt: at },
          { ...busy, periodAt: at - 60000 },
          busy,
        ],
      });
    render(<SessionSchedules sessionId="root" inline />);
    fireEvent.click(await screen.findByRole('button', { name: 'Run history for Ship guide' }));
    const history = await screen.findByRole('region', { name: 'Run history' });
    await waitFor(() => expect(history.querySelector('button[aria-expanded]')).toBeTruthy());
    expect(history.querySelector('ol')!.children).toHaveLength(4);
    expect(history.querySelectorAll('button[aria-expanded]')).toHaveLength(1);
    const summary = history.querySelector('button[aria-expanded]')!;
    expect(summary.getAttribute('aria-expanded')).toBe('false');
    expect(history.querySelector('ol ol')).toBeNull();
    expect(summary.textContent).toContain('Delivered');
    expect(summary.textContent).not.toContain('Session busy');
    expect([...summary.querySelectorAll('time')].map((time) => time.dateTime)).toEqual([
      new Date(retry).toISOString(),
      new Date(at).toISOString(),
    ]);
    fireEvent.click(summary);
    expect(summary.getAttribute('aria-expanded')).toBe('true');
    expect(history.querySelector('ol ol')!.textContent).toContain('Session busy');
  });

  it('discards end confirmation on disconnect', async () => {
    request.mockResolvedValueOnce({
      ok: true,
      scope: 'owner',
      schedules: [{ ...row, sourceKind: 'direct_reminder' }],
    });
    render(<SessionSchedules sessionId="neo:root" inline />);
    fireEvent.click(await screen.findByRole('button', { name: 'Run history for Ship guide' }));
    fireEvent.click(screen.getByRole('button', { name: 'End reminder' }));
    await screen.findByRole('dialog');
    act(() => {
      connectionState.value = 'reconnecting';
    });
    await screen.findByText(/Offline/);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'End reminder' }).hasAttribute('disabled')).toBe(
      true
    );
    expect(request.mock.calls.some(([, op]) => op.name === 'schedule.reminder.end')).toBe(false);
  });

  it('records only the previewed reminder slot and drops stale confirmations', async () => {
    const periodAt = Date.now() + 3600000;
    const current = { ...row, sourceKind: 'direct_reminder', nextRunAt: periodAt };
    const calls: unknown[] = [];
    let release!: () => void;
    const preview = new Promise<void>((resolve) => {
      release = resolve;
    });
    const other = { ...row, id: 'other', sourceLabel: 'Unrelated plan' };
    request.mockImplementation(async (_method, { name, input }) => {
      if (name === 'schedule.session.list')
        return { ok: true, scope: 'owner', schedules: [{ ...current }, { ...other }] };
      if (name === 'schedule.session.runs') return { ok: true, runs: [] };
      if (name !== 'schedule.reminder.run') throw new Error(name);
      calls.push(input);
      await preview;
      return { ok: true, periodAt, recorded: input.confirmPeriodAt === periodAt };
    });
    render(<SessionSchedules sessionId="neo:root" inline />);
    fireEvent.click(await screen.findByRole('button', { name: 'Run history for Ship guide' }));
    const run = () => fireEvent.click(screen.getByRole('button', { name: 'Remind now' }));
    run();
    await waitFor(() => expect(calls).toHaveLength(1));
    other.sourceLabel = 'Changed elsewhere';
    fireEvent(window, new Event('focus'));
    await screen.findByText('Changed elsewhere');
    release();
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('instead of');
    expect(calls).toEqual([{ scheduleId: row.id, updatedAt: row.updatedAt, pendingJobId: 'job' }]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls).toHaveLength(1);
    run();
    await screen.findByRole('dialog');
    current.pendingJobId = 'replaced';
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls).toHaveLength(2);
    run();
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remind now' })
    );
    await waitFor(() => expect(calls).toHaveLength(4));
    expect(calls[3]).toEqual({
      scheduleId: row.id,
      updatedAt: row.updatedAt,
      pendingJobId: 'replaced',
      confirmPeriodAt: periodAt,
    });
  });
  it('does not confirm a different occurrence returned by a stale preview', async () => {
    const periodAt = Date.now() + 3600000;
    request.mockImplementation(async (_method, { name }) => {
      if (name === 'schedule.session.list')
        return {
          ok: true,
          scope: 'owner',
          schedules: [{ ...row, sourceKind: 'direct_reminder', nextRunAt: periodAt }],
        };
      if (name === 'schedule.session.runs') return { ok: true, runs: [] };
      if (name === 'schedule.reminder.run')
        return { ok: true, recorded: false, periodAt: periodAt + 1 };
      throw new Error(name);
    });
    render(<SessionSchedules sessionId="neo:root" inline />);
    fireEvent.click(await screen.findByRole('button', { name: 'Run history for Ship guide' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remind now' }));
    await screen.findByText(/Refresh to see the current reminder/);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('ends only the confirmed revision and keeps its history available', async () => {
    const reminder = { ...row, sourceKind: 'reminder', createdBySession: 'neo:root' };
    let current = reminder;
    request.mockImplementation(async (_method, { name }) => {
      if (name === 'schedule.session.list')
        return { ok: true, scope: 'owner', schedules: [current] };
      if (name === 'schedule.session.runs') return { ok: true, runs: [] };
      if (name === 'schedule.reminder.end') {
        current = { ...current, status: 'done', nextRunAt: null, pendingJobId: null };
        return { ok: true, schedule: current };
      }
      throw new Error(name);
    });
    render(<SessionSchedules sessionId="neo:root" inline />);
    const history = 'Run history for Ship guide';
    fireEvent.click(await screen.findByRole('button', { name: history }));
    const end = () => fireEvent.click(screen.getByRole('button', { name: 'End reminder' }));
    const writes = () => request.mock.calls.filter(([, op]) => op.name === 'schedule.reminder.end');
    end();
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Ship guide');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes()).toHaveLength(0);
    end();
    current = { ...current, pendingJobId: 'new-job', updatedAt: current.updatedAt + 1 };
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes()).toHaveLength(0);
    end();
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'End reminder' })
    );
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0][1].input).toEqual({
      scheduleId: row.id,
      updatedAt: row.updatedAt + 1,
      pendingJobId: 'new-job',
    });
    await screen.findByText('Finished · 1');
    expect(screen.getByRole('button', { name: history })).toBeTruthy();
    expect(screen.queryByText('End reminder')).toBeNull();
  });

  it.each([
    ['target', 'reminder'],
    ['owner', 'goal'],
  ])('hides end for %s scope and %s rows', async (scope, sourceKind) => {
    request.mockResolvedValueOnce({ ok: true, scope, schedules: [{ ...row, sourceKind }] });
    render(<SessionSchedules sessionId="neo:root" inline />);
    fireEvent.click(await screen.findByRole('button', { name: 'Run history for Ship guide' }));
    expect(screen.queryByText('End reminder')).toBeNull();
  });

  it('refreshes delegated reminders in the work tab when the owner changes', async () => {
    const subscribe = vi.spyOn(activityStore, 'subscribe');
    try {
      const remote = { adapter: 'hyperneo', id: 'worker', daemon: 'remote' };
      const reminder = {
        ...row,
        target: remote,
        sourceKind: 'reminder',
        sourceLabel: 'Daily report',
      };
      request
        .mockResolvedValueOnce({ ok: true, scope: 'owner', schedules: [reminder] })
        .mockResolvedValueOnce({ ok: true, scope: 'owner', schedules: [] });
      const { container } = render(<SessionSchedules sessionId="neo:root" inline />);
      await screen.findByText('Daily report');
      expect(screen.queryByText('Pause')).toBeNull();
      expect(request).toHaveBeenCalledWith('operation.invoke', {
        name: 'schedule.session.list',
        input: { target: { adapter: 'hyperneo', id: 'neo:root' }, scope: 'owner' },
      });
      expect(screen.queryByText(/Only reminders/)).toBeNull();
      const notify = subscribe.mock.calls.at(-1)![0];
      const changed = (ownerSessionId: string) =>
        notify({
          kind: 'marks',
          marks: [
            { kind: 'schedule.changed', at: 1, target: remote, scheduleId: row.id, ownerSessionId },
          ],
        });
      await act(async () => changed('neo:other'));
      expect(request).toHaveBeenCalledTimes(1);
      await act(async () => changed('neo:root'));
      await waitFor(() => expect(container.querySelector('[data-schedule]')).toBeNull());
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      subscribe.mockRestore();
    }
  });

  it('labels target-only results from an older server and clears the notice on upgrade', async () => {
    render(<SessionSchedules sessionId="neo:root" inline />);
    await screen.findByText('Only reminders sent to this conversation are shown.');
    request.mockResolvedValueOnce({ ok: true, scope: 'owner', schedules: rows });
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(screen.queryByText(/Only reminders/)).toBeNull());
  });

  it.each([true, false])(
    'confirms an overdue one-shot before resuming (inline %s)',
    async (inline) => {
      const at = Date.now() + 3600000;
      rows = [
        {
          ...row,
          sourceKind: 'reminder',
          status: 'paused',
          nextRunAt: null,
          cadence: { kind: 'once', at },
        },
      ];
      render(<SessionSchedules sessionId="root" inline={inline} />);
      if (inline) fireEvent.click(await screen.findByRole('button', { name: /Paused · 1/ }));
      await open();
      const resume = () => {
        request.mockResolvedValueOnce({ ok: false, reason: 'overdue', overdueAt: at });
        fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
      };
      const changes = () =>
        request.mock.calls.filter(([, input]) => input.name === 'schedule.session.resume');
      resume();
      const dialog = await screen.findByRole('dialog');
      expect(dialog.textContent).toContain('Ship guide');
      expect(dialog.textContent).toContain('Scheduled for');
      expect(dialog.textContent).toContain('Now');
      expect(changes()).toHaveLength(1);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(changes()).toHaveLength(1);
      resume();
      const modal = await screen.findByRole('dialog');
      const submit = within(modal).getByRole('button', { name: 'Resume' });
      let complete!: () => void;
      request.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = () => resolve({ ok: true, schedules: rows });
          })
      );
      fireEvent(window, new Event('focus'));
      await waitFor(() => {
        expect(complete).toBeTypeOf('function');
        expect(submit.hasAttribute('disabled')).toBe(true);
      });
      expect(changes()).toHaveLength(2);
      complete();
      const confirm = await within(modal).findByRole('button', { name: 'Resume' });
      expect(confirm.hasAttribute('disabled')).toBe(false);
      fireEvent.click(confirm);
      await waitFor(() => expect(changes()).toHaveLength(3));
      expect(changes()[0][1].input).toEqual({ scheduleId: row.id });
      expect(changes()[2][1].input).toEqual({ scheduleId: row.id, confirmOverdueAt: at });
    }
  );

  it('resumes a future one-shot without asking to send it now', async () => {
    rows = [
      {
        ...row,
        sourceKind: 'reminder',
        status: 'paused',
        nextRunAt: null,
        cadence: { kind: 'once', at: Date.now() + 3600000 },
      },
    ];
    render(<SessionSchedules sessionId="root" inline />);
    fireEvent.click(await screen.findByRole('button', { name: /Paused · 1/ }));
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await screen.findByRole('button', { name: 'Pause' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'schedule.session.resume',
      input: { scheduleId: row.id },
    });
  });

  it('pauses/resumes through the operations and re-reads the facts', async () => {
    render(<SessionSchedules sessionId="root" />);
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    await screen.findByRole('button', { name: 'Resume' });
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'schedule.session.pause',
      input: { scheduleId: 's1' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await screen.findByRole('button', { name: 'Pause' });
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'schedule.session.resume',
      input: { scheduleId: 's1' },
    });
  });
  it('shows cron timezone, reminder label, unknown source fallback and terminal status', async () => {
    rows = [
      {
        ...row,
        sourceKind: 'reminder',
        sourceLabel: 'Check release',
        status: 'done',
        cadence: { kind: 'cron', cron: '0 9 * * *', timezone: 'Asia/Shanghai' },
        nextRunAt: null,
        lastOutcome: 'target_gone',
        lastSkipReason: null,
      },
      { ...row, id: 's2', sourceKind: 'other', sourceLabel: null, lastRunAt: null },
    ];
    render(<SessionSchedules sessionId="root" />);
    await screen.findByText('Check release');
    expect(screen.getByText('0 9 * * * · Asia/Shanghai')).toBeTruthy();
    expect(screen.getByText('Source unavailable')).toBeTruthy();
    expect(screen.getByText(/Session closed/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
  });
  it('shows a one-shot time once unless the retry differs from the original slot', async () => {
    const at = row.nextRunAt!;
    const once = { ...row, cadence: { kind: 'once' as const, at }, lastRunAt: null };
    rows = [once, { ...once, id: 'retry', sourceLabel: 'Retry', nextRunAt: at + 60000 }];
    const { container } = render(<SessionSchedules sessionId="root" inline />);
    await open();
    expect(container.querySelectorAll('[data-schedule="s1"] time')).toHaveLength(1);
    expect(container.querySelectorAll('[data-schedule="retry"] time')).toHaveLength(2);
  });

  it('shows a one-shot reminder as once at its time', async () => {
    rows = [
      {
        ...row,
        sourceKind: 'reminder',
        sourceLabel: 'Call the venue',
        cadence: { kind: 'once', at: 1792580400000 },
      },
    ];
    render(<SessionSchedules sessionId="root" />);
    await screen.findByText('Call the venue');
    expect(screen.getByText(/^Once:/)).toBeTruthy();
  });
  it.each([
    ['en', 'Daily limit reached'],
    ['zh-Hans', '已达每日上限'],
  ] as const)('labels a daily-limit skip in %s', async (language, label) => {
    locale.value = language;
    rows = [{ ...row, lastOutcome: 'skipped_budget', lastSkipReason: 'budget' }];
    render(<SessionSchedules sessionId="root" />);
    expect(await screen.findByText(new RegExp(label))).toBeTruthy();
    expect(screen.queryByText(/budget/)).toBeNull();
  });
  it('keeps refused mutations visible and allows a fresh read without changing status', async () => {
    render(<SessionSchedules sessionId="root" />);
    await open();
    request.mockImplementation(async (_method, { name }) =>
      name === 'schedule.session.list'
        ? { ok: true, schedules: rows }
        : { ok: false, reason: 'busy: the schedule is firing; try again.' }
    );
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect((await screen.findByRole('alert')).textContent).toContain(
      'busy: the schedule is firing'
    );
    expect(screen.getByRole('button', { name: 'Pause' }).hasAttribute('disabled')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh schedules' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
  it('ignores a previous session response after navigation and refreshes on focus', async () => {
    let complete!: (value: unknown) => void;
    request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        })
    );
    const { rerender } = render(<SessionSchedules sessionId="old" />);
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    rerender(<SessionSchedules sessionId="new" />);
    await screen.findByText('Ship guide');
    complete({ ok: true, schedules: [{ ...row, sourceLabel: 'Stale title' }] });
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(3));
    expect(screen.queryByText('Stale title')).toBeNull();
  });
  it('does not mutate read-only sessions and handles empty and failed reads', async () => {
    const { rerender } = render(<SessionSchedules sessionId="root" readonly />);
    await open();
    expect(screen.getByRole('button', { name: 'Pause' }).hasAttribute('disabled')).toBe(true);
    rows = [];
    fireEvent.click(screen.getByRole('button', { name: 'Refresh schedules' }));
    await screen.findByText('No schedules');
    request.mockRejectedValue(new Error('Connection lost'));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh schedules' }));
    await screen.findByText('Connection lost');
    expect(screen.queryByText('No schedules')).toBeNull();
    rerender(<SessionSchedules sessionId={null} />);
    expect(screen.queryByText('Schedules')).toBeNull();
  });
  it('updates run facts on the visible refresh without replacing the list', async () => {
    const hidden = document.hidden;
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    vi.useFakeTimers();
    try {
      const { container } = render(<SessionSchedules sessionId="root" />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      const list = container.querySelector('section')!;
      rows = [{ ...row, dueCount: 0, lastOutcome: 'fired', lastSkipReason: null }];
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30000);
      });
      expect(request).toHaveBeenCalledTimes(2);
      vi.useRealTimers();
      await screen.findByText(/Delivered/);
      expect(screen.queryByText(/Nudge/)).toBeNull();
      expect(container.querySelector('section')).toBe(list);
    } finally {
      vi.useRealTimers();
      Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
    }
  });
  it.each([4, 6])('never promises a forced turn after %s quiet wakes', async (dueCount) => {
    rows = [{ ...row, dueCount }];
    render(<SessionSchedules sessionId="root" />);
    await open();
    expect(screen.queryByText(/Nudge/)).toBeNull();
    expect(rows[0].dueCount).toBe(dueCount);
  });
  it('keeps loading and failed reads visible, then shows an actual empty result', async () => {
    let reject!: (error: Error) => void;
    request.mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        })
    );
    render(<SessionSchedules sessionId="root" />);
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    reject(new Error('Read unavailable'));
    await screen.findByText('Read unavailable');
    rows = [];
    fireEvent.click(screen.getByRole('button', { name: 'Refresh schedules' }));
    await screen.findByText('No schedules');
  });
  it.each([
    ['en', 'Reset — new progress'],
    ['zh-Hans', '有新进展，检查间隔已重置'],
  ] as const)('localizes a progress reset in %s', async (language, label) => {
    locale.value = language;
    rows = [{ ...row, lastOutcome: 'progress', lastSkipReason: null }];
    render(<SessionSchedules sessionId="root" />);
    expect(await screen.findByText(new RegExp(label))).toBeTruthy();
    expect(screen.queryByText('progress')).toBeNull();
  });
  it('localizes the visible strip and controls', async () => {
    locale.value = 'zh-Hans';
    render(<SessionSchedules sessionId="root" />);
    await screen.findByText('Ship guide');
    expect(screen.getByLabelText('定时检查')).toBeTruthy();
    expect(screen.queryByText(/次提醒/)).toBeNull();
    expect(screen.getByRole('button', { name: '暂停', hidden: true })).toBeTruthy();
  });
  it.each([
    ['05 9 * * *', 'Daily 9:05 AM'],
    ['15 17 * * 1-5', 'Mon–Fri 5:15 PM'],
    ['0 9 * * 1,3', 'Custom schedule'],
    ['0 24 * * *', 'Custom schedule'],
  ])('keeps the raw calendar rule %s inside the details', async (cron, label) => {
    rows = [{ ...row, cadence: { kind: 'cron', cron, timezone: 'Asia/Tokyo' } }];
    render(<SessionSchedules sessionId="root" inline />);
    await screen.findByText('Ship guide');
    expect(document.body.textContent).toContain(label + ' · Asia/Tokyo');
    const local = new Intl.DateTimeFormat('en', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
    });
    expect(screen.getByText(local.format(row.nextRunAt!))).toBeTruthy();
    expect(screen.getByText(local.format(row.lastRunAt!))).toBeTruthy();
    expect(document.body.textContent).not.toContain(cron);
    const details = screen.getByRole('button', { name: 'Run history for Ship guide' });
    fireEvent.click(details);
    expect(await screen.findByText(cron)).toBeTruthy();
    fireEvent.click(details);
    expect(document.body.textContent).not.toContain(cron);
  });

  it('builds date formatters once for a long list instead of once per row', async () => {
    rows = Array.from({ length: 200 }, (_, index) => ({
      ...row,
      id: `s${index}`,
      sourceLabel: `Schedule ${index}`,
      cadence:
        index % 2
          ? { kind: 'cron' as const, cron: '30 9 * * *', timezone: 'UTC' }
          : { kind: 'once' as const, at: 1792580400000 + index * 60000 },
    }));
    const perRow = vi.spyOn(Date.prototype, 'toLocaleString');
    const perTime = vi.spyOn(Date.prototype, 'toLocaleTimeString');
    const built = vi.spyOn(Intl, 'DateTimeFormat');
    const { container } = render(<SessionSchedules sessionId="root" inline />);
    await screen.findByText('Schedule 199');
    expect(container.querySelectorAll('[data-schedule]')).toHaveLength(200);
    expect(container.textContent).toContain('Daily 9:30 AM · UTC');
    expect(
      perRow.mock.calls.length + perTime.mock.calls.length + built.mock.calls.length
    ).toBeLessThan(10);
    perRow.mockRestore();
    perTime.mockRestore();
    built.mockRestore();
  });
  it('shows run times in the new time zone when the list opens after a zone change', async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start + 5000);
    try {
      vi.stubEnv('TZ', 'UTC');
      rows = [
        { ...row, nextRunAt: Date.UTC(2026, 9, 20, 12, 0), lastRunAt: null, lastOutcome: null },
      ];
      render(<SessionSchedules sessionId="root" inline />);
      expect(await screen.findByText('Oct 20, 12:00 PM')).toBeTruthy();
      cleanup();
      vi.stubEnv('TZ', 'Asia/Tokyo');
      clock.mockReturnValue(start + 10_000);
      render(<SessionSchedules sessionId="root" inline />);
      expect(await screen.findByText('Oct 20, 09:00 PM')).toBeTruthy();
    } finally {
      vi.unstubAllEnvs();
      clock.mockRestore();
    }
  });
});
