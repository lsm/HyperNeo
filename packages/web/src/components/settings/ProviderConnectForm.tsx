import { useState } from 'preact/hooks';
import { openExternalLink } from '../../lib/external-links.ts';
import { english, t } from '../../lib/i18n/index.ts';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/Button.tsx';
import { FORM_CONTROL_CLASS, FORM_LABEL_CLASS, FormField } from '../ui/FormField.tsx';
import { type BuiltInProviderPreset, KIMI_REGIONS, type KimiRegion } from './provider-catalog.ts';

export interface ProviderConnectFormProps {
  preset: BuiltInProviderPreset;
  busy: 'key' | 'sign-in' | null;
  error: string | null;
  onConnect: (input: { apiKey?: string; region?: KimiRegion }) => void;
  onSignIn?: () => void;
  initialRegion?: KimiRegion;
  onRegionChange?: () => void;
  inDrawer?: boolean;
  submitLabel?: string;
}

export function ProviderConnectForm({
  preset,
  busy,
  error,
  onConnect,
  onSignIn,
  initialRegion = 'china',
  onRegionChange,
  inDrawer,
  submitLabel = 'Connect',
}: ProviderConnectFormProps) {
  const [apiKey, setApiKey] = useState('');
  const [region, setRegion] = useState<KimiRegion>(initialRegion);
  const isKimi = preset.providerId === 'kimi';
  const needsKey = preset.authType === 'api_key';
  const keyUrl = isKimi ? KIMI_REGIONS[region].keyUrl : preset.keyUrl;
  const key = apiKey.trim();
  const text = inDrawer ? t : english;

  return (
    <div class="space-y-5">
      {onSignIn && preset.signIn && (
        <div class="space-y-3">
          <p class="text-sm text-fg-soft">{text(preset.signIn.hint)}</p>
          <Button
            fullWidth
            onClick={onSignIn}
            loading={busy === 'sign-in'}
            disabled={busy !== null}
          >
            {text('providers.signInWith', { name: preset.signIn.name })}
          </Button>
        </div>
      )}

      {onSignIn && preset.signIn && needsKey && (
        <div class="flex items-center gap-3 text-xs text-fg-faint">
          <span class="h-px flex-1 bg-line" />
          {text('providers.orKey')}
          <span class="h-px flex-1 bg-line" />
        </div>
      )}

      {preset.authType !== 'oauth' && (
        <form
          class="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (busy || (needsKey && !key)) return;
            onConnect({
              ...(needsKey ? { apiKey: key } : {}),
              ...(isKimi ? { region } : {}),
            });
          }}
        >
          {preset.setup && <p class="text-sm text-fg-soft">{preset.setup}</p>}
          {isKimi && (
            <FormField label={text('providers.region')}>
              <select
                value={region}
                disabled={inDrawer && busy !== null}
                onChange={(event) => {
                  setRegion(event.currentTarget.value as KimiRegion);
                  onRegionChange?.();
                }}
                class={FORM_CONTROL_CLASS}
              >
                {Object.entries(KIMI_REGIONS).map(([value, { label }]) => (
                  <option key={value} value={value}>
                    {text(label)}
                  </option>
                ))}
              </select>
            </FormField>
          )}
          {needsKey && (
            <div>
              <div class="flex items-baseline justify-between gap-3">
                <label for="provider-api-key" class={FORM_LABEL_CLASS}>
                  {text('providers.key')}
                </label>
                {keyUrl && (
                  <button
                    type="button"
                    onClick={() => openExternalLink(keyUrl)}
                    class="text-xs text-accent hover:underline"
                  >
                    {text('providers.getKey')}
                  </button>
                )}
              </div>
              <input
                id="provider-api-key"
                type="password"
                autocomplete="off"
                placeholder={text('providers.pasteKey')}
                value={apiKey}
                onInput={(event) => setApiKey(event.currentTarget.value)}
                class={cn(FORM_CONTROL_CLASS, 'font-mono')}
              />
            </div>
          )}
          <Button
            type="submit"
            fullWidth
            variant={onSignIn && preset.signIn ? 'secondary' : 'primary'}
            loading={busy === 'key'}
            disabled={busy !== null || (needsKey && !key)}
          >
            {needsKey ? submitLabel : `Add ${preset.displayName}`}
          </Button>
          {inDrawer && needsKey && <p class="text-xs text-fg-muted">{t('providers.storage')}</p>}
        </form>
      )}

      {error && (
        <p role="alert" class="break-words text-sm text-danger-soft">
          {error}
        </p>
      )}
    </div>
  );
}
