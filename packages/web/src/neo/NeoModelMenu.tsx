import { thinkingRank } from '@hyperneo/shared/thinking';
import { THINKING_OPTIONS, type ModelInfo, type Thinking } from '@hyperneo/shared';
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  filterModelsBySearch,
  groupModelsByProvider,
  getProviderLabel,
} from '../hooks/useModelSwitcher.ts';
import { ProviderLogo } from '../components/ProviderLogo.tsx';
import { english, t } from '../lib/i18n/index.ts';
import { NeoIcon } from './NeoIcon.tsx';

export function NeoModelMenu({
  id = 'neo-preferences',
  models,
  current,
  level,
  showThinking = true,
  thinkingOptions = THINKING_OPTIONS,
  thinkingNote,
  busy,
  loading,
  working,
  scope = { idle: 'For this conversation', working: 'Available after this reply' },
  onModel,
  onThinking,
  onClose,
  onReload,
  align = 'left',
  children,
  summary,
  roles,
}: {
  id?: string;
  models: ModelInfo[];
  current?: ModelInfo;
  level: Thinking | null;
  showThinking?: boolean;
  thinkingOptions?: typeof THINKING_OPTIONS;
  thinkingNote?: string;
  busy: boolean;
  loading: boolean;
  working: boolean;
  scope?: { idle: string; working: string };
  onModel: (model: ModelInfo) => void;
  onThinking: (level: Thinking) => void;
  onClose: () => void;
  onReload?: () => void;
  align?: 'left' | 'right' | 'trigger' | 'drawer';
  children?: ComponentChildren;
  summary?: { model: string; client: string };
  roles?: string[];
}) {
  const position = {
    drawer: 'top-full left-0 w-full',
    left: 'bottom-full -left-10 sm:left-0',
    right: 'bottom-full right-0',
    trigger: 'bottom-full left-0',
  }[align];
  const [query, setQuery] = useState('');
  const [section, setSection] = useState<'Settings' | 'Model' | 'Client'>('Settings');
  const back = useRef<HTMLButtonElement>(null);
  const modelRow = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (roles) list.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    else if (!summary) search.current?.focus();
    else if (section === 'Settings') modelRow.current?.focus();
    else back.current?.focus();
  }, [!!summary, section]);
  const openSection = (next: typeof section) => {
    setQuery('');
    setSection(next);
  };
  const text = align === 'drawer' ? t : english;
  const modelTitle = showThinking ? text('neo.models.title') : 'Model';
  const rows =
    summary &&
    ([
      { name: 'Model', label: modelTitle, value: summary.model, available: true },
      { name: 'Client', label: 'Client', value: summary.client, available: !!children },
    ] as const);
  const showModels = !summary || section === 'Model';
  const visible = roles ? models : filterModelsBySearch(models, query);
  const groups = roles ? new Map([['', visible]]) : groupModelsByProvider(visible);
  return (
    <div
      id={id}
      role="group"
      aria-label={summary ? 'Model, client and thinking settings' : text('neo.models.settings')}
      class={`neo-arrive absolute ${position} z-30 mb-3 flex ${align === 'drawer' ? '' : align === 'right' ? 'w-[360px] max-w-[calc(100vw-96px)] sm:max-w-[calc(100vw-64px)]' : 'w-[360px] max-w-[calc(100vw-64px)]'} flex-col overflow-hidden rounded-2xl border border-line-strong bg-surface-raised shadow-xl ${summary && section === 'Model' ? 'new-chat-model-search' : ''}`}
      style={{
        maxHeight:
          align === 'trigger'
            ? 'var(--model-menu-height, min(580px, calc(var(--safe-height, 100dvh) / 2 - 32px)))'
            : 'min(580px, calc(100dvh - var(--neo-composer-height, 190px) - 90px))',
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div class="flex shrink-0 items-center justify-between px-4 pb-2 pt-3">
        <div class="flex items-center gap-2">
          {summary && section !== 'Settings' && (
            <button
              type="button"
              ref={back}
              aria-label="Back to settings"
              class="inline-flex size-8 items-center justify-center rounded-lg text-fg-muted hover:bg-fill-soft pointer-coarse:size-11"
              onClick={() => openSection('Settings')}
            >
              <NeoIcon name="back" class="!h-4 !w-4" />
            </button>
          )}
          <h2 class="text-sm font-medium">
            {section === 'Client'
              ? 'Client'
              : section === 'Model' || !summary
                ? modelTitle
                : 'Chat settings'}
          </h2>
        </div>
        <button
          type="button"
          aria-label={text('neo.models.close')}
          class="inline-flex items-center justify-center rounded-lg p-1.5 text-fg-muted hover:bg-fill-soft pointer-coarse:size-11"
          onClick={onClose}
        >
          <NeoIcon name="close" class="!h-4 !w-4" />
        </button>
      </div>
      {rows && section === 'Settings' && (
        <div class="min-h-0 overflow-y-auto px-3 pb-3">
          {rows.map(({ name, label, value, available }) => (
            <button
              key={name}
              ref={name === 'Model' ? modelRow : undefined}
              type="button"
              disabled={!available}
              aria-label={`${label}, ${value}`}
              class="flex min-h-11 w-full items-center gap-3 rounded-lg px-2 py-2 text-left text-sm text-fg hover:bg-fill-soft disabled:hover:bg-transparent"
              onClick={() => openSection(name)}
            >
              <span>{label}</span>
              <span class="min-w-0 flex-1 truncate text-right text-fg-muted">{value}</span>
              {available && (
                <NeoIcon name="chevron" class="!rotate-90 !h-3.5 !w-3.5 shrink-0 text-fg-faint" />
              )}
            </button>
          ))}
        </div>
      )}
      {!roles && (
        <div class={`relative mx-3 mb-2 shrink-0 ${showModels ? '' : 'hidden'}`}>
          <NeoIcon
            name="search"
            class="pointer-events-none absolute left-3 top-2.5 !h-4 !w-4 text-fg-faint"
          />
          <input
            ref={search}
            type="search"
            aria-label="Search models"
            placeholder="Find a model or provider…"
            value={query}
            onInput={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                list.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
              }
            }}
            class="w-full rounded-xl border border-line bg-surface py-2 pl-9 pr-3 text-sm text-fg placeholder:text-fg-faint focus:border-accent/50 focus:outline-none"
          />
        </div>
      )}
      <div
        ref={list}
        role="group"
        aria-label={text('neo.models.list')}
        class={`min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-2 pb-3 ${showModels ? '' : 'hidden'}`}
        style={{ maxHeight: '380px' }}
        onKeyDown={(event) => {
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
          const buttons = [
            ...(list.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []),
          ];
          const index = buttons.indexOf(event.target as HTMLButtonElement);
          if (index < 0) return;
          event.preventDefault();
          const next =
            event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? buttons.length - 1
                : index + (event.key === 'ArrowDown' ? 1 : -1);
          if (next < 0) search.current?.focus();
          else buttons[Math.min(next, buttons.length - 1)]?.focus();
        }}
      >
        {[...groups].map(([provider, entries]) => (
          <section
            key={provider}
            aria-label={
              roles
                ? align === 'drawer'
                  ? t('drawer.model')
                  : 'Neo models'
                : getProviderLabel(provider)
            }
          >
            {!roles && (
              <h3 class="flex items-center gap-2 px-3 pb-1 pt-2 text-[11px] font-medium text-fg-faint">
                <ProviderLogo provider={provider} class="h-3.5 w-3.5" />
                {getProviderLabel(provider)}
              </h3>
            )}
            {entries.map((item, index) => {
              const selected = item.id === current?.id && item.provider === current.provider;
              return (
                <button
                  key={`${item.provider}:${item.id}`}
                  type="button"
                  aria-label={`${item.name} · ${getProviderLabel(item.provider)}`}
                  aria-pressed={selected}
                  disabled={busy || item.available === false}
                  title={item.available === false ? text('neo.models.unavailable') : undefined}
                  onClick={() => onModel(item)}
                  class={`flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left transition-colors focus-visible:outline-accent disabled:opacity-50 ${selected ? 'bg-accent/10 text-accent' : 'text-fg-soft hover:bg-fill-soft'}`}
                >
                  {roles && <ProviderLogo provider={item.provider} class="h-3.5 w-3.5 shrink-0" />}
                  <span class="min-w-0 flex-1">
                    <span class="block text-sm font-medium">{item.name}</span>
                  </span>
                  {roles?.[index] && (
                    <span data-neo-model-role class="shrink-0 text-[11px] text-fg-faint">
                      {roles[index]}
                    </span>
                  )}
                  {selected && <NeoIcon name="check" class="!h-4 !w-4" />}
                </button>
              );
            })}
          </section>
        ))}
        {!visible.length && (
          <p role="status" class="px-3 py-6 text-center text-sm text-fg-muted">
            {loading
              ? text('neo.models.loading')
              : query
                ? 'No matching models. Try another name.'
                : text('neo.models.empty')}
          </p>
        )}
        {!loading && !models.length && onReload && (
          <button type="button" onClick={onReload} class="w-full p-2 text-sm text-accent">
            {text('neo.models.reload')}
          </button>
        )}
      </div>
      {(!summary || section === 'Client') && children}
      {showThinking && showModels && (
        <div class={`shrink-0 border-t border-line bg-surface/40 ${summary ? 'px-3' : 'p-3'}`}>
          {!summary && (
            <div class="mb-2 flex items-center justify-between">
              <span class="text-xs font-medium text-fg-muted">{text('session.thinking')}</span>
              <span class="text-[10px] text-fg-faint">{working ? scope.working : scope.idle}</span>
            </div>
          )}
          <ThinkingSlider
            level={level}
            text={text}
            options={
              align === 'drawer'
                ? thinkingOptions.map(({ value }) => ({
                    value,
                    label: t(`neo.models.level.${value}`),
                  }))
                : thinkingOptions
            }
            busy={busy}
            onThinking={onThinking}
            compact={!!summary}
          />
          {thinkingNote && <p class="mt-1.5 text-xs text-fg-muted">{thinkingNote}</p>}
        </div>
      )}
    </div>
  );
}

function nearestOptionIndex(level: Thinking | null, options: { value: Thinking }[]): number {
  const rank = thinkingRank(level);
  let best = 0;
  options.forEach((option, index) => {
    const distance = Math.abs(thinkingRank(option.value) - rank);
    if (distance < Math.abs(thinkingRank(options[best].value) - rank)) best = index;
  });
  return best;
}

function ThinkingSlider({
  text,
  level,
  options,
  busy,
  onThinking,
  compact,
}: {
  level: Thinking | null;
  text: typeof t;
  options: { value: Thinking; label: string }[];
  busy: boolean;
  onThinking: (level: Thinking) => void;
  compact: boolean;
}) {
  const [preview, setPreview] = useState<number | null>(null);
  const selected = nearestOptionIndex(level, options);
  const shown = preview ?? selected;
  const shownLabel = level === null && preview === null ? 'Choose' : options[shown].label;
  const pick = (index: number) => {
    setPreview(null);
    if (
      options[index] &&
      (level === null || thinkingRank(options[index].value) !== thinkingRank(level))
    )
      onThinking(options[index].value);
  };
  return (
    <div class={`flex items-center gap-3 ${compact ? '' : 'rounded-xl bg-surface px-3 py-2'}`}>
      {compact && (
        <span class="shrink-0 text-xs font-medium text-fg-muted">{text('session.thinking')}</span>
      )}
      <div class="relative min-w-0 flex-1">
        <input
          type="range"
          min={0}
          max={options.length - 1}
          step={1}
          value={shown}
          disabled={busy}
          aria-label={text('session.thinking')}
          aria-valuetext={shownLabel}
          onInput={(event) => setPreview(Number((event.target as HTMLInputElement).value))}
          onChangeCapture={(event) => pick(Number((event.target as HTMLInputElement).value))}
          onClick={(event) => {
            if (level === null) pick(Number((event.target as HTMLInputElement).value));
          }}
          class={`w-full cursor-pointer accent-accent disabled:cursor-not-allowed disabled:opacity-50 ${compact ? 'block h-11' : ''}`}
        />
        {!compact && (
          <div aria-hidden="true" class="mt-0.5 flex justify-between px-[7px]">
            {options.map((option, index) => (
              <span
                key={option.value}
                title={option.label}
                class={`h-1 w-1 rounded-full ${index <= shown ? 'bg-accent' : 'bg-line-strong'}`}
              />
            ))}
          </div>
        )}
      </div>
      <span
        class="w-[4.5rem] shrink-0 text-right text-xs font-medium text-accent"
        data-testid="thinking-slider-label"
      >
        {shownLabel}
      </span>
    </div>
  );
}
