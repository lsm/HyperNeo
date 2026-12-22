import type { SessionSchedule } from '@hyperneo/shared/types/session-schedule';
import { useState } from 'preact/hooks';
import superpipe, { type PipelineAPI } from 'superpipe';
import { connectionManager } from '../lib/connection-manager.ts';
import { locale, t } from '../lib/i18n/index.ts';
import { connectionState } from '../lib/state.ts';
import { invokeOperation } from '../lib/operations.ts';
import { NeoIcon } from '../neo/NeoIcon.tsx';
import { Button } from './ui/Button.tsx';

type Draft = { owner: string; data: FormData; daily: boolean };
type Preview = {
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
function prepare({ owner, data, daily }: Draft, preview: Preview | null) {
  if (preview)
    return {
      name: 'schedule.reminder.save' as const,
      input: { preview, confirmRecurring: preview.cadence.kind === 'cron' },
    };
  const note = String(data.get('note')).trim();
  const when = String(data.get('when'));
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [hour, minute] = when.split(':').map(Number);
  const cadence = daily
    ? { kind: 'cron', cron: minute + ' ' + hour + ' * * *', timezone }
    : { kind: 'once', at: new Date(when).getTime() };
  return { name: 'schedule.reminder.preview' as const, input: { owner, note, timezone, cadence } };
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
  owner: string;
  disabled: boolean;
  onSaved: (created: SessionSchedule | null) => void;
};
export function ReminderForm({ owner, disabled, onSaved }: Props) {
  const [open, setOpen] = useState(false);
  const [daily, setDaily] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  function close() {
    setOpen(false);
    setDaily(false);
    setPreview(null);
    setError('');
  }
  async function submit(data: FormData) {
    if (disabled || busy || connectionState.peek() !== 'connected') return;
    setBusy(true);
    setError('');
    try {
      const result = await submitReminder({ owner, data, daily }, preview);
      if (!result.ok) {
        setPreview(null);
        setError(t('schedules.reviewTime'));
      } else if ('preview' in result) setPreview(result.preview);
      else {
        close();
        onSaved(result.created ? result.schedule : null);
      }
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
          <p class="text-xs text-fg-muted">{t('schedules.recordPolicy')}</p>
        </div>
      )}
      <fieldset hidden={!!preview} disabled={busy} class="min-w-0 space-y-3">
        <label class="block">
          {t('schedules.note')}
          <textarea class={field} name="note" required maxLength={2000} />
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
            type={daily ? 'time' : 'datetime-local'}
            required
          />
        </label>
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
          {preview
            ? t(daily ? 'schedules.saveDaily' : 'schedules.saveReminder')
            : t('artifact.preview')}
        </Button>
      </div>
    </form>
  );
}
