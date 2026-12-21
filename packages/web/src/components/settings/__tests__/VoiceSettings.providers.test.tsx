import type { GlobalSettings } from '@hyperneo/shared';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { updateGlobalSettings } from '../../../lib/api-helpers.ts';
import { VoiceSettings } from '../VoiceSettings.tsx';

const { globalSettings } = vi.hoisted(() => ({
  globalSettings: { value: undefined as GlobalSettings | undefined },
}));
vi.mock('../../../lib/state.ts', () => ({ globalSettings }));
vi.mock('../../../lib/api-helpers.ts', () => ({ updateGlobalSettings: vi.fn() }));
vi.mock('../../../lib/connection-manager.ts', () => ({ connectionManager: {} }));

beforeEach(() => {
  globalSettings.value = {
    voice: {
      enabled: true,
      endpoint: 'https://api.openai.com/v1/audio/transcriptions',
      model: 'whisper-1',
      streamEndpoint: 'wss://api.deepgram.com/v1/listen',
      speech: {
        provider: 'openai',
        endpoint: 'https://api.openai.com/v1/audio/speech',
        model: 'tts',
        voice: 'alloy',
      },
    },
  } as GlobalSettings;
  vi.mocked(updateGlobalSettings)
    .mockReset()
    .mockResolvedValue({ success: true, settings: {} as GlobalSettings });
});
afterEach(() => {
  cleanup();
  globalSettings.value = undefined;
});

describe('VoiceSettings providers', () => {
  it('shows each provider and speech setting without a live model', () => {
    render(<VoiceSettings />);
    expect((screen.getByLabelText('Transcription service') as HTMLSelectElement).value).toBe(
      'openai'
    );
    expect((screen.getByLabelText('Live transcription service') as HTMLSelectElement).value).toBe(
      'deepgram'
    );
    expect((screen.getByLabelText('Spoken replies service') as HTMLSelectElement).value).toBe(
      'openai'
    );
    expect((screen.getByLabelText('Spoken replies endpoint') as HTMLInputElement).value).toContain(
      '/audio/speech'
    );
    expect((screen.getByLabelText('Spoken replies model') as HTMLInputElement).value).toBe('tts');
    expect((screen.getByLabelText('Spoken replies voice') as HTMLInputElement).value).toBe('alloy');
    expect(screen.queryByLabelText('Live model')).toBeNull();
  });

  it('places the recorded model between the batch endpoint and live provider', () => {
    render(<VoiceSettings />);
    const batch = screen.getByLabelText('Transcription endpoint');
    const model = screen.getByLabelText('Transcription model');
    const live = screen.getByLabelText('Live transcription service');
    expect(batch.compareDocumentPosition(model) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(model.compareDocumentPosition(live) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows only the switch and spoken replies while voice input is off', () => {
    globalSettings.value = {
      voice: {
        enabled: false,
        endpoint: 'https://api.openai.com/v1/audio/transcriptions',
        model: 'whisper-1',
        streamEndpoint: 'wss://api.deepgram.com/v1/listen',
        speech: { provider: 'openai', endpoint: 'https://speech.example/v1' },
      },
    } as GlobalSettings;
    render(<VoiceSettings />);
    expect(screen.getAllByRole('switch')).toHaveLength(1);
    for (const hidden of [
      'Transcription service',
      'Transcription endpoint',
      'Transcription model',
      'Live transcription service',
      'Live transcription endpoint',
      'Voice mode',
      'API key for api.deepgram.com',
    ])
      expect(screen.queryByLabelText(hidden)).toBeNull();
    expect(screen.queryByText('Advanced')).toBeNull();
    expect((screen.getByLabelText('Spoken replies endpoint') as HTMLInputElement).value).toBe(
      'https://speech.example/v1'
    );
    expect(screen.getByLabelText('API key for speech.example')).toBeTruthy();
  });

  it('keeps the network safety switches inside the closed Advanced area', () => {
    render(<VoiceSettings />);
    const advanced = screen.getByText('Advanced').closest('details')!;
    expect(advanced.open).toBe(false);
    expect(advanced.contains(screen.getByText('Allow insecure TLS'))).toBe(true);
    expect(advanced.contains(screen.getByText('Allow private/LAN endpoints'))).toBe(true);
    expect(advanced.contains(screen.getByLabelText('Transcription endpoint'))).toBe(false);
  });

  it('does not configure speech when an empty field is left unchanged', () => {
    globalSettings.value = { voice: { enabled: true, endpoint: '', model: '' } } as GlobalSettings;
    render(<VoiceSettings />);
    fireEvent.focus(screen.getByLabelText('Spoken replies endpoint'));
    fireEvent.blur(screen.getByLabelText('Spoken replies endpoint'));
    expect(updateGlobalSettings).not.toHaveBeenCalled();
  });

  it('persists provider and speech edits through voice settings', async () => {
    render(<VoiceSettings />);
    fireEvent.change(screen.getByLabelText('Transcription service'), {
      target: { value: 'deepgram' },
    });
    await waitFor(() =>
      expect(updateGlobalSettings).toHaveBeenCalledWith(
        {
          voice: expect.objectContaining({
            recorded: expect.objectContaining({ provider: 'deepgram' }),
          }),
        },
        { timeout: 120_000 },
        globalSettings.value?.voice ?? null
      )
    );
    const voice = screen.getByLabelText('Spoken replies voice');
    fireEvent.input(voice, { target: { value: 'nova' } });
    fireEvent.blur(voice);
    await waitFor(() =>
      expect(updateGlobalSettings).toHaveBeenLastCalledWith(
        { voice: expect.objectContaining({ speech: expect.objectContaining({ voice: 'nova' }) }) },
        { timeout: 120_000 },
        null
      )
    );
  });
});
