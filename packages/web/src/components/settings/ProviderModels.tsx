import { useState } from 'preact/hooks';
import { useSignalEffect } from '@preact/signals';
import { updateGlobalSettings } from '../../lib/api-helpers.ts';
import { globalSettings } from '../../lib/state.ts';
import { toast } from '../../lib/toast.ts';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/Button.tsx';
import { ConfirmModal } from '../ui/ConfirmModal.tsx';
import { FORM_CONTROL_CLASS } from '../ui/FormField.tsx';
import { ModelChecklist } from './ModelChecklist.tsx';
import type { EnrichedProvider } from './provider-status.ts';
import { SettingsGroup, SettingsRow, SettingsSection } from './SettingsSection.tsx';
import { type ModelsDraft, useVisibleModels } from './useVisibleModels.ts';

const savedAllowlist = () =>
  (globalSettings.value?.providerModelAllowlists?.openrouter ?? []).join('\n');

function OpenRouterAllowlist() {
  const [text, setText] = useState(savedAllowlist);
  const [saving, setSaving] = useState(false);
  useSignalEffect(() => setText(savedAllowlist()));

  const save = async () => {
    const ids = [...new Set(text.split(/[\n,]/).map((id) => id.trim()))].filter(Boolean);
    const { openrouter: _previous, ...others } =
      globalSettings.value?.providerModelAllowlists ?? {};
    setSaving(true);
    try {
      await updateGlobalSettings({
        providerModelAllowlists: ids.length ? { ...others, openrouter: ids } : others,
      });
      setText(ids.join('\n'));
      toast.success('Allowed models saved');
    } catch {
      toast.error('Could not save the allowed models');
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsGroup>
      <SettingsRow
        label="Only allow these models"
        description="One model id per line. Anything else is refused, even if it is ticked above. Leave empty for no limit."
        layout="stacked"
      >
        <textarea
          aria-label="OpenRouter allowlist"
          value={text}
          placeholder="anthropic/claude-sonnet-4.5"
          onInput={(event) => setText(event.currentTarget.value)}
          class={cn(FORM_CONTROL_CLASS, 'h-24 font-mono')}
        />
        <div class="mt-2 flex justify-end">
          <Button
            size="sm"
            variant="secondary"
            onClick={save}
            loading={saving}
            disabled={text === savedAllowlist()}
          >
            Save allowed models
          </Button>
        </div>
      </SettingsRow>
    </SettingsGroup>
  );
}

export function ProviderModels(props: {
  provider: EnrichedProvider;
  draft: ModelsDraft | undefined;
  onDraft: (draft: ModelsDraft | undefined) => void;
  onSaved: () => Promise<void>;
}) {
  const { provider } = props;
  const visible = useVisibleModels(props);
  const [confirmEmpty, setConfirmEmpty] = useState(false);
  const { models, checked, dirty, loading, saving, error } = visible;

  const save = () => {
    if (models.some(({ id }) => checked.has(id))) void visible.save();
    else setConfirmEmpty(true);
  };

  return (
    <SettingsSection
      title="Models"
      description="Ticked models appear wherever you choose a model."
      actions={
        <Button
          size="sm"
          variant="secondary"
          onClick={visible.refresh}
          loading={loading}
          disabled={dirty || !provider.isEnabled}
        >
          Refresh list
        </Button>
      }
    >
      <div data-testid="visible-models-panel" class="space-y-3">
        {error && (
          <p role="alert" class="break-words px-1 text-sm text-danger-soft">
            {error}
          </p>
        )}
        {models.length > 0 ? (
          <ModelChecklist
            models={models}
            checked={checked}
            onChange={visible.choose}
            disabled={loading || saving}
          />
        ) : (
          <SettingsGroup>
            <div class="st-empty">
              {!provider.isEnabled
                ? 'Turn this provider on to see its models.'
                : loading
                  ? 'Loading models…'
                  : 'No models to show.'}
            </div>
          </SettingsGroup>
        )}
        {dirty && (
          <div class="st-savebar">
            <span class="st-savebar-hint">Unsaved changes</span>
            <Button size="sm" variant="ghost" onClick={visible.discard} disabled={saving}>
              Discard
            </Button>
            <Button size="sm" onClick={save} loading={saving} disabled={loading}>
              Save
            </Button>
          </div>
        )}
      </div>
      {provider.providerId === 'openrouter' && <OpenRouterAllowlist />}
      <ConfirmModal
        isOpen={confirmEmpty}
        onClose={() => setConfirmEmpty(false)}
        onConfirm={() => {
          setConfirmEmpty(false);
          void visible.save();
        }}
        title="Hide every model?"
        message={`No model from ${provider.displayName} will be offered until you tick one again.`}
        confirmText="Hide all"
      />
    </SettingsSection>
  );
}
