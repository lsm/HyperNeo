import type { SessionSchedule } from '@hyperneo/shared/types/session-schedule';
import { generateUUID } from '@hyperneo/shared';
import { useRef, useState } from 'preact/hooks';
import superpipe, { type PipelineAPI } from 'superpipe';
import { connectionManager } from '../lib/connection-manager.ts';
import { t } from '../lib/i18n/index.ts';
import { connectionState } from '../lib/state.ts';
import { invokeOperation } from '../lib/operations.ts';
import { NeoIcon } from '../neo/NeoIcon.tsx';
import { Button } from './ui/Button.tsx';

const REPEATS = ['once', 'daily', 'every'] as const;
type Repeat = (typeof REPEATS)[number];
type Draft = { owner: string; data: FormData; repeat: Repeat; task: boolean };
type Reply = { ok: false; reason: string } | { ok: true; schedule: SessionSchedule };

function reminderCadence(data: FormData, repeat: Repeat) {
  if (repeat === 'every')
    return { kind: 'every', everyMs: Number(data.get('count')) * Number(data.get('unit')) };
  const when = String(data.get('when'));
  if (repeat === 'once') return { kind: 'once', at: new Date(when).getTime() };
  const [hour, minute] = when.split(':').map(Number);
  return {
    kind: 'cron',
    cron: minute + ' ' + hour + ' * * *',
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

function reminderRequest({ owner, data, repeat, task }: Draft) {
  return {
    owner,
    note: String(data.get('note')).trim(),
    cadence: reminderCadence(data, repeat),
    ...(task && { task: true }),
  };
}

type Attempt = { key: string; requestId: string };
function nextAttempt(request: unknown, last: Attempt | null): Attempt {
  const key = JSON.stringify(request);
  return last?.key === key ? last : { key, requestId: generateUUID() };
}

const createReminder = (superpipe({})('web.schedule.reminder') as PipelineAPI)
  .input(['draft', 'attempts'])
  .pipe(reminderRequest, 'draft', 'request')
  .pipe(
    (request: unknown, attempts: { current: Attempt | null }) =>
      (attempts.current = nextAttempt(request, attempts.current)),
    ['request', 'attempts'],
    'attempt'
  )
  .pipe(
    async (request: object, { requestId }: Attempt) =>
      invokeOperation<Reply>(await connectionManager.getHub(), 'schedule.reminder.create', {
        ...request,
        requestId,
      }),
    ['request', 'attempt'],
    'reply'
  )
  .endAsync('reply') as (draft: Draft, attempts: { current: Attempt | null }) => Promise<Reply>;

const field = 'w-full min-w-0 rounded-lg border border-line bg-bg p-2 text-sm';
type Props = { owner: string; disabled: boolean; onSaved: () => void };
export function ReminderForm({ owner, disabled, onSaved }: Props) {
  const [task, setTask] = useState(false);
  const [open, setOpen] = useState(false);
  const [repeat, setRepeat] = useState<Repeat>('once');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const attempts = useRef<Attempt | null>(null);
  function close() {
    setTask(false);
    setOpen(false);
    setRepeat('once');
    setError('');
    attempts.current = null;
  }
  async function submit(data: FormData) {
    if (disabled || busy || connectionState.peek() !== 'connected') return;
    setBusy(true);
    setError('');
    try {
      const result = await createReminder({ owner, data, repeat, task }, attempts);
      if (result.ok) {
        close();
        onSaved();
      } else setError(t('schedules.reviewTime'));
    } catch {
      setError(t('schedules.retryReminder'));
    } finally {
      setBusy(false);
    }
  }
  if (!open)
    return (
      <Button
        class="mb-3"
        variant="ghost"
        size="sm"
        disabled={disabled}
        onClick={() => setOpen(true)}
        icon={<NeoIcon name="plus" class="size-4" />}
      >
        {t('schedules.newReminder')}
      </Button>
    );
  return (
    <form
      class="mb-4 space-y-3 rounded-xl border border-line bg-surface p-3"
      onSubmit={(e) => {
        e.preventDefault();
        void submit(new FormData(e.currentTarget));
      }}
    >
      <fieldset disabled={busy} class="min-w-0 space-y-3">
        <label class="flex items-center gap-2">
          <input type="checkbox" checked={task} onChange={() => setTask(!task)} />
          {t('schedules.kind.scheduled_task')}
        </label>
        <label class="block">
          {t(task ? 'schedules.brief' : 'schedules.note')}
          <textarea class={field} name="note" required maxLength={2000} />
        </label>
        <label class="block">
          {t('schedules.repeat')}
          <select
            class={field}
            value={repeat}
            onChange={(e) => setRepeat(e.currentTarget.value as Repeat)}
          >
            {REPEATS.map((kind) => (
              <option key={kind} value={kind}>
                {t(kind === 'every' ? 'schedules.interval' : `schedules.${kind}`)}
              </option>
            ))}
          </select>
        </label>
        {repeat === 'every' ? (
          <div class="space-y-1">
            <div class="flex gap-2">
              <input
                class={field}
                name="count"
                type="number"
                min={1}
                step={1}
                defaultValue="1"
                aria-label={t('schedules.intervalCount')}
                required
              />
              <select
                class={field}
                name="unit"
                defaultValue="3600000"
                aria-label={t('schedules.intervalUnit')}
              >
                <option value="60000">{t('schedules.minutes')}</option>
                <option value="3600000">{t('schedules.hours')}</option>
              </select>
            </div>
            <p class="text-xs text-fg-muted">{t('schedules.intervalHint')}</p>
          </div>
        ) : (
          <label class="block">
            {t('schedules.when')}
            <input
              key={repeat}
              class={field}
              name="when"
              type={repeat === 'daily' ? 'time' : 'datetime-local'}
              required
            />
          </label>
        )}
      </fieldset>
      {error && (
        <p role="alert" class="text-danger">
          {error}
        </p>
      )}
      <div class="flex flex-wrap justify-end gap-2">
        <Button size="sm" variant="ghost" disabled={busy} onClick={close}>
          {t('question.cancel')}
        </Button>
        <Button type="submit" size="sm" loading={busy} disabled={disabled}>
          {t(
            task
              ? 'schedules.saveTask'
              : repeat === 'once'
                ? 'schedules.saveReminder'
                : 'schedules.saveRepeating'
          )}
        </Button>
      </div>
    </form>
  );
}
