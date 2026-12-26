import { cleanup, render, screen, waitFor } from '@testing-library/preact';
import { signal } from '@preact/signals';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionStore } from '../../lib/session-store.ts';
import { NeoPreferences } from '../NeoPreferences.tsx';

const daemon = vi.hoisted(() => ({ model: 'sonnet' }));
vi.mock('../../lib/connection-manager.ts', () => ({
  connectionManager: {
    getHubIfConnected: () => ({
      onEvent: () => () => {},
      request: async (method: string) => {
        if (method === 'session.model.get')
          return { currentModel: daemon.model, currentProvider: 'anthropic', modelInfo: null };
        if (method === 'models.list')
          return {
            models: [
              { id: 'sonnet', display_name: 'Sonnet', provider: 'anthropic' },
              { id: 'haiku', display_name: 'Haiku', provider: 'anthropic' },
            ],
          };
        return { providers: [] };
      },
    }),
  },
}));
vi.mock('../../lib/state.ts', () => ({ connectionState: { value: 'connected' } }));

afterEach(cleanup);

const pill = () => screen.getByRole('button', { name: 'Model and thinking' });

describe('NeoPreferences', () => {
  it('shows a model and thinking change made in the legacy view without a reload', async () => {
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
    await waitFor(() => expect(pill().title).toBe('Haiku · Thinking: Medium'));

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

    await waitFor(() => expect(pill().title).toBe('Haiku · Thinking: Medium'));
    expect(pill().textContent).toContain('switches next turn');
  });
});
