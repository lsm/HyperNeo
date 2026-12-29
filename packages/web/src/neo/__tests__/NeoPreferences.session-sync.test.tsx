import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { signal } from '@preact/signals';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionStore } from '../../lib/session-store.ts';
import { NeoPreferences } from '../NeoPreferences.tsx';

const daemon = vi.hoisted(() => ({ model: 'sonnet', coldSonnet: false }));
vi.mock('../../lib/connection-manager.ts', () => ({
  connectionManager: {
    getHubIfConnected: () => ({
      onEvent: () => () => {},
      request: async (method: string) => {
        if (method === 'session.model.get')
          return {
            currentModel: daemon.model,
            currentProvider: 'anthropic',
            modelInfo: daemon.coldSonnet
              ? { id: 'sonnet', alias: 'sonnet', name: 'Claude Sonnet', provider: 'anthropic' }
              : null,
          };
        if (method === 'models.list')
          return {
            models: [
              {
                id: daemon.coldSonnet ? 'claude-sonnet-5-6' : 'sonnet',
                alias: 'sonnet',
                display_name: 'Sonnet',
                provider: 'anthropic',
              },
              { id: 'haiku', display_name: 'Haiku', provider: 'anthropic' },
            ],
          };
        return { providers: [] };
      },
    }),
  },
}));
vi.mock('../../lib/state.ts', () => ({ connectionState: { value: 'connected' } }));

afterEach(() => {
  cleanup();
  daemon.coldSonnet = false;
});

const pill = () => screen.getByRole('button', { name: 'Model and thinking' });

describe('NeoPreferences', () => {
  it('uses one Sonnet option after the drawer loads the catalog for an implicit model', async () => {
    daemon.model = 'sonnet';
    daemon.coldSonnet = true;
    const store = {
      isWorking: signal(false),
      sessionInfo: signal({ config: { model: 'sonnet' } }),
    } as unknown as SessionStore;
    render(<NeoPreferences drawer sessionId="neo:root" store={store} onError={vi.fn()} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Neo’s model Sonnet' }));
    await screen.findByRole('button', { name: 'Haiku · Anthropic' });
    expect(screen.getAllByRole('button', { name: /Sonnet · Anthropic/ })).toHaveLength(1);
    const sonnet = screen.getByRole('button', { name: 'Sonnet · Anthropic' });
    expect(sonnet.getAttribute('aria-pressed')).toBe('true');
  });

  it('shows a legacy preference change only once the session applies it', async () => {
    daemon.model = 'sonnet';
    const sessionInfo = signal({
      config: { model: 'sonnet', provider: 'anthropic', thinkingLevel: 'off' },
      metadata: {},
    });
    const store = {
      isWorking: signal(false),
      sessionInfo,
      refresh: vi.fn(),
    } as unknown as SessionStore;
    const preference = {
      model: 'sonnet',
      provider: 'anthropic',
      thinkingLevel: 'off' as const,
      saved: true,
    };
    const view = render(
      <NeoPreferences
        sessionId="neo:root"
        store={store}
        onError={vi.fn()}
        preference={preference}
      />
    );
    await waitFor(() => expect(pill().title).toBe('Sonnet · Thinking: Off'));

    view.rerender(
      <NeoPreferences
        sessionId="neo:root"
        store={store}
        onError={vi.fn()}
        preference={{ ...preference, model: 'haiku', thinkingLevel: 'medium' }}
      />
    );
    expect(pill().title).toBe('Sonnet · Thinking: Off');

    daemon.model = 'haiku';
    sessionInfo.value = {
      config: { model: 'haiku', provider: 'anthropic', thinkingLevel: 'medium' },
      metadata: {},
    };

    await waitFor(() => expect(pill().title).toBe('Haiku · Thinking: Medium'));
  });
  it('shows a model and thinking picked while Neo replies as the next turn', async () => {
    daemon.model = 'sonnet';
    const store = {
      isWorking: signal(true),
      sessionInfo: signal({
        config: { model: 'sonnet', provider: 'anthropic', thinkingLevel: 'off' },
        metadata: {
          pendingModelSwitch: {
            model: 'haiku',
            provider: 'anthropic',
            thinkingLevel: 'medium',
            requestedAt: 1,
          },
        },
      }),
      refresh: vi.fn(),
    } as unknown as SessionStore;
    render(<NeoPreferences sessionId="neo:root" store={store} onError={vi.fn()} />);

    await waitFor(() => expect(pill().title).toBe('Sonnet · Thinking: Off'));
    expect(pill().querySelector('[data-pending-model-switch]')?.textContent).toContain(
      'Haiku · switches next turn'
    );
  });
});
