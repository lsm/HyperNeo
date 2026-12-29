import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { signal } from '@preact/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelInfo } from '@hyperneo/shared';
import type { SessionStore } from '../../lib/session-store.ts';
import { locale, t } from '../../lib/i18n/index.ts';
import { NeoPreferences } from '../NeoPreferences.tsx';

const api = vi.hoisted(() => ({
  request: vi.fn(),
  switchModel: vi.fn(),
  mode: 'granular' as 'granular' | 'off',
}));
vi.mock('../../lib/connection-manager.ts', () => ({
  connectionManager: { getHubIfConnected: () => ({ request: api.request }) },
}));
vi.mock('../../lib/state.ts', () => ({ connectionState: { value: 'connected' } }));
const router = vi.hoisted(() => ({
  navigateToSettings: vi.fn(),
  createSettingsPath: (tab: string) => '/settings?tab=' + tab,
}));
vi.mock('../../lib/router.ts', () => router);
vi.mock('../../hooks/useModelSwitcher.ts', async (original) => {
  const actual = await original<typeof import('../../hooks/useModelSwitcher.ts')>();
  const models = [
    { id: 'sonnet', name: 'Sonnet', alias: 'sonnet', provider: 'anthropic' },
    { id: 'haiku', name: 'Haiku', alias: 'haiku', provider: 'anthropic' },
    { id: 'sonnet', name: 'Sonnet', alias: 'sonnet', provider: 'anthropic' },
    { id: 'gpt', name: 'GPT', alias: 'gpt', provider: 'openai' },
  ] as ModelInfo[];
  return {
    ...actual,
    useModelSwitcher: (_id: string, _pending: unknown, live?: { model?: string }) => ({
      currentModel: live?.model ?? 'sonnet',
      currentModelInfo: {
        ...models.find((model) => model.id === (live?.model ?? 'sonnet')),
        thinkingModes: api.mode,
      },
      availableModels: models,
      switching: false,
      loading: false,
      switchModel: api.switchModel,
      reload: vi.fn(),
    }),
  };
});

function makeStore(working = false, thinkingLevel = 'off') {
  return {
    isWorking: signal(working),
    sessionInfo: signal({ config: { thinkingLevel } }),
    refresh: vi.fn(),
  } as unknown as SessionStore;
}
function alignOnSave(store: SessionStore, saved: (input: object) => object = (input) => input) {
  api.request.mockImplementation(async (method: string, params: { input?: object }) => {
    if (method !== 'operation.invoke') return { providers: [] };
    const input = params.input as { model: string; provider: string; thinkingLevel: string };
    (store.sessionInfo as unknown as { value: unknown }).value = {
      config: { model: input.model, provider: input.provider, thinkingLevel: input.thinkingLevel },
    };
    return { ok: true, preferences: saved(input) };
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  api.mode = 'granular';
  api.request.mockResolvedValue({ providers: [] });
  api.switchModel.mockResolvedValue(undefined);
});
afterEach(cleanup);

describe('Neo preferences', () => {
  it('prompts for a provider when no saved model is runnable', () => {
    render(
      <NeoPreferences
        drawer
        sessionId="neo"
        store={makeStore()}
        onError={vi.fn()}
        preference={{ model: 'missing', provider: 'missing', thinkingLevel: 'off', saved: true }}
      />
    );
    expect(screen.getByText('Add a provider first')).toBeTruthy();
  });

  it('lets the drawer pick an unconfigured model without duplicating the default', async () => {
    const store = makeStore();
    alignOnSave(store);
    render(
      <NeoPreferences
        drawer
        sessionId="neo"
        store={store}
        onError={vi.fn()}
        preference={{ model: 'sonnet', provider: 'anthropic', thinkingLevel: 'high', saved: false }}
      />
    );
    fireEvent.click(screen.getByText(t('drawer.model')));
    const rows = screen.getByRole('group', { name: 'Models' }).querySelectorAll('button');
    expect([...rows].map((row) => row.getAttribute('aria-label'))).toEqual([
      'Sonnet · Anthropic',
      'Haiku · Anthropic',
      'GPT · openai',
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Haiku · Anthropic' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Neo’s model Haiku' })).toBeTruthy()
    );
    expect(api.request).toHaveBeenCalledWith('operation.invoke', {
      name: 'neo.preferences.set',
      input: { model: 'haiku', provider: 'anthropic', thinkingLevel: 'high' },
    });
  });

  it('links from the drawer to the full model settings page', () => {
    render(<NeoPreferences drawer sessionId="neo" store={makeStore()} onError={vi.fn()} />);
    fireEvent.click(screen.getByText(t('drawer.model')));
    expect(screen.getByRole('link', { name: t('neo.models.manage') }).getAttribute('href')).toBe(
      '/settings?tab=neo'
    );
  });

  it('uses the drawer language for the thinking control and scope', () => {
    const previous = locale.value;
    try {
      locale.value = 'zh-Hans';
      render(
        <NeoPreferences drawer sessionId="neo" store={makeStore(false, 'high')} onError={vi.fn()} />
      );
      fireEvent.click(screen.getByText(t('drawer.model')));
      const slider = screen.getByRole('slider', { name: t('session.thinking') });
      expect(slider.getAttribute('aria-valuetext')).toMatch(/\p{Script=Han}/u);
      expect(screen.getByRole('heading').textContent).toMatch(/\p{Script=Han}/u);
      expect(screen.getByText(t('neo.models.scope')).textContent).toMatch(/\p{Script=Han}/u);
    } finally {
      locale.value = previous;
    }
  });

  it('opens the Neo picker from the drawer and saves the selected fallback', async () => {
    const store = makeStore();
    alignOnSave(store);
    const onSaved = vi.fn();
    render(
      <NeoPreferences
        drawer
        sessionId="neo:root"
        store={store}
        onError={vi.fn()}
        onSaved={onSaved}
        preference={{
          model: 'sonnet',
          provider: 'anthropic',
          thinkingLevel: 'high',
          saved: true,
          fallbacks: [{ model: 'haiku', provider: 'anthropic', thinkingLevel: 'low' }],
        }}
      />
    );
    const row = screen.getByRole('button', { name: 'Neo’s model Sonnet' });
    fireEvent.click(row);
    const menu = screen.getByRole('group', { name: 'Model and thinking settings' });
    expect(row.getAttribute('aria-controls')).toBe(menu.id);
    expect(screen.getByRole('slider', { name: 'Thinking' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Haiku · Anthropic' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(api.request).toHaveBeenCalledWith('operation.invoke', {
      name: 'neo.preferences.set',
      input: { model: 'haiku', provider: 'anthropic', thinkingLevel: 'low' },
    });
    expect(screen.getByRole('button', { name: 'Neo’s model Haiku' })).toBe(row);
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(row.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(row);
  });

  it('labels medium as Medium on the model pill', () => {
    const thinkingLevel = 'medium';
    render(
      <NeoPreferences
        sessionId="neo:root"
        store={makeStore(false, thinkingLevel)}
        onError={vi.fn()}
      />
    );
    expect(screen.getByRole('button', { name: 'Model and thinking' }).title).toContain(
      'Thinking: Medium'
    );
    expect(screen.getByRole('img', { name: 'Thinking: Medium' })).toBeTruthy();
  });

  it('uses a borderless model pill without a separator', () => {
    render(<NeoPreferences sessionId="neo:root" store={makeStore()} onError={vi.fn()} />);
    const trigger = screen.getByRole('button', { name: 'Model and thinking' });
    expect(trigger.className.split(' ')).not.toContain('border');
    expect(trigger.textContent).not.toContain('·');
  });

  it.each([
    ['off', 0],
    ['low', 1],
    ['medium', 2],
    ['high', 3],
    ['xhigh', 4],
    ['max', 5],
    ['ultra', 6],
  ] as const)('shows the bulb glass filled by sixths for %s', (thinkingLevel, step) => {
    const { container } = render(
      <NeoPreferences
        sessionId="neo:root"
        store={makeStore(false, thinkingLevel)}
        onError={vi.fn()}
      />
    );
    const icon = container.querySelector('[data-thinking-level]')!;
    expect(icon.querySelector('circle')).toBeNull();
    expect(icon.querySelectorAll('svg')).toHaveLength(1);
    expect(icon.querySelector('svg')?.style.filter.includes('drop-shadow')).toBe(step === 6);
    if (step === 0) expect(icon.querySelector('clipPath')).toBeNull();
    else {
      const fill = icon.querySelector('clipPath rect')!;
      expect(Number(fill.getAttribute('height'))).toBeCloseTo((10 * step) / 6);
      expect(Number(fill.getAttribute('y'))).toBeCloseTo(17 - (10 * step) / 6);
    }
  });

  it('lists only Neo’s primary then fallbacks on /neo, with a Settings link', () => {
    render(
      <NeoPreferences
        sessionId="neo:root"
        store={makeStore()}
        onError={vi.fn()}
        preference={{
          model: 'gpt',
          provider: 'openai',
          thinkingLevel: 'off',
          saved: true,
          fallbacks: [{ model: 'sonnet', provider: 'anthropic', thinkingLevel: 'off' }],
        }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Model and thinking' }));
    const rows = [...screen.getByRole('group', { name: 'Models' }).querySelectorAll('button')];
    expect(rows.map((row) => row.getAttribute('aria-label'))).toEqual([
      'GPT · openai',
      'Sonnet · Anthropic',
    ]);
    expect(rows.map((row) => row.querySelector('[data-neo-model-role]')?.textContent)).toEqual([
      'Primary',
      'Fallback 1',
    ]);
    expect(rows.map((row) => row.getAttribute('aria-pressed'))).toEqual(['true', 'false']);
    expect(screen.queryByRole('button', { name: 'Haiku · Anthropic' })).toBeNull();
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.getByRole('slider', { name: 'Thinking' })).toBeTruthy();
    expect(screen.getByText('For Neo and all its projects')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Manage models in Settings' }));
    expect(router.navigateToSettings).toHaveBeenCalledWith('neo');
    expect(screen.queryByRole('group', { name: 'Models' })).toBeNull();
  });
  it('shows the default model and the Settings link when Neo follows the default', () => {
    render(
      <NeoPreferences
        sessionId="neo:root"
        store={makeStore()}
        onError={vi.fn()}
        preference={{ model: 'sonnet', provider: 'anthropic', thinkingLevel: 'off', saved: false }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Model and thinking' }));
    const rows = [...screen.getByRole('group', { name: 'Models' }).querySelectorAll('button')];
    expect(rows.map((row) => row.getAttribute('aria-label'))).toEqual(['Sonnet · Anthropic']);
    expect(rows[0].textContent).toContain('Default');
    expect(screen.getByRole('button', { name: 'Manage models in Settings' })).toBeTruthy();
  });
  it('saves a model or thinking pick on /neo as Neo’s preference', async () => {
    const store = makeStore();
    const onSaved = vi.fn();
    alignOnSave(store);
    render(
      <NeoPreferences
        sessionId="neo:root"
        store={store}
        onError={vi.fn()}
        onSaved={onSaved}
        preference={{
          model: 'sonnet',
          provider: 'anthropic',
          thinkingLevel: 'off',
          saved: true,
          fallbacks: [{ model: 'haiku', provider: 'anthropic', thinkingLevel: 'low' }],
        }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Model and thinking' }));
    fireEvent.click(screen.getByRole('button', { name: 'Haiku · Anthropic' }));
    await waitFor(() =>
      expect(api.request).toHaveBeenCalledWith('operation.invoke', {
        name: 'neo.preferences.set',
        input: { model: 'haiku', provider: 'anthropic', thinkingLevel: 'low' },
      })
    );
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByRole('slider', { name: 'Thinking' }), { target: { value: '2' } });
    await waitFor(() =>
      expect(api.request).toHaveBeenCalledWith('operation.invoke', {
        name: 'neo.preferences.set',
        input: { model: 'haiku', provider: 'anthropic', thinkingLevel: 'medium' },
      })
    );
    expect(api.request).not.toHaveBeenCalledWith('session.model.switch', expect.anything());
    expect(api.request).not.toHaveBeenCalledWith('session.thinking.set', expect.anything());
  });
  it('a thinking change right after a /neo model pick keeps the picked model', async () => {
    const store = makeStore();
    alignOnSave(store);
    render(
      <NeoPreferences
        sessionId="neo:root"
        store={store}
        onError={vi.fn()}
        preference={{
          model: 'sonnet',
          provider: 'anthropic',
          thinkingLevel: 'off',
          saved: true,
          fallbacks: [{ model: 'haiku', provider: 'anthropic', thinkingLevel: 'low' }],
        }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Model and thinking' }));
    fireEvent.click(screen.getByRole('button', { name: 'Haiku · Anthropic' }));
    const slider = screen.getByRole('slider', { name: 'Thinking' }) as HTMLInputElement;
    await waitFor(() => expect(slider.disabled).toBe(false));
    fireEvent.change(slider, { target: { value: '2' } });
    await waitFor(() =>
      expect(api.request).toHaveBeenLastCalledWith('operation.invoke', {
        name: 'neo.preferences.set',
        input: { model: 'haiku', provider: 'anthropic', thinkingLevel: 'medium' },
      })
    );
  });
  it.each([
    [
      'a pick waiting for the next turn',
      {
        config: { model: 'sonnet', provider: 'anthropic', thinkingLevel: 'off' },
        metadata: {
          pendingModelSwitch: { model: 'haiku', provider: 'anthropic', requestedAt: 1 },
        },
      },
      { model: 'haiku', provider: 'anthropic', thinkingLevel: 'off' as const, saved: true },
      'haiku',
    ],
    [
      'Neo’s model while the session runs a fallback',
      {
        config: { model: 'haiku', provider: 'anthropic', thinkingLevel: 'off' },
        metadata: {
          modelLimits: { 'anthropic/sonnet': { until: 1, fallback: 'anthropic/haiku' } },
        },
      },
      { model: 'sonnet', provider: 'anthropic', thinkingLevel: 'off' as const, saved: true },
      'sonnet',
    ],
  ])('a /neo thinking change keeps %s', async (_case, session, preference, kept) => {
    const store = makeStore(true);
    (store.sessionInfo as unknown as { value: unknown }).value = session;
    alignOnSave(store);
    render(
      <NeoPreferences
        sessionId="neo:root"
        store={store}
        onError={vi.fn()}
        preference={preference}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Model and thinking' }));
    fireEvent.change(screen.getByRole('slider', { name: 'Thinking' }), { target: { value: '2' } });
    await waitFor(() =>
      expect(api.request).toHaveBeenCalledWith('operation.invoke', {
        name: 'neo.preferences.set',
        input: { model: kept, provider: 'anthropic', thinkingLevel: 'medium' },
      })
    );
  });
  it('marks the model waiting for the next turn on /neo', () => {
    const store = makeStore(true);
    (store.sessionInfo as unknown as { value: unknown }).value = {
      config: { model: 'sonnet', provider: 'anthropic', thinkingLevel: 'off' },
      metadata: { pendingModelSwitch: { model: 'haiku', provider: 'anthropic', requestedAt: 1 } },
    };
    render(
      <NeoPreferences
        sessionId="neo:root"
        store={store}
        onError={vi.fn()}
        preference={{
          model: 'haiku',
          provider: 'anthropic',
          thinkingLevel: 'off',
          saved: true,
          fallbacks: [{ model: 'sonnet', provider: 'anthropic', thinkingLevel: 'off' }],
        }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Model and thinking' }));
    const pressed = (name: string) =>
      screen.getByRole('button', { name }).getAttribute('aria-pressed');
    expect(pressed('Haiku · Anthropic')).toBe('true');
    expect(pressed('Sonnet · Anthropic')).toBe('false');
  });
  it.each([
    ['deferred', 'Neo will switch to Haiku when it is available again.'],
    ['failed', 'Saved, but Neo could not switch to Haiku yet. It keeps its current model.'],
  ])('says when a /neo pick is %s and marks the saved model', async (liveSwitch, line) => {
    const store = makeStore();
    api.request.mockImplementation(async (method: string, params: { input?: object }) =>
      method === 'operation.invoke'
        ? {
            ok: true,
            liveSwitch,
            preferences: {
              ...params.input,
              fallbacks: [{ model: 'sonnet', provider: 'anthropic', thinkingLevel: 'off' }],
            },
          }
        : { providers: [] }
    );
    render(
      <NeoPreferences
        sessionId="neo:root"
        store={store}
        onError={vi.fn()}
        preference={{
          model: 'sonnet',
          provider: 'anthropic',
          thinkingLevel: 'off',
          saved: true,
          fallbacks: [{ model: 'haiku', provider: 'anthropic', thinkingLevel: 'low' }],
        }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Model and thinking' }));
    fireEvent.click(screen.getByRole('button', { name: 'Haiku · Anthropic' }));
    expect((await screen.findByRole('status')).textContent).toBe(line);
    const pressed = (name: string) =>
      screen.getByRole('button', { name }).getAttribute('aria-pressed');
    expect(screen.getByRole('button', { name: 'Model and thinking' }).title).toContain('Sonnet');
    expect(pressed('Sonnet · Anthropic')).toBe('false');
    expect(pressed('Haiku · Anthropic')).toBe('true');
    (store.sessionInfo as unknown as { value: unknown }).value = {
      config: { model: 'haiku', provider: 'anthropic', thinkingLevel: 'low' },
    };
    await waitFor(() => expect(screen.queryByText(line)).toBeNull());
    expect(pressed('Haiku · Anthropic')).toBe('true');
  });
  it('closes the Neo menu on Escape and restores trigger focus', () => {
    render(<NeoPreferences sessionId="neo:root" store={makeStore()} onError={vi.fn()} />);
    const trigger = screen.getByRole('button', { name: 'Model and thinking' });
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Sonnet · Anthropic' }), {
      key: 'Escape',
    });
    expect(screen.queryByRole('group', { name: 'Models' })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
  it('changes one session’s own model and thinking, ignoring Neo’s preference', async () => {
    const store = makeStore();
    api.request.mockImplementation(async (method: string) =>
      method === 'session.model.switch' ? { success: true, model: 'haiku' } : { providers: [] }
    );
    render(
      <NeoPreferences
        sessionId="s1"
        store={store}
        onError={vi.fn()}
        forSession
        preference={{ model: 'haiku', provider: 'anthropic', thinkingLevel: 'off', saved: true }}
      />
    );
    expect(screen.getByRole('button', { name: 'Model and thinking' }).textContent).toContain(
      'Sonnet'
    );
    fireEvent.click(screen.getByRole('button', { name: 'Model and thinking' }));
    expect(screen.getByText('For this session, from its next turn')).toBeTruthy();
    fireEvent.change(screen.getByRole('slider', { name: 'Thinking' }), { target: { value: '2' } });
    await waitFor(() =>
      expect(api.request).toHaveBeenCalledWith('session.thinking.set', {
        sessionId: 's1',
        level: 'medium',
      })
    );
    expect(api.request).not.toHaveBeenCalledWith('session.model.switch', expect.anything());
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: 'Haiku · Anthropic' }) as HTMLButtonElement).disabled
      ).toBe(false)
    );
    fireEvent.click(screen.getByRole('button', { name: 'Haiku · Anthropic' }));
    await waitFor(() =>
      expect(api.request).toHaveBeenCalledWith('session.model.switch', {
        sessionId: 's1',
        model: 'haiku',
        provider: 'anthropic',
      })
    );
    expect(api.request).not.toHaveBeenCalledWith('operation.invoke', expect.anything());
    await waitFor(() => expect(store.refresh).toHaveBeenCalled());
  });
  it('reports a session model switch the daemon refuses', async () => {
    const onError = vi.fn();
    api.request.mockImplementation(async (method: string) =>
      method === 'session.model.switch'
        ? { success: false, model: 'sonnet', error: 'Invalid model: haiku' }
        : { providers: [] }
    );
    render(<NeoPreferences sessionId="s1" store={makeStore(true)} onError={onError} forSession />);
    fireEvent.click(screen.getByRole('button', { name: 'Model and thinking' }));
    expect(screen.getByText('A new model takes over from the next turn')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Haiku · Anthropic' }));
    await waitFor(() => expect(onError).toHaveBeenCalledWith('Invalid model: haiku'));
  });
  it('marks a model switch waiting for the next turn, and clears it once applied', () => {
    const store = makeStore(true);
    const info = store.sessionInfo as unknown as {
      value: { config: Record<string, unknown>; metadata?: Record<string, unknown> };
    };
    info.value = {
      config: { thinkingLevel: 'off' },
      metadata: {
        pendingModelSwitch: { model: 'haiku', provider: 'anthropic', requestedAt: 1 },
      },
    };
    const view = render(
      <NeoPreferences sessionId="s1" store={store} onError={vi.fn()} forSession />
    );
    const trigger = screen.getByRole('button', { name: 'Model and thinking' });
    expect(trigger.textContent).toContain('Haiku');
    expect(trigger.textContent).toContain('switches next turn');
    info.value = { config: { thinkingLevel: 'off' }, metadata: { pendingModelSwitch: null } };
    view.rerender(<NeoPreferences sessionId="s1" store={store} onError={vi.fn()} forSession />);
    expect(trigger.textContent).not.toContain('switches next turn');
    expect(trigger.textContent).toContain('Sonnet');
  });
  it('re-picking the running model cancels a pending switch', async () => {
    const store = makeStore(true);
    (store.sessionInfo as unknown as { value: unknown }).value = {
      config: { thinkingLevel: 'off' },
      metadata: { pendingModelSwitch: { model: 'haiku', provider: 'anthropic', requestedAt: 1 } },
    };
    api.request.mockImplementation(async (method: string) =>
      method === 'session.model.switch' ? { success: true, model: 'sonnet' } : { providers: [] }
    );
    render(<NeoPreferences sessionId="s1" store={store} onError={vi.fn()} forSession />);
    const trigger = screen.getByRole('button', { name: 'Model and thinking' });
    expect(trigger.title).toContain('Sonnet');
    expect(trigger.textContent).toContain('Haiku');
    expect(trigger.textContent).toContain('switches next turn');
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'Sonnet · Anthropic' }));
    await waitFor(() =>
      expect(api.request).toHaveBeenCalledWith('session.model.switch', {
        sessionId: 's1',
        model: 'sonnet',
        provider: 'anthropic',
      })
    );
  });
  it('keeps a pending switch when only thinking changes', async () => {
    const store = makeStore(true);
    (store.sessionInfo as unknown as { value: unknown }).value = {
      config: { thinkingLevel: 'off' },
      metadata: { pendingModelSwitch: { model: 'haiku', provider: 'anthropic', requestedAt: 1 } },
    };
    api.request.mockResolvedValue({ providers: [] });
    render(<NeoPreferences sessionId="s1" store={store} onError={vi.fn()} forSession />);
    fireEvent.click(screen.getByRole('button', { name: 'Model and thinking' }));
    fireEvent.change(screen.getByRole('slider', { name: 'Thinking' }), { target: { value: '2' } });
    await waitFor(() =>
      expect(api.request).toHaveBeenCalledWith('session.thinking.set', {
        sessionId: 's1',
        level: 'medium',
      })
    );
    expect(api.request).not.toHaveBeenCalledWith('session.model.switch', expect.anything());
  });
  it('tells the human a Neo pick applies after the current reply', () => {
    render(<NeoPreferences sessionId="neo:root" store={makeStore(true)} onError={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Model and thinking' }));
    expect(screen.getByText('Neo switches after this reply')).toBeTruthy();
  });
  it('labels the running model while keeping the saved pick in the menu', () => {
    render(
      <NeoPreferences
        sessionId="neo:root"
        store={makeStore()}
        onError={vi.fn()}
        preference={{ model: 'haiku', provider: 'anthropic', thinkingLevel: 'off', saved: true }}
      />
    );
    const trigger = screen.getByRole('button', { name: 'Model and thinking' });
    expect(trigger.textContent).toContain('Sonnet');
    fireEvent.click(trigger);
    expect(
      screen.getByRole('button', { name: 'Haiku · Anthropic' }).getAttribute('aria-pressed')
    ).toBe('true');
  });
  it('keeps every thinking level and keeps failed updates out of the label', async () => {
    const onError = vi.fn();
    const view = render(
      <NeoPreferences sessionId="s1" store={makeStore()} onError={onError} forSession />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Model and thinking' }));
    api.request.mockRejectedValue(new Error('Connection lost'));
    fireEvent.change(screen.getByRole('slider', { name: 'Thinking' }), { target: { value: '2' } });
    await waitFor(() => expect(onError).toHaveBeenCalledWith('Connection lost'));
    expect(screen.getByRole('img', { name: 'Thinking: Off' })).toBeTruthy();
    api.mode = 'off';
    view.rerender(
      <NeoPreferences sessionId="s1" store={makeStore()} onError={onError} forSession />
    );
    expect(screen.getByRole('slider', { name: 'Thinking' })).toBeTruthy();
    expect(screen.queryByText('Not available for this model')).toBeNull();
  });
  it('filters models, shows no matches, supports arrow keys and restores focus on Escape', () => {
    render(<NeoPreferences sessionId="s1" store={makeStore()} onError={vi.fn()} forSession />);
    const trigger = screen.getByRole('button', { name: 'Model and thinking' });
    fireEvent.click(trigger);
    const search = screen.getByRole('searchbox', { name: 'Search models' });
    fireEvent.input(search, { target: { value: 'haiku' } });
    expect(screen.queryByRole('button', { name: 'Sonnet · Anthropic' })).toBeNull();
    const haiku = screen.getByRole('button', { name: 'Haiku · Anthropic' });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(haiku);
    fireEvent.keyDown(haiku, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(search);
    fireEvent.input(search, { target: { value: 'not-a-model' } });
    expect(screen.getByText('No matching models. Try another name.')).toBeTruthy();
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
