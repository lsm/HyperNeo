import { isOxapHarness } from '@hyperneo/shared/types/oxap-harnesses';
import type { SessionConfig } from '@hyperneo/shared';
import { listProviders } from '../lib/api-helpers.ts';
import { legacyThinkingLevel, THINKING_OPTIONS } from '@hyperneo/shared';
import type { ModelInfo, ThinkingLevel } from '@hyperneo/shared';
import type { ProviderAuthStatus } from '@hyperneo/shared/provider';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';

import { filterModelsForPicker, useClickOutside } from '../hooks';
import { connectionManager } from '../lib/connection-manager.ts';
import { connectionState } from '../lib/state.ts';
import { providerPillStyle, providerLogoColor, shortenModelName } from '../lib/provider-brand.ts';
import { NeoIcon } from '../neo/NeoIcon.tsx';
import { NeoModelMenu } from '../neo/NeoModelMenu.tsx';
import { ProviderLogo } from './ProviderLogo.tsx';
import { ThinkingLevelIcon } from './ThinkingLevelIcon.tsx';
import { Spinner } from './ui/Spinner.tsx';

interface ModelPickerProps {
  activeModelInfo: ModelInfo | null;
  activeModelLabel: string;
  availableModels: ModelInfo[];
  harness?: SessionConfig['harness'];
  provider?: string;
  loading: boolean;
  thinkingLevel: ThinkingLevel | null;
  thinkingOptions?: typeof THINKING_OPTIONS;
  showCodexUltraNote?: boolean;
  onSelectModel: (model: ModelInfo) => void;
  onSelectThinking: (level: ThinkingLevel) => void;
  onReload?: () => void;
  menuId?: string;
  disabled?: boolean;
  busy?: boolean;
  align?: 'left' | 'right' | 'trigger';
  newChatHarness?: {
    label: string;
    readyProviders?: readonly string[];
    unavailableProvider?: string;
    options: {
      label: string;
      selected: boolean;
      unavailableReason?: string;
      onSelect: () => void;
    }[];
  };
}

function solidPillStyle(provider: string | undefined) {
  const pill = providerPillStyle(provider);
  return {
    borderColor: pill.borderColor,
    backgroundColor: 'var(--color-surface-raised)',
    backgroundImage: `linear-gradient(${pill.backgroundColor}, ${pill.backgroundColor})`,
  };
}

export function ModelPicker({
  activeModelInfo,
  activeModelLabel,
  availableModels,
  harness,
  provider,
  loading,
  thinkingLevel,
  thinkingOptions = THINKING_OPTIONS,
  showCodexUltraNote = harness === 'oxap-codex',
  onSelectModel,
  onSelectThinking,
  onReload,
  menuId = 'model-preferences',
  disabled = false,
  busy = false,
  align = 'left',
  newChatHarness,
}: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const requestIdRef = useRef(0);
  const [providerAuthStatuses, setProviderAuthStatuses] = useState<Map<string, ProviderAuthStatus>>(
    new Map()
  );
  const [oxapProviders, setOxapProviders] = useState<Set<string> | null>(null);
  const [providerError, setProviderError] = useState(false);
  const isConnected = connectionState.value === 'connected';

  useClickOutside(ref, () => setOpen(false), open);

  const loadAuthStatuses = useCallback(() => {
    const hub = connectionManager.getHubIfConnected();
    if (!hub) return;
    const requestId = ++requestIdRef.current;
    hub
      .request<{ providers?: ProviderAuthStatus[] }>('auth.providers', {})
      .then((result) => {
        if (requestId !== requestIdRef.current) return;
        setProviderAuthStatuses(
          new Map((result.providers ?? []).map((provider) => [provider.id, provider]))
        );
      })
      .catch(() => {});
  }, []);

  const loadOxapProviders = useCallback(() => {
    void listProviders()
      .then(({ providers }) => {
        setProviderError(false);
        setOxapProviders(
          new Set(
            providers
              .filter((entry) => {
                try {
                  return isOxapHarness(
                    (JSON.parse(entry.configJson ?? '{}') as { harness?: unknown }).harness
                  );
                } catch {
                  return false;
                }
              })
              .map((entry) => entry.providerId)
          )
        );
      })
      .catch(() => setProviderError(true));
  }, []);

  useEffect(() => {
    if (!isConnected) return;
    loadAuthStatuses();
    if (harness !== undefined) loadOxapProviders();
  }, [isConnected, loadAuthStatuses, loadOxapProviders, harness]);

  useEffect(() => {
    const hub = connectionManager.getHubIfConnected();
    if (!hub) return;
    return hub.onEvent('providers.changed', () => {
      loadAuthStatuses();
      if (harness !== undefined) loadOxapProviders();
    });
  }, [loadAuthStatuses, loadOxapProviders, harness, connectionState.value]);

  const activeProvider = activeModelInfo?.provider;
  const readyProviders = newChatHarness?.readyProviders;
  const unavailableProvider = newChatHarness?.unavailableProvider;
  const models = filterModelsForPicker(
    availableModels.filter((model) => {
      if (unavailableProvider && model.provider === unavailableProvider) return false;
      return isOxapHarness(harness)
        ? model.provider === provider
        : harness === undefined ||
            model.provider === (provider ?? activeProvider) ||
            (oxapProviders !== null && !oxapProviders.has(model.provider));
    }),
    isOxapHarness(harness)
      ? new Map()
      : readyProviders?.length
        ? new Map(
            [...providerAuthStatuses].filter(([providerId]) => !readyProviders.includes(providerId))
          )
        : providerAuthStatuses,
    activeProvider,
    activeModelInfo?.id
  );
  const showThinking = thinkingOptions.length > 0;
  const level = thinkingLevel === null ? null : legacyThinkingLevel(thinkingLevel);
  const thinking =
    level === null
      ? 'Choose'
      : (thinkingOptions.find((option) => option.value === level)?.label ?? 'Default');
  const label = activeModelInfo
    ? shortenModelName(activeModelInfo.name, activeProvider)
    : activeModelLabel;
  const waiting = loading && availableModels.length === 0;
  const title = [label, newChatHarness?.label, showThinking && `Thinking: ${thinking}`]
    .filter(Boolean)
    .join(' · ');
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };

  return (
    <div class={`relative min-w-0 ${newChatHarness ? '' : 'max-w-[260px]'}`} ref={ref}>
      <button
        ref={trigger}
        type="button"
        onClick={() => setOpen(!open)}
        disabled={waiting || disabled}
        title={title}
        aria-label={
          newChatHarness ? 'Choose model, client and thinking' : 'Choose model and thinking'
        }
        aria-description={newChatHarness && `Client: ${newChatHarness.label}`}
        aria-expanded={open}
        aria-controls={menuId}
        class={`flex h-8 max-w-full items-center gap-1.5 rounded-full border px-2.5 text-xs text-fg-soft transition-colors hover:brightness-110 shadow-sm disabled:cursor-not-allowed disabled:opacity-50 ${newChatHarness ? 'sm:pointer-coarse:h-11' : ''}`}
        style={activeModelInfo ? solidPillStyle(activeProvider) : undefined}
      >
        {waiting || busy ? (
          <Spinner size="sm" />
        ) : activeModelInfo ? (
          <span class="flex shrink-0" style={{ color: providerLogoColor(activeProvider) }}>
            <ProviderLogo provider={activeProvider ?? 'anthropic'} class="h-4 w-4" />
          </span>
        ) : null}
        <span class="min-w-0 truncate">{label}</span>
        {newChatHarness && (
          <>
            <span aria-hidden="true" class="text-fg-faint">
              ·
            </span>
            <span class="shrink-0 text-fg-muted">{newChatHarness.label}</span>
          </>
        )}
        {showThinking && (
          <>
            <span aria-hidden="true" class="text-fg-faint">
              ·
            </span>
            <span class="shrink-0" role="img" aria-label={`Thinking: ${thinking}`}>
              <ThinkingLevelIcon level={level ?? 'off'} />
            </span>
          </>
        )}
        {!newChatHarness && (
          <NeoIcon
            name="chevron"
            class={`!h-3.5 !w-3.5 shrink-0 text-fg-faint transition-transform ${open ? 'rotate-180' : ''}`}
          />
        )}
      </button>
      {open && providerError && harness === 'sdk' && (
        <div role="alert" class="text-xs text-warning-soft">
          Could not load providers. Other providers may be unavailable.{' '}
          <button type="button" class="underline" onClick={loadOxapProviders}>
            Retry providers
          </button>
        </div>
      )}
      {open && (
        <NeoModelMenu
          id={menuId}
          models={models}
          current={activeModelInfo ?? undefined}
          level={level}
          showThinking={showThinking}
          thinkingOptions={thinkingOptions}
          thinkingNote={
            showCodexUltraNote && activeModelInfo?.codexReasoning?.levels.includes('ultra')
              ? 'OXAP cannot send ultra.'
              : undefined
          }
          busy={busy}
          align={align}
          loading={loading}
          working={false}
          onModel={onSelectModel}
          onThinking={onSelectThinking}
          onReload={onReload}
          onClose={close}
          summary={newChatHarness && { model: label, client: newChatHarness.label }}
        >
          {!!newChatHarness?.options.length && (
            <fieldset
              class="min-h-0 overflow-y-auto border-t border-line px-3 py-2"
              aria-label="Client"
            >
              {newChatHarness.options.map(({ label, selected, unavailableReason, onSelect }) => (
                <button
                  key={label}
                  type="button"
                  aria-pressed={selected}
                  disabled={!!unavailableReason}
                  onClick={() => {
                    onSelect();
                    close();
                  }}
                  class={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-sm pointer-coarse:min-h-11 focus-visible:outline-accent disabled:opacity-50 ${selected ? 'bg-accent/10 text-accent' : 'text-fg-soft hover:bg-fill-soft'}`}
                >
                  <span>
                    {label}
                    {unavailableReason && (
                      <span class="block text-fg-muted">{unavailableReason}</span>
                    )}
                  </span>
                  {selected && <NeoIcon name="check" class="!h-4 !w-4" />}
                </button>
              ))}
            </fieldset>
          )}
        </NeoModelMenu>
      )}
    </div>
  );
}
