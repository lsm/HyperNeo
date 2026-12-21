import type { GlobalSettings, VoiceSettings as VoiceConfig } from '@hyperneo/shared';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { updateGlobalSettings } from '../../../lib/api-helpers.ts';
import { toastsSignal } from '../../../lib/toast.ts';
import { VoiceSettings } from '../VoiceSettings.tsx';

const { globalSettings } = vi.hoisted(() => ({
  globalSettings: { value: undefined as GlobalSettings | undefined },
}));
vi.mock('../../../lib/state.ts', () => ({ globalSettings }));
vi.mock('../../../lib/api-helpers.ts', () => ({ updateGlobalSettings: vi.fn() }));
vi.mock('../../../lib/connection-manager.ts', () => ({ connectionManager: {} }));

const loaded: VoiceConfig = {
  enabled: true,
  endpoint: 'https://api.openai.com/v1/audio/transcriptions',
  model: 'whisper-1',
  streamEndpoint: 'wss://api.deepgram.com/v1/listen',
};
const preset: VoiceConfig = {
  ...loaded,
  model: 'preset-model',
  speech: { provider: 'openai', endpoint: 'https://api.openai.com/v1/audio/speech' },
};

const refused = { success: false, reason: 'voice_changed_since_edit', settings: { voice: preset } };
const saved = (voice: VoiceConfig) => ({ success: true, settings: { voice } as GlobalSettings });

beforeEach(() => {
  toastsSignal.value = [];
  globalSettings.value = { voice: loaded } as GlobalSettings;
  vi.mocked(updateGlobalSettings).mockReset();
});
afterEach(() => {
  cleanup();
  globalSettings.value = undefined;
});

describe('VoiceSettings compare-and-set save', () => {
  it('sends the load-time baseline, then the voice its own save committed', async () => {
    const first = { ...loaded, allowInsecureTls: true };
    vi.mocked(updateGlobalSettings).mockResolvedValueOnce(saved(first));
    vi.mocked(updateGlobalSettings).mockResolvedValueOnce(saved(first));
    render(<VoiceSettings />);
    const [, insecure, privateNetwork] = screen.getAllByRole('switch');
    fireEvent.click(insecure);
    await waitFor(() => expect((privateNetwork as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(privateNetwork);
    await waitFor(() => expect(updateGlobalSettings).toHaveBeenCalledTimes(2));
    expect(vi.mocked(updateGlobalSettings).mock.calls[0][2]).toEqual(loaded);
    expect(vi.mocked(updateGlobalSettings).mock.calls[1][2]).toEqual(first);
  });

  it('re-applies the edit onto settings saved after the form loaded', async () => {
    vi.mocked(updateGlobalSettings)
      .mockResolvedValueOnce(refused as never)
      .mockResolvedValueOnce(saved({ ...preset, speech: { ...preset.speech!, voice: 'nova' } }));
    render(<VoiceSettings />);
    const voice = screen.getByLabelText('Spoken replies voice');
    fireEvent.input(voice, { target: { value: 'nova' } });
    fireEvent.blur(voice);
    await waitFor(() => expect(updateGlobalSettings).toHaveBeenCalledTimes(2));
    const [retry, , baseline] = vi.mocked(updateGlobalSettings).mock.calls[1];
    expect(baseline).toEqual(preset);
    expect(retry.voice).toMatchObject({
      model: 'preset-model',
      speech: { endpoint: 'https://api.openai.com/v1/audio/speech', voice: 'nova' },
    });
    expect(toastsSignal.value.some((toast) => toast.type === 'error')).toBe(false);
  });

  it('re-applies a key-only save instead of dropping the key', async () => {
    vi.mocked(updateGlobalSettings)
      .mockResolvedValueOnce(refused as never)
      .mockResolvedValueOnce(saved(preset));
    render(<VoiceSettings />);
    const key = screen.getByLabelText('API key for api.deepgram.com');
    fireEvent.input(key, { target: { value: 'synthetic-deepgram' } });
    fireEvent.blur(key);
    await waitFor(() =>
      expect(
        toastsSignal.value.some((toast) => toast.message === 'Key saved for api.deepgram.com')
      ).toBe(true)
    );
    const [retry, , baseline] = vi.mocked(updateGlobalSettings).mock.calls[1];
    expect(baseline).toEqual(preset);
    expect(retry.voice).toMatchObject({
      model: 'preset-model',
      hostKey: { host: 'api.deepgram.com', apiKey: 'synthetic-deepgram' },
    });
  });

  it("keeps the other writer's part fields when the fresh voice has no part object", async () => {
    const moved = { ...loaded, endpoint: 'https://moved.example/v1/audio/transcriptions' };
    vi.mocked(updateGlobalSettings)
      .mockResolvedValueOnce({ ...refused, settings: { voice: moved } } as never)
      .mockResolvedValueOnce(saved(moved));
    render(<VoiceSettings />);
    const model = screen.getByLabelText('Transcription model');
    fireEvent.input(model, { target: { value: 'gpt-4o-transcribe' } });
    fireEvent.blur(model);
    await waitFor(() => expect(updateGlobalSettings).toHaveBeenCalledTimes(2));
    expect(vi.mocked(updateGlobalSettings).mock.calls[1][0].voice).toMatchObject({
      endpoint: 'https://moved.example/v1/audio/transcriptions',
      model: 'gpt-4o-transcribe',
      recorded: {
        endpoint: 'https://moved.example/v1/audio/transcriptions',
        model: 'gpt-4o-transcribe',
      },
    });
  });

  it('sends a queued save with the baseline its draft was built from', async () => {
    let refuseFirst: (value: unknown) => void = () => {};
    vi.mocked(updateGlobalSettings)
      .mockReturnValueOnce(new Promise((resolve) => (refuseFirst = resolve)) as never)
      .mockResolvedValueOnce(saved(preset))
      .mockResolvedValueOnce(saved(preset));
    render(<VoiceSettings />);
    const voice = screen.getByLabelText('Spoken replies voice');
    fireEvent.input(voice, { target: { value: 'nova' } });
    fireEvent.blur(voice);
    fireEvent.click(screen.getAllByRole('switch')[1]);
    refuseFirst(refused);
    await waitFor(() => expect(updateGlobalSettings).toHaveBeenCalledTimes(3));
    expect(vi.mocked(updateGlobalSettings).mock.calls[1][2]).toEqual(preset);
    expect(vi.mocked(updateGlobalSettings).mock.calls[2][2]).toEqual(loaded);
  });

  it('reports the save as failed when the retry is refused too', async () => {
    vi.mocked(updateGlobalSettings).mockResolvedValue(refused as never);
    render(<VoiceSettings />);
    fireEvent.click(screen.getAllByRole('switch')[0]);
    await waitFor(() =>
      expect(
        toastsSignal.value.some((toast) => toast.message === 'Failed to save voice settings')
      ).toBe(true)
    );
    expect(updateGlobalSettings).toHaveBeenCalledTimes(2);
  });
});
