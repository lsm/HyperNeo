import { useState } from 'preact/hooks';
import { cn } from '../../lib/utils.ts';
import { FORM_CHECKBOX_CLASS, FORM_CONTROL_CLASS } from '../ui/FormField.tsx';

const SEARCH_FROM = 8;

export function ModelChecklist({
  models,
  checked,
  onChange,
  disabled = false,
}: {
  models: ReadonlyArray<{ id: string; name?: string }>;
  checked: ReadonlySet<string>;
  onChange: (ids: string[], checked: boolean) => void;
  disabled?: boolean;
}) {
  const [query, setQuery] = useState('');
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = models.filter((model) => {
    const text = `${model.id} ${model.name ?? ''}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
  const count = models.filter((model) => checked.has(model.id)).length;
  const allShown = shown.length > 0 && shown.every((model) => checked.has(model.id));

  return (
    <div class="overflow-hidden rounded-xl border border-line bg-surface">
      <div class="flex items-center gap-3 border-b border-line px-3 py-2">
        {models.length >= SEARCH_FROM && (
          <input
            type="search"
            aria-label="Search models"
            placeholder="Search models"
            value={query}
            onInput={(event) => setQuery(event.currentTarget.value)}
            class={cn(FORM_CONTROL_CLASS, 'min-w-0 flex-1')}
          />
        )}
        <span class="text-xs tabular-nums text-fg-muted">
          {count} of {models.length}
        </span>
        <button
          type="button"
          disabled={disabled || shown.length === 0}
          onClick={() =>
            onChange(
              shown.map((model) => model.id),
              !allShown
            )
          }
          class="ml-auto whitespace-nowrap text-xs text-accent hover:underline disabled:opacity-50"
        >
          {allShown ? 'Clear all' : 'Select all'}
        </button>
      </div>
      <div class="max-h-64 overflow-y-auto py-1">
        {shown.map((model) => (
          <label
            key={model.id}
            title={model.id}
            class="flex cursor-pointer items-center gap-3 px-3 py-1.5 hover:bg-fill-soft"
          >
            <input
              type="checkbox"
              checked={checked.has(model.id)}
              disabled={disabled}
              onChange={(event) => onChange([model.id], event.currentTarget.checked)}
              class={cn(FORM_CHECKBOX_CLASS, 'flex-shrink-0')}
            />
            <span class="min-w-0 flex-1 truncate text-sm text-fg">{model.name || model.id}</span>
            {model.name && model.name !== model.id && (
              <span class="min-w-0 max-w-[50%] truncate font-mono text-xs text-fg-faint">
                {model.id}
              </span>
            )}
          </label>
        ))}
        {shown.length === 0 && (
          <p class="px-3 py-4 text-center text-sm text-fg-muted">No model matches.</p>
        )}
      </div>
    </div>
  );
}
