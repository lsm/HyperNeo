import { english } from '../../lib/i18n/index.ts';
import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import {
  logoutProvider,
  refreshProvider,
  testProvider,
  updateProvider,
} from '../../lib/api-helpers.ts';
import { toast } from '../../lib/toast.ts';
import { cn, getRelativeTime } from '../../lib/utils.ts';
import { Button } from '../ui/Button.tsx';
import { FORM_CONTROL_CLASS } from '../ui/FormField.tsx';
import { readProviderConfig, saveProviderConfig } from './provider-config.ts';
import { KIMI_REGIONS } from './provider-catalog.ts';
import type { EnrichedProvider } from './provider-status.ts';
import { SettingsGroup, SettingsRow, SettingsSection, SettingsSelect } from './SettingsSection.tsx';

type Action = 'key' | 'region' | 'refresh' | 'sign-out' | 'test';

function checkText({ healthStatus, lastHealthCheckAt }: EnrichedProvider): string {
  if (!lastHealthCheckAt || healthStatus === 'unknown') return 'Not checked yet';
  const when = getRelativeTime(lastHealthCheckAt);
  return healthStatus === 'healthy' ? `Worked ${when}` : `Failed ${when}`;
}

export function ProviderConnection({
  provider,
  onChanged,
  onSignIn,
  signingIn,
  onEditServer,
  panel,
}: {
  provider: EnrichedProvider;
  onChanged: () => Promise<void>;
  onSignIn: () => void;
  signingIn: boolean;
  onEditServer: () => void;
  panel?: ComponentChildren;
}) {
  const [busy, setBusy] = useState<Action | null>(null);
  const [apiKey, setApiKey] = useState('');
  const [testError, setTestError] = useState<string | null>(null);
  const { providerId, displayName, authType, authStatus } = provider;
  const custom = provider.kind === 'custom_endpoint';
  const anthropic = providerId === 'anthropic';
  const connected = provider.available || Boolean(authStatus?.isAuthenticated);
  const inherited = authStatus?.credentialSource === 'inherited';
  const signedIn = connected && (authStatus?.method ?? authType) === 'oauth';
  const hasKey = connected && !signedIn;
  const canSignOut = (connected || authStatus?.needsRefresh) && !inherited;

  const run = async (action: Action, work: () => Promise<string | null>) => {
    setBusy(action);
    try {
      const message = await work();
      if (message) toast.success(message);
      await onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Something went wrong. Try again.');
    } finally {
      setBusy(null);
    }
  };

  const test = () =>
    run('test', async () => {
      setTestError(null);
      const result = await testProvider(provider.id);
      if (!result.healthy) setTestError(result.error || 'The check failed without a reason.');
      return result.healthy ? `${displayName} works` : null;
    });

  const saveKey = () =>
    run('key', async () => {
      await updateProvider(provider.id, {}, { apiKey: apiKey.trim() });
      setApiKey('');
      return 'API key saved';
    });

  const saveRegion = (region: string) =>
    run('region', async () => {
      await saveProviderConfig(provider.id, { region });
      return 'Region saved';
    });

  const signOut = () =>
    run('sign-out', async () => {
      const result = await logoutProvider(providerId);
      if (!result.success) throw new Error(result.error || 'Could not sign out');
      return `Signed out of ${displayName}`;
    });

  const refresh = () =>
    run('refresh', async () => {
      const result = await refreshProvider(providerId);
      if (!result.success) throw new Error(result.error || 'Could not refresh the sign-in');
      return 'Sign-in refreshed';
    });

  const accountText = authStatus?.needsRefresh
    ? 'The sign-in needs a refresh'
    : !signedIn
      ? 'Not signed in'
      : inherited
        ? 'Using your Claude Code sign-in'
        : authStatus?.user?.email
          ? `Signed in as ${authStatus.user.email}`
          : 'Signed in';

  return (
    <SettingsSection title="Connection">
      <SettingsGroup>
        {(authType === 'oauth' || anthropic) && (
          <SettingsRow label="Account" description={accountText}>
            <div class="flex flex-wrap items-center justify-end gap-2">
              {canSignOut && !hasKey && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={signOut}
                  loading={busy === 'sign-out'}
                  disabled={busy !== null}
                >
                  Sign out
                </Button>
              )}
              {authStatus?.needsRefresh && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={refresh}
                  loading={busy === 'refresh'}
                  disabled={busy !== null}
                >
                  Refresh sign-in
                </Button>
              )}
              {(!signedIn || anthropic) && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={onSignIn}
                  loading={signingIn}
                  disabled={busy !== null}
                >
                  {signedIn ? 'Switch account' : 'Sign in'}
                </Button>
              )}
            </div>
          </SettingsRow>
        )}

        {!custom && (authType === 'api_key' || anthropic) && (
          <SettingsRow
            label="API key"
            description={
              hasKey
                ? inherited
                  ? 'Using a key from the environment'
                  : 'A key is saved. Paste a new one to replace it.'
                : 'No key saved'
            }
            layout="stacked"
          >
            <form
              class="flex flex-wrap justify-end gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (apiKey.trim() && busy === null) void saveKey();
              }}
            >
              <input
                type="password"
                autocomplete="off"
                aria-label="API key"
                placeholder={hasKey ? 'New API key' : 'Enter API key'}
                value={apiKey}
                onInput={(event) => setApiKey(event.currentTarget.value)}
                class={cn(FORM_CONTROL_CLASS, 'min-w-48 flex-1 font-mono')}
              />
              <div class="flex gap-2">
                {hasKey && canSignOut && !apiKey && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={signOut}
                    loading={busy === 'sign-out'}
                    disabled={busy !== null}
                  >
                    Remove key
                  </Button>
                )}
                <Button
                  type="submit"
                  size="sm"
                  variant="secondary"
                  loading={busy === 'key'}
                  disabled={!apiKey.trim() || busy !== null}
                >
                  Save key
                </Button>
              </div>
            </form>
          </SettingsRow>
        )}

        {providerId === 'kimi' && !custom && (
          <SettingsRow label="Region" description="Must match where your Kimi account was made.">
            <SettingsSelect
              value={readProviderConfig(provider).region === 'global' ? 'global' : 'china'}
              options={Object.entries(KIMI_REGIONS).map(([value, { label }]) => ({
                value,
                label: english(label),
              }))}
              disabled={busy !== null}
              onChange={saveRegion}
            />
          </SettingsRow>
        )}

        {custom && (
          <SettingsRow label="Server" description={provider.baseUrl}>
            <Button size="sm" variant="secondary" onClick={onEditServer}>
              Edit server
            </Button>
          </SettingsRow>
        )}

        <div>
          <SettingsRow label="Connection check" description={checkText(provider)}>
            <Button
              size="sm"
              variant="secondary"
              onClick={test}
              loading={busy === 'test'}
              disabled={busy !== null}
            >
              Test connection
            </Button>
          </SettingsRow>
          {testError && (
            <p role="alert" class="-mt-1 break-words px-4 pb-3 text-xs text-danger-soft">
              {testError}
            </p>
          )}
        </div>
      </SettingsGroup>
      {panel}
    </SettingsSection>
  );
}
