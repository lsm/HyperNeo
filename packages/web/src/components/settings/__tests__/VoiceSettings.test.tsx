import type { GlobalSettings, VoiceSettings as VoiceConfig } from '@hyperneo/shared';
import { signal } from '@preact/signals';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { request, updateGlobalSettings } = vi.hoisted(() => ({
  request: vi.fn(),
  updateGlobalSettings: vi.fn(),
}));
vi.mock('../../../lib/state.ts', () => ({
  globalSettings: signal(null),
  systemState: signal(null),
}));
vi.mock('../../../lib/api-helpers.ts', () => ({ updateGlobalSettings }));
vi.mock('../../../lib/connection-manager.ts', () => ({
  connectionManager: { getHubIfConnected: () => ({ request }) },
}));

import { globalSettings, systemState } from '../../../lib/state.ts';
import { VoiceSettings } from '../VoiceSettings.tsx';

const state = globalSettings as { value: GlobalSettings | null };
const AFTER = 'Transcribe after speaking';
const LIVE = 'Transcribe while speaking';
const ALOUD = 'Read replies aloud';
const batch: VoiceConfig = {
  enabled: true,
  endpoint: 'https://asr.example.test/v1/transcribe',
  model: 'whisper-1',
};
const full: VoiceConfig = {
  ...batch,
  streamEndpoint: 'wss://api.deepgram.com/v1/listen?model=nova-3',
  speech: {
    provider: 'openai',
    endpoint: 'https://tts.example.test',
    model: 'tts',
    voice: 'alloy',
  },
};

const show = (voice?: VoiceConfig) => {
  state.value = { voice } as GlobalSettings;
  render(<VoiceSettings />);
};
const toggle = (name: string) => screen.getByRole('switch', { name }) as HTMLButtonElement;
const field = (part: string, name: string) =>
  screen.getByLabelText(`${part}: ${name}`) as HTMLInputElement;
const type = (part: string, name: string, value: string) =>
  fireEvent.input(field(part, name), { target: { value } });
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const sent = (call: number) => updateGlobalSettings.mock.calls[call][0].voice;

beforeEach(() => {
  request.mockReset().mockResolvedValue({ ok: true });
  updateGlobalSettings.mockReset().mockImplementation(async ({ voice }) => {
    const { hostKey: _key, ...stored } = voice;
    state.value = { voice: stored } as GlobalSettings;
    return { success: true, settings: state.value };
  });
});
afterEach(() => {
  cleanup();
  state.value = null;
  (systemState as { value: unknown }).value = null;
});

describe('VoiceSettings', () => {
  it('shows three switches and no other control while everything is off', () => {
    show();
    expect(screen.getAllByRole('switch')).toHaveLength(3);
    expect(screen.queryAllByRole('combobox')).toHaveLength(0);
    expect(screen.queryAllByRole('textbox')).toHaveLength(0);
    expect(screen.queryByText('Advanced')).toBeNull();
    expect(toggle(LIVE).disabled).toBe(true);
    expect(toggle(ALOUD).disabled).toBe(false);
  });

  it('shows the settings only of the parts that are on', () => {
    show({ ...full, mode: 'batch', speech: { ...full.speech!, enabled: false } });
    expect(field(AFTER, 'Model').value).toBe('whisper-1');
    expect(toggle(LIVE).getAttribute('aria-checked')).toBe('false');
    expect(toggle(ALOUD).getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByLabelText(`${LIVE}: Service`)).toBeNull();
    expect(screen.queryByLabelText(`${ALOUD}: Model`)).toBeNull();
  });

  it('writes nothing until Save when a part is first set up, then tests it', async () => {
    show();
    fireEvent.click(toggle(AFTER));
    expect(field(AFTER, 'Service').value).toBe('openai');
    expect(screen.queryByLabelText(`${AFTER}: Server address`)).toBeNull();
    type(AFTER, 'API key', 'synthetic-key');
    expect(updateGlobalSettings).not.toHaveBeenCalled();
    press('Save');
    await screen.findByText('Saved. The connection works.');
    expect(updateGlobalSettings).toHaveBeenCalledTimes(1);
    expect(sent(0)).toMatchObject({
      enabled: true,
      endpoint: 'https://api.openai.com/v1/audio/transcriptions',
      recorded: { provider: 'openai', model: 'gpt-4o-transcribe' },
      hostKey: { host: 'api.openai.com', apiKey: 'synthetic-key' },
    });
    expect(request).toHaveBeenCalledWith('voice.testConnection', {}, { timeout: 65_000 });
    expect(field(AFTER, 'API key').value).toBe('');
  });

  it('closes an unsaved set up without writing', () => {
    show();
    fireEvent.click(toggle(AFTER));
    press('Cancel');
    expect(toggle(AFTER).getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByLabelText(`${AFTER}: Service`)).toBeNull();
    expect(updateGlobalSettings).not.toHaveBeenCalled();
  });

  it('does not save a half typed address on blur and refuses to save a wrong one', () => {
    show(batch);
    type(AFTER, 'Server address', 'https:/');
    fireEvent.blur(field(AFTER, 'Server address'));
    expect(updateGlobalSettings).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('https://');
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    press('Cancel');
    expect(field(AFTER, 'Server address').value).toBe(batch.endpoint);
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it.each([
    [LIVE, 'https://live.example.test', 'wss://'],
    [ALOUD, 'http://tts.example.test', 'Use https://'],
    [ALOUD, 'https://tts.example.test/?a=1', 'without anything after'],
  ])('explains a wrong %s address %s', (part, address, reason) => {
    show(full);
    fireEvent.change(field(part, 'Service'), { target: { value: 'custom' } });
    type(part, 'Server address', address);
    expect(screen.getByRole('alert').textContent).toContain(reason);
  });

  it('says the values were saved when the test after it fails', async () => {
    request.mockRejectedValue(new Error('HTTP 401'));
    show(batch);
    type(AFTER, 'Model', 'whisper-2');
    press('Save');
    await screen.findByText('Saved, but the test failed: HTTP 401');
    expect(sent(0)).toMatchObject({ model: 'whisper-2', recorded: { model: 'whisper-2' } });
  });

  it('turns live off and on through the mode and keeps its address', async () => {
    show(full);
    expect(toggle(LIVE).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle(LIVE));
    await waitFor(() => expect(toggle(LIVE).getAttribute('aria-checked')).toBe('false'));
    expect(sent(0)).toMatchObject({ mode: 'batch', streamEndpoint: full.streamEndpoint });
    fireEvent.click(toggle(LIVE));
    await waitFor(() => expect(toggle(LIVE).getAttribute('aria-checked')).toBe('true'));
    expect(sent(1)).toMatchObject({ mode: 'auto', streamEndpoint: full.streamEndpoint });
  });

  it('tests live through its own check and shows its reason', async () => {
    request.mockResolvedValue({ ok: false, reason: 'HTTP 403' });
    show({ ...full, speech: undefined });
    fireEvent.click(screen.getAllByRole('button', { name: 'Test' })[1]);
    await screen.findByText('The test failed: HTTP 403');
    expect(request).toHaveBeenCalledWith(
      'operation.invoke',
      { name: 'voice.testLive', input: {} },
      { timeout: 65_000 }
    );
  });

  it('turns reading aloud off without losing its service', async () => {
    show(full);
    fireEvent.click(toggle(ALOUD));
    await waitFor(() => expect(toggle(ALOUD).getAttribute('aria-checked')).toBe('false'));
    expect(sent(0).speech).toEqual({ ...full.speech, enabled: false });
  });

  it('shows a speech server set on the computer as on, and turns it off and on', async () => {
    (systemState as { value: unknown }).value = { speechFromEnv: true };
    show();
    expect(toggle(ALOUD).getAttribute('aria-checked')).toBe('true');
    expect(screen.queryAllByRole('textbox')).toHaveLength(0);
    fireEvent.click(toggle(ALOUD));
    await waitFor(() => expect(toggle(ALOUD).getAttribute('aria-checked')).toBe('false'));
    expect(sent(0).speech).toMatchObject({ endpoint: '', enabled: false });
    fireEvent.click(toggle(ALOUD));
    await waitFor(() => expect(toggle(ALOUD).getAttribute('aria-checked')).toBe('true'));
    expect(sent(1).speech).toMatchObject({ endpoint: '', enabled: true });
  });

  it('replaces the speech server set on the computer only after Save', async () => {
    (systemState as { value: unknown }).value = { speechFromEnv: true };
    show();
    press('Change');
    expect(field(ALOUD, 'Model').value).toBe('gpt-4o-mini-tts');
    press('Cancel');
    expect(screen.queryAllByRole('textbox')).toHaveLength(0);
    expect(updateGlobalSettings).not.toHaveBeenCalled();
    press('Change');
    press('Save');
    await waitFor(() => expect(updateGlobalSettings).toHaveBeenCalledTimes(1));
    expect(sent(0).speech).toMatchObject({ endpoint: 'https://api.openai.com', enabled: true });
  });

  it('puts only the edited fields onto settings another writer changed', async () => {
    const other = { ...full, model: 'theirs', speech: { ...full.speech!, model: 'their-tts' } };
    updateGlobalSettings.mockResolvedValueOnce({
      success: false,
      reason: 'voice_changed_since_edit',
      settings: { voice: other },
    });
    show(full);
    type(ALOUD, 'Voice', 'nova');
    press('Save');
    await screen.findByText('Saved.');
    expect(updateGlobalSettings).toHaveBeenCalledTimes(2);
    expect(updateGlobalSettings.mock.calls[0][2]).toEqual(full);
    expect(updateGlobalSettings.mock.calls[1][2]).toEqual(other);
    expect(sent(1)).toMatchObject({
      model: 'theirs',
      speech: { model: 'their-tts', voice: 'nova' },
    });
  });

  it('keeps the typed values and reports the reason when saving fails', async () => {
    updateGlobalSettings.mockRejectedValue(new Error('save refused'));
    show(batch);
    type(AFTER, 'Model', 'whisper-2');
    press('Save');
    await screen.findByText('save refused');
    expect(field(AFTER, 'Model').value).toBe('whisper-2');
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    ['with its address', batch.endpoint],
    ['without an address', undefined],
  ])('removes a host key and an older key saved %s after confirming', async (_, apiKeyEndpoint) => {
    show({ ...batch, hasApiKey: true, apiKeyEndpoint });
    press('Remove key');
    expect(updateGlobalSettings).not.toHaveBeenCalled();
    press('Remove');
    await screen.findByText('Key for asr.example.test removed.');
    expect(sent(0).hostKey).toEqual({ host: 'asr.example.test' });
    expect(sent(1)).toMatchObject({ hasApiKey: false });
  });

  it('keeps an older key of the transcription server when another host key is removed', async () => {
    show({ ...full, enabled: false, hasApiKey: true });
    press('Remove key');
    press('Remove');
    await screen.findByText('Key for tts.example.test removed.');
    expect(updateGlobalSettings).toHaveBeenCalledTimes(1);
  });

  it('offers no key field for a server without encryption', () => {
    show({ ...batch, endpoint: 'http://127.0.0.1:9000/transcribe' });
    expect(screen.queryByLabelText(`${AFTER}: API key`)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove key' })).toBeNull();
  });
});
