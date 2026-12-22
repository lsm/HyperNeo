import { goalPreviewFields, previewGoal, type GoalDraftFields } from '@hyperneo/shared';
import { useState } from 'preact/hooks';
import { t } from '../lib/i18n/index.ts';
import { neoCardClass, neoFooterClass, neoPlainClass, neoPrimaryClass } from './NeoCardParts.tsx';

type Field = keyof GoalDraftFields;
type Props = {
  sessionId: string;
  active: boolean;
  disabled: false | 'busy' | 'unavailable';
  onCancel: () => void;
  onDraft: (text: string) => void;
};

const label = (key: Field) =>
  key === 'doneTest' ? t('goals.doneWhen') : t(`goals.preview.${key}`);

const focus = (node: HTMLElement | null) => node?.focus();

export function GoalPreviewEditor({ sessionId, active, disabled, onCancel, onDraft }: Props) {
  const [draft, setDraft] = useState<Partial<GoalDraftFields>>(() => ({
    firstAction: t('goals.default.firstAction'),
    resources: t('goals.default.resources'),
    limits: t('goals.default.limits'),
    stopConditions: t('goals.default.stopConditions'),
    reporting: t('goals.default.reporting'),
  }));
  const result = previewGoal({
    sessionId,
    destination: { kind: 'new' },
    entry: null,
    draft,
  });
  const field = result.kind === 'clarify' ? result.field : null;
  function draftMessage(fields: GoalDraftFields) {
    const lines = goalPreviewFields.slice(1).map((key) => label(key) + ' — ' + fields[key]);
    onDraft([t('goals.preview.request'), fields.title, ...lines].join('\n'));
  }
  return (
    <section
      class={`${neoCardClass} mx-auto mt-3 max-w-xl space-y-3 text-sm text-fg [overflow-wrap:anywhere]`}
      hidden={!active}
      aria-label={t('goals.preview.name')}
    >
      {field ? (
        <form
          key={field}
          onSubmit={(event) => {
            event.preventDefault();
            const value = String(new FormData(event.currentTarget).get('value') ?? '').trim();
            if (!value) return;
            setDraft({ ...draft, [field]: value });
          }}
        >
          {field !== 'title' && <h3 class="mb-3 font-semibold">{draft.title}</h3>}
          <label class="block">
            {label(field)}
            <textarea
              required
              name="value"
              ref={active ? focus : undefined}
              rows={2}
              class="mt-2 block w-full rounded-xl border border-line bg-control-fill p-3 text-base focus-visible:outline-accent"
            />
          </label>
          <div class={neoFooterClass}>
            <button type="submit" class={neoPrimaryClass}>
              {t('goals.preview.next')}
            </button>
          </div>
        </form>
      ) : (
        result.kind === 'preview' && (
          <>
            <dl tabIndex={-1} ref={active ? focus : undefined} class="divide-y divide-line">
              {goalPreviewFields.map((key) => (
                <div key={key} class="py-2">
                  <dt class="text-xs text-fg-muted">
                    {key === 'title' ? t('goals.aim') : label(key)}
                  </dt>
                  <dd class="whitespace-pre-wrap">{result.preview.fields[key]}</dd>
                </div>
              ))}
            </dl>
            <p class="text-xs text-fg-muted">{t('goals.preview.note')}</p>
            <button
              type="button"
              class={neoPrimaryClass}
              disabled={!!disabled}
              onClick={() => draftMessage(result.preview.fields)}
            >
              {t('goals.preview.review')}
            </button>
          </>
        )
      )}
      {disabled && <p role="status">{t(`goals.preview.${disabled}`)}</p>}
      <div class={neoFooterClass}>
        <button type="button" class={neoPlainClass} onClick={onCancel}>
          {t('question.cancel')}
        </button>
      </div>
    </section>
  );
}
