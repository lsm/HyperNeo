import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnrichedProvider } from '../provider-status.ts';
import { providerFixture } from './provider-fixture.ts';

const { request, toast } = vi.hoisted(() => ({
  request: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock('../../../lib/connection-manager.ts', () => ({
  connectionManager: { getHubIfConnected: () => ({ request }) },
}));
vi.mock('../../../lib/toast.ts', () => ({ toast }));

import { ProviderClient } from '../ProviderClient.tsx';

const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const choose = (harness: string) =>
  fireEvent.change(field('Client'), { target: { value: harness } });
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save client' }));
const expectSaved = (input: object) =>
  waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      'operation.invoke',
      { name: 'oxap.settings.save', input },
      { timeout: 300_000 }
    )
  );

function show(overrides: Partial<EnrichedProvider>) {
  const onSaved = vi.fn(async () => {});
  const view = render(<ProviderClient provider={providerFixture(overrides)} onSaved={onSaved} />);
  return { ...view, onSaved };
}

describe('ProviderClient', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    request.mockReset().mockResolvedValue({ accepted: true });
  });
  afterEach(cleanup);

  it('shows nothing when Claude Code is the only client', () => {
    expect(show({ providerId: 'kimi' }).container.textContent).toBe('');
  });

  it('saves a client with its program path and shows what was installed', async () => {
    const oxapHub = { path: '/synthetic/oxap', version: 'v-test', sha256: 'a'.repeat(64) };
    request.mockImplementation(async (method: string) =>
      method === 'operation.invoke' ? { accepted: true } : { settings: { settings: { oxapHub } } }
    );
    const codex = { providerId: 'anthropic-codex', detectedHarnessExecutable: '/detected/codex' };
    const { onSaved, rerender } = show(codex);
    onSaved.mockImplementation(async () => {
      const saved = { harness: 'oxap-codex', harnessSettings: { executable: '/synthetic/codex' } };
      rerender(
        <ProviderClient
          provider={providerFixture({ ...codex, configJson: JSON.stringify(saved) })}
          onSaved={onSaved}
        />
      );
    });
    expect(screen.queryByLabelText('Codex CLI path')).toBeNull();
    choose('oxap-codex');
    expect(screen.getByText('OXAP is not installed')).toBeTruthy();
    expect(field('Codex CLI path').value).toBe('/detected/codex');
    fireEvent.input(field('Codex CLI path'), { target: { value: '/synthetic/codex' } });
    save();

    await expectSaved({
      providerId: 'anthropic-codex',
      harness: 'oxap-codex',
      settings: { executable: '/synthetic/codex' },
    });
    expect(await screen.findByText('/synthetic/oxap')).toBeTruthy();
    expect(screen.getByText('v-test')).toBeTruthy();
    expect(field('Codex CLI path').value).toBe('/synthetic/codex');
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('asks for the Copilot program path', () => {
    show({ providerId: 'anthropic-copilot' });
    choose('oxap-copilot');
    expect(field('Copilot CLI path').placeholder).toBe('Absolute path to copilot');
    expect(screen.getByText(/which copilot/)).toBeTruthy();
  });

  it('edits a saved DeepSeek path and route while Claude Code stays the client', async () => {
    show({
      providerId: 'deepseek',
      configJson: JSON.stringify({ harnessSettings: { executable: '/synthetic/dsh' } }),
    });
    expect(field('Client').value).toBe('sdk');
    expect(field('DeepSeek harness path').value).toBe('/synthetic/dsh');
    fireEvent.input(field('DeepSeek harness path'), { target: { value: '/synthetic/new' } });
    fireEvent.input(field('Model provider'), { target: { value: ' opencode-go ' } });
    save();

    await expectSaved({
      providerId: 'deepseek',
      harness: 'sdk',
      settings: { executable: '/synthetic/new', model_provider: 'opencode-go' },
    });
  });

  it('keeps the edit and gives the reason when saving fails', async () => {
    request.mockRejectedValue(new Error('It did not respond as the Codex CLI'));
    const { onSaved } = show({ providerId: 'anthropic-codex' });
    choose('oxap-codex');
    save();

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('It did not respond as the Codex CLI')
    );
    expect(field('Client').value).toBe('oxap-codex');
    expect(onSaved).not.toHaveBeenCalled();
  });
});
