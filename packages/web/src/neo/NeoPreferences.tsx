import { parseThinking, THINKING_LABELS, thinkingRank } from '@hyperneo/shared/thinking';
import { readThinkingLevel } from '@hyperneo/shared';
import type { ModelInfo, Thinking } from '@hyperneo/shared';
import type { ProviderAuthStatus } from '@hyperneo/shared/provider';
import { useEffect, useRef, useState } from 'preact/hooks';
import { useModelSwitcher, filterModelsForPicker } from '../hooks/useModelSwitcher.ts';
import { useClickOutside } from '../hooks/useClickOutside.ts';
import type { NeoSnapshot } from '@hyperneo/shared/types/neo-snapshot';
import type { NeoModelPreference } from '@hyperneo/shared/types/settings';
import { connectionManager } from '../lib/connection-manager.ts';
import { invokeOperation } from '../lib/operations.ts';
import { connectionState } from '../lib/state.ts';
import { createSettingsPath, navigateToSettings } from '../lib/router.ts';
import { providerLogoColor, shortenModelName } from '../lib/provider-brand.ts';
import type { SessionStore } from '../lib/session-store.ts';
import { NeoModelMenu } from './NeoModelMenu.tsx';
import { english, t } from '../lib/i18n/index.ts';
import { NeoThinkingIcon } from './NeoThinkingIcon.tsx';
import { ProviderLogo } from '../components/ProviderLogo.tsx';

export type NeoPreference = NeoSnapshot['preferences'];

export function NeoPreferences({
  sessionId,
  store,
  onError,
  preference,
  onSaved,
  onMenuOpenChange,
  drawer,
  forSession,
}: {
  sessionId: string;
  store: SessionStore;
  onError: (message: string) => void;
  preference?: NeoPreference;
  onSaved?: () => void;
  onMenuOpenChange?: (open: boolean) => void;
  drawer?: boolean;
  forSession?: boolean;
}) {
  const pending = store.sessionInfo.value?.metadata?.pendingModelSwitch ?? null;
  const config = store.sessionInfo.value?.config;
  const model = useModelSwitcher(sessionId, pending, config);
  const [open, setOpen] = useState(false);
  useEffect(() => onMenuOpenChange?.(open), [open, onMenuOpenChange]);
  const [saving, setSaving] = useState(false);
  const [auth, setAuth] = useState(new Map<string, ProviderAuthStatus>());
  const [saved, setSaved] = useState<NeoModelPreference | null>(null);
  useEffect(() => setSaved(null), [preference]);
  const neo = forSession ? undefined : (saved ?? preference);
  const [heldSwitch, setHeldSwitch] = useState<'deferred' | 'failed' | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const connected = connectionState.value === 'connected';
  const pendingInfo = pending
    ? model.availableModels.find(
        (item) =>
          (item.id === pending.model || item.alias === pending.model) &&
          item.provider === pending.provider
      )
    : undefined;
  const info = model.currentModelInfo;
  const currentId = model.currentModel;
  const level = readThinkingLevel(
    neo?.thinkingLevel ?? pending?.thinkingLevel ?? config?.thinkingLevel
  );
  const activeLevel = readThinkingLevel(config?.thinkingLevel);
  const busy = saving || model.loading || !connected;
  useClickOutside(ref, () => setOpen(false), open);
  useEffect(() => {
    if (!open || !connected) return;
    let active = true;
    void connectionManager
      .getHubIfConnected()
      ?.request<{ providers: ProviderAuthStatus[] }>('auth.providers', {})
      .then((result) => {
        if (active) setAuth(new Map(result.providers.map((provider) => [provider.id, provider])));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [open, connected, model.availableModels]);
  const available = filterModelsForPicker(model.availableModels, auth, info?.provider, currentId);
  const models = [
    ...new Map(available.map((item) => [JSON.stringify([item.provider, item.id]), item])).values(),
  ];
  const live =
    drawer && !neo && info
      ? (models.find((item) => isEntry(item, { model: info.id, provider: info.provider })) ?? info)
      : info;
  const chain = forSession ? null : neoChain(neo, live, model.availableModels, models);
  const current =
    chain?.models[0] ??
    models.find(
      (item) =>
        (item.id === currentId || item.alias === currentId) && item.provider === info?.provider
    );
  const held = neo && heldSwitch && (!info || !isEntry(info, neo)) ? heldSwitch : null;
  const selected = drawer && neo ? current : live;
  const name = shortenModelName(selected?.name || config?.model || currentId || 'Model');
  const text = drawer ? t : english;
  const drawerName =
    drawer && !chain?.models.some((item) => item.available !== false)
      ? model.loading
        ? '…'
        : t('neo.models.addProvider')
      : name;
  const thinking = THINKING_LABELS[parseThinking(activeLevel) ?? 'off'];

  async function save(next: NeoModelPreference, picked = false) {
    setSaving(true);
    try {
      const hub = connectionManager.getHubIfConnected();
      if (!hub) throw new Error('Reconnect before changing the model.');
      if (forSession) {
        if ((picked && pending) || next.model !== currentId || next.provider !== info?.provider) {
          const switched = await hub.request<{ success: boolean; error?: string }>(
            'session.model.switch',
            { sessionId, model: next.model, provider: next.provider }
          );
          if (!switched.success) throw new Error(switched.error || t('session.modelFailed'));
        }
        if (thinkingRank(next.thinkingLevel) !== thinkingRank(level))
          await hub.request('session.thinking.set', { sessionId, level: next.thinkingLevel });
        await Promise.all([model.reload(), store.refresh()]);
        return;
      }
      const result = await invokeOperation<
        | { ok: true; preferences: NeoModelPreference; liveSwitch?: string }
        | { ok: false; reason: string }
      >(hub, 'neo.preferences.set', next);
      if (!result.ok) throw new Error(result.reason);
      setSaved(result.preferences);
      setHeldSwitch(
        result.liveSwitch === 'deferred' || result.liveSwitch === 'failed'
          ? result.liveSwitch
          : null
      );
      onSaved?.();
      await store.refresh();
    } catch (error) {
      onError(
        error instanceof Error
          ? error.message
          : forSession
            ? t('session.modelFailed')
            : 'Could not change Neo’s model.'
      );
    } finally {
      setSaving(false);
    }
  }

  async function changeModel(next: ModelInfo) {
    if (busy) return;
    if (
      next.provider.startsWith('anthropic') &&
      !info?.provider.startsWith('anthropic') &&
      !confirm(
        'Switching to this provider removes old thinking blocks for compatibility. Your messages and results stay. Continue?'
      )
    )
      return;
    const kept = neo && [neo, ...(neo.fallbacks ?? [])].find((entry) => isEntry(next, entry));
    await save(
      {
        model: next.id,
        provider: next.provider,
        thinkingLevel: kept ? readThinkingLevel(kept.thinkingLevel) : level,
      },
      true
    );
  }

  async function changeThinking(next: Thinking) {
    if (busy) return;
    if (!info || !currentId) {
      onError(
        forSession
          ? t('session.modelLoading')
          : 'Neo’s model hasn’t loaded yet. Try again in a moment.'
      );
      return;
    }
    const kept = neo ?? (forSession ? null : pending);
    await save({
      model: kept?.model ?? currentId,
      provider: kept?.provider ?? info.provider,
      thinkingLevel: next,
    });
  }

  const menuId = drawer
    ? 'neo-drawer-model'
    : forSession
      ? 'neo-preferences-session'
      : 'neo-preferences';
  const manageClass =
    'block w-full rounded-xl px-3 py-2 text-left text-sm text-accent hover:bg-fill-soft';
  function modelButton() {
    if (drawer)
      return (
        <button
          ref={trigger}
          type="button"
          class="neo-drawer-row w-full text-sm hover:bg-fill-soft"
          aria-expanded={open}
          aria-controls={menuId}
          onClick={() => setOpen(!open)}
        >
          <span class="shrink-0">{t('drawer.model')}</span>
          <span class="truncate text-fg-muted" title={drawerName}>
            {saving ? t('neo.models.switching') : drawerName}
          </span>
        </button>
      );
    return (
      <button
        ref={trigger}
        type="button"
        aria-label="Model and thinking"
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => setOpen(!open)}
        title={`${name} · Thinking: ${thinking}`}
        class="flex max-w-full min-w-0 items-center gap-1 rounded-full bg-control-fill px-2.5 min-h-8 py-0.5 text-sm text-fg-muted transition-colors hover:text-fg sm:gap-2"
      >
        <span class="flex shrink-0" style={{ color: providerLogoColor(selected?.provider) }}>
          <ProviderLogo provider={selected?.provider ?? 'anthropic'} class="h-3.5 w-3.5" />
        </span>
        <span class="flex min-w-0 flex-col items-start leading-tight">
          <span class="max-w-32 truncate">{saving ? 'Switching…' : name}</span>
          {pending && !saving && (
            <span data-pending-model-switch class="max-w-full truncate text-2xs text-accent">
              {shortenModelName(pendingInfo?.name ?? pending.model)} ·{' '}
              {t('composer.switchesNextTurn')}
            </span>
          )}
        </span>
        <span
          class="shrink-0"
          role="img"
          aria-label={`Thinking: ${thinking}`}
          title={`Thinking: ${thinking}`}
        >
          <NeoThinkingIcon level={activeLevel} />
        </span>
      </button>
    );
  }
  return (
    <div ref={ref} class="relative min-w-0">
      {modelButton()}
      {open && (
        <NeoModelMenu
          align={drawer ? 'drawer' : 'left'}
          id={menuId}
          models={drawer && chain ? drawerModels(chain.models, models) : (chain?.models ?? models)}
          roles={chain?.roles}
          current={current}
          level={level}
          busy={busy}
          loading={model.loading}
          working={store.isWorking.value}
          scope={
            forSession
              ? { idle: t('session.modelScope'), working: t('session.modelScopeWorking') }
              : { idle: text('neo.models.scope'), working: text('neo.models.working') }
          }
          onModel={(next) => void changeModel(next)}
          onThinking={(next) => void changeThinking(next)}
          onReload={() => void model.reload()}
          onClose={() => {
            setOpen(false);
            trigger.current?.focus();
          }}
        >
          {chain && (
            <div class="shrink-0 px-3 pb-3">
              {held && (
                <p role="status" class="px-3 pb-2 text-xs text-fg-muted">
                  {t(held === 'deferred' ? 'neo.models.deferred' : 'neo.models.switchFailed', {
                    name: chain.models[0].name,
                  })}
                </p>
              )}
              {drawer ? (
                <a href={createSettingsPath('neo')} class={manageClass}>
                  {t('neo.models.manage')}
                </a>
              ) : (
                <button
                  type="button"
                  class={manageClass}
                  onClick={() => {
                    setOpen(false);
                    navigateToSettings('neo');
                  }}
                >
                  {t('neo.models.manage')}
                </button>
              )}
            </div>
          )}
        </NeoModelMenu>
      )}
    </div>
  );
}

const isEntry = (item: ModelInfo, entry: { model: string; provider: string }) =>
  (item.id === entry.model || item.alias === entry.model) && item.provider === entry.provider;

function drawerModels(configured: ModelInfo[], catalog: ModelInfo[]): ModelInfo[] {
  return [
    ...configured,
    ...catalog.filter(
      (item) =>
        item.available !== false &&
        !configured.some((entry) => entry.provider === item.provider && entry.id === item.id)
    ),
  ];
}

function neoChain(
  neo: (NeoModelPreference & { saved?: boolean }) | null | undefined,
  live: ModelInfo | null,
  listed: ModelInfo[],
  runnable: ModelInfo[]
): { models: ModelInfo[]; roles: string[] } {
  if (!neo) return { models: live ? [live] : [], roles: live ? [t('neo.models.default')] : [] };
  const entries = [neo, ...(neo.fallbacks ?? [])].filter(
    (entry, index, all) =>
      all.findIndex((other) => other.model === entry.model && other.provider === entry.provider) ===
      index
  );
  const find = (from: ModelInfo[], entry: { model: string; provider: string }) =>
    from.find((item) => isEntry(item, entry));
  return {
    models: entries.map((entry) => {
      const known = find(runnable, entry);
      if (known) return known;
      const blocked = find(listed, entry);
      return blocked
        ? { ...blocked, available: false }
        : {
            id: entry.model,
            name: entry.model,
            alias: entry.model,
            family: entry.model,
            provider: entry.provider,
            contextWindow: 0,
            description: '',
            releaseDate: '',
            available: false,
          };
    }),
    roles: entries.map((_, index) =>
      index === 0
        ? t(neo.saved === false ? 'neo.models.default' : 'neo.models.primary')
        : t('neo.models.fallback', { n: index })
    ),
  };
}
