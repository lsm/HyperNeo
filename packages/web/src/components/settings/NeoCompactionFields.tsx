import { useEffect, useState } from 'preact/hooks';
import {
  NEO_COMPACTION_BOUNDS,
  NEO_COMPACTION_DEFAULTS,
  resolveCompactionLimits,
} from '@hyperneo/shared';
import type { NeoCompactionLimits } from '@hyperneo/shared/types/settings';

const FIELDS = [
  {
    key: 'turnEndTokens',
    label: 'Compact after a turn above',
    title: 'Neo finishes the turn, then compacts once.',
  },
  {
    key: 'hardLimitTokens',
    label: 'Always compact at',
    title: 'Neo compacts even in the middle of a turn.',
  },
] as const;

const inThousands = (value?: number) => (value === undefined ? '' : String(value / 1000));

export function planCompactionEdit(
  saved: NeoCompactionLimits,
  key: keyof NeoCompactionLimits,
  text: string
): { error: string } | { value: NeoCompactionLimits } {
  const { [key]: _previous, ...rest } = saved;
  const { min, max } = NEO_COMPACTION_BOUNDS[key];
  const tokens = Math.round(Number(text) * 1000);
  if (text.trim() && !(tokens >= min && tokens <= max))
    return { error: `Enter ${min / 1000} to ${max / 1000}, or leave it empty for the default.` };
  const value = text.trim() ? { ...rest, [key]: tokens } : rest;
  const limits = { ...NEO_COMPACTION_DEFAULTS, ...value };
  return limits.turnEndTokens < limits.hardLimitTokens
    ? { value }
    : {
        error: `The after-turn limit (${limits.turnEndTokens / 1000}K) must be below the always limit (${limits.hardLimitTokens / 1000}K).`,
      };
}

function defaultLimit(
  saved: NeoCompactionLimits,
  key: keyof NeoCompactionLimits,
  contextWindow?: number,
  provider?: string
) {
  const { [key]: _saved, ...rest } = saved;
  const policy = resolveCompactionLimits(
    { ...NEO_COMPACTION_DEFAULTS, ...rest },
    contextWindow,
    provider
  );
  return policy.ok ? inThousands(policy.value[key]) : '';
}

export function NeoCompactionFields({
  name,
  compaction = {},
  contextWindow,
  provider,
  disabled,
  onSave,
  onError,
}: {
  name: string;
  compaction?: NeoCompactionLimits;
  contextWindow?: number;
  provider: string;
  disabled: boolean;
  onSave: (compaction: NeoCompactionLimits) => void;
  onError: (message: string) => void;
}) {
  const { turnEndTokens, hardLimitTokens } = compaction;
  const [texts, setTexts] = useState({ turnEndTokens: '', hardLimitTokens: '' });
  useEffect(
    () =>
      setTexts({
        turnEndTokens: inThousands(turnEndTokens),
        hardLimitTokens: inThousands(hardLimitTokens),
      }),
    [turnEndTokens, hardLimitTokens]
  );
  function commit(key: keyof NeoCompactionLimits, text: string) {
    const plan = planCompactionEdit(compaction, key, text);
    if ('error' in plan) {
      setTexts({ ...texts, [key]: inThousands(compaction[key]) });
      onError(plan.error);
      return;
    }
    onError('');
    if (plan.value[key] !== compaction[key]) onSave(plan.value);
  }
  return (
    <>
      {FIELDS.map(({ key, label, title }) => (
        <label
          key={key}
          title={title}
          class="flex w-full items-center justify-between gap-3 text-xs text-fg-muted"
        >
          <span>{label}</span>
          <span class="flex shrink-0 items-center gap-1">
            <input
              type="number"
              aria-label={`${name} ${label.toLowerCase()}`}
              placeholder={defaultLimit(compaction, key, contextWindow, provider)}
              value={texts[key]}
              disabled={disabled}
              onInput={(event) => setTexts({ ...texts, [key]: event.currentTarget.value })}
              onBlur={(event) => commit(key, event.currentTarget.value)}
              class="w-24 rounded border border-line bg-surface px-2 py-1 text-xs text-fg"
            />
            <span class="w-3">K</span>
          </span>
        </label>
      ))}
    </>
  );
}
