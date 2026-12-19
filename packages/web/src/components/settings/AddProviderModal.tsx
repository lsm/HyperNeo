import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { createProvider, loginProvider } from '../../lib/api-helpers.ts';
import { providerLogoColor } from '../../lib/provider-brand.ts';
import { toast } from '../../lib/toast.ts';
import { cn } from '../../lib/utils.ts';
import { ChevronRightGlyph } from '../icons/common-glyphs.tsx';
import { ProviderLogo } from '../ProviderLogo.tsx';
import { FORM_CONTROL_CLASS } from '../ui/FormField.tsx';
import { Modal } from '../ui/Modal.tsx';
import {
  EditorModal,
  presetToEditor,
  editorToConfig,
  validateEditor,
  testCustomEndpoint,
  type EditorState,
} from './CustomEndpointEditor.tsx';
import { CUSTOM_ENDPOINT_PRESETS, type CustomEndpointPreset } from './customEndpointPresets.ts';
import type { OAuthFlowState } from './OAuthModal.tsx';
import { ProviderConnectForm } from './ProviderConnectForm.tsx';
import {
  BUILT_IN_PROVIDERS,
  type BuiltInProviderPreset,
  type KimiRegion,
  matchesQuery,
} from './provider-catalog.ts';
import { useFetchModels } from './useFetchModels.ts';

interface AddProviderModalProps {
  existingProviderIds: string[];
  onClose: () => void;
  onProviderAdded: () => void;
  onSignInStarted: (flow: OAuthFlowState) => void;
}

function Choice({
  logo,
  name,
  description,
  onPick,
}: {
  logo: string;
  name: string;
  description: string;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onPick}
      class="flex min-w-0 items-center gap-3 rounded-lg border border-line px-3 py-2.5 text-left transition-colors hover:border-line-strong hover:bg-fill-soft"
    >
      <span
        class="flex h-8 w-8 flex-shrink-0 items-center justify-center"
        style={{ color: providerLogoColor(logo) }}
      >
        <ProviderLogo provider={logo} class="h-5 w-5" />
      </span>
      <span class="min-w-0">
        <span class="block truncate text-sm font-medium text-fg">{name}</span>
        <span class="block truncate text-xs text-fg-muted">{description}</span>
      </span>
    </button>
  );
}

function ChoiceGroup({ title, children }: { title: string; children: ComponentChildren }) {
  return (
    <section>
      <h3 class="mb-2 text-xs font-medium text-fg-muted">{title}</h3>
      <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">{children}</div>
    </section>
  );
}

export function AddProviderModal({
  existingProviderIds,
  onClose,
  onProviderAdded,
  onSignInStarted,
}: AddProviderModalProps) {
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<BuiltInProviderPreset | null>(null);
  const [busy, setBusy] = useState<'key' | 'sign-in' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [customEditor, setCustomEditor] = useState<EditorState | null>(null);
  const [savingCustom, setSavingCustom] = useState(false);
  const [testingCustom, setTestingCustom] = useState(false);
  const { fetchingModels, fetchedModels, fetchModelsError, fetchedAt, handleFetchModels } =
    useFetchModels(customEditor);

  const added = BUILT_IN_PROVIDERS.filter((p) => existingProviderIds.includes(p.providerId));
  const builtIn = BUILT_IN_PROVIDERS.filter(
    (p) =>
      !existingProviderIds.includes(p.providerId) &&
      matchesQuery(query, p.displayName, p.description, p.providerId)
  );
  const custom = CUSTOM_ENDPOINT_PRESETS.filter((p) => matchesQuery(query, p.label, p.description));

  const pick = (preset: BuiltInProviderPreset | null) => {
    setError(null);
    setPicked(preset);
  };

  const connect = async (
    preset: BuiltInProviderPreset,
    { apiKey, region }: { apiKey?: string; region?: KimiRegion }
  ) => {
    setBusy('key');
    setError(null);
    try {
      await createProvider(
        {
          providerId: preset.providerId,
          displayName: preset.displayName,
          kind: 'built_in',
          authType: preset.authType,
          isEnabled: true,
          configJson: region ? JSON.stringify({ region }) : undefined,
        },
        apiKey ? { apiKey } : undefined
      );
      toast.success(`${preset.displayName} added`);
      onProviderAdded();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add this provider');
    } finally {
      setBusy(null);
    }
  };

  const signIn = async (preset: BuiltInProviderPreset) => {
    setBusy('sign-in');
    setError(null);
    try {
      const response = await loginProvider(preset.providerId);
      if (!response.success) {
        setError(response.error || 'Could not start the sign-in');
        return;
      }
      await createProvider(
        {
          providerId: preset.providerId,
          displayName: preset.displayName,
          kind: 'built_in',
          authType: 'oauth',
          isEnabled: true,
        },
        undefined
      );
      onSignInStarted({
        providerId: preset.providerId,
        providerName: preset.displayName,
        authUrl: response.authUrl,
        userCode: response.userCode,
        verificationUri: response.verificationUri,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start the sign-in');
    } finally {
      setBusy(null);
    }
  };

  const handlePickPreset = (preset: CustomEndpointPreset) => {
    let candidateId = preset.template.id ?? 'custom';
    const taken = new Set(existingProviderIds.map((id) => id.replace(/^custom:/, '')));
    let suffix = 1;
    const base = candidateId;
    while (taken.has(candidateId)) {
      suffix += 1;
      candidateId = `${base}-${suffix}`;
    }
    setCustomEditor({ ...presetToEditor(preset), id: candidateId });
  };

  const handleSaveCustom = async () => {
    if (!customEditor) return;
    const err = validateEditor(customEditor);
    if (err) {
      toast.error(err);
      return;
    }
    try {
      setSavingCustom(true);
      const config = editorToConfig(customEditor);
      await createProvider(
        {
          providerId: `custom:${config.id}`,
          displayName: config.name,
          kind: 'custom_endpoint',
          authType: config.apiKey ? 'api_key' : 'none',
          baseUrl: config.baseUrl,
          customEndpointConfigJson: JSON.stringify(config),
        },
        config.apiKey ? { apiKey: config.apiKey } : undefined
      );
      toast.success(`Added '${config.name}'`);
      setCustomEditor(null);
      onProviderAdded();
      onClose();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Save failed');
    } finally {
      setSavingCustom(false);
    }
  };

  const handleTestCustom = async () => {
    if (!customEditor) return;
    try {
      setTestingCustom(true);
      const result = await testCustomEndpoint(customEditor);
      if (result.success) {
        toast.success(result.message);
      } else {
        toast.error(result.message);
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Test failed');
    } finally {
      setTestingCustom(false);
    }
  };

  if (customEditor) {
    return (
      <EditorModal
        state={customEditor}
        existingIds={existingProviderIds
          .filter((id) => id.startsWith('custom:'))
          .map((id) => id.slice(7))}
        onChange={setCustomEditor}
        onSave={handleSaveCustom}
        onClose={() => setCustomEditor(null)}
        saving={savingCustom}
        onTest={handleTestCustom}
        testing={testingCustom}
        onFetchModels={handleFetchModels}
        fetchingModels={fetchingModels}
        fetchedModels={fetchedModels}
        fetchModelsError={fetchModelsError}
        fetchedAt={fetchedAt}
      />
    );
  }

  if (picked) {
    return (
      <Modal
        key={picked.providerId}
        isOpen
        onClose={onClose}
        title={`Connect ${picked.displayName}`}
        size="sm"
      >
        <ProviderConnectForm
          key={picked.providerId}
          preset={picked}
          busy={busy}
          error={error}
          onConnect={(input) => void connect(picked, input)}
          onSignIn={() => void signIn(picked)}
        />
        <button
          type="button"
          onClick={() => pick(null)}
          disabled={busy !== null}
          class="mt-4 flex items-center gap-1 text-xs text-fg-muted hover:text-fg"
        >
          <ChevronRightGlyph
            class="h-3 w-3 rotate-180"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          />
          All providers
        </button>
      </Modal>
    );
  }

  return (
    <Modal key="list" isOpen onClose={onClose} title="Add provider" size="lg">
      <div class="space-y-5">
        <input
          type="search"
          aria-label="Search providers"
          placeholder="Search providers"
          value={query}
          onInput={(event) => setQuery(event.currentTarget.value)}
          class={cn(FORM_CONTROL_CLASS, 'py-2')}
        />
        {builtIn.length > 0 && (
          <ChoiceGroup title="Providers">
            {builtIn.map((preset) => (
              <Choice
                key={preset.providerId}
                logo={preset.providerId}
                name={preset.displayName}
                description={preset.description}
                onPick={() => pick(preset)}
              />
            ))}
          </ChoiceGroup>
        )}
        {custom.length > 0 && (
          <ChoiceGroup title="Your own server">
            {custom.map((preset) => (
              <Choice
                key={preset.key}
                logo={preset.logo ?? `custom:${preset.key}`}
                name={preset.label}
                description={preset.description}
                onPick={() => handlePickPreset(preset)}
              />
            ))}
          </ChoiceGroup>
        )}
        {builtIn.length === 0 && custom.length === 0 && (
          <p class="py-6 text-center text-sm text-fg-muted">
            No provider matches “{query.trim()}”.
          </p>
        )}
        {added.length > 0 && !query.trim() && (
          <p class="text-xs text-fg-faint">
            Already added: {added.map((p) => p.displayName).join(', ')}
          </p>
        )}
      </div>
    </Modal>
  );
}
