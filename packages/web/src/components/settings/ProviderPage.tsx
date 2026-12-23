import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { deleteProvider } from '../../lib/api-helpers.ts';
import { providerLogoColor } from '../../lib/provider-brand.ts';
import { toast } from '../../lib/toast.ts';
import { ProviderLogo } from '../ProviderLogo.tsx';
import { ChevronDownGlyph } from '../icons/common-glyphs.tsx';
import { Button } from '../ui/Button.tsx';
import { ConfirmModal } from '../ui/ConfirmModal.tsx';
import { StatusDot } from '../ui/StatusDot.tsx';
import { CustomServerModels } from './CustomServerModels.tsx';
import { ProviderClient } from './ProviderClient.tsx';
import { ProviderConnection } from './ProviderConnection.tsx';
import { ProviderModels } from './ProviderModels.tsx';
import { ProviderUsage } from './ProviderUsage.tsx';
import { type EnrichedProvider, providerStatus } from './provider-status.ts';
import {
  SettingsDangerGroup,
  SettingsRow,
  SettingsSection,
  SettingsToggle,
} from './SettingsSection.tsx';
import type { ModelsDraft } from './useVisibleModels.ts';

export function ProviderPage({
  provider,
  busy,
  modelsDraft,
  onModelsDraft,
  onBack,
  onToggleEnabled,
  onSignIn,
  onEditServer,
  onChanged,
  panel,
}: {
  provider: EnrichedProvider;
  busy: boolean;
  modelsDraft: ModelsDraft | undefined;
  onModelsDraft: (draft: ModelsDraft | undefined) => void;
  onBack: () => void;
  onToggleEnabled: () => void;
  onSignIn: () => void;
  onEditServer: () => void;
  onChanged: () => Promise<void>;
  panel?: ComponentChildren;
}) {
  const top = useRef<HTMLDivElement>(null);
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const status = providerStatus(provider);
  const custom = provider.kind === 'custom_endpoint';

  useEffect(() => top.current?.scrollIntoView?.({ block: 'center' }), []);

  const remove = async () => {
    setRemoving(true);
    try {
      await deleteProvider(provider.id);
      toast.success(`${provider.displayName} removed`);
      onBack();
      await onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not remove the provider');
      setRemoving(false);
      setConfirming(false);
    }
  };

  return (
    <div>
      <div ref={top} class="pb-9">
        <button
          type="button"
          onClick={onBack}
          class="mb-4 flex items-center gap-1 text-sm text-fg-muted hover:text-fg"
        >
          <ChevronDownGlyph
            class="h-4 w-4 rotate-90"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          />
          All providers
        </button>
        <div class="flex items-center gap-4">
          <span
            class="flex h-12 w-12 flex-shrink-0 items-center justify-center rounded-xl border border-line bg-surface-raised"
            style={{ color: providerLogoColor(provider.providerId) }}
          >
            <ProviderLogo provider={provider.providerId} class="h-7 w-7" />
          </span>
          <div class="min-w-0 flex-1">
            <h3 class="truncate text-lg font-semibold text-fg">{provider.displayName}</h3>
            <div class="mt-0.5 flex items-center gap-1.5">
              <StatusDot tone={status.tone} size="xs" />
              <span class="truncate text-sm text-fg-muted" title={status.text}>
                {status.text}
              </span>
            </div>
          </div>
          <SettingsToggle
            checked={provider.isEnabled}
            onChange={onToggleEnabled}
            disabled={busy}
            aria-label={`Use ${provider.displayName}`}
          />
        </div>
      </div>

      <ProviderConnection
        provider={provider}
        onChanged={onChanged}
        onSignIn={onSignIn}
        signingIn={busy}
        onEditServer={onEditServer}
        panel={panel}
      />
      <ProviderUsage provider={provider} />
      {custom ? (
        <CustomServerModels provider={provider} onEdit={onEditServer} />
      ) : (
        <ProviderModels
          provider={provider}
          draft={modelsDraft}
          onDraft={onModelsDraft}
          onSaved={onChanged}
        />
      )}
      <ProviderClient provider={provider} onSaved={onChanged} />

      <SettingsSection>
        <SettingsDangerGroup>
          <SettingsRow
            label={`Remove ${provider.displayName}`}
            description={
              custom
                ? 'Deletes this server and its models from HyperNeo.'
                : 'Deletes its sign-in or key and its model choices from HyperNeo.'
            }
          >
            <Button size="sm" variant="secondary" onClick={() => setConfirming(true)}>
              Remove
            </Button>
          </SettingsRow>
        </SettingsDangerGroup>
      </SettingsSection>

      <ConfirmModal
        isOpen={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={remove}
        isLoading={removing}
        title={`Remove ${provider.displayName}?`}
        message="Sessions that use it will need another provider."
        confirmText="Remove provider"
      />
    </div>
  );
}
