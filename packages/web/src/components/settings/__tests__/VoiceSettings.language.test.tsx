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

afterEach(() => {
  cleanup();
  globalSettings.value = undefined;
});

describe('VoiceSettings endpoint fields', () => {
  it('saves independent batch and live URLs and allows clearing the live URL', async () => {
    vi.mocked(updateGlobalSettings).mockResolvedValue({
      success: true,
      settings: {} as GlobalSettings,
    });
    globalSettings.value = { voice: { enabled: true, endpoint: '', model: '' } } as GlobalSettings;
    const view = render(<VoiceSettings />);
    const batch = screen.getByLabelText('Transcription endpoint') as HTMLInputElement;
    const live = screen.getByLabelText('Live transcription endpoint') as HTMLInputElement;
    fireEvent.input(batch, { target: { value: 'https://h/custom/transcribe?x=1' } });
    fireEvent.blur(batch);
    await waitFor(() =>
      expect(updateGlobalSettings).toHaveBeenLastCalledWith(
        { voice: expect.objectContaining({ endpoint: 'https://h/custom/transcribe?x=1' }) },
        { timeout: 120_000 },
        globalSettings.value?.voice ?? null
      )
    );
    fireEvent.input(live, { target: { value: 'wss://other/live?language=zh' } });
    fireEvent.blur(live);
    await waitFor(() =>
      expect(updateGlobalSettings).toHaveBeenLastCalledWith(
        {
          voice: expect.objectContaining({
            endpoint: 'https://h/custom/transcribe?x=1',
            streamEndpoint: 'wss://other/live?language=zh',
          }),
        },
        { timeout: 120_000 },
        null
      )
    );
    view.unmount();
    globalSettings.value = {
      voice: {
        enabled: true,
        endpoint: 'https://h/custom/transcribe?x=1',
        model: 'stub',
        streamEndpoint: 'wss://other/live?language=zh',
      },
    } as GlobalSettings;
    render(<VoiceSettings />);
    const savedLive = screen.getByLabelText('Live transcription endpoint');
    fireEvent.input(savedLive, { target: { value: '' } });
    fireEvent.blur(savedLive);
    await waitFor(() =>
      expect(updateGlobalSettings).toHaveBeenLastCalledWith(
        { voice: expect.objectContaining({ streamEndpoint: '' }) },
        { timeout: 120_000 },
        globalSettings.value?.voice ?? null
      )
    );
  });
});

describe('VoiceSettings mode', () => {
  beforeEach(() => vi.mocked(updateGlobalSettings).mockReset());

  it('exposes Auto in closed Advanced without writing, and refuses streaming without a route', () => {
    globalSettings.value = { voice: { enabled: true, endpoint: '', model: '' } } as GlobalSettings;
    render(<VoiceSettings />);
    const advanced = screen.getByText('Advanced').closest('details');
    expect(advanced?.open).toBe(false);
    const mode = screen.getByLabelText('Voice mode') as HTMLSelectElement;
    expect(mode.value).toBe('auto');
    expect((mode.querySelector('option[value="streaming"]') as HTMLOptionElement).disabled).toBe(
      true
    );
    fireEvent.change(mode, { target: { value: 'streaming' } });
    expect(updateGlobalSettings).not.toHaveBeenCalled();
  });

  it('preserves a saved streaming value without a live route and describes the fallback', () => {
    globalSettings.value = {
      voice: {
        enabled: true,
        endpoint: 'https://example.test/batch',
        model: 'fixture',
        mode: 'streaming',
      },
    } as GlobalSettings;
    render(<VoiceSettings />);
    expect((screen.getByLabelText('Voice mode') as HTMLSelectElement).value).toBe('streaming');
    expect(screen.getByText(/saved streaming mode.*batch/i)).toBeTruthy();
    expect(updateGlobalSettings).not.toHaveBeenCalled();
  });

  it.each([
    { streamEndpoint: 'https://example.test/live', streamProtocol: 'deepgram' },
    { streamEndpoint: 'not a URL', streamProtocol: 'deepgram' },
  ] as const)('does not offer streaming for unsupported routes: $streamEndpoint', (route) => {
    globalSettings.value = {
      voice: { enabled: true, endpoint: 'https://example.test/batch', model: 'fixture', ...route },
    } as GlobalSettings;
    render(<VoiceSettings />);
    const option = screen.getByRole('option', {
      name: /Streaming/,
      hidden: true,
    }) as HTMLOptionElement;
    expect(option.disabled).toBe(true);
    expect(updateGlobalSettings).not.toHaveBeenCalled();
  });

  it.each(['deepgram', 'openai-realtime'] as const)('saves streaming with %s', async (protocol) => {
    globalSettings.value = {
      voice: {
        enabled: true,
        endpoint: 'https://example.test/batch',
        model: 'fixture',
        streamEndpoint: 'wss://example.test/live',
        streamProtocol: protocol,
      },
    } as GlobalSettings;
    vi.mocked(updateGlobalSettings).mockResolvedValue({
      success: true,
      settings: {} as GlobalSettings,
    });
    render(<VoiceSettings />);
    const mode = screen.getByLabelText('Voice mode') as HTMLSelectElement;
    expect((mode.querySelector('option[value="streaming"]') as HTMLOptionElement).disabled).toBe(
      false
    );
    fireEvent.change(mode, { target: { value: 'streaming' } });
    await waitFor(() =>
      expect(updateGlobalSettings).toHaveBeenCalledWith(
        {
          voice: expect.objectContaining({
            mode: 'streaming',
            streamEndpoint: 'wss://example.test/live',
          }),
        },
        { timeout: 120_000 },
        globalSettings.value?.voice ?? null
      )
    );
  });
});
