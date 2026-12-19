import { cn } from '../../lib/utils.ts';
import { providerLogoColor } from '../../lib/provider-brand.ts';
import { ChevronDownGlyph } from '../icons/common-glyphs.tsx';
import { ProviderLogo } from '../ProviderLogo.tsx';
import { StatusDot } from '../ui/StatusDot.tsx';
import { type EnrichedProvider, providerStatus } from './provider-status.ts';

const STATUS_TEXT = {
  success: 'text-fg-muted',
  neutral: 'text-fg-muted',
  warning: 'text-warning-soft',
  danger: 'text-danger-soft',
} as const;

export function ProviderRow({
  provider,
  expanded,
  busy,
  onOpen,
  onToggleEnabled,
}: {
  provider: EnrichedProvider;
  expanded: boolean;
  busy: boolean;
  onOpen: () => void;
  onToggleEnabled: () => void;
}) {
  const status = providerStatus(provider);
  return (
    <div class="relative flex items-center gap-3 px-4 py-3 transition-colors hover:bg-fill-soft">
      <span
        class={cn(
          'flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-[10px] border border-line bg-surface-raised',
          !provider.isEnabled && 'opacity-50 grayscale'
        )}
        style={{ color: providerLogoColor(provider.providerId) }}
      >
        <ProviderLogo provider={provider.providerId} class="h-5 w-5" />
      </span>

      <div class="min-w-0 flex-1">
        <div class="flex min-w-0 items-center gap-2">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={onOpen}
            class={cn(
              'min-w-0 cursor-pointer truncate text-left text-sm font-medium after:absolute after:inset-0',
              provider.isEnabled ? 'text-fg' : 'text-fg-muted'
            )}
          >
            {provider.displayName}
          </button>
          {provider.isDefault && <span class="st-chip st-chip-accent">Default</span>}
        </div>
        <div class="mt-0.5 flex min-w-0 items-center gap-1.5">
          <StatusDot tone={status.tone} size="xs" />
          <span class={cn('truncate text-xs', STATUS_TEXT[status.tone])} title={status.text}>
            {status.text}
          </span>
        </div>
      </div>

      <button
        type="button"
        role="switch"
        aria-checked={provider.isEnabled}
        aria-label={`Use ${provider.displayName}`}
        disabled={busy}
        onClick={onToggleEnabled}
        class={cn('st-switch z-10', provider.isEnabled && 'st-switch-on')}
      />
      <ChevronDownGlyph
        class={cn(
          'h-4 w-4 flex-shrink-0 text-fg-faint transition-transform',
          expanded && 'rotate-180'
        )}
        fill="none"
        viewBox="0 0 24 24"
        stroke="currentColor"
      />
    </div>
  );
}
