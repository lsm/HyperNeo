import {
  AUTO_COMPACT_PERCENT_MAX,
  AUTO_COMPACT_PERCENT_MIN,
  type CustomEndpointModelCapabilities,
} from '@hyperneo/shared';
import { useState } from 'preact/hooks';
import { cn } from '../../lib/utils.ts';
import { ChevronDownGlyph, CloseGlyph } from '../icons/common-glyphs.tsx';
import { FORM_CHECKBOX_CLASS, FORM_CONTROL_CLASS, FormField } from '../ui/FormField.tsx';
import type { ModelDraft } from './CustomEndpointEditor.tsx';

const ABILITIES = [
  ['toolUse', 'Uses tools'],
  ['vision', 'Reads images'],
  ['thinking', 'Thinks'],
  ['streaming', 'Streams replies'],
  ['caching', 'Caches prompts'],
  ['streamUsage', 'Reports tokens while streaming'],
] as const;

export function CustomEndpointModelRow({
  model,
  onChange,
  onRemove,
}: {
  model: ModelDraft;
  onChange: (next: ModelDraft) => void;
  onRemove: () => void;
}) {
  const [open, setOpen] = useState(!model.id);
  const title = model.name || model.id || 'New model';
  const update = (patch: Partial<ModelDraft>) => onChange({ ...model, ...patch });
  const updateCap = (patch: Partial<CustomEndpointModelCapabilities>) =>
    onChange({
      ...model,
      capabilities: { ...model.capabilities, ...patch },
      resolved: { ...model.resolved, ...patch },
    });

  return (
    <div>
      <div class="flex items-center gap-2 px-4 py-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          class="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <ChevronDownGlyph
            class={cn(
              'h-3.5 w-3.5 flex-shrink-0 text-fg-faint transition-transform',
              !open && '-rotate-90'
            )}
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          />
          <span class="truncate text-sm text-fg">{title}</span>
          <span class="ml-auto whitespace-nowrap text-xs tabular-nums text-fg-faint">
            {Math.round(model.resolved.maxContextTokens / 1000)}k context
          </span>
        </button>
        <button
          type="button"
          onClick={onRemove}
          aria-label={`Remove ${title}`}
          class="rounded p-1.5 text-fg-faint hover:bg-fill-strong hover:text-danger"
        >
          <CloseGlyph class="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" />
        </button>
      </div>

      {open && (
        <div class="space-y-3 pr-4 pb-4 pl-10">
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FormField label="Model id">
              <input
                type="text"
                placeholder="qwen2.5-coder:14b"
                value={model.id}
                onInput={(event) => update({ id: event.currentTarget.value })}
                class={cn(FORM_CONTROL_CLASS, 'font-mono')}
              />
            </FormField>
            <FormField label="Name to show">
              <input
                type="text"
                placeholder="Same as the id"
                value={model.name ?? ''}
                onInput={(event) => update({ name: event.currentTarget.value || undefined })}
                class={FORM_CONTROL_CLASS}
              />
            </FormField>
            <FormField label="Context size (tokens)">
              <input
                type="number"
                min={1024}
                step={1024}
                value={model.resolved.maxContextTokens}
                onInput={(event) => {
                  const value = Number(event.currentTarget.value);
                  if (Number.isFinite(value) && value > 0) updateCap({ maxContextTokens: value });
                }}
                class={FORM_CONTROL_CLASS}
              />
            </FormField>
            <FormField label="Compact when this full (%)">
              <input
                type="number"
                min={AUTO_COMPACT_PERCENT_MIN}
                max={AUTO_COMPACT_PERCENT_MAX}
                step={5}
                value={model.resolved.autoCompactPercent}
                onInput={(event) => {
                  const value = Number(event.currentTarget.value);
                  if (Number.isFinite(value)) updateCap({ autoCompactPercent: value });
                }}
                class={FORM_CONTROL_CLASS}
              />
            </FormField>
            <FormField label="Id the server expects" class="sm:col-span-2">
              <input
                type="text"
                placeholder="Same as the model id"
                value={model.providerModelId ?? ''}
                onInput={(event) =>
                  update({ providerModelId: event.currentTarget.value || undefined })
                }
                class={cn(FORM_CONTROL_CLASS, 'font-mono')}
              />
            </FormField>
          </div>
          <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {ABILITIES.map(([key, label]) => (
              <label key={key} class="flex cursor-pointer items-center gap-2 text-sm text-fg-soft">
                <input
                  type="checkbox"
                  checked={model.resolved[key]}
                  onChange={(event) => updateCap({ [key]: event.currentTarget.checked })}
                  class={FORM_CHECKBOX_CLASS}
                />
                {label}
              </label>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
