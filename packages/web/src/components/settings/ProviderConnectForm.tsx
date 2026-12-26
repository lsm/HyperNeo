import { useState } from 'preact/hooks';
import { openExternalLink } from '../../lib/external-links.ts';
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
  submitLabel?: string;
}

export function ProviderConnectForm({
  preset,
  busy,
  error,
  onConnect,
  onSignIn,
  initialRegion = 'china',
  submitLabel = 'Connect',
}: ProviderConnectFormProps) {
  const [apiKey, setApiKey] = useState('');
  const [region, setRegion] = useState<KimiRegion>(initialRegion);
  const isKimi = preset.providerId === 'kimi';
  const needsKey = preset.authType === 'api_key';
  const keyUrl = isKimi ? KIMI_REGIONS[region].keyUrl : preset.keyUrl;
  const key = apiKey.trim();

  return (
    <div class="space-y-5">
      {onSignIn && preset.signIn && (
        <div class="space-y-3">
          <p class="text-sm text-fg-soft">{preset.signIn.hint}</p>
          <Button
            fullWidth
            onClick={onSignIn}
            loading={busy === 'sign-in'}
            disabled={busy !== null}
          >
            {preset.signIn.label}
          </Button>
        </div>
      )}

      {onSignIn && preset.signIn && needsKey && (
        <div class="flex items-center gap-3 text-xs text-fg-faint">
          <span class="h-px flex-1 bg-line" />
          or use an API key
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
            <FormField label="Account region">
              <select
                value={region}
                onChange={(event) => setRegion(event.currentTarget.value as KimiRegion)}
                class={FORM_CONTROL_CLASS}
              >
                {Object.entries(KIMI_REGIONS).map(([value, { label }]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </FormField>
          )}
          {needsKey && (
            <div>
              <div class="flex items-baseline justify-between gap-3">
                <label for="provider-api-key" class={FORM_LABEL_CLASS}>
                  API key
                </label>
                {keyUrl && (
                  <button
                    type="button"
                    onClick={() => openExternalLink(keyUrl)}
                    class="text-xs text-accent hover:underline"
                  >
                    Get a key
                  </button>
                )}
              </div>
              <input
                id="provider-api-key"
                type="password"
                autocomplete="off"
                placeholder="Paste your key"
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
