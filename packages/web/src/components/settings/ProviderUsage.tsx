import { useEffect, useState } from 'preact/hooks';
import { toast } from '../../lib/toast.ts';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/Button.tsx';
import { readProviderConfig, saveProviderConfig } from './provider-config.ts';
import type { EnrichedProvider } from './provider-status.ts';
import { readProviderUsage, type UsageView } from './provider-usage.ts';
import { SettingsGroup, SettingsRow, SettingsSection, SettingsToggle } from './SettingsSection.tsx';

const NEARLY_USED_PERCENT = 80;

interface Reading {
  source: string;
  view?: UsageView;
  error?: string;
}

function ExtraCreditsSwitch({ provider }: { provider: EnrichedProvider }) {
  const [saving, setSaving] = useState(false);
  const on = readProviderConfig(provider).useExtraCredits === true;
  const save = async (useExtraCredits: boolean) => {
    setSaving(true);
    try {
      await saveProviderConfig(provider.id, { useExtraCredits });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save. Try again.');
    } finally {
      setSaving(false);
    }
  };
  return (
    <SettingsRow
      label="Use extra credits"
      description={
        on
          ? 'Extra credits count as usable, so the limits fill up only when they are spent too.'
          : 'Kept in reserve: shown here, but limits and model choice count only the plan.'
      }
    >
      <SettingsToggle
        checked={on}
        onChange={save}
        disabled={saving}
        aria-label="Use extra credits"
      />
    </SettingsRow>
  );
}

function UsageMeter({ label, percent, reset }: UsageView['limits'][number]) {
  return (
    <SettingsRow label={label} description={reset}>
      <div class="flex items-center gap-3">
        <div
          role="meter"
          aria-label={`${label} used`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          class="h-1.5 w-24 overflow-hidden rounded-full bg-line sm:w-48"
        >
          <div
            class={cn(
              'h-full rounded-full',
              percent === 100
                ? 'bg-danger'
                : percent >= NEARLY_USED_PERCENT
                  ? 'bg-warning'
                  : 'bg-accent'
            )}
            style={{ width: `${percent}%` }}
          />
        </div>
        <span class="w-20 text-right text-sm tabular-nums text-fg-muted">{percent}% used</span>
      </div>
    </SettingsRow>
  );
}

export function ProviderUsage({ provider }: { provider: EnrichedProvider }) {
  const { providerId, configJson, customEndpointConfigJson, authStatus } = provider;
  const readable =
    provider.isEnabled && (provider.available || Boolean(authStatus?.isAuthenticated));
  const source = JSON.stringify([
    providerId,
    configJson,
    customEndpointConfigJson,
    authStatus?.credentialVersion,
    authStatus?.user?.email,
  ]);
  const [reading, setReading] = useState<Reading | null>(null);
  const [loading, setLoading] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!readable) return;
    let live = true;
    setLoading(true);
    readProviderUsage(providerId)
      .then((view) => live && setReading({ source, view }))
      .catch(
        (err) =>
          live &&
          setReading({
            source,
            error: err instanceof Error ? err.message : 'Could not read the usage',
          })
      )
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [readable, source, attempt]);

  const current = reading?.source === source ? reading : null;
  const view = current?.view;
  const unasked = provider.kind === 'custom_endpoint' && !current;
  const silent = view?.supported === false && !view.detail;
  if (!readable || unasked || silent) return null;

  return (
    <SettingsSection
      title="Usage"
      description="Read from the provider each time you open this page."
      actions={
        <Button
          size="sm"
          variant="secondary"
          onClick={() => setAttempt((count) => count + 1)}
          loading={loading}
        >
          Refresh usage
        </Button>
      }
    >
      {current?.error && (
        <p role="alert" class="break-words px-1 text-sm text-danger-soft">
          {current.error}
        </p>
      )}
      {!current && (
        <SettingsGroup>
          <div class="st-empty">Reading usage…</div>
        </SettingsGroup>
      )}
      {view?.detail && <p class="break-words px-1 text-sm text-fg-muted">{view.detail}</p>}
      {view?.supported && (
        <SettingsGroup>
          {view.limits.map((limit, index) => (
            <UsageMeter key={`${index}:${limit.label}`} {...limit} />
          ))}
          {view.balances.map(({ label, text }, index) => (
            <SettingsRow key={`${index}:${label}`} label={label}>
              <span class="text-sm tabular-nums text-fg">{text}</span>
            </SettingsRow>
          ))}
          {view.balances.some((balance) => balance.extra) && (
            <ExtraCreditsSwitch provider={provider} />
          )}
          {view.limits.length + view.balances.length === 0 && (
            <div class="st-empty">This account has no limit or balance to show.</div>
          )}
        </SettingsGroup>
      )}
    </SettingsSection>
  );
}
