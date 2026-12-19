import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnrichedProvider } from '../provider-status.ts';
import { providerFixture } from './provider-fixture.ts';

const { list, listRemote, update, updateSettings, request, toast } = vi.hoisted(() => ({
  list: vi.fn(),
  listRemote: vi.fn(),
  update: vi.fn(),
  updateSettings: vi.fn(),
  request: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock('../../../lib/api-helpers.ts', () => ({
  listProviders: list,
  listProviderRemoteModels: listRemote,
  updateProvider: update,
  updateGlobalSettings: updateSettings,
}));
vi.mock('../../../lib/connection-manager.ts', () => ({
  connectionManager: { getHubIfConnected: () => ({ request }) },
}));
vi.mock('../../../lib/toast.ts', () => ({ toast }));

import { globalStore } from '../../../lib/global-store.ts';
import { saveProviderConfig } from '../provider-config.ts';
import { ProviderModels } from '../ProviderModels.tsx';
import type { ModelsDraft } from '../useVisibleModels.ts';

const k3 = { id: 'kimi-k3', name: 'Kimi K3' };
const k4 = { id: 'kimi-k4' };
const stored = (config: object) => ({ configJson: JSON.stringify(config) });
const box = (name: string | RegExp) => screen.getByRole('checkbox', { name }) as HTMLInputElement;
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const savedConfig = () => JSON.parse(update.mock.calls[0][1].configJson);

function show(overrides: Partial<EnrichedProvider> = {}) {
  const onSaved = vi.fn(async () => {});
  const Held = ({ provider }: { provider: EnrichedProvider }) => {
    const [draft, setDraft] = useState<ModelsDraft>();
    return (
      <ProviderModels provider={provider} draft={draft} onDraft={setDraft} onSaved={onSaved} />
    );
  };
  const at = (next: Partial<EnrichedProvider>) => {
    const provider = providerFixture(next);
    list.mockResolvedValue({ providers: [provider] });
    return <Held provider={provider} />;
  };
  const view = render(at(overrides));
  return { onSaved, rerender: (next: Partial<EnrichedProvider>) => view.rerender(at(next)) };
}

describe('ProviderModels', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listRemote.mockReset().mockResolvedValue({ models: [k3, k4] });
    request.mockReset().mockResolvedValue({ models: [] });
    update.mockReset().mockResolvedValue({ success: true });
    updateSettings.mockReset().mockResolvedValue(undefined);
    globalStore.settings.value = null;
  });
  afterEach(cleanup);

  it('loads the models on opening and ticks them all when none were chosen before', async () => {
    show();

    await waitFor(() => expect(box(/Kimi K3/).checked).toBe(true));
    expect(box('kimi-k4').checked).toBe(true);
    expect(listRemote).toHaveBeenCalledWith('p1', { force: true });
    expect(update).not.toHaveBeenCalled();
    expect(screen.queryByText('Unsaved changes')).toBeNull();
  });

  it('ticks only the saved models and keeps their names', async () => {
    listRemote.mockResolvedValue({ models: [{ id: 'kimi-k3' }, k4] });
    show(stored({ models: [k3] }));

    await waitFor(() => expect(box('kimi-k4').checked).toBe(false));
    expect(box(/Kimi K3/).checked).toBe(true);
  });

  it('keeps an empty saved choice empty', async () => {
    show(stored({ models: [] }));
    await waitFor(() => expect(box('kimi-k4').checked).toBe(false));
    expect(box(/Kimi K3/).checked).toBe(false);
  });

  it('offers models only the daemon knows, unticked, and ignores other providers', async () => {
    request.mockResolvedValue({
      models: [
        { id: 'static', display_name: 'Static', provider: 'kimi' },
        { id: 'elsewhere', provider: 'glm' },
      ],
    });
    show();

    await waitFor(() => expect(box(/Static/).checked).toBe(false));
    expect(request).toHaveBeenCalledWith(
      'models.list',
      { useCache: true },
      expect.objectContaining({ timeout: expect.any(Number) })
    );
    expect(screen.queryByRole('checkbox', { name: 'elsewhere' })).toBeNull();
  });

  it('shows why loading failed and keeps the saved models', async () => {
    listRemote.mockRejectedValue(new Error('API key not configured'));
    show(stored({ models: [k3] }));

    expect((await screen.findByRole('alert')).textContent).toBe('API key not configured');
    expect(box(/Kimi K3/).checked).toBe(true);

    listRemote.mockResolvedValue({ models: [k3, k4] });
    fireEvent.click(button('Refresh list'));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(box('kimi-k4')).toBeTruthy();
  });

  it('saves the choice beside the other settings and reloads', async () => {
    const { onSaved } = show(stored({ region: 'global' }));
    await waitFor(() => expect(box('kimi-k4').disabled).toBe(false));
    request.mockResolvedValue({
      models: [{ id: 'kimi-k3', provider: 'kimi' }],
    });

    fireEvent.click(box('kimi-k4'));
    expect(button('Refresh list').disabled).toBe(true);
    fireEvent.click(button('Save'));

    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(savedConfig()).toEqual({ region: 'global', models: [k3] });
    expect(request).toHaveBeenLastCalledWith('models.list', {}, expect.anything());
    expect(toast.success).toHaveBeenCalledWith('Models saved');
  });

  it.each([
    ['does not match', async () => ({ models: [] })],
    [
      'cannot be read',
      async () => {
        throw new Error('timeout');
      },
    ],
  ])('says the save is not applied yet when the new list %s', async (_name, reply) => {
    const { onSaved } = show();
    await waitFor(() => expect(box('kimi-k4').disabled).toBe(false));
    request.mockImplementation(reply);
    fireEvent.click(box('kimi-k4'));
    fireEvent.click(button('Save'));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('keeps another setting that is saved at the same time', async () => {
    let config = JSON.stringify({ region: 'china' });
    show({ configJson: config });
    list.mockImplementation(async () => ({ providers: [providerFixture({ configJson: config })] }));
    update.mockImplementation(async (_id: string, next: { configJson: string }) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      config = next.configJson;
    });
    await waitFor(() => expect(box('kimi-k4').disabled).toBe(false));
    fireEvent.click(box('kimi-k4'));

    const region = saveProviderConfig('p1', { region: 'global' });
    fireEvent.click(button('Save'));
    await region;
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(JSON.parse(config)).toEqual({ region: 'global', models: [k3] }));
  });

  it('asks before hiding every model', async () => {
    show();
    await waitFor(() => expect(box('kimi-k4').disabled).toBe(false));
    fireEvent.click(button('Clear all'));
    fireEvent.click(button('Save'));
    expect(update).not.toHaveBeenCalled();

    fireEvent.click(button('Hide all'));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(savedConfig()).toEqual({ models: [] });
  });

  it('refuses a choice too large to store', async () => {
    const name = 'n'.repeat(70_000);
    listRemote.mockResolvedValue({ models: [{ id: 'big', name }, k4] });
    show();
    await waitFor(() => expect(box('kimi-k4').disabled).toBe(false));
    fireEvent.click(box('kimi-k4'));
    fireEvent.click(button('Save'));

    expect(toast.error).toHaveBeenCalledWith('Too many models to save. Choose fewer.');
    expect(update).not.toHaveBeenCalled();
  });

  it('keeps an unsaved choice through an unrelated reload, and drops it on request', async () => {
    const { rerender } = show();
    await waitFor(() => expect(box('kimi-k4').disabled).toBe(false));
    fireEvent.click(box('kimi-k4'));

    rerender({ healthStatus: 'healthy', updatedAt: 5 });
    expect(box('kimi-k4').checked).toBe(false);
    expect(listRemote).toHaveBeenCalledTimes(1);

    fireEvent.click(button('Discard'));
    expect(box('kimi-k4').checked).toBe(true);
  });

  it('ignores a slow reply for settings that have changed since', async () => {
    let answerOld = (_: { models: Array<{ id: string }> }) => {};
    listRemote.mockReturnValueOnce(
      new Promise((resolve) => {
        answerOld = resolve;
      })
    );
    const { rerender } = show(stored({ region: 'china' }));
    rerender(stored({ region: 'global' }));
    await waitFor(() => expect(box('kimi-k4')).toBeTruthy());

    answerOld({ models: [{ id: 'old' }] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByRole('checkbox', { name: 'old' })).toBeNull();
  });

  it('does not ask the provider again when only the ticked models were saved', async () => {
    const { rerender } = show(stored({ region: 'china' }));
    await waitFor(() => expect(box('kimi-k4').disabled).toBe(false));

    rerender(stored({ region: 'china', models: [k3, { id: 'elsewhere' }] }));
    expect(box('kimi-k4').checked).toBe(false);
    expect(box('elsewhere').checked).toBe(true);
    expect(listRemote).toHaveBeenCalledTimes(1);

    rerender(stored({ region: 'global', models: [k3] }));
    await waitFor(() => expect(listRemote).toHaveBeenCalledTimes(2));
  });

  it('stops loading when the provider is turned off before the models arrive', async () => {
    listRemote.mockReturnValue(new Promise(() => {}));
    const { rerender } = show(stored({ models: [k3] }));
    expect(box(/Kimi K3/).disabled).toBe(true);

    rerender({ ...stored({ models: [k3] }), isEnabled: false });
    await waitFor(() => expect(box(/Kimi K3/).disabled).toBe(false));
  });

  it('asks for no models while the provider is off', () => {
    show({ isEnabled: false });
    expect(screen.getByText(/Turn this provider on/)).toBeTruthy();
    expect(listRemote).not.toHaveBeenCalled();
  });

  it('saves the OpenRouter limit without changing the ticked models', async () => {
    globalStore.settings.value = {
      settingSources: ['user', 'project', 'local'],
      providerModelAllowlists: { openrouter: ['vendor/a'], kimi: ['kimi/a'] },
    };
    show({ providerId: 'openrouter' });
    const field = screen.getByLabelText('OpenRouter allowlist') as HTMLTextAreaElement;
    expect(field.value).toBe('vendor/a');
    expect(button('Save allowed models').disabled).toBe(true);

    fireEvent.input(field, { target: { value: 'vendor/c\nvendor/c, vendor/d' } });
    fireEvent.click(button('Save allowed models'));
    await waitFor(() =>
      expect(updateSettings).toHaveBeenCalledWith({
        providerModelAllowlists: { kimi: ['kimi/a'], openrouter: ['vendor/c', 'vendor/d'] },
      })
    );

    fireEvent.input(field, { target: { value: '' } });
    fireEvent.click(button('Save allowed models'));
    await waitFor(() =>
      expect(updateSettings).toHaveBeenLastCalledWith({
        providerModelAllowlists: { kimi: ['kimi/a'] },
      })
    );
    expect(update).not.toHaveBeenCalled();
  });
});
