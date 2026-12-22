import type {
  SessionSchedule,
  SessionScheduleListResult,
  SessionScheduleView,
} from '@hyperneo/shared/types/session-schedule';
import type { OperationName } from '@hyperneo/shared/types/operation-names';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { connectionManager } from '../lib/connection-manager.ts';
import { invokeOperation } from '../lib/operations.ts';
import { isMessageKey, locale, t } from '../lib/i18n/index.ts';
import { cachedDateFormat } from '../lib/date-format.ts';
import { connectionState } from '../lib/state.ts';
import { activityStore } from '../lib/activity-store.ts';
import { useActivityRefresh } from '../hooks/useActivityRefresh.ts';
import { useVisibleTick } from '../hooks/useVisibleTick.ts';
import { ConfirmModal } from './ui/ConfirmModal.tsx';
import { ReminderForm } from './ReminderForm.tsx';
import { Button } from './ui/Button.tsx';
import { NeoWorkEmpty } from '../neo/NeoWorkEmpty.tsx';
import { NeoIcon } from '../neo/NeoIcon.tsx';

async function call<T>(name: OperationName, input: unknown): Promise<T> {
  return invokeOperation<T>(await connectionManager.getHub(), name, input);
}
const errorText = (cause: unknown) =>
  cause instanceof Error ? cause.message : t('schedules.failed');
function factLabel(group: string, value: string) {
  const key = `schedules.${group}.${value}`;
  return isMessageKey(key) ? t(key) : value;
}
const formatDate = (at: number | Date, options: Intl.DateTimeFormatOptions) =>
  cachedDateFormat(locale.value, options).format(at);
function RunTime({ at, showZone }: { at: number | null; showZone?: boolean }) {
  return at === null ? (
    <span>{t('schedules.none')}</span>
  ) : (
    <time dateTime={new Date(at).toISOString()}>
      {formatDate(at, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        timeZoneName: showZone ? 'short' : undefined,
      })}
    </time>
  );
}
function everyText(ms: number) {
  const minutes = Math.round(ms / 60000);
  if (minutes % 10080 === 0)
    return minutes === 10080
      ? t('schedules.weekly')
      : t('schedules.everyWeeks', { n: minutes / 10080 });
  if (minutes % 1440 === 0)
    return minutes === 1440
      ? t('schedules.daily')
      : t('schedules.everyDays', { n: minutes / 1440 });
  if (minutes % 60 === 0)
    return minutes === 60 ? t('schedules.hourly') : t('schedules.everyHours', { n: minutes / 60 });
  return t('schedules.every', { minutes });
}
function cadenceText(row: SessionScheduleView, inWorkTab = false) {
  if (inWorkTab && row.cadence.kind === 'once' && row.cadence.at === row.nextRunAt)
    return t('schedules.once');
  if (inWorkTab && row.cadence.kind === 'cron') {
    const { cron, timezone } = row.cadence;
    const clock = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+(\*|1-5)$/.exec(cron.trim());
    if (!clock || Number(clock[1]) > 59 || Number(clock[2]) > 23)
      return t('schedules.custom') + ' · ' + timezone;
    const time = new Date(Date.UTC(2000, 0, 1, Number(clock[2]), Number(clock[1])));
    const display = formatDate(time, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
    const days = clock[3] === '*' ? t('schedules.daily') : t('schedules.weekdays');
    return days + ' ' + display + ' · ' + timezone;
  }
  return row.cadence.kind === 'every' ? (
    everyText(row.cadence.everyMs)
  ) : row.cadence.kind === 'once' ? (
    <>
      {t('schedules.once')}: <RunTime at={row.cadence.at} />
    </>
  ) : (
    `${row.cadence.cron} · ${row.cadence.timezone}`
  );
}

type ScheduleRun = {
  periodAt?: number;
  missed?: { count: number; atLeast: boolean };
  firedAt: number;
  dueAt: number | null;
  outcome: string;
  skipReason: string | null;
};

type RunGroup = { latest: ScheduleRun; earlier: ScheduleRun[] };
type RunReply = { ok: true; runs: ScheduleRun[] } | { ok: false };

function groupAttempts(result: RunReply): RunGroup[] | 'error' {
  if (!result.ok) return 'error';
  const groups: RunGroup[] = [];
  const periods = new Map<number, RunGroup>();
  for (const run of result.runs) {
    const group = run.periodAt == null ? undefined : periods.get(run.periodAt);
    if (group) {
      group.earlier.push(run);
    } else {
      const entry = { latest: run, earlier: [] };
      groups.push(entry);
      if (run.periodAt != null) periods.set(run.periodAt, entry);
    }
  }
  return groups;
}

const readHistory = (superpipe({})('web.schedule.session.runs') as PipelineAPI)
  .input('scheduleId')
  .pipe(
    (scheduleId: string) => call<RunReply>('schedule.session.runs', { scheduleId }),
    'scheduleId',
    'reply'
  )
  .pipe(groupAttempts, 'reply', 'groups')
  .endAsync('groups') as (scheduleId: string) => Promise<RunGroup[] | 'error'>;

function outcomeLabel(sourceKind: string, outcome: string) {
  if (outcome.startsWith('skipped_')) return t('schedules.skipped');
  if (sourceKind === 'direct_reminder' && outcome === 'fired')
    return t('schedules.outcome.recorded');
  return factLabel('outcome', outcome);
}

function Attempt({
  run,
  latest,
  sourceKind,
}: {
  run: ScheduleRun;
  latest?: boolean;
  sourceKind: string;
}) {
  const due = latest ? (run.periodAt ?? run.dueAt) : run.dueAt;
  return (
    <span class="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-2">
      <RunTime at={run.firedAt} />
      <span>
        {outcomeLabel(sourceKind, run.outcome)}
        {run.skipReason && <> · {factLabel('reason', run.skipReason)}</>}
      </span>
      {run.missed && (
        <span class="basis-full text-fg-muted">
          {t(run.missed.atLeast ? 'schedules.missedAtLeast' : 'schedules.missed', {
            count: run.missed.count,
          })}
        </span>
      )}
      {due !== null && due !== run.firedAt && (
        <span class="basis-full text-fg-faint">
          {t('schedules.due')} <RunTime at={due} />
        </span>
      )}
    </span>
  );
}

function PeriodRow({ latest, earlier, sourceKind }: RunGroup & { sourceKind: string }) {
  const [open, setOpen] = useState(false);
  if (!earlier.length)
    return (
      <li>
        <Attempt sourceKind={sourceKind} run={latest} latest />
      </li>
    );
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        class="flex w-full items-center gap-2 rounded-md text-left hover:text-fg"
        onClick={() => setOpen(!open)}
      >
        <Attempt sourceKind={sourceKind} run={latest} latest />
        <NeoIcon name="chevron" class={`!h-4 !w-4 ${open ? '' : 'rotate-180'}`} />
      </button>
      {open && (
        <ol class="mb-2 ml-1 border-l border-line pl-3">
          {earlier.map((run, index) => (
            <li key={`${run.firedAt}:${index}`}>
              <Attempt sourceKind={sourceKind} run={run} />
            </li>
          ))}
        </ol>
      )}
    </li>
  );
}

function ScheduleRunHistory({
  scheduleId,
  version,
  sourceKind,
}: {
  scheduleId: string;
  version: number;
  sourceKind: string;
}) {
  const [state, setState] = useState<RunGroup[] | 'error' | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    void readHistory(scheduleId)
      .then((groups) => {
        if (active) setState(groups);
      })
      .catch(() => {
        if (active) setState('error');
      });
    return () => {
      active = false;
    };
  }, [scheduleId, version, retry]);

  return (
    <section
      aria-label={t('schedules.runHistory')}
      class="mt-3 border-t border-line pt-2 text-xs text-fg-muted"
    >
      <h3 class="font-medium">{t('schedules.runHistory')}</h3>
      {state === null ? (
        <p role="status" class="mt-2">
          {t('schedules.runsLoading')}
        </p>
      ) : state === 'error' ? (
        <p role="alert" class="mt-2">
          {t('schedules.runsFailed')}{' '}
          <button type="button" class="text-accent" onClick={() => setRetry((value) => value + 1)}>
            {t('chat.retry')}
          </button>
        </p>
      ) : state.length === 0 ? (
        <p class="mt-2">{t('schedules.runsEmpty')}</p>
      ) : (
        <ol class="mt-1 divide-y divide-line">
          {state.map((group, index) => (
            <PeriodRow
              key={group.latest.periodAt ?? `attempt:${group.latest.firedAt}:${index}`}
              sourceKind={sourceKind}
              {...group}
            />
          ))}
        </ol>
      )}
    </section>
  );
}

const readSchedules = (superpipe({})('web.schedule.session.list') as PipelineAPI)
  .input(['sessionId', 'owned'])
  .pipe(
    (sessionId: string, owned: boolean) => ({
      target: { adapter: 'hyperneo', id: sessionId },
      ...(owned && { scope: 'owner' }),
    }),
    ['sessionId', 'owned'],
    'request'
  )
  .pipe(
    (request: unknown) => call<SessionScheduleListResult>('schedule.session.list', request),
    'request',
    'result'
  )
  .pipe(
    (result: SessionScheduleListResult, owned: boolean) => {
      if (!result.ok) throw new Error(result.reason);
      return { schedules: result.schedules, targetOnly: owned && result.scope !== 'owner' };
    },
    ['result', 'owned'],
    'view'
  )
  .endAsync('view') as (
  sessionId: string,
  owned: boolean
) => Promise<{
  schedules: SessionScheduleView[];
  targetOnly: boolean;
}>;

type ChangeResult = { ok: boolean; reason?: string };
type Confirmation = { row: SessionScheduleView; at: number | 'end' | { periodAt: number } };

const canEnd = (row: SessionScheduleView) =>
  (row.sourceKind === 'reminder' || row.sourceKind === 'direct_reminder') &&
  (row.status === 'active' || row.status === 'paused');

const canRunEarly = (row: SessionScheduleView, selected = row) =>
  row.id === selected.id &&
  row.updatedAt === selected.updatedAt &&
  row.pendingJobId === selected.pendingJobId &&
  row.nextRunAt === selected.nextRunAt &&
  row.sourceKind === 'direct_reminder' &&
  row.status === 'active' &&
  !!row.pendingJobId &&
  row.nextRunAt !== null &&
  row.nextRunAt > Date.now();

type EarlyReply = ChangeResult & { recorded?: boolean; periodAt?: number };
const runEarly = (superpipe({})('web.schedule.reminder.run') as PipelineAPI)
  .input(['row', 'period'])
  .pipe(
    ({ id, updatedAt, pendingJobId }: SessionScheduleView, confirmPeriodAt?: number) =>
      call<EarlyReply>('schedule.reminder.run', {
        scheduleId: id,
        updatedAt,
        pendingJobId,
        ...(confirmPeriodAt === undefined ? {} : { confirmPeriodAt }),
      }),
    ['row', 'period'],
    'reply'
  )
  .pipe(
    (row: SessionScheduleView, period: number | undefined, reply: EarlyReply) => {
      if (
        !reply.ok ||
        reply.recorded !== (period !== undefined) ||
        reply.periodAt !== row.nextRunAt ||
        (period !== undefined && reply.periodAt !== period)
      )
        return { ok: false, reason: t('schedules.runStale') };
      return period === undefined ? { row, at: { periodAt: reply.periodAt } } : reply;
    },
    ['row', 'period', 'reply'],
    'result'
  )
  .endAsync('result') as (
  row: SessionScheduleView,
  period?: number
) => Promise<ChangeResult | Confirmation>;

const endReminder = (superpipe({})('web.schedule.reminder.end') as PipelineAPI)
  .input(['row'])
  .pipe(
    ({ id, updatedAt, pendingJobId }: SessionScheduleView) => ({
      scheduleId: id,
      updatedAt,
      pendingJobId,
    }),
    'row',
    'request'
  )
  .pipe((input: unknown) => call<ChangeResult>('schedule.reminder.end', input), 'request', 'reply')
  .endAsync('reply') as (row: SessionScheduleView) => Promise<ChangeResult>;

const resumeSchedule = (superpipe({})('web.schedule.session.resume') as PipelineAPI)
  .input(['row', 'confirmed'])
  .pipe(
    (row: SessionScheduleView, confirmed: number | undefined) => ({
      scheduleId: row.id,
      ...(confirmed !== undefined && { confirmOverdueAt: confirmed }),
    }),
    ['row', 'confirmed'],
    'request'
  )
  .pipe(
    (input: unknown) =>
      call<ChangeResult & { overdueAt?: number }>('schedule.session.resume', input),
    'request',
    'reply'
  )
  .pipe(
    (row: SessionScheduleView, reply: ChangeResult & { overdueAt?: number }) =>
      !reply.ok &&
      reply.overdueAt !== undefined &&
      row.cadence.kind === 'once' &&
      row.cadence.at === reply.overdueAt
        ? { row, at: reply.overdueAt }
        : reply,
    ['row', 'reply'],
    'outcome'
  )
  .endAsync('outcome') as (
  row: SessionScheduleView,
  confirmed?: number
) => Promise<ChangeResult | Confirmation>;

const order = ['attention', 'waiting', 'today', 'tomorrow', 'later', 'paused', 'finished'] as const;
type Section = (typeof order)[number];
const unresolved = new Set([
  'skipped_delivery_unconfirmed',
  'target_gone',
  'source_gone',
  'skipped_needs_you',
  'skipped_budget',
  'failed',
  'check_failed',
]);

function statusSection(row: SessionScheduleView) {
  if (row.lastOutcome && unresolved.has(row.lastOutcome)) return 'attention';
  if (row.status === 'done') return 'finished';
  if (row.status === 'paused') return 'paused';
  return null;
}

function scheduleSections(rows: SessionScheduleView[], now: number) {
  const day = new Date(now);
  const midnight = (offset: number) =>
    new Date(day.getFullYear(), day.getMonth(), day.getDate() + offset).getTime();
  const today = midnight(0);
  const tomorrow = midnight(1);
  const later = midnight(2);
  const section = (row: SessionScheduleView): Section => {
    const key = statusSection(row);
    if (key) return key;
    if (row.nextRunAt === null) return 'attention';
    if (row.lastOutcome === 'skipped_busy' || row.nextRunAt < today) return 'waiting';
    return row.nextRunAt < tomorrow ? 'today' : row.nextRunAt < later ? 'tomorrow' : 'later';
  };
  const buckets = new Map<Section, SessionScheduleView[]>();
  for (const row of rows) {
    const key = section(row);
    const items = buckets.get(key);
    if (items) items.push(row);
    else buckets.set(key, [row]);
  }
  return order.flatMap((key) => {
    const items = buckets.get(key);
    if (!items) return [];
    const collapsible = key === 'paused' || key === 'finished';
    items.sort((a, b) =>
      collapsible
        ? (b.lastRunAt ?? 0) - (a.lastRunAt ?? 0)
        : (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity)
    );
    return [{ key, collapsible, items }];
  });
}

function ScheduleStrip({
  sessionId,
  readonly,
  inline,
  renderRuns,
}: {
  sessionId: string;
  readonly?: boolean;
  inline?: boolean;
  renderRuns?: (id: string | null) => ComponentChildren;
}) {
  const owned = !!inline;
  const [targetOnly, setTargetOnly] = useState(false);
  const [rows, setRows] = useState<SessionScheduleView[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [version, setVersion] = useState(0);
  const [created, setCreated] = useState<SessionSchedule | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [history, setHistory] = useState<string | null>(null);
  const row = history ? rows.find((item) => item.id === history) : undefined;
  const back = useRef<HTMLButtonElement>(null);
  const origin = useRef<{
    button: HTMLButtonElement;
    pane: HTMLElement | null;
    top: number;
  } | null>(null);
  useLayoutEffect(() => {
    const saved = origin.current;
    if (!saved) return;
    if (saved.pane) saved.pane.scrollTop = history ? 0 : saved.top;
    if (history) back.current?.focus({ preventScroll: true });
    else {
      saved.button.focus({ preventScroll: true });
      origin.current = null;
    }
  }, [history]);
  const [expanded, setExpanded] = useState<Partial<Record<Section, boolean>>>({});
  const connected = connectionState.value === 'connected';
  const epoch = useRef(0);
  const latest = useRef<SessionScheduleView[]>([]);
  const [fresh, setFresh] = useState(false);
  const locked = readonly || !connected || !fresh || loading || !!busy;
  useEffect(
    () =>
      connectionState.subscribe((state) => {
        if (state === 'connected') return;
        epoch.current++;
        setFresh(false);
        setConfirmation(null);
        setBusy('');
      }),
    []
  );
  useVisibleTick(60_000, owned);
  const refresh = useActivityRefresh({
    kind: 'schedule',
    scope: connected ? String(epoch.current) : 'offline',
    match: (mark) =>
      mark.kind === 'schedule.changed' &&
      ((owned && mark.ownerSessionId === sessionId) ||
        (mark.target.adapter === 'hyperneo' && mark.target.id === sessionId)),
    read: async () => {
      if (!connected) return null;
      setLoading(true);
      setError('');
      return readSchedules(sessionId, owned);
    },
    apply: (result) => {
      if (!result) return;
      const { schedules, targetOnly } = result;
      latest.current = targetOnly ? [] : schedules;
      setFresh(true);
      setTargetOnly(targetOnly);
      setConfirmation((current) =>
        current &&
        schedules.some(
          (item) =>
            item.id === current.row.id &&
            item.updatedAt === current.row.updatedAt &&
            (typeof current.at === 'object'
              ? !targetOnly && canRunEarly(item, current.row)
              : current.at === 'end'
                ? !targetOnly &&
                  canEnd(item) &&
                  item.status === current.row.status &&
                  item.pendingJobId === current.row.pendingJobId
                : item.status === 'paused' &&
                  item.cadence.kind === 'once' &&
                  item.cadence.at === current.at)
        )
          ? current
          : null
      );
      const current = schedules.find((row) => row.id === history);
      if (history && !current) setHistory(null);
      const key = current && statusSection(current);
      if (key === 'paused' || key === 'finished') {
        setExpanded((prev) => ({ ...prev, [key]: true }));
      }
      setRows(schedules);
      setLoading(false);
      setVersion((value) => value + 1);
    },
    onError: (cause) => {
      latest.current = [];
      setFresh(false);
      setError(errorText(cause));
      setLoading(false);
    },
  });
  useVisibleTick(30_000, !activityStore.markKinds.value.includes('schedule'), refresh);
  useEffect(() => {
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [refresh]);
  async function change(row: SessionScheduleView, action?: Confirmation['at'] | 'preview') {
    if (locked || connectionState.peek() !== 'connected') return;
    const started = epoch.current;
    setConfirmation(null);
    setBusy(row.id);
    setError('');
    try {
      const result =
        action === 'preview' || typeof action === 'object'
          ? await runEarly(row, action === 'preview' ? undefined : action.periodAt)
          : action === 'end'
            ? await endReminder(row)
            : row.status === 'active'
              ? await call<ChangeResult>('schedule.session.pause', { scheduleId: row.id })
              : await resumeSchedule(row, action);
      if (started !== epoch.current) return;
      if ('row' in result) {
        if (typeof result.at === 'object' && !latest.current.some((item) => canRunEarly(item, row)))
          throw new Error(t('schedules.runStale'));
        setConfirmation(result);
        return;
      }
      if (!result.ok) throw new Error(result.reason);
      if (typeof action === 'object') return refresh();
      if (action === 'end') {
        setExpanded((prev) => ({ ...prev, finished: true }));
        refresh();
        return;
      }
      if (
        owned &&
        row.status === 'active' &&
        statusSection({ ...row, status: 'paused' }) === 'paused'
      )
        setExpanded((prev) => ({ ...prev, paused: true }));
      if (!activityStore.markKinds.peek().includes('schedule')) refresh();
    } catch (cause) {
      if (started === epoch.current) setError(errorText(cause));
    } finally {
      if (started === epoch.current) setBusy('');
    }
  }
  const undo =
    created &&
    !targetOnly &&
    !readonly &&
    rows.find(
      (item) =>
        item.id === created.id &&
        item.sourceKind === 'direct_reminder' &&
        item.status === 'active' &&
        item.pendingJobId &&
        item.pendingJobId === created.pendingJobId &&
        item.updatedAt === created.updatedAt &&
        item.lastRunAt === null
    );
  const offline = !connected && (
    <p role="status" class="py-2 text-fg-muted">
      {t('schedules.offline')}
    </p>
  );
  const actionLabel =
    typeof confirmation?.at === 'object'
      ? t('schedules.runEarly')
      : confirmation?.at === 'end'
        ? t('schedules.end')
        : t('schedules.resume');
  const prompt = confirmation && !readonly && connected && (
    <ConfirmModal
      isOpen
      title={confirmation.row.sourceLabel ?? actionLabel}
      message={
        typeof confirmation.at === 'object'
          ? t('schedules.runPrompt', {
              time: formatDate(confirmation.at.periodAt, {
                dateStyle: 'medium',
                timeStyle: 'long',
              }),
            })
          : confirmation.at === 'end'
            ? t('schedules.endPrompt')
            : t('schedules.due') +
              ' ' +
              formatDate(confirmation.at, { dateStyle: 'medium', timeStyle: 'short' }) +
              ' → ' +
              t('goals.now')
      }
      cancelText={t('artifact.cancel')}
      confirmText={actionLabel}
      confirmButtonVariant={confirmation.at === 'end' ? 'danger' : 'primary'}
      isLoading={locked}
      onClose={() => setConfirmation(null)}
      onConfirm={() => void change(confirmation.row, confirmation.at)}
    />
  );
  if (inline) {
    const list = (
      <div hidden={!!row}>
        {!readonly && !targetOnly && version > 0 && sessionId.startsWith('neo:') && (
          <ReminderForm
            owner={sessionId}
            disabled={locked}
            onSaved={(saved) => {
              setCreated(saved);
              refresh();
            }}
          />
        )}
        {undo && (
          <div
            role="status"
            class="mb-3 flex items-center justify-between gap-2 rounded-lg bg-surface px-3 py-1"
          >
            <span class="min-w-0 truncate">
              {t('schedules.saved')} · {undo.sourceLabel}
            </span>
            <Button
              size="sm"
              variant="ghost"
              disabled={locked}
              onClick={() => void change(undo, 'end')}
            >
              {t('schedules.undo')}
            </Button>
          </div>
        )}
        {targetOnly && <p class="pb-2 text-xs text-fg-muted">{t('schedules.targetOnly')}</p>}
        {connected && loading && !rows.length && (
          <p role="status" class="py-3 text-fg-muted">
            {t('schedules.loading')}
          </p>
        )}
        {connected && !loading && !error && !rows.length && (
          <NeoWorkEmpty icon="clock" title={t('schedules.empty')} hint={t('schedules.emptyHint')} />
        )}
        {scheduleSections(rows, Date.now()).map(({ key, collapsible, items }) => {
          const open = !collapsible || expanded[key] === true;
          const label = t(`schedules.section.${key}`) + ' · ' + items.length;
          return (
            <section key={key} class="mb-4">
              {collapsible ? (
                <button
                  type="button"
                  aria-expanded={open}
                  class="flex min-h-10 w-full items-center gap-2 text-xs font-medium text-fg-muted hover:text-fg"
                  onClick={() => {
                    if (open && items.some((row) => row.id === history)) setHistory(null);
                    setExpanded((prev) => ({ ...prev, [key]: !open }));
                  }}
                >
                  {label}
                  <NeoIcon name="chevron" class={`!h-3 !w-3 ${open ? '' : 'rotate-180'}`} />
                </button>
              ) : (
                <h3
                  class={`mb-2 text-xs font-medium ${key === 'attention' ? 'text-danger' : 'text-fg-muted'}`}
                >
                  {label}
                </h3>
              )}
              {open && (
                <ul class="space-y-2">
                  {items.map((row) => (
                    <li
                      key={row.id}
                      data-schedule={row.id}
                      class="rounded-xl border border-line bg-surface px-3 py-3"
                    >
                      <div class="flex items-start justify-between gap-2">
                        <NeoIcon name="clock" class="mt-0.5 !h-4 !w-4 text-fg-muted" />
                        <div class="min-w-0 flex-1 break-words font-medium text-fg">
                          {row.sourceLabel ?? t('schedules.unavailable')}
                          <p class="mt-1 text-xs font-normal text-fg-muted">
                            {isMessageKey(`schedules.kind.${row.sourceKind}`) && (
                              <>{factLabel('kind', row.sourceKind)} · </>
                            )}
                            {cadenceText(row, true)}
                          </p>
                        </div>
                        {row.status !== 'done' &&
                          row.target.adapter === 'hyperneo' &&
                          row.target.id === sessionId &&
                          !row.target.daemon && (
                            <button
                              type="button"
                              class="shrink-0 rounded-md px-2 py-1 text-xs text-fg-muted hover:bg-fill-soft hover:text-fg disabled:opacity-50"
                              disabled={locked}
                              onClick={() => void change(row)}
                            >
                              {row.status === 'active'
                                ? t('schedules.pause')
                                : t('schedules.resume')}
                            </button>
                          )}
                      </div>
                      <button
                        type="button"
                        aria-label={t('schedules.runHistoryFor', {
                          title: row.sourceLabel ?? t('schedules.unavailable'),
                        })}
                        aria-expanded={history === row.id}
                        disabled={!connected && history !== row.id}
                        class="mt-1 flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg-muted hover:bg-fill-soft"
                        onClick={(event) => {
                          const button = event.currentTarget;
                          const pane = button.closest<HTMLElement>('.neo-work-body');
                          origin.current = { button, pane, top: pane?.scrollTop ?? 0 };
                          setHistory(row.id);
                        }}
                      >
                        <span class="flex flex-wrap gap-x-3 gap-y-1 pl-4">
                          <span>{factLabel('status', row.status)}</span>
                          {row.nextRunAt !== null && (
                            <span>
                              {t('schedules.next')}{' '}
                              <RunTime at={row.nextRunAt} showZone={row.cadence.kind === 'cron'} />
                            </span>
                          )}
                          {row.lastRunAt !== null && (
                            <span>
                              {t('schedules.last')}{' '}
                              <RunTime at={row.lastRunAt} showZone={row.cadence.kind === 'cron'} />
                            </span>
                          )}
                          {row.lastOutcome && (
                            <span>
                              {outcomeLabel(row.sourceKind, row.lastOutcome)}
                              {row.lastSkipReason && (
                                <> · {factLabel('reason', row.lastSkipReason)}</>
                              )}
                            </span>
                          )}
                        </span>
                        <NeoIcon
                          name="chevron"
                          class={`!h-4 !w-4 ${history === row.id ? '' : 'rotate-180'}`}
                        />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          );
        })}
      </div>
    );
    return (
      <section
        aria-label={t('schedules.title')}
        class="mt-2 text-sm"
        data-session-schedules={sessionId}
      >
        {offline}
        {prompt}
        {connected && error && (
          <p role="alert" class="py-3 text-danger">
            {error}{' '}
            <button type="button" class="text-accent hover:underline" onClick={refresh}>
              {t('schedules.refresh')}
            </button>
          </p>
        )}
        {row && (
          <article class="space-y-3 break-words">
            <button
              type="button"
              ref={back}
              class="flex min-h-11 items-center gap-2 text-sm text-fg-muted hover:text-fg"
              onClick={() => setHistory(null)}
            >
              <NeoIcon name="back" class="!h-4 !w-4" />
              {t('artifact.back')}
            </button>
            <h2 class="text-base font-medium text-fg">
              {row.sourceLabel ?? t('schedules.unavailable')}
            </h2>
            <p class="text-sm text-fg">
              {row.lastOutcome
                ? outcomeLabel(row.sourceKind, row.lastOutcome)
                : factLabel('status', row.status)}
              {row.lastSkipReason && <> · {factLabel('reason', row.lastSkipReason)}</>}
              {row.lastRunAt !== null && (
                <>
                  {' '}
                  · <RunTime at={row.lastRunAt} />
                </>
              )}
            </p>
            {renderRuns?.(row.id)}
            <p class="text-xs text-fg-muted">
              {cadenceText(row, true)}
              {row.nextRunAt !== null && (
                <span class="block mt-1">
                  {t('schedules.next')}{' '}
                  <RunTime at={row.nextRunAt} showZone={row.cadence.kind === 'cron'} />
                </span>
              )}
            </p>
            {row.sourceKind === 'direct_reminder' && row.note && row.note !== row.sourceLabel && (
              <p class="my-2 whitespace-pre-wrap break-words text-sm">{row.note}</p>
            )}
            {row.cadence.kind === 'cron' && (
              <details class="text-xs text-fg-muted">
                <summary class="cursor-pointer">{t('ask.details')}</summary>
                <code class="block break-all py-2">{row.cadence.cron}</code>
              </details>
            )}
            <div class="flex flex-wrap items-center border-t border-line pt-2 [&>button]:mb-0 [&>form]:w-full">
              {' '}
              {!readonly && !targetOnly && sessionId.startsWith('neo:') && (
                <ReminderForm
                  key={JSON.stringify([row.id, row.updatedAt, row.pendingJobId])}
                  owner={sessionId}
                  disabled={locked}
                  row={row}
                  onSaved={() => {
                    setCreated(null);
                    refresh();
                  }}
                />
              )}
              {!readonly && !targetOnly && canRunEarly(row) && (
                <button
                  type="button"
                  class="min-h-11 px-2 text-sm text-fg disabled:opacity-50"
                  disabled={locked}
                  onClick={() => void change(row, 'preview')}
                >
                  {t('schedules.runEarly')}
                </button>
              )}
              {!readonly &&
                row.status !== 'done' &&
                row.target.adapter === 'hyperneo' &&
                row.target.id === sessionId &&
                !row.target.daemon && (
                  <button
                    type="button"
                    class="min-h-11 px-2 text-sm text-fg disabled:opacity-50"
                    disabled={locked}
                    onClick={() => void change(row)}
                  >
                    {row.status === 'active' ? t('schedules.pause') : t('schedules.resume')}
                  </button>
                )}
              {!readonly && !targetOnly && canEnd(row) && (
                <button
                  type="button"
                  class="min-h-11 px-2 text-sm text-danger disabled:opacity-50"
                  disabled={locked}
                  onClick={() => setConfirmation({ row, at: 'end' })}
                >
                  {t('schedules.end')}
                </button>
              )}
            </div>{' '}
            <ScheduleRunHistory
              sourceKind={row.sourceKind}
              key={row.id}
              scheduleId={row.id}
              version={version}
            />
          </article>
        )}
        {list}
        {!row && renderRuns?.(null)}
      </section>
    );
  }
  return (
    <section
      aria-label={t('schedules.title')}
      class="space-y-2 text-xs text-fg-muted"
      data-session-schedules={sessionId}
    >
      {offline}
      {prompt}
      <div class="space-y-2">
        <Button
          variant="ghost"
          size="xs"
          disabled={!connected || loading || !!busy}
          onClick={refresh}
        >
          {t('schedules.refresh')}
        </Button>
        {connected && error && (
          <p role="alert" class="text-danger">
            {error}
          </p>
        )}
        {connected && loading && <p role="status">{t('schedules.loading')}</p>}
        {connected && !loading && !error && !rows.length && <p>{t('schedules.empty')}</p>}
        {rows.map((row) => (
          <article key={row.id} data-schedule={row.id} class="border-t border-line py-2">
            <div class="flex items-start justify-between gap-3">
              <div class="min-w-0 break-words font-medium text-fg">
                {row.sourceLabel ?? t('schedules.unavailable')}
              </div>
              {row.status !== 'done' && (
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={locked}
                  onClick={() => void change(row)}
                >
                  {row.status === 'active' ? t('schedules.pause') : t('schedules.resume')}
                </Button>
              )}
            </div>
            <p>{cadenceText(row)}</p>
            <p>{factLabel('status', row.status)}</p>
            <p>
              {t('schedules.next')}: <RunTime at={row.nextRunAt} />
            </p>
            <p>
              {t('schedules.last')}: <RunTime at={row.lastRunAt} />
              {row.lastOutcome && (
                <>
                  {' '}
                  · {outcomeLabel(row.sourceKind, row.lastOutcome)}
                  {row.lastSkipReason && <> · {factLabel('reason', row.lastSkipReason)}</>}
                </>
              )}
            </p>
          </article>
        ))}
      </div>
    </section>
  );
}
export function SessionSchedules({
  sessionId,
  readonly,
  inline,
  renderRuns,
}: {
  sessionId: string | null;
  readonly?: boolean;
  inline?: boolean;
  renderRuns?: (id: string | null) => ComponentChildren;
}) {
  return sessionId ? (
    <ScheduleStrip
      key={JSON.stringify([sessionId, !!inline])}
      sessionId={sessionId}
      readonly={readonly}
      inline={inline}
      renderRuns={renderRuns}
    />
  ) : null;
}
