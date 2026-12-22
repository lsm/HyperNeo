import { fitThinking, supportedThinking, THINKING_LABELS } from '@hyperneo/shared/thinking';
import { NeoFrontSettings, setFastReplies } from './NeoFrontSettings.tsx';
import { MODEL_LIST_REQUEST_TIMEOUT_MS } from '@hyperneo/shared/provider';
import {
  ModelChevronUpIcon as ChevronUpIcon,
  ModelChevronDownIcon as ChevronDownIcon,
  ModelXIcon as XIcon,
  ModelPlusIcon as PlusIcon,
  ModelPencilIcon as PencilIcon,
} from '../icons/panel-icons.tsx';
import { useEffect, useRef, useState } from 'preact/hooks';
import { NeoCompactionFields } from './NeoCompactionFields.tsx';
import {
  findSameModel,
  readThinkingLevel,
  PROVIDER_THINKING_MODES,
  THINKING_EFFORTS,
  THINKING_OPTIONS,
  type FallbackModelEntry,
  type ModelInfo,
  type NeoModelPreference,
  type Thinking,
} from '@hyperneo/shared';
import type { ComponentChildren } from 'preact';
import { invokeOperation } from '../../lib/operations.ts';
import type { ProviderAuthStatus } from '@hyperneo/shared/provider';
import { connectionState, globalSettings } from '../../lib/state.ts';
import { updateGlobalSettings } from '../../lib/api-helpers.ts';
import { toast } from '../../lib/toast.ts';
import { connectionManager } from '../../lib/connection-manager';
import {
  groupModelsByProvider,
  filterModelsForPicker,
  mapRawModelsToModelInfos,
  PROVIDER_LABELS,
  getProviderLabel,
  findDefaultModel,
} from '../../hooks/useModelSwitcher.ts';
import { SettingsSection } from './SettingsSection.tsx';
import { Spinner } from '../ui/Spinner';
import { Button } from '../ui/Button';
import { ConfirmModal } from '../ui/ConfirmModal.tsx';
import { listProviderAuthStatus } from '../../lib/api-helpers.ts';
import { ProviderLogo } from '../ProviderLogo.tsx';
import {
  InlineModelPicker,
  useInlinePicker,
  type InlineModelPickerProps,
} from './InlineModelPicker.tsx';

interface RawModelEntry {
  id: string;
  display_name: string;
  description: string;
  alias?: string;
  provider?: string;
}

interface FallbackChainEditorProps {
  models: FallbackModelEntry[];
  indexOffset?: number;
  availableModels: ModelInfo[];
  isUpdating: boolean;
  onMove: (index: number, direction: 'up' | 'down') => void;
  onRemove: (index: number) => void;
  controls?: (entry: FallbackModelEntry, index: number) => ComponentChildren;
  summary?: (entry: FallbackModelEntry, index: number) => string;
  canRemove?: (index: number) => boolean;
}

function FallbackChainEditor({
  models,
  indexOffset = 0,
  availableModels,
  isUpdating,
  onMove,
  onRemove,
  controls,
  summary,
  canRemove,
}: FallbackChainEditorProps) {
  const getDisplayInfo = (entry: FallbackModelEntry) => {
    const model = findSameModel(availableModels, entry);
    return { name: model?.name ?? entry.model, family: model?.family ?? 'sonnet' };
  };

  return (
    <div class="space-y-2">
      {models.map((entry, index) => {
        const displayInfo = getDisplayInfo(entry);
        return (
          <div
            key={`${entry.provider}:${entry.model}`}
            class="rounded-lg border border-line bg-surface-raised px-3 py-2"
          >
            <div class="flex items-center gap-2">
              <span class="w-4 shrink-0 text-xs font-medium text-fg-faint">
                {index + indexOffset + 1}.
              </span>
              <ProviderLogo provider={entry.provider} class="h-4 w-4 shrink-0" />
              <div class="min-w-0 flex-1">
                <div class="truncate text-sm text-fg-soft">{displayInfo.name}</div>
                <div class="truncate text-xs text-fg-faint">
                  {PROVIDER_LABELS[entry.provider] || getProviderLabel(entry.provider)}
                </div>
              </div>
              <div class="flex shrink-0 items-center">
                <button
                  class="rounded p-2 hover:bg-fill-strong disabled:cursor-not-allowed disabled:opacity-30"
                  onClick={() => onMove(index + indexOffset, 'up')}
                  disabled={(index === 0 && indexOffset === 0) || isUpdating}
                  title="Move up"
                >
                  <ChevronUpIcon />
                </button>
                <button
                  class="rounded p-2 hover:bg-fill-strong disabled:cursor-not-allowed disabled:opacity-30"
                  onClick={() => onMove(index + indexOffset, 'down')}
                  disabled={index === models.length - 1 || isUpdating}
                  title="Move down"
                >
                  <ChevronDownIcon />
                </button>
                <button
                  class="rounded p-2 hover:bg-danger/30 disabled:cursor-not-allowed disabled:opacity-30"
                  onClick={() => onRemove(index + indexOffset)}
                  disabled={isUpdating || canRemove?.(index + indexOffset) === false}
                  title="Remove"
                >
                  <XIcon class="h-4 w-4 text-danger" />
                </button>
              </div>
            </div>
            {controls && (
              <details class="group mt-1 pl-6">
                <summary class="flex min-h-9 cursor-pointer list-none items-center gap-1 text-xs text-fg-muted hover:text-fg-soft [&::-webkit-details-marker]:hidden">
                  <span class="transition-transform group-open:rotate-180">
                    <ChevronDownIcon />
                  </span>
                  <span>{summary?.(entry, index + indexOffset) ?? 'Options'}</span>
                </summary>
                <div class="space-y-3 pt-2 pb-1">{controls(entry, index + indexOffset)}</div>
              </details>
            )}
          </div>
        );
      })}
    </div>
  );
}

interface OverrideEditorProps {
  editingKey: string | null;
  availableModels: ModelInfo[];
  groupedModels: Map<string, ModelInfo[]>;
  providerAuthStatuses: Map<string, ProviderAuthStatus>;
  existingMapKeys: string[];
  initialChain: FallbackModelEntry[];
  onSave: (sourceKey: string, chain: FallbackModelEntry[]) => void;
  onClose: () => void;
}

function OverrideEditor({
  editingKey,
  availableModels,
  groupedModels,
  providerAuthStatuses,
  existingMapKeys,
  initialChain,
  onSave,
  onClose,
}: OverrideEditorProps) {
  const [sourceKey, setSourceKey] = useState<string>(editingKey ?? '');
  const [chain, setChain] = useState<FallbackModelEntry[]>(initialChain);
  const [picker, setPicker] = useInlinePicker<'source' | 'fallback'>();
  useEffect(() => {
    if (editingKey === null) setPicker('source');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const getDisplayInfo = (key: string) => {
    const [provider, ...rest] = key.split('/');
    const modelId = rest.join('/');
    const model = findSameModel(availableModels, { model: modelId, provider });
    return model
      ? { name: model.name, family: model.family, provider }
      : { name: modelId || key, family: 'sonnet', provider };
  };

  const handleSelectSource = (model: ModelInfo) => {
    const key = `${model.provider}/${model.id}`;
    setSourceKey(key);
    setPicker(null);
  };

  const handleAddFallback = (model: ModelInfo) => {
    if (chain.some((e) => e.model === model.id && e.provider === model.provider)) return;
    setChain((prev) => [...prev, { model: model.id, provider: model.provider ?? 'anthropic' }]);
    setPicker(null);
  };

  const handleMoveChain = (index: number, direction: 'up' | 'down') => {
    const newIndex = direction === 'up' ? index - 1 : index + 1;
    if (newIndex < 0 || newIndex >= chain.length) return;
    const next = [...chain];
    [next[index], next[newIndex]] = [next[newIndex], next[index]];
    setChain(next);
  };

  const handleRemoveChain = (index: number) => {
    setChain((prev) => prev.filter((_, i) => i !== index));
  };

  const handleSave = () => {
    if (!sourceKey) {
      toast.error('Please select a source model');
      return;
    }
    onSave(sourceKey, chain);
  };

  const excludeFromSourcePicker: FallbackModelEntry[] = existingMapKeys
    .filter((k) => k !== editingKey)
    .map((k) => {
      const [provider, ...rest] = k.split('/');
      return { provider, model: rest.join('/') };
    });

  const sourceInfo = sourceKey ? getDisplayInfo(sourceKey) : null;

  return (
    <div
      role="group"
      aria-label={editingKey ? 'Edit Override' : 'Add Model-Specific Override'}
      class="space-y-4 rounded-lg border border-line-strong bg-surface-raised p-4"
    >
      <h5 class="text-sm font-medium text-fg">
        {editingKey ? 'Edit Override' : 'Add Model-Specific Override'}
      </h5>
      <div class="space-y-2">
        <label class="block text-xs font-medium text-fg-muted">Source model</label>
        {sourceInfo ? (
          <div class="flex items-center gap-2 bg-surface border border-line rounded-lg px-3 py-2">
            <ProviderLogo provider={sourceInfo.provider} class="h-4 w-4" />
            <div class="flex-1 min-w-0">
              <div class="text-sm text-fg-soft truncate">{sourceInfo.name}</div>
              <div class="text-xs text-fg-faint">
                {PROVIDER_LABELS[sourceInfo.provider] || getProviderLabel(sourceInfo.provider)}
              </div>
            </div>
            {editingKey === null && (
              <button
                class="p-1 rounded hover:bg-fill-strong"
                onClick={() => setPicker('source')}
                title="Change"
              >
                <PencilIcon />
              </button>
            )}
          </div>
        ) : (
          picker !== 'source' && (
            <button
              class="w-full flex items-center gap-2 px-3 py-2 text-sm text-accent hover:text-accent-soft hover:bg-surface rounded-lg border border-dashed border-line-strong hover:border-line-strong transition-colors"
              onClick={() => setPicker('source')}
            >
              <PlusIcon />
              Select source model
            </button>
          )
        )}
        {picker === 'source' && (
          <InlineModelPicker
            title="Select Source Model"
            groupedModels={groupedModels}
            providerAuthStatuses={providerAuthStatuses}
            excludeModels={excludeFromSourcePicker}
            onSelect={handleSelectSource}
            onClose={() => setPicker(null)}
          />
        )}
      </div>

      <div class="space-y-2">
        <label class="block text-xs font-medium text-fg-muted">Fallback chain</label>
        {chain.length === 0 ? (
          <p class="text-xs text-fg-faint italic">No fallback models in this chain</p>
        ) : (
          <FallbackChainEditor
            models={chain}
            availableModels={availableModels}
            isUpdating={false}
            onMove={handleMoveChain}
            onRemove={handleRemoveChain}
            controls={(entry, index) => (
              <FallbackThinkingSelect
                saved={entry.thinkingLevel}
                label={`Override fallback ${index + 1} thinking`}
                capability={findSameModel(availableModels, entry) ?? entry}
                disabled={false}
                onChange={(level) =>
                  setChain(chain.map((item, i) => (i === index ? withThinking(item, level) : item)))
                }
              />
            )}
          />
        )}
        {picker === 'fallback' ? (
          <InlineModelPicker
            title="Add Fallback Model"
            groupedModels={groupedModels}
            providerAuthStatuses={providerAuthStatuses}
            excludeModels={chain}
            onSelect={handleAddFallback}
            onClose={() => setPicker(null)}
          />
        ) : (
          <button
            class="flex items-center gap-2 px-3 py-2 text-sm text-accent hover:text-accent-soft hover:bg-surface rounded-lg border border-dashed border-line-strong hover:border-line-strong transition-colors"
            onClick={() => setPicker('fallback')}
          >
            <PlusIcon />
            Add Fallback Model
          </button>
        )}
      </div>

      <div class="flex justify-end gap-2 border-t border-line pt-3">
        <button
          class="px-3 py-1.5 text-sm text-fg-muted hover:text-fg-soft rounded-lg hover:bg-fill-strong transition-colors"
          onClick={onClose}
        >
          Cancel
        </button>
        <button
          class="px-3 py-1.5 text-sm bg-accent-hover hover:bg-accent text-accent-fg rounded-lg transition-colors disabled:opacity-50"
          onClick={handleSave}
          disabled={!sourceKey}
        >
          Save
        </button>
      </div>
    </div>
  );
}

interface ModelRowProps {
  heading: string;
  name: string;
  provider: string;
  pickLabel: string;
  disabled: boolean;
  onPick: () => void;
  thinking?: {
    saved: Thinking | undefined;
    label: string;
    capability: ThinkingCapability | null;
    onChange: (level: Thinking | undefined) => void;
  };
  children?: ComponentChildren;
}

function ModelRow({
  heading,
  name,
  provider,
  pickLabel,
  disabled,
  onPick,
  thinking,
  children,
}: ModelRowProps) {
  return (
    <div data-model-row class="space-y-4">
      <div class="flex min-w-0 items-center justify-between gap-3">
        <div class="min-w-0">
          <div class="text-xs text-fg-muted">{heading}</div>
          <div class="mt-1 truncate text-sm font-medium text-fg" title={name}>
            {name}
          </div>
          <div class="mt-0.5 text-xs text-fg-faint">{provider}</div>
        </div>
        <Button
          aria-label={pickLabel}
          variant="secondary"
          size="sm"
          disabled={disabled}
          onClick={onPick}
        >
          Change model
        </Button>
      </div>
      <div class="grid grid-cols-2 gap-4 border-t border-line pt-4">
        {thinking && (
          <label class="flex min-w-0 flex-col items-start gap-2 text-xs text-fg-muted">
            <span>Thinking</span>
            <FallbackThinkingSelect
              saved={thinking.saved}
              label={thinking.label}
              capability={thinking.capability}
              disabled={disabled}
              inherits={false}
              onChange={thinking.onChange}
            />
          </label>
        )}
      </div>
      {children && <div class="flex flex-wrap items-center gap-4">{children}</div>}
    </div>
  );
}

function FrontModelSettings({
  groupedModels,
  providerAuthStatuses,
  loading,
  enabled,
}: Pick<InlineModelPickerProps, 'groupedModels' | 'providerAuthStatuses'> & {
  loading: boolean;
  enabled: boolean;
}) {
  const preference = globalSettings.value?.neo?.front?.model;
  const fallbacks: NeoModelEntry[] = preference?.fallbacks ?? [];
  const [picker, setPicker] = useInlinePicker<'enable' | 'model' | 'fallback'>();
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [error, setError] = useState('');
  const allModels = [...groupedModels.values()].flat();
  const busy = loading || saving || connectionState.value !== 'connected';
  async function save(
    model: Pick<ModelInfo, 'id' | 'provider'>,
    thinkingLevel = preference?.thinkingLevel ?? 'off',
    nextFallbacks = preference?.fallbacks
  ) {
    if (busy || savingRef.current) return;
    const turnOnAfterPick = picker === 'enable';
    savingRef.current = true;
    setSaving(true);
    setPicker(null);
    setError('');
    try {
      const hub = connectionManager.getHubIfConnected();
      if (!hub) throw new Error('Reconnect before changing the fast reply model.');
      const result = await invokeOperation<{ ok: boolean; reason?: string }>(
        hub,
        'neo.front.model.set',
        {
          model: model.id,
          provider: model.provider,
          thinkingLevel,
          ...(nextFallbacks === undefined ? {} : { fallbacks: nextFallbacks }),
        }
      );
      if (!result.ok) throw new Error(result.reason ?? 'Could not save the fast reply model.');
      if (turnOnAfterPick) await setFastReplies(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save the fast reply model.');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }
  function saveFallbacks(next: NeoModelEntry[]) {
    if (!preference) return;
    void save(
      { id: preference.model, provider: preference.provider },
      preference.thinkingLevel,
      next
    );
  }
  const errorText = error && (
    <p role="alert" class="text-xs text-danger">
      {error}
    </p>
  );
  const modelPicker = (title: string) => (
    <InlineModelPicker
      title={title}
      groupedModels={groupedModels}
      providerAuthStatuses={providerAuthStatuses}
      excludeModels={[]}
      selectionDisabled={busy}
      onClose={() => setPicker(null)}
      onSelect={save}
    />
  );
  return (
    <div class="space-y-4 rounded-xl border border-line bg-surface p-4 sm:p-5">
      <NeoFrontSettings embedded onNeedModel={() => setPicker('enable')} />
      {!enabled && picker === 'enable' && (
        <div class="space-y-3 border-t border-line pt-4">
          <p class="text-xs text-fg-muted">Choose a model to turn on Fast replies</p>
          {modelPicker('Choose a model to turn on Fast replies')}
        </div>
      )}
      {enabled && (
        <div class="space-y-4 border-t border-line pt-4">
          {preference ? (
            <ModelRow
              heading="Model"
              name={findSameModel(allModels, preference)?.name ?? preference.model}
              provider={getProviderLabel(preference.provider)}
              pickLabel="Choose fast reply model"
              disabled={busy}
              onPick={() => setPicker('model')}
              thinking={{
                saved: preference.thinkingLevel,
                label: 'fast reply model thinking',
                capability: loading ? null : (findSameModel(allModels, preference) ?? preference),
                onChange: (level) => {
                  void save({ id: preference.model, provider: preference.provider }, level);
                },
              }}
            />
          ) : (
            picker !== 'model' && (
              <Button
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => setPicker('model')}
              >
                Choose fast reply model
              </Button>
            )
          )}
          {picker === 'model' && modelPicker('Choose fast reply model')}
          {preference && (
            <div class="space-y-3 border-t border-line pt-4">
              {fallbacks.length > 0 && (
                <div class="text-xs font-medium text-fg-muted">
                  Fallback models · tried in order
                </div>
              )}
              <FallbackChainEditor
                models={fallbacks}
                availableModels={allModels}
                isUpdating={busy}
                onRemove={(index) => saveFallbacks(fallbacks.filter((_, i) => i !== index))}
                onMove={(index, direction) => {
                  const next = [...fallbacks];
                  const other = index + (direction === 'up' ? -1 : 1);
                  [next[index], next[other]] = [next[other], next[index]];
                  saveFallbacks(next);
                }}
                summary={(entry) => fallbackSummary(entry)}
                controls={(entry, index) => (
                  <label class="flex items-center gap-2 text-xs text-fg-muted">
                    <span>Thinking</span>
                    <FallbackThinkingSelect
                      saved={entry.thinkingLevel ?? 'off'}
                      label={`fast reply fallback ${index + 1} thinking`}
                      capability={loading ? null : (findSameModel(allModels, entry) ?? entry)}
                      disabled={busy}
                      inherits={false}
                      onChange={(level = 'off') =>
                        saveFallbacks(
                          fallbacks.map((item, i) =>
                            i === index ? { ...item, thinkingLevel: level } : item
                          )
                        )
                      }
                    />
                  </label>
                )}
              />
              {picker === 'fallback' ? (
                <InlineModelPicker
                  title="Add fast reply fallback"
                  groupedModels={groupedModels}
                  providerAuthStatuses={providerAuthStatuses}
                  excludeModels={[preference, ...fallbacks]}
                  selectionDisabled={busy}
                  onClose={() => setPicker(null)}
                  onSelect={(model) =>
                    saveFallbacks([
                      ...fallbacks,
                      { model: model.id, provider: model.provider, thinkingLevel: 'off' },
                    ])
                  }
                />
              ) : (
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={busy || fallbacks.length >= 10}
                  onClick={() => setPicker('fallback')}
                >
                  Add fast reply fallback
                </Button>
              )}
            </div>
          )}
        </div>
      )}
      {errorText}
    </div>
  );
}

type SettingsModel = ModelInfo;

function neoSwitchLine(liveSwitch: string | undefined, name: string): string {
  if (liveSwitch === 'now') return `Neo’s current conversation switched to ${name}.`;
  if (liveSwitch === 'next-turn') return 'Neo switches after its current reply.';
  if (liveSwitch === 'not-running') return 'Applies to Neo’s next conversation.';
  if (liveSwitch === 'deferred') return `Neo will switch when ${name} is available again.`;
  if (liveSwitch === 'failed')
    return 'Saved, but Neo could not switch its current conversation. It keeps its current model.';
  return '';
}
type NeoModelEntry = NonNullable<NeoModelPreference['fallbacks']>[number];

function NeoModelSettings({
  availableModels,
  groupedModels,
  providerAuthStatuses,
  loading,
}: Pick<InlineModelPickerProps, 'groupedModels' | 'providerAuthStatuses'> & {
  availableModels: SettingsModel[];
  loading: boolean;
}) {
  const preference = globalSettings.value?.neo?.preferences;
  const [draft, setDraft] = useState<NeoModelPreference | null>(preference ?? null);
  const [picker, setPicker] = useInlinePicker<'add' | 'primary'>();
  const [pendingPrimary, setPendingPrimary] = useState<NeoModelPreference | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [error, setError] = useState('');
  const [switchLine, setSwitchLine] = useState('');
  useEffect(() => {
    setDraft(preference ?? null);
  }, [preference]);
  const busy = loading || saving || connectionState.value !== 'connected';
  const list: NeoModelEntry[] = draft
    ? [
        {
          model: draft.model,
          provider: draft.provider,
          thinkingLevel: draft.thinkingLevel,
          ...(draft.compaction && { compaction: draft.compaction }),
        },
        ...(draft.fallbacks ?? []),
      ]
    : [];
  function save(next: NeoModelPreference) {
    if (busy || savingRef.current) return;
    if (draft && (draft.model !== next.model || draft.provider !== next.provider)) {
      setPendingPrimary(next);
      return;
    }
    void commitSave(next);
  }
  async function commitSave(next: NeoModelPreference) {
    if (busy || savingRef.current) return;
    const previous = draft;
    savingRef.current = true;
    setSaving(true);
    setError('');
    setSwitchLine('');
    setDraft(next);
    try {
      const hub = connectionManager.getHubIfConnected();
      if (!hub) throw new Error('Reconnect before changing Neo models.');
      const result = await invokeOperation<
        | { ok: true; preferences: NeoModelPreference; liveSwitch?: string }
        | { ok: false; reason: string }
      >(hub, 'neo.preferences.set', next);
      if (!result.ok) throw new Error(result.reason);
      setDraft(result.preferences);
      if (previous?.model !== next.model || previous?.provider !== next.provider) {
        const saved = result.preferences;
        setSwitchLine(
          neoSwitchLine(
            result.liveSwitch,
            findSameModel(availableModels, saved)?.name ?? saved.model
          )
        );
      }
    } catch (cause) {
      const currentPreference = globalSettings.value?.neo?.preferences;
      const rollback = currentPreference === preference ? previous : (currentPreference ?? null);
      setDraft(rollback);
      setError(cause instanceof Error ? cause.message : 'Could not save Neo models.');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }
  function setList(next: NeoModelEntry[]) {
    const [first, ...rest] = next;
    if (!first) return;
    void save({
      ...first,
      ...(draft?.fallbacks === undefined && !rest.length ? {} : { fallbacks: rest }),
    });
  }
  const neoPicker = picker && (
    <InlineModelPicker
      title={
        picker === 'primary'
          ? 'Change Neo primary'
          : draft
            ? 'Add fallback model'
            : 'Choose Neo model'
      }
      groupedModels={groupedModels}
      providerAuthStatuses={providerAuthStatuses}
      excludeModels={list}
      selectionDisabled={busy}
      onClose={() => setPicker(null)}
      onSelect={(model) => {
        if (busy || savingRef.current || connectionState.value !== 'connected') return;
        if (picker === 'primary' && draft) {
          void save({
            ...draft,
            model: model.id,
            provider: model.provider,
            compaction: undefined,
          });
        } else {
          setList([...list, { model: model.id, provider: model.provider, thinkingLevel: 'off' }]);
        }
        setPicker(null);
      }}
    />
  );
  const compactionFields = (entry: NeoModelEntry, index: number) => (
    <NeoCompactionFields
      key={`${entry.provider}/${entry.model}`}
      name={`Neo model ${index + 1}`}
      compaction={entry.compaction}
      contextWindow={findSameModel(availableModels, entry)?.contextWindow}
      provider={entry.provider}
      disabled={busy}
      onError={setError}
      onSave={(compaction) =>
        setList(list.map((item, i) => (i === index ? { ...item, compaction } : item)))
      }
    />
  );
  return (
    <section
      aria-label="Neo models"
      class="space-y-4 rounded-xl border border-line bg-surface p-4 sm:p-5"
    >
      {pendingPrimary && (
        <ConfirmModal
          isOpen
          title="Confirm Neo model"
          message={`Switch Neo to ${pendingPrimary ? (findSameModel(availableModels, pendingPrimary)?.name ?? pendingPrimary.model) : ''}?`}
          confirmButtonVariant="primary"
          isLoading={busy}
          onClose={() => {
            if (!busy && !savingRef.current && connectionState.value === 'connected') {
              setPendingPrimary(null);
            }
          }}
          onConfirm={() => {
            if (busy || savingRef.current || connectionState.value !== 'connected') return;
            if (pendingPrimary) void commitSave(pendingPrimary);
            setPendingPrimary(null);
          }}
        />
      )}
      <div class="border-b border-line pb-4">
        <h4 class="text-sm font-semibold text-fg">Neo</h4>
        <p class="mt-1 text-xs leading-relaxed text-fg-muted">
          Handles work and investigations, and answers you directly.
          {draft &&
            ' Compaction limits are in thousands of tokens; an empty field uses the default, and a smaller model window lowers it.'}
        </p>
      </div>
      {draft ? (
        <ModelRow
          heading="Primary model"
          name={findSameModel(availableModels, draft)?.name ?? draft.model}
          provider={getProviderLabel(draft.provider)}
          pickLabel="Change Neo primary"
          disabled={busy}
          onPick={() => setPicker('primary')}
          thinking={{
            saved: draft.thinkingLevel ?? 'off',
            label: 'Neo model 1 thinking',
            capability: loading ? null : (findSameModel(availableModels, draft) ?? draft),
            onChange: (level) => void save({ ...draft, thinkingLevel: level ?? 'off' }),
          }}
        >
          {compactionFields(list[0], 0)}
        </ModelRow>
      ) : null}
      {draft && picker === 'primary' && neoPicker}
      {!draft && (
        <div class="space-y-2">
          <p class="text-xs text-fg-faint">
            Follows default (current: {globalSettings.value?.model ?? 'none'})
          </p>
          <p class="text-xs text-fg-faint">
            Add a model to save a Neo preference. The first one is the primary.
          </p>
          {picker === 'add' ? (
            neoPicker
          ) : (
            <Button variant="secondary" size="xs" disabled={busy} onClick={() => setPicker('add')}>
              Choose Neo model
            </Button>
          )}
        </div>
      )}
      {draft && (
        <div class="border-t border-line pt-4">
          <div class="space-y-3">
            {list.length > 1 && (
              <div class="text-xs font-medium text-fg-muted">Fallback models · tried in order</div>
            )}
            <FallbackChainEditor
              models={list.slice(1)}
              indexOffset={1}
              availableModels={availableModels}
              isUpdating={busy}
              canRemove={() => list.length > 1}
              onRemove={(index) => setList(list.filter((_, i) => i !== index))}
              onMove={(index, direction) => {
                const next = [...list];
                const other = index + (direction === 'up' ? -1 : 1);
                [next[index], next[other]] = [next[other], next[index]];
                setList(next);
              }}
              summary={(entry) => fallbackSummary(entry)}
              controls={(entry, index) => (
                <div class="flex flex-col items-start gap-3">
                  {index === 0 ? (
                    <span class="text-xs font-medium text-accent">Primary</span>
                  ) : (
                    <Button
                      variant="secondary"
                      size="xs"
                      disabled={busy}
                      aria-label={`Make Neo model ${index + 1} primary`}
                      onClick={() => setList([list[index], ...list.filter((_, i) => i !== index)])}
                    >
                      Use as primary
                    </Button>
                  )}
                  {index > 0 && (
                    <label class="flex items-center gap-2 text-xs text-fg-muted">
                      <span>Thinking</span>
                      <FallbackThinkingSelect
                        saved={entry.thinkingLevel ?? 'off'}
                        label={`Neo model ${index + 1} thinking`}
                        capability={
                          loading ? null : (findSameModel(availableModels, entry) ?? entry)
                        }
                        disabled={busy}
                        inherits={false}
                        onChange={(level = 'off') =>
                          setList(
                            list.map((item, i) =>
                              i === index ? { ...item, thinkingLevel: level } : item
                            )
                          )
                        }
                      />
                    </label>
                  )}
                  {index > 0 && compactionFields(list[index], index)}
                </div>
              )}
            />
            {picker === 'add' && neoPicker}
            <div class="flex flex-wrap gap-2">
              {picker !== 'add' && (
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={busy || list.length > 10}
                  onClick={() => setPicker('add')}
                >
                  Add fallback model
                </Button>
              )}
              {list.length > 1 && (
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={busy}
                  onClick={() => void save({ ...draft, fallbacks: [] })}
                >
                  Clear saved fallbacks
                </Button>
              )}
            </div>
          </div>
        </div>
      )}
      {saving && (
        <p role="status" class="text-xs text-fg-faint">
          Saving changes. Wait until complete, then retry any other action.
        </p>
      )}
      {error && (
        <p role="alert" class="text-xs text-danger">
          {error}
        </p>
      )}
      {switchLine && !saving && (
        <p role="status" data-neo-live-switch class="text-xs text-fg-muted">
          {switchLine}
        </p>
      )}
    </section>
  );
}

type ThinkingCapability = Pick<ModelInfo, 'provider' | 'thinkingModes' | 'effortLevels'>;

function thinkingChoices(model: ThinkingCapability | null | undefined) {
  const mode =
    model?.thinkingModes ??
    PROVIDER_THINKING_MODES[model?.provider as keyof typeof PROVIDER_THINKING_MODES];
  const efforts = model?.effortLevels;
  return {
    options: THINKING_OPTIONS.filter(({ value }) => {
      const effort = fitThinking(value, THINKING_EFFORTS, 'down');
      if (!effort) return true;
      return (
        mode !== 'off' &&
        (!efforts?.length ||
          supportedThinking({ provider: model?.provider, publishedEfforts: efforts }).includes(
            effort
          ))
      );
    }),
    unknown: Boolean(model && !mode),
  };
}

function fallbackSummary(entry: FallbackModelEntry & { compaction?: unknown }) {
  const thinking = `Thinking ${THINKING_LABELS[entry.thinkingLevel ?? 'off']}`;
  return entry.compaction ? `${thinking} · custom compaction` : thinking;
}

function withThinking(entry: FallbackModelEntry, level: Thinking | undefined) {
  const { thinkingLevel: _previous, ...rest } = entry;
  return level ? { ...rest, thinkingLevel: level } : rest;
}

function FallbackThinkingSelect({
  saved,
  label,
  capability,
  disabled,
  inherits = true,
  onChange,
}: {
  saved: Thinking | undefined;
  label: string;
  capability: ThinkingCapability | null;
  disabled: boolean;
  inherits?: boolean;
  onChange: (level: Thinking | undefined) => void;
}) {
  const { options, unknown } = thinkingChoices(capability);
  const level = saved == null ? undefined : readThinkingLevel(saved);
  const unsupported = level !== undefined && !options.some((option) => option.value === level);
  return (
    <>
      <select
        aria-label={label}
        class="rounded border border-line bg-surface px-2 py-1 text-xs text-fg"
        value={level ?? ''}
        disabled={disabled}
        onChange={(event) =>
          onChange((event.currentTarget.value || undefined) as Thinking | undefined)
        }
      >
        {inherits && <option value="">Use default</option>}
        {options.map((option) => (
          <option value={option.value}>{option.label}</option>
        ))}
        {unsupported && <option value={level}>{THINKING_LABELS[level]}</option>}
      </select>
      {unsupported && (
        <span class="text-xs text-warning">Saved level is not supported by this model.</span>
      )}
      {unknown && (
        <span class="text-xs text-fg-faint">Thinking support for this model is unknown.</span>
      )}
    </>
  );
}

function DefaultThinkingSelect({ model }: { model: ModelInfo | null }) {
  const saved = readThinkingLevel(globalSettings.value?.thinkingLevel);
  const [level, setLevel] = useState<Thinking>(saved);
  const [saving, setSaving] = useState(false);
  useEffect(() => setLevel(saved), [saved]);
  const { options, unknown } = thinkingChoices(model);
  const unsupported = !options.some((option) => option.value === level);
  const change = async (next: Thinking) => {
    setLevel(next);
    setSaving(true);
    try {
      await updateGlobalSettings({ thinkingLevel: next });
    } catch {
      toast.error('Failed to update thinking level');
      setLevel(saved);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div class="flex flex-wrap items-center gap-2">
      <label class="text-xs text-fg-muted" for="default-thinking">
        Thinking
      </label>
      <select
        id="default-thinking"
        aria-label="Default thinking"
        class="rounded border border-line bg-surface px-2 py-1 text-xs text-fg"
        value={level}
        disabled={saving}
        onChange={(event) => change(event.currentTarget.value as Thinking)}
      >
        {options.map((option) => (
          <option value={option.value}>{option.label}</option>
        ))}
        {unsupported && <option value={level}>{THINKING_LABELS[level]}</option>}
      </select>
      {unsupported && (
        <span class="text-xs text-warning">Saved level is not supported by this model.</span>
      )}
      {unknown && (
        <span class="text-xs text-fg-faint">Thinking support for this model is unknown.</span>
      )}
    </div>
  );
}

export function ModelsSettings({ neoOnly = false }: { neoOnly?: boolean } = {}) {
  const settings = globalSettings.value;
  const [fallbackModels, setFallbackModels] = useState<FallbackModelEntry[]>(
    settings?.fallbackModels ?? []
  );
  const [modelFallbackMap, setModelFallbackMap] = useState<Record<string, FallbackModelEntry[]>>(
    settings?.modelFallbackMap ?? {}
  );
  const [desktopModels, setDesktopModels] = useState<FallbackModelEntry[]>(
    settings?.desktopControlModels ?? []
  );
  const [desktopUpdating, setDesktopUpdating] = useState(false);
  const [availableModels, setAvailableModels] = useState<SettingsModel[]>([]);
  const [providerAuthStatuses, setProviderAuthStatuses] = useState<Map<string, ProviderAuthStatus>>(
    new Map()
  );
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [loadError, setLoadError] = useState<{ message: string; forceRefresh: boolean } | null>(
    null
  );
  const autoRetriedMessagesRef = useRef<Set<string>>(new Set());
  const fetchInFlightRef = useRef(false);
  const pendingForceRefreshRef = useRef(false);

  const [picker, setPicker] = useInlinePicker<'default' | 'judge' | 'fallback' | 'desktop'>();
  const [overrideEditor, setOverrideEditor] = useState<{ editingKey: string | null } | null>(null);

  useEffect(() => {
    if (settings) {
      setFallbackModels(settings.fallbackModels ?? []);
      setModelFallbackMap(settings.modelFallbackMap ?? {});
      setDesktopModels(settings.desktopControlModels ?? []);
    }
  }, [settings]);

  const fetchModels = async (forceRefresh: boolean) => {
    if (fetchInFlightRef.current) {
      if (forceRefresh) pendingForceRefreshRef.current = true;
      return;
    }

    fetchInFlightRef.current = true;
    setLoading(true);
    try {
      const hub = connectionManager.getHubIfConnected();
      if (!hub) {
        setLoadError({ message: 'Not connected to server', forceRefresh });
        return;
      }

      const [modelsResponse, authResponse] = await Promise.all([
        hub.request('models.list', forceRefresh ? { forceRefresh: true } : { useCache: true }, {
          timeout: MODEL_LIST_REQUEST_TIMEOUT_MS,
        }) as Promise<{ models: RawModelEntry[] }>,
        listProviderAuthStatus().catch(() => ({ providers: [] })),
      ]);

      setAvailableModels(mapRawModelsToModelInfos(modelsResponse.models));

      const authMap = new Map<string, ProviderAuthStatus>();
      for (const p of authResponse.providers) {
        authMap.set(p.id, p);
      }
      setProviderAuthStatuses(authMap);
      setLoadError(null);
    } catch (e) {
      setLoadError({
        message: e instanceof Error ? e.message : 'Failed to load models',
        forceRefresh,
      });
      throw e;
    } finally {
      fetchInFlightRef.current = false;
      if (pendingForceRefreshRef.current) {
        pendingForceRefreshRef.current = false;
        loadModels(true);
      } else {
        setLoading(false);
      }
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await fetchModels(true);
    } catch {
      toast.error('Failed to refresh models');
    } finally {
      setRefreshing(false);
    }
  };

  const isConnected = connectionState.value === 'connected';

  const loadModels = (forceRefresh: boolean) => {
    void fetchModels(forceRefresh).catch(() => {});
  };

  useEffect(() => {
    loadModels(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!loadError) {
      autoRetriedMessagesRef.current.clear();
      return;
    }
    if (!isConnected) return;
    if (autoRetriedMessagesRef.current.has(loadError.message)) return;
    autoRetriedMessagesRef.current.add(loadError.message);
    loadModels(loadError.forceRefresh);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isConnected, loadError]);

  const saveFallbackModels = async (models: FallbackModelEntry[]) => {
    setIsUpdating(true);
    try {
      await updateGlobalSettings({ fallbackModels: models });
      setFallbackModels(models);
      toast.success('Fallback models updated');
    } catch {
      toast.error('Failed to update fallback models');
    } finally {
      setIsUpdating(false);
    }
  };

  const handleRemove = async (index: number) => {
    const newModels = [...fallbackModels];
    newModels.splice(index, 1);
    await saveFallbackModels(newModels);
  };

  const handleMove = async (index: number, direction: 'up' | 'down') => {
    const newIndex = direction === 'up' ? index - 1 : index + 1;
    if (newIndex < 0 || newIndex >= fallbackModels.length) return;

    const newModels = [...fallbackModels];
    [newModels[index], newModels[newIndex]] = [newModels[newIndex], newModels[index]];
    await saveFallbackModels(newModels);
  };

  const handleThinking = async (index: number, level: Thinking | undefined) => {
    await saveFallbackModels(
      fallbackModels.map((entry, i) => (i === index ? withThinking(entry, level) : entry))
    );
  };

  const saveDesktopModels = async (models: FallbackModelEntry[]) => {
    if (desktopUpdating) return;
    setDesktopUpdating(true);
    try {
      await updateGlobalSettings({ desktopControlModels: models });
      setDesktopModels(models);
      setPicker(null);
      toast.success('Desktop control models updated');
    } catch {
      toast.error('Failed to update desktop control models');
    } finally {
      setDesktopUpdating(false);
    }
  };

  const moveDesktopModel = (index: number, direction: 'up' | 'down') => {
    const other = direction === 'up' ? index - 1 : index + 1;
    if (other < 0 || other >= desktopModels.length) return;
    const next = [...desktopModels];
    [next[index], next[other]] = [next[other], next[index]];
    void saveDesktopModels(next);
  };

  const handleDefaultModel = async (model: ModelInfo) => {
    setIsUpdating(true);
    try {
      await updateGlobalSettings({ model: model.id, modelProvider: model.provider });
      setPicker(null);
    } catch {
      toast.error('Failed to update the default model');
    } finally {
      setIsUpdating(false);
    }
  };

  const saveJudgeModel = async (model: ModelInfo | null) => {
    setIsUpdating(true);
    try {
      await updateGlobalSettings({
        judgeModel: model ? { model: model.id, provider: model.provider } : (null as never),
      });
      setPicker(null);
    } catch {
      toast.error('Failed to update the judge model');
    } finally {
      setIsUpdating(false);
    }
  };

  const handleAdd = async (model: ModelInfo) => {
    if (fallbackModels.some((m) => m.model === model.id && m.provider === model.provider)) {
      toast.error('Model is already in the fallback chain');
      return;
    }

    const newModels = [
      ...fallbackModels,
      { model: model.id, provider: model.provider ?? 'anthropic' },
    ];
    await saveFallbackModels(newModels);
    setPicker(null);
  };

  const saveModelFallbackMap = async (map: Record<string, FallbackModelEntry[]>) => {
    setIsUpdating(true);
    try {
      await updateGlobalSettings({ modelFallbackMap: map });
      setModelFallbackMap(map);
      toast.success('Model overrides updated');
    } catch {
      toast.error('Failed to update model overrides');
    } finally {
      setIsUpdating(false);
    }
  };

  const handleSaveOverride = async (sourceKey: string, chain: FallbackModelEntry[]) => {
    const newMap = { ...modelFallbackMap, [sourceKey]: chain };
    await saveModelFallbackMap(newMap);
    setOverrideEditor(null);
  };

  const handleDeleteOverride = async (key: string) => {
    const newMap = { ...modelFallbackMap };
    delete newMap[key];
    await saveModelFallbackMap(newMap);
  };

  const getModelDisplayInfo = (entry: FallbackModelEntry): { name: string; family: string } => {
    const model = findSameModel(availableModels, entry);
    return { name: model?.name ?? entry.model, family: model?.family ?? 'sonnet' };
  };

  const getKeyDisplayInfo = (key: string) => {
    const [provider, ...rest] = key.split('/');
    const modelId = rest.join('/');
    const model = findSameModel(availableModels, { model: modelId, provider: provider ?? '' });
    return model
      ? { name: model.name, family: model.family, provider }
      : { name: modelId || key, family: 'sonnet', provider: provider ?? '' };
  };

  const filteredModels = filterModelsForPicker(availableModels, providerAuthStatuses, undefined);
  const groupedModels = groupModelsByProvider(filteredModels);
  const overrideEntries = Object.entries(modelFallbackMap);
  const defaultModel = findDefaultModel(availableModels, settings?.model, settings?.modelProvider);
  const judgeModel = settings?.judgeModel;
  const judgeInfo = judgeModel && findSameModel(availableModels, judgeModel);

  if (neoOnly)
    return (
      <SettingsSection
        title="Conversation models"
        actions={
          <Button
            variant="secondary"
            size="sm"
            onClick={handleRefresh}
            disabled={loading || refreshing}
            loading={refreshing}
          >
            Refresh models
          </Button>
        }
      >
        {loadError && (
          <p role="alert" class="text-sm text-danger">
            {loadError.message}
          </p>
        )}
        <div class="grid items-start gap-4">
          <section aria-label="Fast replies">
            <FrontModelSettings
              groupedModels={groupedModels}
              providerAuthStatuses={providerAuthStatuses}
              loading={loading}
              enabled={settings?.neo?.front?.enabled === true}
            />
          </section>
          <NeoModelSettings
            availableModels={availableModels}
            groupedModels={groupedModels}
            providerAuthStatuses={providerAuthStatuses}
            loading={loading}
          />
        </div>
      </SettingsSection>
    );

  return (
    <SettingsSection
      title="HyperNeo sessions"
      actions={
        <Button
          variant="secondary"
          size="sm"
          onClick={handleRefresh}
          disabled={loading || refreshing}
          loading={refreshing}
        >
          Refresh models
        </Button>
      }
    >
      {loadError && (
        <div
          class="flex items-center justify-between gap-3 rounded-lg border border-danger-soft/20 px-4 py-3 text-sm text-danger-soft"
          role="alert"
        >
          <span>{loadError.message}</span>
          <Button
            variant="ghost"
            size="xs"
            loading={loading}
            disabled={refreshing}
            onClick={() => loadModels(loadError.forceRefresh)}
          >
            Retry
          </Button>
        </div>
      )}
      <div class="space-y-3">
        <div class="space-y-3 rounded-xl border border-line bg-surface p-4">
          <div>
            <h4 class="text-[13px] font-semibold text-fg">Default Model</h4>
            <p class="text-xs text-fg-faint mt-0.5">
              Used for new sessions that don&apos;t choose a model.
            </p>
          </div>
          <div class="flex items-center gap-2">
            {defaultModel && <ProviderLogo provider={defaultModel.provider} class="h-4 w-4" />}
            <span class="flex-1 truncate text-sm text-fg-soft">
              {loading
                ? 'Loading models...'
                : defaultModel
                  ? `${defaultModel.name} · ${PROVIDER_LABELS[defaultModel.provider] || getProviderLabel(defaultModel.provider)}`
                  : `${settings?.model ?? 'None'} (not available)`}
            </span>
            <Button
              variant="secondary"
              size="xs"
              onClick={() => setPicker('default')}
              disabled={loading || isUpdating}
            >
              Change
            </Button>
          </div>
          {picker === 'default' && (
            <InlineModelPicker
              title="Default Model"
              groupedModels={groupedModels}
              providerAuthStatuses={providerAuthStatuses}
              excludeModels={
                defaultModel ? [{ model: defaultModel.id, provider: defaultModel.provider }] : []
              }
              onSelect={handleDefaultModel}
              onClose={() => setPicker(null)}
            />
          )}
          <DefaultThinkingSelect model={defaultModel} />
        </div>

        <div class="space-y-3 rounded-xl border border-line bg-surface p-4">
          <div>
            <h4 class="text-[13px] font-semibold text-fg">Judge model</h4>
            <p class="text-xs text-fg-faint mt-0.5">
              When Neo picks a model for a worker task on its own, this model compares the options
              and chooses one. Default uses a model from Neo&apos;s own provider.
            </p>
          </div>
          <div class="flex items-center gap-2">
            <span class="flex-1 truncate text-sm text-fg-soft">
              {judgeModel
                ? `${judgeInfo?.name ?? judgeModel.model} · ${getProviderLabel(judgeModel.provider)}`
                : 'Default'}
            </span>
            {judgeModel && (
              <Button
                variant="secondary"
                size="xs"
                disabled={isUpdating}
                onClick={() => void saveJudgeModel(null)}
              >
                Clear
              </Button>
            )}
            <Button
              variant="secondary"
              size="xs"
              disabled={loading || isUpdating}
              onClick={() => setPicker('judge')}
            >
              Change
            </Button>
          </div>
          {picker === 'judge' && (
            <InlineModelPicker
              title="Judge model"
              groupedModels={groupedModels}
              providerAuthStatuses={providerAuthStatuses}
              excludeModels={judgeModel ? [judgeModel] : []}
              onSelect={(model) => void saveJudgeModel(model)}
              onClose={() => setPicker(null)}
            />
          )}
        </div>

        <details class="space-y-3">
          <summary class="cursor-pointer text-sm font-semibold">Advanced</summary>
          <div class="space-y-3 rounded-xl border border-line bg-surface p-4">
            <div>
              <h4 class="text-[13px] font-semibold text-fg">Default Fallback Chain</h4>
              <p class="text-xs text-fg-faint mt-0.5">
                Applies to all models that don&apos;t have a specific override below.
              </p>
            </div>

            {loading ? (
              <div class="flex items-center gap-2 text-xs text-fg-faint">
                <Spinner size="xs" />
                <span>Loading models...</span>
              </div>
            ) : fallbackModels.length === 0 ? (
              <div class="text-xs text-fg-faint italic">No fallback models configured</div>
            ) : (
              <FallbackChainEditor
                models={fallbackModels}
                availableModels={availableModels}
                isUpdating={isUpdating}
                onMove={handleMove}
                onRemove={handleRemove}
                controls={(entry, index) => (
                  <FallbackThinkingSelect
                    saved={entry.thinkingLevel}
                    label={`Fallback ${index + 1} thinking`}
                    capability={findSameModel(availableModels, entry) ?? entry}
                    disabled={isUpdating}
                    onChange={(level) => handleThinking(index, level)}
                  />
                )}
              />
            )}

            {picker === 'fallback' ? (
              <InlineModelPicker
                title="Add Fallback Model"
                groupedModels={groupedModels}
                providerAuthStatuses={providerAuthStatuses}
                excludeModels={fallbackModels}
                onSelect={handleAdd}
                onClose={() => setPicker(null)}
              />
            ) : (
              <button
                class="flex items-center gap-2 rounded-lg border border-dashed border-line px-3 py-1.5 text-xs text-fg-muted transition-colors hover:border-line-strong hover:text-fg-soft disabled:opacity-50"
                onClick={() => setPicker('fallback')}
                disabled={loading}
              >
                <PlusIcon />
                Add Fallback Model
              </button>
            )}
          </div>

          <div
            role="group"
            aria-labelledby="desktop-control-models-title"
            class="space-y-3 rounded-xl border border-line bg-surface p-4"
          >
            <div>
              <h4 id="desktop-control-models-title" class="text-[13px] font-semibold text-fg">
                Desktop Control Models
              </h4>
              <p class="text-xs text-fg-faint mt-0.5">
                Used in order for desktop workers that don&apos;t request a model. Changes apply to
                new desktop workers.
              </p>
            </div>

            {loading ? (
              <div class="flex items-center gap-2 text-xs text-fg-faint">
                <Spinner size="xs" />
                <span>Loading models...</span>
              </div>
            ) : desktopModels.length === 0 ? (
              <div class="text-xs text-fg-faint italic">
                <p>No desktop control models configured.</p>
                <p>Current default-model and fallback behavior is preserved.</p>
              </div>
            ) : (
              <FallbackChainEditor
                models={desktopModels}
                availableModels={availableModels}
                isUpdating={desktopUpdating}
                onMove={moveDesktopModel}
                onRemove={(index) =>
                  void saveDesktopModels(desktopModels.filter((_, i) => i !== index))
                }
                controls={(entry, index) => (
                  <FallbackThinkingSelect
                    saved={entry.thinkingLevel}
                    label={`Desktop model ${index + 1} thinking`}
                    capability={findSameModel(availableModels, entry) ?? entry}
                    disabled={desktopUpdating}
                    onChange={(level) =>
                      saveDesktopModels(
                        desktopModels.map((item, i) =>
                          i === index ? withThinking(item, level) : item
                        )
                      )
                    }
                  />
                )}
              />
            )}

            {picker === 'desktop' ? (
              <InlineModelPicker
                title="Add Desktop Control Model"
                groupedModels={groupModelsByProvider(
                  filteredModels.filter((model) => model.desktopControlEligible)
                )}
                providerAuthStatuses={providerAuthStatuses}
                excludeModels={desktopModels}
                selectionDisabled={desktopUpdating}
                emptyMessage="No compatible models available"
                onSelect={(model) =>
                  saveDesktopModels([
                    ...desktopModels,
                    { model: model.id, provider: model.provider },
                  ])
                }
                onClose={() => setPicker(null)}
              />
            ) : (
              <button
                class="flex items-center gap-2 rounded-lg border border-dashed border-line px-3 py-1.5 text-xs text-fg-muted transition-colors hover:border-line-strong hover:text-fg-soft disabled:opacity-50"
                onClick={() => setPicker('desktop')}
                disabled={loading || desktopUpdating}
              >
                <PlusIcon />
                Add Desktop Control Model
              </button>
            )}
          </div>

          <div class="space-y-3 rounded-xl border border-line bg-surface p-4">
            <div>
              <h4 class="text-[13px] font-semibold text-fg">Model-Specific Overrides</h4>
              <p class="text-xs text-fg-faint mt-0.5">
                Override the default chain for a specific model. Takes priority when that model hits
                a limit.
              </p>
            </div>

            {loading ? (
              <div class="flex items-center gap-2 text-xs text-fg-faint">
                <Spinner size="xs" />
                <span>Loading models...</span>
              </div>
            ) : overrideEntries.length === 0 ? (
              <div class="text-xs text-fg-faint italic">
                No model-specific overrides. Add one to override the default chain for a specific
                model.
              </div>
            ) : (
              <div class="space-y-2">
                {overrideEntries.map(([key, chain]) => {
                  const sourceInfo = getKeyDisplayInfo(key);
                  return (
                    <div
                      key={key}
                      class="bg-surface-raised border border-line rounded-lg px-3 py-2"
                    >
                      <div class="flex items-center gap-2">
                        <ProviderLogo provider={sourceInfo.provider} class="h-4 w-4" />
                        <div class="flex-1 min-w-0">
                          <div class="text-sm text-fg-soft truncate">{sourceInfo.name}</div>
                          <div class="text-xs text-fg-faint">
                            {PROVIDER_LABELS[sourceInfo.provider] ||
                              getProviderLabel(sourceInfo.provider)}
                          </div>
                        </div>
                        <button
                          class="p-1 rounded hover:bg-fill-strong disabled:opacity-30"
                          onClick={() => setOverrideEditor({ editingKey: key })}
                          disabled={isUpdating}
                          title="Edit"
                        >
                          <PencilIcon />
                        </button>
                        <button
                          class="p-1 rounded hover:bg-danger/30 disabled:opacity-30"
                          onClick={() => handleDeleteOverride(key)}
                          disabled={isUpdating}
                          title="Delete"
                        >
                          <XIcon class="w-4 h-4 text-danger" />
                        </button>
                      </div>

                      {chain.length > 0 && (
                        <div class="mt-2 flex flex-wrap gap-1.5">
                          {chain.map((entry, i) => {
                            const info = getModelDisplayInfo(entry);
                            return (
                              <span
                                key={`${entry.provider}:${entry.model}`}
                                class="inline-flex items-center gap-1 px-2 py-0.5 text-xs bg-fill-strong text-fg-soft rounded-full"
                              >
                                <span class="text-fg-faint">{i + 1}.</span>
                                <ProviderLogo provider={entry.provider} class="h-3 w-3" />
                                <span class="truncate max-w-[120px]">{info.name}</span>
                              </span>
                            );
                          })}
                        </div>
                      )}
                      {chain.length === 0 && (
                        <p class="mt-1.5 text-xs text-fg-faint italic">Empty chain</p>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {overrideEditor ? (
              <OverrideEditor
                key={overrideEditor.editingKey ?? ''}
                editingKey={overrideEditor.editingKey}
                availableModels={availableModels}
                groupedModels={groupedModels}
                providerAuthStatuses={providerAuthStatuses}
                existingMapKeys={Object.keys(modelFallbackMap)}
                initialChain={
                  overrideEditor.editingKey
                    ? (modelFallbackMap[overrideEditor.editingKey] ?? [])
                    : []
                }
                onSave={handleSaveOverride}
                onClose={() => setOverrideEditor(null)}
              />
            ) : (
              <button
                class="flex items-center gap-2 rounded-lg border border-dashed border-line px-3 py-1.5 text-xs text-fg-muted transition-colors hover:border-line-strong hover:text-fg-soft disabled:opacity-50"
                onClick={() => setOverrideEditor({ editingKey: null })}
                disabled={loading}
              >
                <PlusIcon />
                Add Override
              </button>
            )}
          </div>
        </details>
      </div>
    </SettingsSection>
  );
}
