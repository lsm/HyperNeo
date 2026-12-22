import {
  goalPreviewFields,
  previewGoal,
  type GoalDraftFields,
  type GoalPreview,
} from '@hyperneo/shared';
import { useRef, useState } from 'preact/hooks';
import { t } from '../lib/i18n/index.ts';
import { neoCardClass, neoFooterClass, neoPlainClass, neoPrimaryClass } from './NeoCardParts.tsx';

export type GoalSuggestion = { source: string; title: string; doneTest?: string };

export function goalFromMessage(source: string): GoalSuggestion | undefined {
  const line = source.trim();
  if (/[\r\n]/.test(line)) return;
  const split = line.search(/ until /i);
  if (split < 0) return;
  const title = line.slice(0, split).trim();
  const doneTest = line.slice(split + ' until '.length).trim();
  const action = /^(?:please +)?keep +(.+)$/i.exec(title)?.[1];
  if (!action || !doneTest) return;
  if (/^(?:reminding|notifying|telling|alerting|pinging|sending|posting|emailing)\b/i.test(action))
    return;
  if (/^(?:(?:a|an|my|the) +)?(?:alarms?|reminders?|notifications?)\b/i.test(action)) return;
  return { source, title, doneTest };
}

type Field = keyof GoalDraftFields;
type Props = {
  sessionId: string;
  suggestion?: GoalSuggestion;
  matter?: NonNullable<Parameters<typeof previewGoal>[0]['entry']>;
  progressChanged?: boolean;
  active: boolean;
  disabled: false | 'busy' | 'unavailable';
  onCancel: () => void;
  onEdit?: () => void;
  onDraft: (text: string) => void;
};

const label = (key: Field) =>
  key === 'doneTest' ? t('goals.doneWhen') : t(`goals.preview.${key}`);

const focus = (node: HTMLElement | null) => node?.focus();

export function GoalPreviewEditor({
  sessionId,
  suggestion,
  matter,
  progressChanged,
  active,
  disabled,
  onCancel,
  onEdit,
  onDraft,
}: Props) {
  const [draft, setDraft] = useState<Partial<GoalPreview['fields']>>(() => ({
    title: matter?.matter.title ?? suggestion?.title,
    doneTest: suggestion?.doneTest,
    firstAction: t('goals.default.firstAction'),
    resources: t('goals.default.resources'),
    limits: t('goals.default.limits'),
    stopConditions: t('goals.default.stopConditions'),
    reporting: t('goals.default.reporting'),
  }));
  const form = useRef<HTMLFormElement>(null);
  const returnField = useRef<Field>('title');
  const [edit, setEdit] = useState<Field>();
  const [before, setBefore] = useState<GoalPreview['fields']>();
  const destination = matter
    ? { kind: 'existing' as const, matterId: matter.matter.id }
    : { kind: 'new' as const };
  const result = previewGoal({
    sessionId,
    destination,
    entry: matter ?? null,
    draft,
    previous: before && { destination, fields: before },
  });
  const field = edit ?? (result.kind === 'clarify' ? result.field : null);
  function draftMessage(firstLine: string) {
    const fields: Partial<GoalPreview['fields']> =
      result.kind === 'preview'
        ? result.preview.fields
        : { doneTest: draft.doneTest, evidence: draft.evidence };
    if (field && form.current)
      fields[field] = String(new FormData(form.current).get('value') ?? '').trim();
    const lines = goalPreviewFields.slice(1).flatMap((key) => {
      const value = fields[key];
      return value ? [label(key) + ' — ' + value] : [];
    });
    if (fields.stepLimit !== undefined)
      lines.push(t('goals.preview.steps', { count: fields.stepLimit }));
    onDraft([firstLine, ...lines].join('\n'));
  }
  return (
    <section
      class={`${neoCardClass} mx-auto mt-3 max-w-xl space-y-3 text-sm text-fg [overflow-wrap:anywhere]`}
      hidden={!active}
      aria-label={t('goals.preview.name')}
    >
      {progressChanged && (
        <p role="alert" ref={active ? focus : undefined} tabIndex={-1}>
          {t('goals.preview.progressChanged')}
        </p>
      )}
      {matter && <p>{t('goals.preview.matter', { title: matter.matter.title })}</p>}
      {result.kind === 'preview' && result.matter && (
        <div class="space-y-1 rounded-xl bg-fill-soft p-3">
          {result.matter.open.length > 0 && (
            <>
              <h3>{t('goals.preview.open')}</h3>
              <ul>
                {result.matter.open.map((item) => (
                  <li key={item.id}>{item.title}</li>
                ))}
              </ul>
            </>
          )}
          {result.matter.latest && (
            <>
              <h3>{t('goals.preview.latest')}</h3>
              <p>{result.matter.latest.report}</p>
              <p>{result.matter.latest.evidence}</p>
            </>
          )}
          {result.matter.outcome && <p>{result.matter.outcome}</p>}
        </div>
      )}
      {field ? (
        <form
          ref={form}
          key={field}
          onSubmit={(event) => {
            event.preventDefault();
            const formData = new FormData(event.currentTarget);
            const value = String(formData.get('value') ?? '').trim();
            if (!value) return;
            onEdit?.();
            const cap = formData.get('stepLimit');
            setDraft({
              ...draft,
              [field]: value,
              ...(field === 'limits' ? { stepLimit: cap ? Number(cap) : undefined } : {}),
            });
            setEdit(undefined);
          }}
        >
          {field !== 'title' && <h3 class="mb-3 font-semibold">{draft.title}</h3>}
          <label class="block">
            {label(field)}
            <textarea
              required
              name="value"
              onInput={onEdit}
              ref={active ? focus : undefined}
              rows={2}
              defaultValue={draft[field]}
              class="mt-2 block w-full rounded-xl border border-line bg-control-fill p-3 text-base focus-visible:outline-accent"
            />
          </label>
          {field === 'limits' && (
            <label class="mt-3 block">
              {t('goals.preview.cap')}
              <input
                type="number"
                name="stepLimit"
                inputMode="numeric"
                min={0}
                step={1}
                max={Number.MAX_SAFE_INTEGER}
                defaultValue={draft.stepLimit}
                onInput={onEdit}
                class="mt-2 block w-full rounded-xl border border-line bg-control-fill p-3 text-base focus-visible:outline-accent"
              />
              <span class="mt-1 block text-xs text-fg-muted">{t('goals.preview.capHelp')}</span>
            </label>
          )}
          <div class={neoFooterClass}>
            <button type="submit" class={neoPrimaryClass}>
              {edit ? t('goals.preview.update') : t('goals.preview.next')}
            </button>
            {edit && (
              <button type="button" class={neoPlainClass} onClick={() => setEdit(undefined)}>
                {t('goals.preview.keep')}
              </button>
            )}
          </div>
        </form>
      ) : (
        result.kind === 'preview' && (
          <>
            <dl class="divide-y divide-line">
              {goalPreviewFields.map((key) => (
                <div key={key} class="py-2">
                  <dt class="flex items-baseline justify-between gap-2 text-xs text-fg-muted">
                    {key === 'title' ? t('goals.aim') : label(key)}
                    <button
                      type="button"
                      class={neoPlainClass}
                      ref={active && key === returnField.current ? focus : undefined}
                      aria-label={t('goals.preview.edit', { field: label(key) })}
                      onClick={() => {
                        returnField.current = key;
                        setBefore(before ?? result.preview.fields);
                        onEdit?.();
                        setEdit(key);
                      }}
                    >
                      {t('chat.edit')}
                    </button>
                  </dt>
                  <dd class={key === 'title' ? 'text-lg font-semibold' : 'whitespace-pre-wrap'}>
                    {result.changed.includes(key) &&
                      before?.[key] !== result.preview.fields[key] && (
                        <del class="block text-fg-muted">{before?.[key]}</del>
                      )}
                    {result.preview.fields[key]}
                    {key === 'limits' &&
                      before?.stepLimit !== undefined &&
                      before.stepLimit !== result.preview.fields.stepLimit && (
                        <del class="block text-fg-muted">
                          {t('goals.preview.steps', { count: before.stepLimit })}
                        </del>
                      )}
                    {key === 'limits' && result.preview.fields.stepLimit !== undefined && (
                      <span class="block">
                        {t('goals.preview.steps', { count: result.preview.fields.stepLimit })}
                      </span>
                    )}
                  </dd>
                </div>
              ))}
            </dl>
            <p class="text-xs text-fg-muted">{t('goals.preview.note')}</p>
            <button
              type="button"
              class={neoPrimaryClass}
              disabled={!!disabled}
              onClick={() =>
                draftMessage(t('goals.preview.request') + '\n' + result.preview.fields.title)
              }
            >
              {t('goals.preview.review')}
            </button>
          </>
        )
      )}
      {disabled && <p role="status">{t(`goals.preview.${disabled}`)}</p>}
      <div class={neoFooterClass}>
        {draft.title && !edit && (result.kind === 'preview' || result.kind === 'clarify') && (
          <button
            type="button"
            class={neoPlainClass}
            disabled={!!disabled}
            onClick={() => draftMessage(t('goals.preview.task', { title: draft.title! }))}
          >
            {t('goals.preview.once')}
          </button>
        )}
        <button type="button" class={neoPlainClass} onClick={onCancel}>
          {t('question.cancel')}
        </button>
      </div>
    </section>
  );
}
