import { signal } from '@preact/signals';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { FallbackModelEntry, ModelInfo } from '@hyperneo/shared';
import type { ProviderAuthStatus } from '@hyperneo/shared/provider';
import {
  filterModelsBySearch,
  getProviderLabel,
  groupModelsByProvider,
  PROVIDER_LABELS,
} from '../../hooks/useModelSwitcher.ts';
import { ProviderLogo } from '../ProviderLogo.tsx';
import { Button } from '../ui/Button';

const SEARCH_FROM = 8;

const openPicker = signal<{ owner: object; key: string } | null>(null);

export function useInlinePicker<K extends string>() {
  const owner = useRef({}).current;
  const current = openPicker.value;
  const open = current?.owner === owner ? (current.key as K) : null;
  useEffect(
    () => () => {
      if (openPicker.value?.owner === owner) openPicker.value = null;
    },
    [owner]
  );
  function setOpen(key: K | null) {
    if (key !== null) openPicker.value = { owner, key };
    else if (openPicker.value?.owner === owner) openPicker.value = null;
  }
  return [open, setOpen] as const;
}

export interface InlineModelPickerProps {
  title: string;
  groupedModels: Map<string, ModelInfo[]>;
  providerAuthStatuses: Map<string, ProviderAuthStatus>;
  excludeModels: FallbackModelEntry[];
  selectionDisabled?: boolean;
  emptyMessage?: string;
  onSelect: (model: ModelInfo) => void;
  onClose: () => void;
}

export function InlineModelPicker({
  title,
  groupedModels,
  providerAuthStatuses,
  excludeModels,
  selectionDisabled = false,
  emptyMessage = 'All available models are already selected',
  onSelect,
  onClose,
}: InlineModelPickerProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const allModels = Array.from(groupedModels.values()).flat();
  const isExcluded = (m: ModelInfo) =>
    excludeModels.some((e) => e.model === m.id && e.provider === m.provider);
  const remaining = filterModelsBySearch(allModels, searchQuery).filter((m) => !isExcluded(m));
  const hasUnselectedModels = allModels.some((m) => !isExcluded(m));
  const visibleGroupedModels = groupModelsByProvider(remaining);
  const showSearch = allModels.length >= SEARCH_FROM;

  useEffect(() => {
    root.current
      ?.querySelector<HTMLElement>('input[type="search"], button[data-model]:not([disabled])')
      ?.focus();
  }, []);

  return (
    <div
      ref={root}
      role="group"
      aria-label={title}
      data-inline-model-picker
      class="overflow-hidden rounded-lg border border-line bg-surface-raised"
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        onClose();
      }}
    >
      <div class="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
        <span class="text-xs font-medium text-fg">{title}</span>
        <Button variant="ghost" size="xs" aria-label={`Cancel ${title}`} onClick={onClose}>
          Cancel
        </Button>
      </div>
      {showSearch && (
        <div class="border-b border-line px-3 py-2">
          <input
            type="search"
            value={searchQuery}
            onInput={(e) => setSearchQuery(e.currentTarget.value)}
            placeholder="Search models..."
            aria-label="Search models"
            class="w-full rounded border border-line-strong bg-surface px-2 py-1.5 text-sm text-fg placeholder:text-fg-faint focus:border-accent focus:outline-none"
          />
        </div>
      )}
      <div class="max-h-72 overflow-y-auto py-1">
        {selectionDisabled && (
          <p class="px-3 py-2 text-xs text-fg-faint">Wait or reconnect before selecting a model.</p>
        )}
        {Array.from(visibleGroupedModels.entries()).map(([provider, models]) => {
          const isAuthenticated = providerAuthStatuses.get(provider)?.isAuthenticated ?? false;
          return (
            <div key={provider}>
              <div class="px-3 py-1.5 text-xs font-semibold text-fg-muted">
                {PROVIDER_LABELS[provider] || getProviderLabel(provider)}
                {!isAuthenticated && <span class="ml-1 text-fg-faint">(not authenticated)</span>}
              </div>
              {models.map((model) => {
                const unavailable = model.available === false;
                return (
                  <button
                    key={`${model.provider}:${model.id}`}
                    type="button"
                    data-model
                    class={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                      unavailable || selectionDisabled
                        ? 'cursor-not-allowed opacity-50'
                        : 'hover:bg-fill-strong'
                    }`}
                    disabled={unavailable || selectionDisabled}
                    onClick={() => onSelect(model)}
                  >
                    <ProviderLogo provider={model.provider} class="h-4 w-4" />
                    <span class="flex-1 truncate text-fg-soft">{model.name}</span>
                    {unavailable && (
                      <span class="text-xs text-fg-faint" title="Not runnable on this account">
                        unavailable
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          );
        })}
        {remaining.length === 0 && (
          <div class="px-3 py-4 text-center text-sm text-fg-faint">
            {searchQuery.trim() && hasUnselectedModels ? 'No matching models' : emptyMessage}
          </div>
        )}
      </div>
    </div>
  );
}
