import type { SessionSchedule } from '@hyperneo/shared/types/session-schedule';
import { useState } from 'preact/hooks';
import superpipe, { type PipelineAPI } from 'superpipe';
import { connectionManager } from '../lib/connection-manager.ts';
import { locale, t } from '../lib/i18n/index.ts';
import { connectionState } from '../lib/state.ts';
import { invokeOperation } from '../lib/operations.ts';
import { NeoIcon } from '../neo/NeoIcon.tsx';
import { Button } from './ui/Button.tsx';

type Revision = { scheduleId: string; updatedAt: number; pendingJobId: string };
type Draft = { owner: string; data: FormData; daily: boolean; row?: SessionSchedule };

function initialTime({ cadence }: SessionSchedule) {
  if (cadence.kind === 'once') {
    const date = new Date(cadence.at);
    return new Date(cadence.at - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }
  if (cadence.kind !== 'cron') return;
  const parts = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/.exec(cadence.cron.trim());
  if (parts) return parts[2].padStart(2, '0') + ':' + parts[1].padStart(2, '0');
}
function matches(row: SessionSchedule, edit?: Revision) {
  return (
    edit?.scheduleId === row.id &&
    edit.updatedAt === row.updatedAt &&
    edit.pendingJobId === row.pendingJobId
  );
}

type Preview = {
  taskReport?: 'always' | 'errors' | 'silent';
  edit?: Revision;
  title: string;
  note: string;
  dates: number[];
  timezone: string;
  cadence: { kind: string };
};
type Reply =
  | { ok: false; reason: string }
  | { ok: true; preview: Preview }
  | { ok: true; created: boolean; schedule: SessionSchedule };
function prepare({ owner, data, daily, row }: Draft, preview: Preview | null) {
  if (preview)
    return {
      name: 'schedule.reminder.save' as const,
      input: {
        preview,
        confirmRecurring: preview.cadence.kind !== 'once',
        ...(preview.taskReport && { confirmTask: true }),
      },
    };
  const note = String(data.get('note')).trim();
  const when = String(data.get('when'));
  const timezone =
    daily && row?.cadence.kind === 'cron'
      ? row.cadence.timezone
      : Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [hour, minute] = when.split(':').map(Number);
  const cadence = daily
    ? { kind: 'cron', cron: minute + ' ' + hour + ' * * *', timezone }
    : row?.cadence.kind === 'once' && initialTime(row) === when
      ? row.cadence
      : { kind: 'once', at: new Date(when).getTime() };
  const edit = row && {
    scheduleId: row.id,
    updatedAt: row.updatedAt,
    pendingJobId: row.pendingJobId,
  };
  return {
    name: 'schedule.reminder.preview' as const,
    input: {
      owner,
      note,
      timezone,
      cadence,
      ...(data.has('taskReport') && { taskReport: data.get('taskReport') }),
      ...(edit && { edit }),
    },
  };
}
const submitReminder = (superpipe({})('web.schedule.reminder') as PipelineAPI)
  .input(['draft', 'preview'])
  .pipe(prepare, ['draft', 'preview'], 'request')
  .pipe(
    async ({ name, input }: ReturnType<typeof prepare>) =>
      invokeOperation<Reply>(await connectionManager.getHub(), name, input),
    'request',
    'reply'
  )
  .endAsync('reply') as (draft: Draft, preview: Preview | null) => Promise<Reply>;

const field = 'w-full min-w-0 rounded-lg border border-line bg-bg p-2 text-sm';
type Props = {
  row?: SessionSchedule;
  owner: string;
  disabled: boolean;
  onSaved: (created: SessionSchedule | null) => void;
};
export function ReminderForm({ owner, disabled, onSaved, row }: Props) {
  const [task, setTask] = useState(false);
  const [open, setOpen] = useState(false);
  const wasDaily = row?.cadence.kind === 'cron';
  const [daily, setDaily] = useState(wasDaily);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  function close() {
    setTask(false);
    setOpen(false);
    setDaily(wasDaily);
    setPreview(null);
    setError('');
  }
  async function submit(data: FormData) {
    if (disabled || busy || connectionState.peek() !== 'connected') return;
    setBusy(true);
    setError('');
    try {
      const draft = { owner, data, daily, row };
      let result = await submitReminder(draft, preview);
      if (!task && !daily && !preview && result.ok && 'preview' in result) {
        const issued = result.preview;
        if (
          issued.taskReport ||
          issued.cadence.kind !== 'once' ||
          (row ? !matches(row, issued.edit) : !!issued.edit)
        ) {
          setError(t('schedules.editUnavailable'));
          return;
        }
        if (connectionState.peek() !== 'connected') return;
        try {
          result = await submitReminder(draft, issued);
        } catch (cause) {
          setPreview(issued);
          throw cause;
        }
      }
      if (!result.ok) {
        setPreview(null);
        setError(
          t(
            result.reason === 'refresh_reminder'
              ? 'schedules.editUnavailable'
              : 'schedules.reviewTime'
          )
        );
      } else if ('preview' in result) {
        if (
          (task &&
            (!result.preview.taskReport || result.preview.taskReport !== data.get('taskReport'))) ||
          (!task && result.preview.taskReport) ||
          (row && !matches(row, result.preview.edit))
        )
          setError(t('schedules.editUnavailable'));
        else setPreview(result.preview);
      } else {
        close();
        onSaved(result.created ? result.schedule : null);
      }
    } catch {
      setError(t('schedules.retryReminder'));
    } finally {
      setBusy(false);
    }
  }
  if (
    row &&
    (row.sourceKind !== 'direct_reminder' ||
      row.status !== 'active' ||
      !row.pendingJobId ||
      !row.note ||
      !initialTime(row))
  )
    return null;
  if (!open)
    return (
      <Button
        class="mb-3"
        variant="ghost"
        size="sm"
        disabled={disabled}
        onClick={() => setOpen(true)}
        icon={!row && <NeoIcon name="plus" class="size-4" />}
      >
        {t(row ? 'schedules.editReminder' : 'schedules.newReminder')}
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
      {preview && (
        <div class="space-y-2 break-words">
          <strong>{preview.title}</strong>
          {preview.note !== preview.title && <p class="whitespace-pre-wrap">{preview.note}</p>}
          <p>
            {t(daily ? 'schedules.daily' : 'schedules.once')} · {preview.timezone}
          </p>
          {preview.dates.map((at) => (
            <div key={at}>
              {new Date(at).toLocaleString(locale.value, {
                dateStyle: 'medium',
                timeStyle: 'short',
                timeZone: preview.timezone,
              })}
            </div>
          ))}
          <p class="text-xs text-fg-muted">
            {preview.taskReport ? (
              <>
                {t('schedules.task')} · {t(`schedules.${preview.taskReport}`)}
              </>
            ) : (
              t('schedules.recordPolicy')
            )}
          </p>
        </div>
      )}
      <fieldset hidden={!!preview} disabled={busy} class="min-w-0 space-y-3">
        {!row && (
          <label class="flex items-center gap-2">
            <input type="checkbox" checked={task} onChange={() => setTask(!task)} />
            {t('schedules.task')}
          </label>
        )}
        {task && (
          <label class="block">
            {t('schedules.report')}
            <select name="taskReport" class={field}>
              {(['always', 'errors', 'silent'] as const).map((mode) => (
                <option key={mode} value={mode}>
                  {t(`schedules.${mode}`)}
                </option>
              ))}
            </select>
          </label>
        )}
        <label class="block">
          {t(task ? 'schedules.brief' : 'schedules.note')}
          <textarea
            defaultValue={row?.note ?? undefined}
            class={field}
            name="note"
            required
            maxLength={2000}
          />
        </label>
        <label class="flex items-center gap-2">
          <input type="checkbox" checked={daily} onChange={() => setDaily(!daily)} />
          {t('schedules.daily')}
        </label>
        <label class="block">
          {t('schedules.when')}
          <input
            key={String(daily)}
            class={field}
            name="when"
            defaultValue={row && daily === wasDaily ? initialTime(row) : undefined}
            type={daily ? 'time' : 'datetime-local'}
            required
          />
        </label>
        {daily && row?.cadence.kind === 'cron' && (
          <p class="text-xs text-fg-muted">{row.cadence.timezone}</p>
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
        {preview && (
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => {
              setPreview(null);
              setError('');
            }}
          >
            {t('chat.edit')}
          </Button>
        )}
        <Button type="submit" size="sm" loading={busy} disabled={disabled}>
          {task
            ? t(preview ? 'schedules.saveTask' : 'artifact.preview')
            : preview || !daily
              ? row
                ? t('schedules.saveChanges')
                : t(daily ? 'schedules.saveDaily' : 'schedules.saveReminder')
              : t('artifact.preview')}
        </Button>
      </div>
    </form>
  );
}
