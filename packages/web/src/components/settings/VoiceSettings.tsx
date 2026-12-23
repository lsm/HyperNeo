import type { VoiceSettings as VoiceSettingsConfig } from '@hyperneo/shared';
import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { updateGlobalSettings } from '../../lib/api-helpers.ts';
import { connectionManager } from '../../lib/connection-manager.ts';
import { invokeOperation } from '../../lib/operations.ts';
import { globalSettings, systemState } from '../../lib/state.ts';
import { toast } from '../../lib/toast.ts';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/Button.tsx';
import { ConfirmModal } from '../ui/ConfirmModal.tsx';
import { FORM_CONTROL_CLASS } from '../ui/FormField.tsx';
import {
  SettingsDisclosure,
  SettingsGroup,
  SettingsRow,
  SettingsSection,
  SettingsToggle,
} from './SettingsSection.tsx';
import {
  applyFields,
  EMPTY_VOICE,
  endpointProblem,
  isConfigured,
  isPartOn,
  presetFields,
  savedFields,
  secureHost,
  serviceOf,
  setPartOn,
  type VoiceFields,
  type VoicePartName,
  type VoiceService,
} from './voice-parts.ts';

type Edit = (voice: VoiceSettingsConfig) => VoiceSettingsConfig;
type Status = { kind: 'busy' | 'ok' | 'bad'; text: string };

const SAVE_OPTIONS = { timeout: 120_000 };
const message = (error: unknown, fallback: string) =>
  error instanceof Error ? error.message : fallback;

const PARTS: Record<
  VoicePartName,
  { label: string; description: string; addressHint: string; placeholder: string }
> = {
  recorded: {
    label: 'Transcribe after speaking',
    description: 'Record first. The whole text comes back when recording stops.',
    addressHint: 'The full address, including the path.',
    placeholder: 'https://example.com/v1/audio/transcriptions',
  },
  live: {
    label: 'Transcribe while speaking',
    description: 'Words appear live during recording.',
    addressHint: 'The full address, including the path.',
    placeholder: 'wss://example.com/v1/listen',
  },
  speech: {
    label: 'Read replies aloud',
    description: "Turns Neo's replies into speech.",
    addressHint: 'Only the server, without the path.',
    placeholder: 'https://example.com',
  },
};

async function commitVoice(edit: Edit): Promise<void> {
  const send = (base: VoiceSettingsConfig | null) => {
    const { hasApiKey: _saved, ...rest } = base ?? EMPTY_VOICE;
    return updateGlobalSettings({ voice: edit(rest) }, SAVE_OPTIONS, base);
  };
  let result = await send(globalSettings.value?.voice ?? null);
  if (result.reason === 'voice_changed_since_edit')
    result = await send(result.settings.voice ?? null);
  if (!result.success) throw new Error('Failed to save voice settings');
}

async function testPart(part: 'recorded' | 'live'): Promise<void> {
  const hub = connectionManager.getHubIfConnected();
  if (!hub) throw new Error('Not connected');
  if (part === 'recorded') {
    await hub.request('voice.testConnection', {}, { timeout: 65_000 });
    return;
  }
  const result = await invokeOperation<{ ok: boolean; reason?: string }>(
    hub,
    'voice.testLive',
    {},
    { timeout: 65_000 }
  );
  if (!result.ok) throw new Error(result.reason ?? 'The service did not answer');
}

function VoicePart({
  part,
  voice,
  blocked,
  opened,
  onOpen,
}: {
  part: VoicePartName;
  voice: VoiceSettingsConfig;
  blocked?: string;
  opened: boolean;
  onOpen: (open: boolean) => void;
}) {
  const text = PARTS[part];
  const [draft, setDraft] = useState<Partial<VoiceFields>>({});
  const [key, setKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<Status | null>(null);
  const [removing, setRemoving] = useState(false);
  const saved = savedFields(voice, part);
  const fields = { ...saved, ...draft };
  const fromComputer =
    part === 'speech' && !isConfigured(voice, part) && systemState.value?.speechFromEnv === true;
  const on = !blocked && (fromComputer ? voice.speech?.enabled !== false : isPartOn(voice, part));
  const shown = !blocked && (on || opened);
  const service = serviceOf(fields, part);
  const names = Object.keys(saved) as (keyof VoiceFields)[];
  const edits = Object.fromEntries(
    names.filter((name) => fields[name] !== saved[name]).map((name) => [name, fields[name].trim()])
  ) as Partial<VoiceFields>;
  const dirty = Object.keys(edits).length > 0 || !!key.trim() || !on;
  const host = secureHost(fields.endpoint);
  const savedHost = secureHost(saved.endpoint);
  const problem = endpointProblem(fields.endpoint, part);
  const ready = !problem && (part !== 'recorded' || !!fields.model.trim());

  const change = (updates: Partial<VoiceFields>) => {
    setDraft((current) => ({ ...current, ...updates }));
    setStatus(null);
  };
  const reset = () => {
    setDraft({});
    setKey('');
    setStatus(null);
  };
  const run = async (edit: Edit): Promise<boolean> => {
    setSaving(true);
    try {
      await commitVoice(edit);
      return true;
    } catch (error) {
      setStatus({ kind: 'bad', text: message(error, 'Failed to save voice settings') });
      toast.error(message(error, 'Failed to save voice settings'));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const setUp = () => {
    setDraft(presetFields('openai', part));
    onOpen(true);
  };

  const toggle = (next: boolean) => {
    reset();
    if (!next) {
      onOpen(false);
      if (on) void run((base) => setPartOn(base, part, false));
      return;
    }
    if (fromComputer || isConfigured(voice, part)) {
      void run((base) => setPartOn(base, part, true));
      return;
    }
    setUp();
  };

  const pickService = (next: VoiceService) => {
    if (next !== 'custom') change(presetFields(next, part));
    else if (serviceOf(saved, part) === 'custom') change(saved);
    else change({ ...saved, endpoint: '' });
  };

  const test = async (prefix = '') => {
    if (part === 'speech') {
      setStatus({ kind: 'ok', text: 'Saved.' });
      return;
    }
    setStatus({ kind: 'busy', text: `${prefix}Testing the connection…` });
    try {
      await testPart(part);
      setStatus({ kind: 'ok', text: `${prefix}The connection works.` });
    } catch (error) {
      const reason = message(error, 'The service did not answer');
      setStatus({
        kind: 'bad',
        text: prefix ? `Saved, but the test failed: ${reason}` : `The test failed: ${reason}`,
      });
    }
  };

  const save = async () => {
    const apiKey = key.trim();
    const changed = await run((base) => ({
      ...applyFields(base, part, edits),
      ...(apiKey && host ? { hostKey: { host, apiKey } } : {}),
    }));
    if (!changed) return;
    reset();
    onOpen(false);
    await test('Saved. ');
  };

  const removeKey = async () => {
    const legacyEndpoint = voice.apiKeyEndpoint ?? savedFields(voice, 'recorded').endpoint;
    const legacy = voice.hasApiKey && secureHost(legacyEndpoint) === savedHost;
    const removed =
      (await run((base) => ({ ...base, hostKey: { host: savedHost! } }))) &&
      (!legacy || (await run((base) => ({ ...base, hasApiKey: false }))));
    setRemoving(false);
    if (removed) setStatus({ kind: 'ok', text: `Key for ${savedHost} removed.` });
  };

  const textField = (
    name: 'endpoint' | 'model' | 'voice',
    label: string,
    options: { description?: string; placeholder?: string; error?: ComponentChildren } = {}
  ) => (
    <SettingsRow label={label} description={options.description} layout="stacked">
      <input
        type="text"
        inputMode={name === 'endpoint' ? 'url' : 'text'}
        aria-label={`${text.label}: ${label}`}
        value={fields[name]}
        disabled={saving}
        placeholder={options.placeholder}
        onInput={(event) => change({ [name]: event.currentTarget.value })}
        class={FORM_CONTROL_CLASS}
      />
      {options.error}
    </SettingsRow>
  );

  return (
    <SettingsGroup>
      <SettingsRow label={text.label} description={blocked ?? text.description}>
        <SettingsToggle
          aria-label={text.label}
          checked={shown}
          disabled={saving || !!blocked}
          onChange={toggle}
        />
      </SettingsRow>
      {shown && fromComputer && !opened && (
        <SettingsRow
          label="Service"
          description="Uses the speech server set up on the computer that runs HyperNeo."
        >
          <Button variant="secondary" size="sm" disabled={saving} onClick={setUp}>
            Change
          </Button>
        </SettingsRow>
      )}
      {shown && (!fromComputer || opened) && (
        <>
          <SettingsRow label="Service">
            <select
              aria-label={`${text.label}: Service`}
              class="st-select"
              value={service}
              disabled={saving}
              onChange={(event) => pickService(event.currentTarget.value as VoiceService)}
            >
              <option value="openai">OpenAI</option>
              <option value="deepgram">Deepgram</option>
              <option value="custom">Own server</option>
            </select>
          </SettingsRow>
          {service === 'custom' && (
            <>
              <SettingsRow
                label="Works like"
                description="The kind of requests the server accepts."
              >
                <select
                  aria-label={`${text.label}: Works like`}
                  class="st-select"
                  value={fields.provider}
                  disabled={saving}
                  onChange={(event) => change({ provider: event.currentTarget.value })}
                >
                  <option value={part === 'live' ? 'openai-realtime' : 'openai'}>OpenAI</option>
                  <option value="deepgram">Deepgram</option>
                </select>
              </SettingsRow>
              {textField('endpoint', 'Server address', {
                description: text.addressHint,
                placeholder: text.placeholder,
                error: fields.endpoint.trim() && problem && (
                  <p role="alert" class="mt-2 text-xs text-danger">
                    {problem}
                  </p>
                ),
              })}
            </>
          )}
          {part !== 'live' && textField('model', 'Model')}
          {part === 'speech' && textField('voice', 'Voice')}
          {host && (
            <SettingsRow
              label="API key"
              description={`Shared by every voice service on ${host}. Leave empty to keep the saved key.`}
              layout="stacked"
            >
              <input
                type="password"
                aria-label={`${text.label}: API key`}
                value={key}
                disabled={saving}
                autoComplete="new-password"
                onInput={(event) => {
                  setKey(event.currentTarget.value);
                  setStatus(null);
                }}
                class={FORM_CONTROL_CLASS}
              />
            </SettingsRow>
          )}
          <div class="st-foot">
            {dirty ? (
              <>
                <Button size="sm" disabled={saving || !ready} loading={saving} onClick={save}>
                  Save
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={saving}
                  onClick={() => {
                    reset();
                    onOpen(false);
                  }}
                >
                  Cancel
                </Button>
              </>
            ) : (
              <>
                {part !== 'speech' && (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={saving || status?.kind === 'busy'}
                    onClick={() => void test()}
                  >
                    Test
                  </Button>
                )}
                {savedHost && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={saving}
                    onClick={() => setRemoving(true)}
                  >
                    Remove key
                  </Button>
                )}
              </>
            )}
            {status && (
              <span
                role="status"
                class={cn(
                  'min-w-0 text-xs wrap-anywhere',
                  status.kind === 'bad'
                    ? 'text-danger'
                    : status.kind === 'ok'
                      ? 'text-success'
                      : 'text-fg-muted'
                )}
              >
                {status.text}
              </span>
            )}
          </div>
        </>
      )}
      <ConfirmModal
        isOpen={removing}
        onClose={() => setRemoving(false)}
        onConfirm={() => void removeKey()}
        title="Remove API key?"
        message={`Every voice service on ${savedHost} stops using the saved key.`}
        confirmText="Remove"
        confirmButtonVariant="danger"
        isLoading={saving}
      />
    </SettingsGroup>
  );
}

export function VoiceSettings() {
  const voice = globalSettings.value?.voice ?? EMPTY_VOICE;
  const [opened, setOpened] = useState<Partial<Record<VoicePartName, boolean>>>({});
  const [saving, setSaving] = useState(false);
  const recordedOn = isPartOn(voice, 'recorded');
  const partProps = (part: VoicePartName) => ({
    part,
    voice,
    opened: opened[part] === true,
    onOpen: (open: boolean) => setOpened((current) => ({ ...current, [part]: open })),
  });
  const saveNetwork = async (updates: Partial<VoiceSettingsConfig>) => {
    setSaving(true);
    try {
      await commitVoice((base) => ({ ...base, ...updates }));
    } catch (error) {
      toast.error(message(error, 'Failed to save voice settings'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <SettingsSection title="Speech to text">
        <VoicePart {...partProps('recorded')} />
        <VoicePart
          {...partProps('live')}
          blocked={
            recordedOn
              ? undefined
              : 'Needs "Transcribe after speaking" first, which takes over if the live connection fails.'
          }
        />
      </SettingsSection>
      <SettingsSection title="Text to speech">
        <VoicePart {...partProps('speech')} />
      </SettingsSection>
      {(recordedOn || opened.recorded) && (
        <SettingsDisclosure
          title="Advanced"
          description="For a speech to text server on the home or office network."
        >
          <SettingsGroup>
            <SettingsRow
              label="Allow local network addresses"
              description="Turn on only for a trusted server."
            >
              <SettingsToggle
                aria-label="Allow local network addresses"
                checked={voice.allowPrivateNetwork ?? false}
                disabled={saving}
                onChange={(allowPrivateNetwork) => void saveNetwork({ allowPrivateNetwork })}
              />
            </SettingsRow>
            <SettingsRow
              label="Allow self-signed certificates"
              description="Skips the check that the server is who it says it is."
            >
              <SettingsToggle
                aria-label="Allow self-signed certificates"
                checked={voice.allowInsecureTls ?? false}
                disabled={saving}
                onChange={(allowInsecureTls) => void saveNetwork({ allowInsecureTls })}
              />
            </SettingsRow>
          </SettingsGroup>
        </SettingsDisclosure>
      )}
    </>
  );
}
