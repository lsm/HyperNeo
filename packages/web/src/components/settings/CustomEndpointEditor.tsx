import { navigateToSettings } from '../../lib/router.ts';
import type {
  CustomEndpointConfig,
  CustomEndpointModel,
  CustomEndpointModelCapabilities,
  CustomEndpointType,
} from '@hyperneo/shared';
import {
  AUTO_COMPACT_PERCENT_MAX,
  AUTO_COMPACT_PERCENT_MIN,
  CUSTOM_ENDPOINT_TYPE_CAPABILITY_DEFAULTS,
  DEFAULT_CUSTOM_ENDPOINT_CAPABILITIES,
} from '@hyperneo/shared';
import { cn } from '../../lib/utils.ts';
import { testCustomEndpointConnection } from '../../lib/api-helpers.ts';
import { Button } from '../ui/Button.tsx';
import {
  FORM_CHECKBOX_CLASS,
  FORM_CONTROL_CLASS,
  FormField,
  formControlClass,
} from '../ui/FormField.tsx';
import { Modal } from '../ui/Modal.tsx';
import { CustomEndpointModelRow } from './CustomEndpointModelRow.tsx';
import { ModelChecklist } from './ModelChecklist.tsx';
import { CUSTOM_ENDPOINT_PRESETS, type CustomEndpointPreset } from './customEndpointPresets.ts';

const TYPE_OPTIONS: Array<{ value: CustomEndpointType; label: string }> = [
  { value: 'openai-chat', label: 'OpenAI Chat Completions' },
  { value: 'anthropic-messages', label: 'Anthropic Messages' },
  { value: 'ollama-native', label: 'Ollama Native' },
];

let nextDraftKey = 0;

export interface ModelDraft extends CustomEndpointModel {
  key: number;
  resolved: CustomEndpointModelCapabilities;
}

export function resolveCapabilities(
  type: CustomEndpointType,
  caps?: Partial<CustomEndpointModelCapabilities>
): CustomEndpointModelCapabilities {
  const typeDefaults = CUSTOM_ENDPOINT_TYPE_CAPABILITY_DEFAULTS[type] ?? {};
  return {
    ...DEFAULT_CUSTOM_ENDPOINT_CAPABILITIES,
    ...typeDefaults,
    ...caps,
  };
}

export function makeModelDraft(
  type: CustomEndpointType,
  model?: Partial<CustomEndpointModel>
): ModelDraft {
  return {
    key: nextDraftKey++,
    id: model?.id ?? '',
    name: model?.name,
    providerModelId: model?.providerModelId,
    capabilities: model?.capabilities,
    resolved: resolveCapabilities(type, model?.capabilities),
  };
}

export interface EditorState {
  mode: 'create' | 'edit';
  original?: CustomEndpointConfig;
  id: string;
  type: CustomEndpointType;
  name: string;
  baseUrl: string;
  apiKey: string;
  headersText: string;
  llamaCppThinkingOff?: boolean;
  defaultModelId: string;
  models: ModelDraft[];
  presetCapabilities?: Partial<CustomEndpointModelCapabilities>;
}

export function presetToEditor(preset: CustomEndpointPreset): EditorState {
  const type = preset.template.type ?? 'openai-chat';
  return {
    mode: 'create',
    id: preset.template.id ?? '',
    type,
    name: preset.template.name ?? '',
    baseUrl: preset.template.baseUrl ?? '',
    apiKey: preset.template.apiKey ?? '',
    llamaCppThinkingOff: preset.template.llamaCppThinkingOff,
    headersText: preset.template.headers
      ? Object.entries(preset.template.headers)
          .map(([k, v]) => `${k}: ${v}`)
          .join('\n')
      : '',
    defaultModelId: preset.template.defaultModelId ?? '',
    presetCapabilities: preset.defaultModelCapabilities,
    models: (preset.template.models ?? []).map((m) =>
      makeModelDraft(type, {
        ...m,
        capabilities: { ...preset.defaultModelCapabilities, ...m.capabilities },
      })
    ),
  };
}

export function existingToEditor(config: CustomEndpointConfig): EditorState {
  const type: CustomEndpointType = config.type ?? 'openai-chat';
  return {
    mode: 'edit',
    original: config,
    id: config.id,
    type,
    name: config.name,
    baseUrl: config.baseUrl,
    apiKey: config.apiKey ?? '',
    llamaCppThinkingOff: config.llamaCppThinkingOff,
    headersText: config.headers
      ? Object.entries(config.headers)
          .map(([k, v]) => `${k}: ${v}`)
          .join('\n')
      : '',
    defaultModelId: config.defaultModelId ?? '',
    models: config.models.map((m) => makeModelDraft(type, m)),
  };
}

export function parseHeaders(text: string): Record<string, string> | undefined {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return undefined;
  const headers: Record<string, string> = {};
  for (const line of lines) {
    const idx = line.indexOf(':');
    if (idx <= 0) throw new Error(`Invalid header line: '${line}' (expected 'Key: Value')`);
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (!key) throw new Error(`Invalid header line: '${line}' (empty key)`);
    headers[key] = value;
  }
  return headers;
}

export function editorToConfig(state: EditorState): CustomEndpointConfig {
  const headers = parseHeaders(state.headersText);
  const models = state.models.map((m): CustomEndpointModel => {
    const out: CustomEndpointModel = { id: m.id.trim() };
    if (m.name?.trim()) out.name = m.name.trim();
    if (m.providerModelId?.trim()) out.providerModelId = m.providerModelId.trim();
    const baseDefaults = resolveCapabilities(state.type);
    const delta: Partial<CustomEndpointModelCapabilities> = {};
    const keys: (keyof CustomEndpointModelCapabilities)[] = [
      'streaming',
      'toolUse',
      'vision',
      'thinking',
      'caching',
      'streamUsage',
      'maxContextTokens',
      'autoCompactPercent',
      'chatTemplateKwargs',
      'thinkingOffEffort',
      'namedEffort',
    ];
    for (const k of keys) {
      if (m.resolved[k] !== baseDefaults[k]) {
        (delta[k] as CustomEndpointModelCapabilities[typeof k]) = m.resolved[k];
      }
    }
    if (Object.keys(delta).length > 0) out.capabilities = delta;
    return out;
  });

  const config: CustomEndpointConfig = {
    id: state.id.trim(),
    type: state.type,
    name: state.name.trim(),
    baseUrl: state.baseUrl.trim(),
    models,
  };
  if (state.apiKey.trim()) config.apiKey = state.apiKey.trim();
  if (headers) config.headers = headers;
  if (state.type === 'anthropic-messages' && state.llamaCppThinkingOff) {
    config.llamaCppThinkingOff = true;
  }
  if (state.defaultModelId.trim()) config.defaultModelId = state.defaultModelId.trim();
  return config;
}

export async function testCustomEndpoint(
  state: EditorState
): Promise<{ success: boolean; message: string }> {
  const err = validateConnection(state);
  if (err) return { success: false, message: err };

  return testCustomEndpointConnection({
    baseUrl: state.baseUrl.trim(),
    type: state.type,
    apiKey: state.apiKey.trim() || undefined,
    headers: parseHeaders(state.headersText),
  });
}

function validateConnection(state: EditorState): string | null {
  if (!state.baseUrl.trim()) return 'Enter the server address';
  try {
    const url = new URL(state.baseUrl.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
      return 'The address must start with http:// or https://';
  } catch {
    return 'The address is not a valid URL';
  }
  try {
    parseHeaders(state.headersText);
  } catch (err) {
    return err instanceof Error ? err.message : 'Headers are invalid';
  }
  return null;
}

export function validateEditor(state: EditorState): string | null {
  const connection = validateConnection(state);
  if (connection) return connection;
  if (!state.name.trim()) return 'Enter a name';
  if (!state.id.trim()) return 'Enter an internal id';
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(state.id.trim()))
    return "The internal id can use letters, digits, '.', '_' and '-'";
  if (state.models.length === 0) return 'Choose at least one model';
  const seen = new Set<string>();
  for (const m of state.models) {
    const id = m.id.trim();
    if (!id) return 'Every model must have an id';
    if (seen.has(id)) return `Duplicate model id '${id}'`;
    const pct = m.resolved.autoCompactPercent;
    if (
      pct !== undefined &&
      (!Number.isFinite(pct) ||
        !Number.isInteger(pct) ||
        pct < AUTO_COMPACT_PERCENT_MIN ||
        pct > AUTO_COMPACT_PERCENT_MAX)
    ) {
      return `Model '${id}': auto-compact percent must be between ${AUTO_COMPACT_PERCENT_MIN} and ${AUTO_COMPACT_PERCENT_MAX}`;
    }
    seen.add(id);
  }
  if (state.defaultModelId.trim() && !seen.has(state.defaultModelId.trim()))
    return `Default model '${state.defaultModelId}' not in models list`;
  return null;
}

export interface EditorModalProps {
  state: EditorState;
  existingIds: string[];
  onChange: (next: EditorState) => void;
  onSave: () => void;
  onClose: () => void;
  saving: boolean;
  onTest: () => void;
  testing: boolean;
  onFetchModels: () => void;
  fetchingModels: boolean;
  fetchedModels: Array<{ id: string; name?: string }> | null;
  fetchModelsError: string | null;
}

export function EditorModal({
  state,
  existingIds,
  onChange,
  onSave,
  onClose,
  saving,
  onTest,
  testing,
  onFetchModels,
  fetchingModels,
  fetchedModels,
  fetchModelsError,
}: EditorModalProps) {
  const update = (patch: Partial<EditorState>) => onChange({ ...state, ...patch });
  const updateModel = (index: number, next: ModelDraft) =>
    update({ models: state.models.map((model, i) => (i === index ? next : model)) });
  const addModels = (models: Array<{ id?: string; name?: string }>) =>
    update({
      models: [
        ...state.models,
        ...models.map((model) =>
          makeModelDraft(state.type, { ...model, capabilities: state.presetCapabilities })
        ),
      ],
    });
  const chooseModels = (ids: string[], chosen: boolean) => {
    if (!chosen) {
      update({ models: state.models.filter((model) => !ids.includes(model.id.trim())) });
      return;
    }
    addModels((fetchedModels ?? []).filter(({ id }) => ids.includes(id) && !chosenIds.has(id)));
  };

  const chosenIds = new Set(state.models.map((model) => model.id.trim()));
  const idConflict =
    state.mode === 'create' && existingIds.includes(state.id.trim().toLowerCase())
      ? 'Another server already uses this internal id'
      : null;
  const problem = idConflict ?? validateEditor(state);
  const title = `${state.mode === 'edit' ? 'Edit' : 'Add'} ${state.name.trim() || 'server'}`;

  return (
    <Modal
      isOpen
      onClose={onClose}
      title={title}
      size="lg"
      footer={
        <div class="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            onClick={onTest}
            loading={testing}
            disabled={!!validateConnection(state) || saving || testing}
          >
            Test connection
          </Button>
          {problem && (
            <span class="order-first basis-full text-xs text-fg-muted sm:order-none sm:ml-auto sm:basis-auto">
              {problem}
            </span>
          )}
          <Button
            size="sm"
            variant="ghost"
            onClick={onClose}
            class={problem ? 'ml-auto sm:ml-0' : 'ml-auto'}
          >
            Cancel
          </Button>
          <Button size="sm" onClick={onSave} loading={saving} disabled={!!problem}>
            {state.mode === 'edit' ? 'Save' : 'Add'}
          </Button>
        </div>
      }
    >
      <div class="space-y-6">
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <FormField label="Server address" class="sm:col-span-2">
            <input
              type="url"
              value={state.baseUrl}
              placeholder="http://localhost:1234/v1"
              onInput={(e) => update({ baseUrl: e.currentTarget.value })}
              class={cn(FORM_CONTROL_CLASS, 'font-mono')}
            />
          </FormField>
          <FormField label="Name">
            <input
              type="text"
              value={state.name}
              placeholder="LM Studio"
              onInput={(e) => update({ name: e.currentTarget.value })}
              class={FORM_CONTROL_CLASS}
            />
          </FormField>
          <FormField label="API key (if it needs one)">
            <input
              type="password"
              autocomplete="off"
              value={state.apiKey}
              onInput={(e) => update({ apiKey: e.currentTarget.value })}
              class={cn(FORM_CONTROL_CLASS, 'font-mono')}
            />
          </FormField>
        </div>

        <section class="space-y-3">
          <div class="flex items-center justify-between gap-3">
            <h3 class="text-sm font-medium text-fg">Models</h3>
            <div class="flex items-center gap-2">
              <Button size="sm" variant="ghost" onClick={() => addModels([{}])}>
                Add by hand
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={onFetchModels}
                loading={fetchingModels}
                disabled={!state.baseUrl.trim() || fetchingModels}
              >
                {fetchedModels ? 'Refresh list' : 'Find models'}
              </Button>
            </div>
          </div>
          {fetchModelsError && (
            <p role="alert" class="break-words text-sm text-danger-soft">
              {fetchModelsError}
            </p>
          )}
          {fetchedModels && fetchedModels.length > 0 && (
            <ModelChecklist models={fetchedModels} checked={chosenIds} onChange={chooseModels} />
          )}
          {state.models.length > 0 ? (
            <div class="divide-y divide-line rounded-lg border border-line">
              {state.models.map((model, index) => (
                <CustomEndpointModelRow
                  key={model.key}
                  model={model}
                  onChange={(next) => updateModel(index, next)}
                  onRemove={() => update({ models: state.models.filter((_, i) => i !== index) })}
                />
              ))}
            </div>
          ) : (
            !fetchedModels?.length && (
              <p class="rounded-lg border border-dashed border-line px-3 py-5 text-center text-sm text-fg-muted">
                {fetchedModels
                  ? 'This server listed no models. Add one by hand.'
                  : 'Find the models this server offers, then choose the ones to use.'}
              </p>
            )
          )}
        </section>

        <details class="group" open={idConflict ? true : undefined}>
          <summary class="cursor-pointer text-sm font-medium text-fg-muted hover:text-fg">
            Advanced
          </summary>
          <div class="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-2">
            <FormField label="API format">
              <select
                value={state.type}
                onChange={(e) => {
                  const nextType = e.currentTarget.value as CustomEndpointType;
                  update({
                    type: nextType,
                    models: state.models.map((m) => ({
                      ...m,
                      resolved: resolveCapabilities(nextType, m.capabilities),
                    })),
                  });
                }}
                class={FORM_CONTROL_CLASS}
              >
                {TYPE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </FormField>
            <FormField label="Internal id">
              <input
                type="text"
                disabled={state.mode === 'edit'}
                value={state.id}
                placeholder="lmstudio"
                onInput={(e) => update({ id: e.currentTarget.value })}
                class={cn(formControlClass(Boolean(idConflict)), 'font-mono')}
              />
            </FormField>
            <FormField label="Extra headers, one per line" class="sm:col-span-2">
              <textarea
                value={state.headersText}
                placeholder={'HTTP-Referer: https://example.com\nX-Title: HyperNeo'}
                onInput={(e) => update({ headersText: e.currentTarget.value })}
                class={cn(FORM_CONTROL_CLASS, 'h-20 font-mono')}
              />
            </FormField>
            <div class="sm:col-span-2">
              <FormField label="Model to use when a request names none">
                <select
                  value={state.defaultModelId}
                  onChange={(e) => update({ defaultModelId: e.currentTarget.value })}
                  class={FORM_CONTROL_CLASS}
                >
                  <option value="">None</option>
                  {state.models
                    .filter((m) => m.id.trim())
                    .map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.id}
                      </option>
                    ))}
                </select>
              </FormField>
              <p class="mt-1.5 text-xs text-fg-faint">
                New sessions use the model set in{' '}
                <button
                  type="button"
                  class="text-accent hover:underline"
                  onClick={() => navigateToSettings('harness')}
                >
                  Sessions &amp; Clients
                </button>
                .
              </p>
            </div>
            {state.type === 'anthropic-messages' && (
              <label class="flex items-center gap-2 text-sm text-fg-soft sm:col-span-2">
                <input
                  type="checkbox"
                  checked={state.llamaCppThinkingOff ?? false}
                  onChange={(e) => update({ llamaCppThinkingOff: e.currentTarget.checked })}
                  class={FORM_CHECKBOX_CLASS}
                />
                Turn thinking off the llama.cpp way
              </label>
            )}
          </div>
        </details>
      </div>
    </Modal>
  );
}

export interface PresetPickerProps {
  onPick: (preset: CustomEndpointPreset) => void;
  onClose: () => void;
}

export function PresetPicker({ onPick, onClose }: PresetPickerProps) {
  return (
    <Modal isOpen onClose={onClose} title="Choose a preset" size="sm">
      <div class="space-y-1">
        {CUSTOM_ENDPOINT_PRESETS.map((preset) => (
          <button
            key={preset.key}
            type="button"
            onClick={() => onPick(preset)}
            class="w-full text-left px-3 py-2 rounded hover:bg-fill-strong transition-colors"
          >
            <div class="text-sm text-fg font-medium">{preset.label}</div>
            <div class="text-xs text-fg-faint mt-0.5">{preset.description}</div>
            {preset.apiKeyRequired && (
              <div class="text-[10px] text-warning mt-0.5">Requires API key</div>
            )}
          </button>
        ))}
      </div>
    </Modal>
  );
}
