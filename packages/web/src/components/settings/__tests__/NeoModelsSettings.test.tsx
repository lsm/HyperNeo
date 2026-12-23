import { NeoCompactionFields } from '../NeoCompactionFields.tsx';
import { signal } from '@preact/signals';
import { MODEL_LIST_REQUEST_TIMEOUT_MS } from '@hyperneo/shared/provider';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { GlobalSettings } from '@hyperneo/shared';

const { request, auth } = vi.hoisted(() => ({ request: vi.fn(), auth: vi.fn() }));
vi.mock('../PackSettings.tsx', () => ({
  DelegationSettings: () => <h2>What Neo may do for the user</h2>,
}));
vi.mock('../../../lib/state.ts', () => ({
  globalSettings: signal(null),
  connectionState: signal('connected'),
}));
vi.mock('../../../lib/connection-manager', () => ({
  connectionManager: { getHubIfConnected: () => ({ request }) },
}));
vi.mock('../../../lib/api-helpers.ts', () => ({
  listProviderAuthStatus: () => auth(),
  updateGlobalSettings: vi.fn(),
}));
import { NeoModelSettings } from '../NeoModelSettings.tsx';
import { connectionState, globalSettings } from '../../../lib/state.ts';

const primary = { model: 'opus', provider: 'anthropic', thinkingLevel: 'high' as const };
const glm = { model: 'glm-5', provider: 'glm', thinkingLevel: 'low' };
const copilot = { model: 'gpt-5', provider: 'anthropic-copilot', thinkingLevel: 'off' };
const models = [primary, glm, copilot, { model: 'router/test', provider: 'openrouter' }].map(
  (m) => ({
    id: m.model,
    provider: m.provider,
    display_name: m.model,
    description: '',
    available: true,
    contextWindow: 1_000_000,
    thinkingLevels: m.provider === 'anthropic-copilot' ? ['off', 'xhigh'] : ['off', 'low', 'high'],
  })
);

beforeEach(() => {
  connectionState.value = 'connected';
  (globalSettings as { value: GlobalSettings | null }).value = {
    neo: { preferences: { ...primary, fallbacks: [glm, copilot] } },
  } as GlobalSettings;
  auth.mockResolvedValue({
    providers: [...new Set(models.map((m) => m.provider))].map((id) => ({
      id,
      isAuthenticated: true,
    })),
  });
  request.mockReset().mockImplementation(async (method, data) => {
    if (method === 'models.list') return { models };
    if (method === 'operation.invoke') return { ok: true, preferences: data.input };
    throw new Error(`Unexpected ${method}`);
  });
});
afterEach(cleanup);

async function editor() {
  render(<NeoModelSettings />);
  const section = await screen.findByRole('region', { name: 'Neo models' });
  await waitFor(() =>
    expect(
      within(section).getByRole('button', { name: 'Change Neo primary' }).hasAttribute('disabled')
    ).toBe(false)
  );
  return within(section);
}

test('edits each effort, reorders provider fallbacks and saves through the human operation', async () => {
  const ui = await editor();
  expect((ui.getByLabelText('Neo model 1 thinking') as HTMLSelectElement).value).toBe('high');
  fireEvent.change(ui.getByLabelText('Neo model 2 thinking'), { target: { value: 'off' } });
  await waitFor(() =>
    expect(ui.getByLabelText('Neo model 1 thinking').hasAttribute('disabled')).toBe(false)
  );
  fireEvent.click(ui.getAllByTitle('Move up')[1]);
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'neo.preferences.set',
      input: { ...primary, fallbacks: [copilot, { ...glm, thinkingLevel: 'off' }] },
    })
  );
  expect(ui.getByRole('button', { name: 'Add fallback model' })).toBeTruthy();
});

test('adds a different-provider model with supported thinking and can remove all fallbacks', async () => {
  const ui = await editor();
  fireEvent.click(ui.getByRole('button', { name: 'Add fallback model' }));
  fireEvent.click(await screen.findByRole('button', { name: 'router/test' }));
  expect((ui.getByLabelText('Neo model 4 thinking') as HTMLSelectElement).value).toBe('off');
  for (let n = 0; n < 3; n++) {
    await waitFor(() =>
      expect(ui.getByLabelText('Neo model 1 thinking').hasAttribute('disabled')).toBe(false)
    );
    fireEvent.click(ui.getAllByTitle('Remove')[0]);
  }
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'neo.preferences.set',
      input: { ...primary, fallbacks: [] },
    })
  );
});

test('one list shows the primary first and Make primary moves another model to the top', async () => {
  const ui = await editor();
  expect(ui.getByRole('button', { name: 'Change Neo primary' })).toBeTruthy();
  const rows = ui.getAllByTitle('Remove').map((button) => button.parentElement?.textContent ?? '');
  expect(rows).toHaveLength(2);
  expect(ui.getByRole('button', { name: 'Make Neo model 2 primary' })).toBeTruthy();
  fireEvent.click(ui.getByRole('button', { name: 'Make Neo model 2 primary' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'neo.preferences.set',
      input: { ...glm, fallbacks: [primary, copilot] },
    })
  );
});

test.each([
  ['now', 'Neo’s current conversation switched to glm-5.'],
  ['next-turn', 'Neo switches after its current reply.'],
  ['not-running', 'Applies to Neo’s next conversation.'],
  ['deferred', 'Neo will switch when glm-5 is available again.'],
  [
    'failed',
    'Saved, but Neo could not switch its current conversation. It keeps its current model.',
  ],
  [undefined, null],
])('says how a new primary reaches Neo when the live switch is %s', async (liveSwitch, line) => {
  request.mockImplementation(async (method, data) => {
    if (method === 'models.list') return { models };
    if (method === 'operation.invoke') return { ok: true, preferences: data.input, liveSwitch };
    throw new Error(`Unexpected ${method}`);
  });
  const ui = await editor();
  fireEvent.click(ui.getByRole('button', { name: 'Make Neo model 2 primary' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
  await waitFor(() => expect(request).toHaveBeenCalledWith('operation.invoke', expect.anything()));
  await waitFor(() =>
    expect(ui.getByRole('button', { name: 'Change Neo primary' }).hasAttribute('disabled')).toBe(
      false
    )
  );
  const shown = document.querySelector('[data-neo-live-switch]');
  if (line) expect(shown?.textContent).toBe(line);
  else expect(shown).toBeNull();
});

test('shows no live switch line when only a fallback effort changes', async () => {
  request.mockImplementation(async (method, data) => {
    if (method === 'models.list') return { models };
    if (method === 'operation.invoke')
      return { ok: true, preferences: data.input, liveSwitch: 'now' };
    throw new Error(`Unexpected ${method}`);
  });
  const ui = await editor();
  fireEvent.change(ui.getByLabelText('Neo model 2 thinking'), { target: { value: 'off' } });
  await waitFor(() => expect(request).toHaveBeenCalledWith('operation.invoke', expect.anything()));
  await waitFor(() =>
    expect(ui.getByLabelText('Neo model 1 thinking').hasAttribute('disabled')).toBe(false)
  );
  expect(document.querySelector('[data-neo-live-switch]')).toBeNull();
});

test('saves compaction limits on one model and drops them when its primary is replaced', async () => {
  const ui = await editor();
  const after = ui.getByLabelText('Neo model 1 compact after a turn above') as HTMLInputElement;
  expect(after.placeholder).toBe('150');
  fireEvent.input(after, { target: { value: '200' } });
  fireEvent.focusOut(after);
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'neo.preferences.set',
      input: { ...primary, compaction: { turnEndTokens: 200_000 }, fallbacks: [glm, copilot] },
    })
  );
  await waitFor(() => expect(after.disabled).toBe(false));
  fireEvent.click(ui.getByRole('button', { name: 'Change Neo primary' }));
  fireEvent.click(await screen.findByRole('button', { name: 'router/test' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
  await waitFor(() =>
    expect(request.mock.lastCall?.[1].input).toMatchObject({ model: 'router/test' })
  );
  expect(request.mock.lastCall?.[1].input.compaction).toBeUndefined();
});

test('shows the limits a small window really gets', () => {
  const fields = (contextWindow: number, provider = 'anthropic') => {
    const ui = render(
      <NeoCompactionFields
        name="Neo"
        contextWindow={contextWindow}
        provider={provider}
        disabled={false}
        onSave={vi.fn()}
        onError={vi.fn()}
      />
    );
    const shown = [...ui.container.querySelectorAll('input')].map((input) => input.placeholder);
    ui.unmount();
    return shown;
  };
  expect(fields(128_000)).toEqual(['85.5', '95']);
  expect(fields(200_000)).toEqual(['150', '167']);
  expect(fields(200_000, 'kimi')).toEqual(['139.5', '155']);
  expect(fields(1_000_000)).toEqual(['150', '250']);
});

test('refuses a limit pair out of order without saving', async () => {
  const ui = await editor();
  const always = ui.getByLabelText('Neo model 2 always compact at') as HTMLInputElement;
  fireEvent.input(always, { target: { value: '120' } });
  fireEvent.focusOut(always);
  expect((await ui.findByRole('alert')).textContent).toContain('must be below');
  expect(always.value).toBe('');
  expect(request.mock.calls.some(([method]) => method === 'operation.invoke')).toBe(false);
});

test('rolls back a refused save and reports the error', async () => {
  const ui = await editor();
  request.mockImplementation(async (method) =>
    method === 'models.list'
      ? { models }
      : { ok: false, reason: 'invalid_model: provider unavailable' }
  );
  fireEvent.change(ui.getByLabelText('Neo model 1 thinking'), { target: { value: 'low' } });
  expect((await ui.findByRole('alert')).textContent).toContain('provider unavailable');
  expect((ui.getByLabelText('Neo model 1 thinking') as HTMLSelectElement).value).toBe('high');
});

test('preserves an inherited fallback chain when only primary thinking is edited', async () => {
  (globalSettings as { value: GlobalSettings | null }).value = {
    neo: { preferences: primary },
  } as GlobalSettings;
  const ui = await editor();
  expect(ui.queryByLabelText('Neo model 2 thinking')).toBeNull();
  fireEvent.change(ui.getByLabelText('Neo model 1 thinking'), { target: { value: 'low' } });
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'neo.preferences.set',
      input: { ...primary, thinkingLevel: 'low' },
    })
  );
});

test('lists only runnable providers and offers each model its thinking levels', async () => {
  auth.mockResolvedValue({
    providers: models.map((model) => ({
      id: model.provider,
      isAuthenticated: model.provider !== 'openrouter',
    })),
  });
  const ui = await editor();
  fireEvent.click(ui.getByRole('button', { name: 'Add fallback model' }));
  expect(screen.queryByRole('button', { name: 'router/test' })).toBeNull();
  fireEvent.click(ui.getByRole('button', { name: 'Cancel Add fallback model' }));
  expect(ui.queryByRole('group', { name: 'Add fallback model' })).toBeNull();
  const values = (index: number) =>
    [...ui.getByLabelText(`Neo model ${index} thinking`).querySelectorAll('option')].map(
      (option) => option.value
    );
  expect(values(1)).toEqual(['off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  expect(values(3)).toEqual(['off']);
});

test('the first model added to an empty list becomes the primary', async () => {
  (globalSettings as { value: GlobalSettings | null }).value = { settingSources: [] };
  render(<NeoModelSettings />);
  const ui = within(await screen.findByRole('region', { name: 'Neo models' }));
  expect(ui.queryByRole('button', { name: 'Add fallback model' })).toBeNull();
  const change = ui.getByRole('button', { name: 'Choose Neo model' });
  await waitFor(() => expect(change.hasAttribute('disabled')).toBe(false));
  fireEvent.click(change);
  fireEvent.click(await screen.findByRole('button', { name: 'opus', exact: true }));
  await waitFor(() =>
    expect(ui.getByLabelText('Neo model 1 thinking').hasAttribute('disabled')).toBe(false)
  );
  fireEvent.change(ui.getByLabelText('Neo model 1 thinking'), { target: { value: 'high' } });
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'neo.preferences.set',
      input: primary,
    })
  );
});

test('a model saved under its alias shows the listed model name', async () => {
  const pinned = { ...models[0], id: 'claude-opus-5-5', alias: 'opus', display_name: 'Opus 5.5' };
  request.mockImplementation(async (method) => {
    if (method === 'models.list') return { models: [pinned, ...models.slice(1)] };
    throw new Error(`Unexpected ${method}`);
  });
  const ui = await editor();
  const first =
    ui.getByRole('button', { name: 'Change Neo primary' }).closest('[data-model-row]')
      ?.textContent ?? '';
  expect(first).toContain('Opus 5.5');
});

test('an unsaved Neo preference shows that it follows the current default', async () => {
  (globalSettings as { value: GlobalSettings | null }).value = {
    model: 'opus',
    modelProvider: 'anthropic',
    neo: {},
  } as GlobalSettings;
  render(<NeoModelSettings />);
  expect(await screen.findByText('Follows default (current: opus)')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Choose Neo model' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Add fallback model' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Clear saved fallbacks' })).toBeNull();
  expect(screen.queryByText(/Compaction limits/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Disable Neo fallbacks' })).toBeNull();
});

test('refresh reloads the model list and never saves a Neo default', async () => {
  const { updateGlobalSettings } = await import('../../../lib/api-helpers.ts');
  const ui = await editor();
  request.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh models' }));
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      'models.list',
      expect.objectContaining({ forceRefresh: true }),
      { timeout: MODEL_LIST_REQUEST_TIMEOUT_MS }
    )
  );
  expect(request).not.toHaveBeenCalledWith('operation.invoke', expect.anything());
  expect(updateGlobalSettings).not.toHaveBeenCalled();
  expect(ui.getByRole('button', { name: 'Change Neo primary' })).toBeTruthy();
});

test('offers only what each model supports and keeps an unsupported saved level', async () => {
  (globalSettings as { value: GlobalSettings | null }).value = {
    neo: {
      preferences: {
        ...primary,
        thinkingLevel: 'xhigh',
        fallbacks: [{ ...glm, thinkingLevel: 'high' }],
      },
    },
  } as GlobalSettings;
  request.mockImplementation(async (method, data) => {
    if (method === 'models.list')
      return {
        models: [
          { ...models[0], effortLevels: ['low', 'high'] },
          { ...models[1], thinkingModes: 'off' },
        ],
      };
    if (method === 'operation.invoke') return { ok: true, preferences: data.input };
    throw new Error(`Unexpected ${method}`);
  });
  const ui = await editor();
  const values = (index: number) =>
    [...ui.getByLabelText(`Neo model ${index} thinking`).querySelectorAll('option')].map(
      (option) => option.value
    );

  await waitFor(() => expect(values(1)).toEqual(['off', 'low', 'high', 'xhigh']));
  expect(values(2)).toEqual(['off', 'high']);
  expect((ui.getByLabelText('Neo model 1 thinking') as HTMLSelectElement).value).toBe('xhigh');
  expect((ui.getByLabelText('Neo model 2 thinking') as HTMLSelectElement).value).toBe('high');
  expect(ui.getAllByText(/not supported by this model/).length).toBe(2);
  expect(request).not.toHaveBeenCalledWith('operation.invoke', expect.anything());
});

test('says nothing about support while the catalog is loading', async () => {
  request.mockImplementation(() => new Promise(() => {}));
  render(<NeoModelSettings />);

  const section = await screen.findByRole('region', { name: 'Neo models' });
  expect(section.textContent).not.toContain('not supported by this model');
  expect(section.textContent).not.toContain('support for this model is unknown');
});

test('primary and fallback controls are visible without writing', async () => {
  const ui = await editor();
  expect(ui.queryByText('Advanced')).toBeNull();
  expect(
    ui.getByLabelText('Neo model 1 thinking').closest('details')?.querySelector('summary')
      ?.textContent
  ).toMatch(/^Thinking /);
  expect(
    ui.getByLabelText('Neo model 2 thinking').closest('details')?.querySelector('summary')
      ?.textContent
  ).toMatch(/^Thinking /);
  expect(request).not.toHaveBeenCalledWith('operation.invoke', expect.anything());
});

test('automatically saves primary thinking without a disclosure and preserves inherited fallbacks', async () => {
  (globalSettings as { value: GlobalSettings | null }).value = {
    neo: { preferences: primary },
  } as GlobalSettings;
  render(<NeoModelSettings />);
  const ui = within(await screen.findByRole('region', { name: 'Neo models' }));
  await waitFor(() =>
    expect(ui.getByLabelText('Neo model 1 thinking').hasAttribute('disabled')).toBe(false)
  );
  expect(ui.queryByRole('button', { name: 'Save Neo models' })).toBeNull();
  expect(request).not.toHaveBeenCalledWith('operation.invoke', expect.anything());
  fireEvent.change(ui.getByLabelText('Neo model 1 thinking'), { target: { value: 'low' } });
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'neo.preferences.set',
      input: { ...primary, thinkingLevel: 'low' },
    })
  );
});

test('the primary is not duplicated as a removable fallback', async () => {
  (globalSettings as { value: GlobalSettings | null }).value = {
    settingSources: [],
    neo: { preferences: { ...primary, fallbacks: [] } },
  } as GlobalSettings;
  const ui = await editor();
  expect(ui.queryByTitle('Remove')).toBeNull();
  expect(ui.getByRole('button', { name: 'Change Neo primary' })).toBeTruthy();
  expect(request).not.toHaveBeenCalledWith('operation.invoke', expect.anything());
});

test('chooses the first model and changes primary and thinking without a disclosure', async () => {
  (globalSettings as { value: GlobalSettings | null }).value = { settingSources: [] };
  render(<NeoModelSettings />);
  const ui = within(await screen.findByRole('region', { name: 'Neo models' }));
  expect(ui.queryByText('Advanced')).toBeNull();
  const choose = ui.getByRole('button', { name: 'Choose Neo model' });
  await waitFor(() => expect(choose.hasAttribute('disabled')).toBe(false));
  expect(choose.closest('details')).toBeNull();
  fireEvent.click(choose);
  fireEvent.click(await screen.findByRole('button', { name: 'opus', exact: true }));
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'neo.preferences.set',
      input: { ...primary, thinkingLevel: 'off' },
    })
  );
  await waitFor(() =>
    expect(ui.getByRole('button', { name: 'Change Neo primary' }).hasAttribute('disabled')).toBe(
      false
    )
  );
  fireEvent.click(ui.getByRole('button', { name: 'Change Neo primary' }));
  fireEvent.click(await screen.findByRole('button', { name: 'router/test' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
  await waitFor(() =>
    expect(ui.getByLabelText('Neo model 1 thinking').hasAttribute('disabled')).toBe(false)
  );
  fireEvent.change(ui.getByLabelText('Neo model 1 thinking'), { target: { value: 'low' } });
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'neo.preferences.set',
      input: { model: 'router/test', provider: 'openrouter', thinkingLevel: 'low' },
    })
  );
  expect(ui.queryByText('Advanced')).toBeNull();
});

test('disables controls during an outstanding save and rolls back a rejected change', async () => {
  const ui = await editor();
  let finish!: (result: { ok: false; reason: string }) => void;
  request.mockImplementation((method) =>
    method === 'operation.invoke'
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : Promise.resolve({ models })
  );
  fireEvent.change(ui.getByLabelText('Neo model 1 thinking'), { target: { value: 'low' } });
  expect(ui.getByRole('button', { name: 'Change Neo primary' }).hasAttribute('disabled')).toBe(
    true
  );
  expect(ui.getByLabelText('Neo model 2 thinking').hasAttribute('disabled')).toBe(true);
  finish({ ok: false, reason: 'unavailable' });
  expect((await ui.findByRole('alert')).textContent).toContain('unavailable');
  expect((ui.getByLabelText('Neo model 1 thinking') as HTMLSelectElement).value).toBe('high');
  expect(ui.getByRole('button', { name: 'Change Neo primary' }).hasAttribute('disabled')).toBe(
    false
  );
});

test('the Neo card offers one add action and clears fallbacks only when some are saved', async () => {
  (globalSettings as { value: GlobalSettings | null }).value = {
    neo: { preferences: primary },
  } as GlobalSettings;
  const ui = await editor();
  expect(ui.getByRole('button', { name: 'Add fallback model' })).toBeTruthy();
  expect(ui.queryByRole('button', { name: 'Choose Neo model' })).toBeNull();
  expect(ui.queryByRole('button', { name: 'Clear saved fallbacks' })).toBeNull();
  expect(ui.getByText(/Compaction limits are in thousands of tokens/)).toBeTruthy();
});

test('with Fast replies off the card shows only its switch', async () => {
  (globalSettings as { value: GlobalSettings | null }).value = {
    neo: {
      preferences: primary,
      front: { enabled: false, model: { ...primary, fallbacks: [glm] } },
    },
  } as GlobalSettings;
  await editor();
  const front = within(screen.getByRole('region', { name: 'Fast replies' }));
  expect(front.getByRole('checkbox', { name: 'Fast replies' })).toBeTruthy();
  expect(front.queryAllByRole('button')).toHaveLength(0);
  expect(front.queryByLabelText('fast reply model thinking')).toBeNull();
});

test('turning on Fast replies without a model picks one first, then turns them on', async () => {
  (globalSettings as { value: GlobalSettings | null }).value = {
    neo: { preferences: primary },
  } as GlobalSettings;
  await editor();
  const front = within(screen.getByRole('region', { name: 'Fast replies' }));
  const toggle = front.getByRole('checkbox', { name: 'Fast replies' }) as HTMLInputElement;
  fireEvent.click(toggle);
  expect(request).not.toHaveBeenCalledWith('operation.invoke', {
    name: 'neo.front.set',
    input: { enabled: true },
  });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(front.getByText('Choose a model to turn on Fast replies', { selector: 'p' })).toBeTruthy();
  const picker = front.getByRole('group', { name: 'Choose a model to turn on Fast replies' });
  fireEvent.click(within(picker).getByRole('button', { name: 'glm-5' }));
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'neo.front.set',
      input: { enabled: true },
    })
  );
  const calls = request.mock.calls.map(([, call]) => call.name);
  expect(calls.indexOf('neo.front.model.set')).toBeLessThan(calls.indexOf('neo.front.set'));
});

test('clearing fallbacks saves immediately and leaves primary untouched', async () => {
  const ui = await editor();
  fireEvent.click(ui.getByRole('button', { name: 'Clear saved fallbacks' }));
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'neo.preferences.set',
      input: { ...primary, fallbacks: [] },
    })
  );
});

test.each(['picker', 'make primary', 'move up'])(
  'confirms %s before changing the primary and leaves no change on cancel',
  async (action) => {
    const ui = await editor();
    if (action === 'picker') {
      fireEvent.click(ui.getByRole('button', { name: 'Change Neo primary' }));
      fireEvent.click(await screen.findByRole('button', { name: 'router/test' }));
    } else if (action === 'make primary') {
      fireEvent.click(ui.getByRole('button', { name: 'Make Neo model 2 primary' }));
    } else if (action === 'move up') {
      fireEvent.click(ui.getAllByTitle('Move up')[0]);
    } else {
      fireEvent.click(ui.getAllByTitle('Remove')[0]);
    }
    expect(
      await screen.findByText(`Switch Neo to ${action === 'picker' ? 'router/test' : 'glm-5'}?`)
    ).toBeTruthy();
    expect(request).not.toHaveBeenCalledWith('operation.invoke', expect.anything());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(request).not.toHaveBeenCalledWith('operation.invoke', expect.anything());
    expect(
      ui.getByRole('button', { name: 'Change Neo primary' }).parentElement?.textContent
    ).toContain('opus');
  }
);

test('saves a primary switch only after confirmation', async () => {
  const ui = await editor();
  fireEvent.click(ui.getByRole('button', { name: 'Make Neo model 2 primary' }));
  expect(await screen.findByText('Switch Neo to glm-5?')).toBeTruthy();
  expect(request).not.toHaveBeenCalledWith('operation.invoke', expect.anything());
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'neo.preferences.set',
      input: { ...glm, fallbacks: [primary, copilot] },
    })
  );
});

test('keeps a pending confirmation when the connection drops and saves after reconnection', async () => {
  const ui = await editor();
  fireEvent.click(ui.getByRole('button', { name: 'Make Neo model 2 primary' }));
  expect(await screen.findByText('Switch Neo to glm-5?')).toBeTruthy();
  act(() => {
    connectionState.value = 'disconnected';
  });
  const confirm = screen.getByRole('button', { name: 'Processing...' }) as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  fireEvent.click(confirm);
  expect(screen.getByText('Switch Neo to glm-5?')).toBeTruthy();
  expect(request).not.toHaveBeenCalledWith('operation.invoke', expect.anything());
  act(() => {
    connectionState.value = 'connected';
  });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'neo.preferences.set',
      input: { ...glm, fallbacks: [primary, copilot] },
    })
  );
});

test.each(['Change Neo primary', 'Add fallback model'])(
  'keeps %s picker open and prevents selection while disconnected',
  async (action) => {
    const ui = await editor();
    fireEvent.click(ui.getByRole('button', { name: action }));
    const model = await screen.findByRole('button', { name: 'router/test' });
    act(() => {
      connectionState.value = 'disconnected';
    });
    expect((model as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(model);
    expect(screen.getByRole('button', { name: 'router/test' })).toBeTruthy();
    expect(request).not.toHaveBeenCalledWith('operation.invoke', expect.anything());
    act(() => {
      connectionState.value = 'connected';
    });
    expect((model as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(model);
    if (action === 'Change Neo primary') {
      expect(await screen.findByText('Switch Neo to router/test?')).toBeTruthy();
    } else {
      await waitFor(() =>
        expect(request).toHaveBeenCalledWith('operation.invoke', {
          name: 'neo.preferences.set',
          input: {
            ...primary,
            fallbacks: [
              glm,
              copilot,
              { model: 'router/test', provider: 'openrouter', thinkingLevel: 'off' },
            ],
          },
        })
      );
    }
  }
);

test('a busy confirmation ignores Escape and backdrop until reconnected', async () => {
  const ui = await editor();
  fireEvent.click(ui.getByRole('button', { name: 'Make Neo model 2 primary' }));
  const dialog = await screen.findByRole('dialog', { name: 'Confirm Neo model' });
  act(() => {
    connectionState.value = 'disconnected';
  });
  fireEvent.keyDown(document, { key: 'Escape' });
  fireEvent.click(dialog.parentElement!.querySelector('.absolute')!);
  expect(screen.getByRole('dialog', { name: 'Confirm Neo model' })).toBeTruthy();
  expect(request).not.toHaveBeenCalledWith('operation.invoke', expect.anything());
  act(() => {
    connectionState.value = 'connected';
  });
  fireEvent.keyDown(document, { key: 'Escape' });
  await waitFor(() =>
    expect(screen.queryByRole('dialog', { name: 'Confirm Neo model' })).toBeNull()
  );
});

test('explains that actions must be retried while a save is pending', async () => {
  const ui = await editor();
  let finish!: (result: { ok: true; preferences: unknown }) => void;
  request.mockImplementation((method) =>
    method === 'operation.invoke'
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : Promise.resolve({ models })
  );
  fireEvent.change(ui.getByLabelText('Neo model 1 thinking'), { target: { value: 'low' } });
  expect(ui.getByText(/wait.*retry/i)).toBeTruthy();
  const clear = ui.getByRole('button', { name: 'Clear saved fallbacks' }) as HTMLButtonElement;
  expect(clear.disabled).toBe(true);
  fireEvent.click(clear);
  expect(request.mock.calls.filter(([method]) => method === 'operation.invoke')).toHaveLength(1);
  finish({
    ok: true,
    preferences: { ...primary, thinkingLevel: 'low', fallbacks: [glm, copilot] },
  });
  await waitFor(() => expect(ui.queryByText(/wait.*retry/i)).toBeNull());
  fireEvent.click(clear);
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'neo.preferences.set',
      input: { ...primary, thinkingLevel: 'low', fallbacks: [] },
    })
  );
  finish({ ok: true, preferences: { ...primary, thinkingLevel: 'low', fallbacks: [] } });
});

test('a failed save retains a newer pushed preference instead of restoring stale data', async () => {
  const ui = await editor();
  let finish!: (result: { ok: false; reason: string }) => void;
  request.mockImplementation((method) =>
    method === 'operation.invoke'
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : Promise.resolve({ models })
  );
  fireEvent.change(ui.getByLabelText('Neo model 1 thinking'), { target: { value: 'low' } });
  act(() => {
    (globalSettings as { value: GlobalSettings | null }).value = {
      neo: {
        preferences: {
          ...primary,
          thinkingLevel: 'off',
          fallbacks: [glm, copilot],
        },
      },
    } as GlobalSettings;
  });
  await waitFor(() =>
    expect((ui.getByLabelText('Neo model 1 thinking') as HTMLSelectElement).value).toBe('off')
  );
  finish({ ok: false, reason: 'offline' });
  expect((await ui.findByRole('alert')).textContent).toContain('offline');
  expect((ui.getByLabelText('Neo model 1 thinking') as HTMLSelectElement).value).toBe('off');
});

async function frontEditor() {
  const settings = globalSettings.value as GlobalSettings;
  if (!settings.neo?.front?.model)
    (globalSettings as { value: GlobalSettings }).value = {
      ...settings,
      neo: { ...settings.neo, front: { enabled: true, model: primary } },
    };
  render(<NeoModelSettings />);
  const section = await screen.findByRole('region', { name: 'Neo models' });
  const ui = within(section);
  await waitFor(() =>
    expect(ui.getByRole('button', { name: 'Change Neo primary' }).hasAttribute('disabled')).toBe(
      false
    )
  );
  return ui;
}

test('stacks the fast reply and Neo model settings in one column at every width', async () => {
  await frontEditor();
  const front = screen.getByRole('region', { name: 'Fast replies' });
  const neo = screen.getByRole('region', { name: 'Neo models' });
  const column = front.parentElement!;
  expect(neo.parentElement).toBe(column);
  expect(column.className).not.toMatch(/grid-cols-(?!1\b)/);
});

test('chooses a separate provider/model through the targeted front operation', async () => {
  await frontEditor();
  const convo = within(screen.getByRole('region', { name: 'Fast replies' }));
  fireEvent.click(convo.getByRole('button', { name: 'Choose fast reply model' }));
  fireEvent.click(await screen.findByRole('button', { name: 'glm-5' }));
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'neo.front.model.set',
      input: { ...glm, thinkingLevel: 'high' },
    })
  );
  expect(globalSettings.value?.neo?.preferences?.model).toBe('opus');
  expect(globalSettings.value?.neo?.front?.enabled).toBe(true);
});

test.each(['refused', 'failed'])(
  'a %s Front model save retains the saved selection',
  async (mode) => {
    request.mockImplementation(async (method) => {
      if (method === 'models.list') return { models };
      if (mode === 'failed') throw new Error('Disconnected');
      return { ok: false, reason: 'Unavailable model' };
    });
    await frontEditor();
    const convo = within(screen.getByRole('region', { name: 'Fast replies' }));
    fireEvent.click(convo.getByRole('button', { name: 'Choose fast reply model' }));
    fireEvent.click(await screen.findByRole('button', { name: 'glm-5' }));
    expect((await convo.findByRole('alert')).textContent).toBeTruthy();
    expect(convo.getByText('opus')).toBeTruthy();
    expect(globalSettings.value?.neo?.front?.enabled).toBe(true);
  }
);

test('picking a fast reply fallback as the model promotes it with its own thinking', async () => {
  (globalSettings as { value: GlobalSettings | null }).value = {
    neo: {
      preferences: primary,
      front: {
        enabled: true,
        model: { ...primary, fallbacks: [{ ...glm, thinkingLevel: 'low' }] },
      },
    },
  } as GlobalSettings;
  await editor();
  const front = within(screen.getByRole('region', { name: 'Fast replies' }));
  fireEvent.click(front.getByRole('button', { name: 'Choose fast reply model' }));
  fireEvent.click(await front.findByRole('button', { name: 'glm-5' }));
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'neo.front.model.set',
      input: { ...glm, thinkingLevel: 'low' },
    })
  );
});

test('adds a fast reply fallback through the targeted front operation', async () => {
  await frontEditor();
  const convo = within(screen.getByRole('region', { name: 'Fast replies' }));
  fireEvent.click(convo.getByRole('button', { name: 'Add fast reply fallback' }));
  fireEvent.click(await screen.findByRole('button', { name: 'glm-5' }));
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'neo.front.model.set',
      input: expect.objectContaining({
        model: primary.model,
        provider: primary.provider,
        fallbacks: [{ ...glm, thinkingLevel: 'off' }],
      }),
    })
  );
});

test('primary model groups visibly labeled thinking controls', async () => {
  const ui = await editor();
  const button = ui.getByRole('button', { name: 'Change Neo primary' });
  const row = button.closest('[data-model-row]');
  expect(row).toBeTruthy();
  expect(row?.contains(ui.getByLabelText('Neo model 1 thinking'))).toBe(true);
  expect(ui.queryByText('Advanced')).toBeNull();
  expect(ui.getAllByText('Thinking').length).toBeGreaterThan(0);
});

test('the Fast replies switch and its model share one card apart from Neo', async () => {
  await frontEditor();
  const convo = screen.getByRole('region', { name: 'Fast replies' });
  const neo = screen.getByRole('region', { name: 'Neo models' });
  expect(neo.contains(convo)).toBe(false);
  expect(convo.contains(neo)).toBe(false);
  expect(within(convo).getByRole('checkbox', { name: 'Fast replies' })).toBeTruthy();
  expect(within(convo).getByRole('button', { name: 'Choose fast reply model' })).toBeTruthy();
  expect(within(neo).queryByRole('button', { name: 'Choose fast reply model' })).toBeNull();
});

test('Neo and Front render the same model row component', async () => {
  await frontEditor();
  const neoRow = screen
    .getByRole('button', { name: 'Change Neo primary' })
    .closest('[data-model-row]')!;
  const convoRow = screen
    .getByRole('button', { name: 'Choose fast reply model' })
    .closest('[data-model-row]')!;
  expect(neoRow).toBeTruthy();
  expect(convoRow).toBeTruthy();
  expect(convoRow.contains(screen.getByLabelText('fast reply model thinking'))).toBe(true);
  expect(neoRow.contains(screen.getByLabelText('Neo model 1 thinking'))).toBe(true);
});

test('all Neo model controls are visible without an Advanced disclosure', async () => {
  const ui = await editor();
  expect(ui.queryByText('Advanced')).toBeNull();
  expect(
    ui.getByLabelText('Neo model 2 thinking').closest('details')?.querySelector('summary')
      ?.textContent
  ).toMatch(/^Thinking /);
  expect(
    ui.getByLabelText('Neo model 3 thinking').closest('details')?.querySelector('summary')
      ?.textContent
  ).toMatch(/^Thinking /);
});

test('Front saves thinking from the saved model when its provider is absent from the authenticated catalog', async () => {
  auth.mockResolvedValue({
    providers: models.map((model) => ({
      id: model.provider,
      isAuthenticated: model.provider !== primary.provider,
    })),
  });
  await frontEditor();
  const front = within(screen.getByRole('region', { name: 'Fast replies' }));
  fireEvent.change(front.getByLabelText('fast reply model thinking'), {
    target: { value: 'low' },
  });
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'neo.front.model.set',
      input: { ...primary, thinkingLevel: 'low' },
    })
  );
  expect(globalSettings.value?.neo?.preferences?.model).toBe(primary.model);
});

test('collapsing the Fast replies picker without a pick leaves the switch off', async () => {
  (globalSettings as { value: GlobalSettings | null }).value = {
    neo: { preferences: primary },
  } as GlobalSettings;
  await editor();
  const front = within(screen.getByRole('region', { name: 'Fast replies' }));
  const toggle = front.getByRole('checkbox', { name: 'Fast replies' }) as HTMLInputElement;
  fireEvent.click(toggle);
  const picker = front.getByRole('group', { name: 'Choose a model to turn on Fast replies' });
  fireEvent.keyDown(within(picker).getByRole('button', { name: 'glm-5' }), { key: 'Escape' });
  expect(front.queryByRole('group')).toBeNull();
  expect(toggle.checked).toBe(false);
  expect(request).not.toHaveBeenCalledWith('operation.invoke', expect.anything());
});

test.each(['Change Neo primary', 'Add fallback model'])(
  '%s opens its picker inside the Neo card without a dialog',
  async (action) => {
    const ui = await editor();
    fireEvent.click(ui.getByRole('button', { name: action }));
    const picker = ui.getByRole('group', { name: action });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('region', { name: 'Neo models' }).contains(picker)).toBe(true);
    expect(within(picker).queryByRole('button', { name: 'opus' })).toBeNull();
    fireEvent.click(within(picker).getByRole('button', { name: `Cancel ${action}` }));
    expect(ui.queryByRole('group', { name: action })).toBeNull();
    expect(request).not.toHaveBeenCalledWith('operation.invoke', expect.anything());
  }
);

test('Choose Neo model opens inline and only one picker stays open on the page', async () => {
  (globalSettings as { value: GlobalSettings | null }).value = {
    neo: { front: { enabled: true, model: primary } },
  } as GlobalSettings;
  render(<NeoModelSettings />);
  const neo = within(await screen.findByRole('region', { name: 'Neo models' }));
  const choose = neo.getByRole('button', { name: 'Choose Neo model' });
  await waitFor(() => expect(choose.hasAttribute('disabled')).toBe(false));
  fireEvent.click(choose);
  expect(neo.getByRole('group', { name: 'Choose Neo model' })).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
  const front = within(screen.getByRole('region', { name: 'Fast replies' }));
  fireEvent.click(front.getByRole('button', { name: 'Choose fast reply model' }));
  expect(front.getByRole('group', { name: 'Choose fast reply model' })).toBeTruthy();
  expect(neo.queryByRole('group', { name: 'Choose Neo model' })).toBeNull();
  expect(
    screen.getAllByRole('group').filter((g) => g.hasAttribute('data-inline-model-picker'))
  ).toHaveLength(1);
});
