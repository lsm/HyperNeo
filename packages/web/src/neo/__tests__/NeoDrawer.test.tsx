import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NeoDrawer } from '../NeoDrawer.tsx';
import { palette, setPalette, setTheme, themeSetting, resolveTheme } from '../../lib/theme.ts';
import { applyLanguage, locale, t } from '../../lib/i18n/index.ts';

const { invoke, hub, getKeyConnection, listProviders, listProviderAuthStatus, deleteProvider } =
  vi.hoisted(() => ({
    invoke: vi.fn(),
    hub: { onEvent: vi.fn(), request: vi.fn() },
    getKeyConnection: vi.fn(),
    listProviders: vi.fn(),
    listProviderAuthStatus: vi.fn(),
    deleteProvider: vi.fn(),
  }));
vi.mock('../../lib/connection-manager.ts', () => ({
  connectionManager: {
    getHubIfConnected: () => hub,
    getKeyConnection,
  },
}));
vi.mock('../../lib/operations.ts', () => ({ invokeOperation: invoke }));
vi.mock('../../components/DesktopControl.tsx', () => ({ DesktopControl: () => null }));
const { loginProvider, createProvider, submitProviderCallback } = vi.hoisted(() => ({
  loginProvider: vi.fn(),
  createProvider: vi.fn(),
  submitProviderCallback: vi.fn(),
}));
const updateProvider = vi.hoisted(() => vi.fn());
const updateGlobalSettings = vi.hoisted(() => vi.fn());
vi.mock('../../lib/api-helpers.ts', () => ({
  updateGlobalSettings,
  updateProvider,
  loginProvider,
  createProvider,
  submitProviderCallback,
  listProviders,
  listProviderAuthStatus,
  deleteProvider,
}));
beforeEach(() => {
  hub.onEvent.mockReturnValue(() => {});
  listProviders.mockResolvedValue({ providers: [] });
  listProviderAuthStatus.mockResolvedValue({ providers: [] });
  getKeyConnection.mockReturnValue({ hub, signal: new AbortController().signal });
  setTheme('system');
  locale.value = 'en';
});
afterEach(() => {
  cleanup();
  setTheme('system');
  locale.value = 'en';
  vi.resetAllMocks();
});
const changeTheme = (select: HTMLElement, value: string) =>
  act(() => {
    (select as HTMLSelectElement).value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
const drawer = (connection: 'connected' | 'disconnected' = 'connected') =>
  render(
    <NeoDrawer
      open
      onClose={() => {}}
      connection={connection}
      onReconnect={() => {}}
      onRefresh={() => {}}
    />
  );

describe('NeoDrawer', () => {
  it('links to Devices in settings, in the same window', () => {
    invoke.mockResolvedValue({ ok: true, pending: [] });
    drawer();
    const link = screen.getByRole('link', { name: 'Devices & all settings' });
    expect(link.getAttribute('href')).toBe('/settings?tab=devices');
    expect(link.getAttribute('target')).toBeNull();
  });

  it('offers a phone setup entry and explains when this address cannot reach a phone', () => {
    invoke.mockResolvedValue({ ok: true, pending: [] });
    drawer();
    fireEvent.click(screen.getByRole('button', { name: 'Add a phone' }));
    expect(screen.getByText(/open HyperNeo on its HTTPS address/i)).toBeTruthy();
    expect(screen.queryByRole('img', { name: /scan/i })).toBeNull();
  });

  it('shows phone setup guidance in Chinese', () => {
    invoke.mockResolvedValue({ ok: true, pending: [] });
    locale.value = 'zh-Hans';
    drawer();
    fireEvent.click(screen.getByRole('button', { name: '添加手机' }));
    expect(screen.getByText('请通过 HTTPS 地址打开 HyperNeo 以添加手机。')).toBeTruthy();
  });

  it('sets the server-wide language, says when the server refuses it, and clears that on reopen', async () => {
    invoke.mockResolvedValue({ ok: true, pending: [] });
    applyLanguage('system');
    const view = drawer();
    const select = screen.getByRole('combobox', { name: 'Language' }) as HTMLSelectElement;
    expect(select.value).toBe('system');
    expect(
      within(select)
        .getAllByRole('option')
        .map((option) => option.textContent)
    ).toEqual(['English', '简体中文', 'Follow system']);
    updateGlobalSettings.mockResolvedValueOnce({ success: false });
    act(() => {
      select.value = 'zh-Hans';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(updateGlobalSettings).toHaveBeenCalledWith({ language: 'zh-Hans' });
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Couldn’t change the language. Try again.'
    );
    const props = {
      onClose: () => {},
      connection: 'connected' as const,
      onReconnect: () => {},
      onRefresh: () => {},
    };
    view.rerender(<NeoDrawer open={false} {...props} />);
    view.rerender(<NeoDrawer open {...props} />);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('drops a language result from before the drawer was closed and reopened', async () => {
    invoke.mockResolvedValue({ ok: true, pending: [] });
    applyLanguage('system');
    const props = {
      onClose: () => {},
      connection: 'connected' as const,
      onReconnect: () => {},
      onRefresh: () => {},
    };
    const view = render(<NeoDrawer open {...props} />);
    let settle = (_: { success: boolean }) => {};
    updateGlobalSettings.mockReturnValueOnce(new Promise((resolve) => (settle = resolve)));
    const select = screen.getByRole('combobox', { name: 'Language' }) as HTMLSelectElement;
    act(() => {
      select.value = 'zh-Hans';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    view.rerender(<NeoDrawer open={false} {...props} />);
    view.rerender(<NeoDrawer open {...props} />);
    await act(async () => settle({ success: false }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('requires the phone code for two-way approval', async () => {
    const pending = {
      id: 'scan',
      kind: 'human',
      name: 'Phone',
      expiresAt: 4e12,
      twoWay: true,
      phoneConfirmed: true,
    };
    invoke
      .mockResolvedValueOnce({ ok: true, pending: [pending] })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, pending: [] });
    drawer();
    const input = await screen.findByRole('textbox', { name: 'Code shown on Phone' });
    const allow = screen.getByRole('button', { name: 'Allow Phone' });
    expect((allow as HTMLButtonElement).disabled).toBe(true);
    for (const invalid of ['12345678', 'ABCDEFGH']) {
      fireEvent.input(input, { target: { value: invalid } });
      expect((allow as HTMLButtonElement).disabled).toBe(true);
    }
    fireEvent.input(input, { target: { value: 'MRNV-JHMH' } });
    fireEvent.click(allow);
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(hub, 'device.pair.approve', {
        codeId: 'scan',
        confirmCode: 'MRNV-JHMH',
      })
    );
  });

  it('refreshes the field once the phone confirms', async () => {
    const pending = {
      id: 'scan',
      kind: 'human',
      name: 'Phone',
      expiresAt: 4e12,
      twoWay: true,
      phoneConfirmed: false,
    };
    invoke.mockImplementation(async () => ({ ok: true, pending: [pending] }));
    drawer();
    await screen.findByText('Waiting for the phone to confirm.');
    pending.phoneConfirmed = true;
    expect(
      await screen.findByRole('textbox', { name: 'Code shown on Phone' }, { timeout: 3000 })
    ).toBeTruthy();
  });

  it('waits for phone confirmation and keeps Deny available', async () => {
    invoke.mockResolvedValue({
      ok: true,
      pending: [
        {
          id: 'scan',
          kind: 'human',
          name: 'Phone',
          expiresAt: 4e12,
          twoWay: true,
          phoneConfirmed: false,
        },
      ],
    });
    drawer();
    expect(await screen.findByText('Waiting for the phone to confirm.')).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Allow Phone' }) as HTMLButtonElement).disabled
    ).toBe(true);
    expect((screen.getByRole('button', { name: 'Deny Phone' }) as HTMLButtonElement).disabled).toBe(
      false
    );
    expect(screen.queryByRole('textbox', { name: 'Code shown on Phone' })).toBeNull();
  });

  it('lists pending devices after Connection and approves through the existing operation', async () => {
    const pending = { id: 'pending', kind: 'relay', name: 'Synthetic relay', expiresAt: 4e12 };
    invoke
      .mockResolvedValueOnce({ ok: true, pending: [pending] })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, pending: [] });
    drawer();
    const allow = await screen.findByRole('button', { name: 'Allow Synthetic relay' });
    expect(
      [...document.querySelectorAll('section')].map((section) => section.getAttribute('aria-label'))
    ).toEqual(['Connection', 'Language', 'Appearance', 'Pending devices']);
    fireEvent.click(allow);
    await waitFor(() => expect(screen.queryByText('Synthetic relay')).toBeNull());
    expect(invoke).toHaveBeenCalledWith(hub, 'device.pair.approve', { codeId: 'pending' });
    expect(screen.queryByText('Projects')).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Theme' })).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: /Move under/ })).toBeNull();
  });

  it('shows the submitted pairing label as text', async () => {
    invoke.mockResolvedValueOnce({
      ok: true,
      pending: [
        {
          id: 'pending',
          kind: 'human',
          name: 'Code label',
          requestedName: '<Browser label>',
          expiresAt: 4e12,
        },
      ],
    });
    const view = drawer();
    expect(await screen.findByText('<Browser label>')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Allow <Browser label>' })).toBeTruthy();
    expect(view.container.querySelector('browser')).toBeNull();
  });

  it('denies a pending device from a button left of Allow', async () => {
    const pending = { id: 'pending', kind: 'relay', name: 'Synthetic relay', expiresAt: 4e12 };
    invoke
      .mockResolvedValueOnce({ ok: true, pending: [pending] })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, pending: [] });
    drawer();
    const deny = await screen.findByRole('button', { name: 'Deny Synthetic relay' });
    const allow = screen.getByRole('button', { name: 'Allow Synthetic relay' });
    expect(deny.compareDocumentPosition(allow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(deny);
    await waitFor(() => expect(screen.queryByText('Synthetic relay')).toBeNull());
    expect(invoke).toHaveBeenCalledWith(hub, 'device.pair.deny', { codeId: 'pending' });
    expect(invoke).not.toHaveBeenCalledWith(hub, 'device.pair.approve', expect.anything());
  });

  it('shows a Deny refusal and keeps the device listed', async () => {
    invoke
      .mockResolvedValueOnce({
        ok: true,
        pending: [{ id: 'pending', kind: 'daemon', name: 'Test daemon', expiresAt: 4e12 }],
      })
      .mockResolvedValueOnce({ ok: false, reason: 'not_pending: code expired' });
    drawer();
    fireEvent.click(await screen.findByRole('button', { name: 'Deny Test daemon' }));
    expect((await screen.findByRole('alert')).textContent).toContain('code expired');
    expect(screen.getByText('Test daemon')).toBeTruthy();
  });

  it('shows a refusal without pretending the device was allowed', async () => {
    invoke
      .mockResolvedValueOnce({
        ok: true,
        pending: [{ id: 'pending', kind: 'daemon', name: 'Test daemon', expiresAt: 4e12 }],
      })
      .mockResolvedValueOnce({ ok: false, reason: 'not_pending: code expired' });
    drawer();
    fireEvent.click(await screen.findByRole('button', { name: 'Allow Test daemon' }));
    expect((await screen.findByRole('alert')).textContent).toContain('code expired');
    expect(screen.getByText('Test daemon')).toBeTruthy();
  });

  it('keeps disconnected drawers usable without fetching protected data', () => {
    drawer('disconnected');
    expect(screen.getByText('Disconnected')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeTruthy();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('uses the shared theme store while offline and retains the choice when reopened', () => {
    const view = drawer('disconnected');
    const select = screen.getByRole('combobox', { name: 'Theme' }) as HTMLSelectElement;
    expect(select.value).toBe('system');
    expect(
      within(select)
        .getAllByRole('option')
        .map((option) => option.textContent)
    ).toEqual(['Light', 'Dark', 'Follow system']);
    select.focus();
    for (const value of ['light', 'dark', 'system'] as const) {
      changeTheme(select, value);
      expect(themeSetting.value).toBe(value);
      expect(document.documentElement.dataset.theme).toBe(resolveTheme(value));
      expect(localStorage.setItem).toHaveBeenLastCalledWith('theme', value);
      expect(document.activeElement).toBe(select);
      expect(screen.getByRole('dialog')).toBeTruthy();
    }
    changeTheme(select, 'dark');
    view.unmount();
    drawer('disconnected');
    expect((screen.getByRole('combobox', { name: 'Theme' }) as HTMLSelectElement).value).toBe(
      'dark'
    );
    expect(invoke).not.toHaveBeenCalled();
  });

  it('reflects changes from other theme controls and another tab', () => {
    drawer('disconnected');
    const select = screen.getByRole('combobox', { name: 'Theme' }) as HTMLSelectElement;
    act(() => setTheme('light'));
    expect(select.value).toBe('light');
    vi.spyOn(localStorage, 'getItem').mockReturnValue('dark');
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'theme', newValue: 'dark' }));
    });
    expect(select.value).toBe('dark');
    expect(themeSetting.value).toBe('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
  });

  it('switches accent colors', () => {
    drawer('disconnected');
    const select = screen.getByRole('combobox', { name: 'Accent Color' }) as HTMLSelectElement;
    expect(select.value).toBe('mono');
    expect(Array.from(select.options, (option) => option.value)).toEqual([
      'mono',
      'apricot',
      'teal',
      'iris',
      'plum',
    ]);
    changeTheme(select, 'apricot');
    expect(palette.value).toBe('apricot');
    expect(document.documentElement.dataset.palette).toBe('apricot');
    act(() => setPalette('mono'));
    expect(select.value).toBe('mono');
  });

  it('localizes the theme selector without changing stored theme values', () => {
    locale.value = 'zh-Hans';
    drawer('disconnected');
    const select = screen.getByRole('combobox', { name: '主题' });
    expect(screen.getByRole('region', { name: '外观' })).toBeTruthy();
    expect(
      within(select)
        .getAllByRole('option')
        .map((option) => option.textContent)
    ).toEqual(['浅色', '深色', '跟随系统']);
    changeTheme(select, 'light');
    expect(themeSetting.value).toBe('light');
  });

  it('explains pairing refusal and keeps platform-only controls out of web', async () => {
    invoke.mockResolvedValue({ ok: false, reason: 'not_paired: denied' });
    drawer();
    expect((await screen.findByRole('alert')).textContent).toContain('Settings → Devices');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByText('Demo data (offline)')).toBeNull();
  });
});

describe('NeoDrawer provider settings', () => {
  const open = async () => {
    invoke.mockResolvedValue({ ok: true, pending: [] });
    const view = drawer();
    fireEvent.click(await screen.findByText(t('providers.title')));
    await screen.findByText(t('providers.more'));
    return view;
  };
  const submit = () => {
    fireEvent.input(screen.getByLabelText('API key'), { target: { value: '  candidate  ' } });
    fireEvent.submit(screen.getByText('Save and check').closest('form')!);
  };
  const kimi = {
    id: 'record',
    providerId: 'kimi',
    displayName: 'Kimi',
    state: 'ready',
    authType: 'api_key',
    configJson: '{"region":"global","models":[]}',
  };
  it('lists all key choices and updates the summary from provider events', async () => {
    await open();
    expect(screen.getAllByText(/API key/)).toHaveLength(9);
    expect(screen.queryByText('Ollama')).toBeNull();
    expect(hub.onEvent).toHaveBeenCalledWith('providers.changed', expect.any(Function));
    listProviders.mockResolvedValue({ providers: [kimi] });
    await act(async () => {
      await hub.onEvent.mock.calls[0][1]();
    });
    expect(screen.getByText(/Ready/)).toBeTruthy();
    expect(screen.getAllByText('Kimi')).toHaveLength(1);
    fireEvent.click(screen.getByLabelText('Back'));
    expect(screen.getByText('Kimi')).toBeTruthy();
  });
  it('shows Add one when the only added provider is off', async () => {
    listProviders.mockResolvedValue({ providers: [{ ...kimi, state: 'off' }] });
    await open();
    expect(screen.getByText(/Off/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Back'));
    expect(screen.getByText('Add one')).toBeTruthy();
  });
  it('lets Claude finish with a pasted code and retry a refusal', async () => {
    loginProvider.mockResolvedValue({ success: true, authUrl: 'https://example.com' });
    submitProviderCallback
      .mockResolvedValueOnce({ success: false, error: 'Expired code' })
      .mockResolvedValueOnce({ success: true });
    await open();
    fireEvent.click(screen.getByText('Claude'));
    fireEvent.click(screen.getByText('Sign in with Claude'));
    const input = await screen.findByLabelText('Code from the page');
    expect(loginProvider).toHaveBeenCalledExactlyOnceWith('anthropic');
    fireEvent.input(input, { target: { value: ' first ' } });
    fireEvent.click(screen.getByText('Finish'));
    expect((await screen.findByRole('alert')).textContent).toBe('Expired code');
    fireEvent.input(input, { target: { value: ' second ' } });
    fireEvent.click(screen.getByText('Finish'));
    await screen.findByText('Add a provider');
    expect(submitProviderCallback.mock.calls).toEqual([
      ['anthropic', 'first'],
      ['anthropic', 'second'],
    ]);
    expect(createProvider).not.toHaveBeenCalled();
  });
  it('keeps the GitHub device code across provider creation and reuses the record', async () => {
    const copilot = {
      providerId: 'anthropic-copilot',
      displayName: 'GitHub Copilot',
      authType: 'oauth',
      kind: 'built_in',
      isEnabled: true,
    };
    loginProvider.mockResolvedValue({
      success: true,
      userCode: 'ABCD-EFGH',
      verificationUri: 'https://example.com/device',
    });
    createProvider.mockResolvedValue({ success: true });
    await open();
    fireEvent.click(screen.getByText('GitHub Copilot'));
    fireEvent.click(screen.getByText('Sign in with GitHub'));
    await screen.findByText('ABCD-EFGH');
    listProviders.mockResolvedValue({
      providers: [{ ...copilot, id: 'record', state: 'needs_sign_in' }],
    });
    await act(async () => {
      await hub.onEvent.mock.calls[0][1]();
    });
    expect(screen.getByText('Copy code and open page')).toBeTruthy();
    fireEvent.click(screen.getByText('Cancel'));
    fireEvent.click(screen.getByText('Sign in with GitHub'));
    await screen.findByText('ABCD-EFGH');
    expect(loginProvider).toHaveBeenCalledWith(copilot.providerId);
    expect(createProvider).toHaveBeenCalledExactlyOnceWith(copilot);
  });
  it.each([
    ['anthropic-copilot', 'GitHub Copilot', 'GitHub'],
    ['anthropic-codex', 'ChatGPT', 'ChatGPT'],
  ])(
    'enables an existing disabled %s only after successful sign-in',
    async (providerId, displayName, label) => {
      getKeyConnection.mockReturnValue({ hub, signal: new AbortController().signal, local: true });
      listProviders.mockResolvedValue({
        providers: [
          {
            id: 'existing',
            providerId,
            displayName,
            authType: 'oauth',
            state: 'off',
            isEnabled: false,
          },
        ],
      });
      loginProvider.mockResolvedValue({ success: true, authUrl: 'https://example.com' });
      updateProvider.mockResolvedValue({ success: true });
      await open();
      fireEvent.click(screen.getByText(displayName));
      expect(screen.getByText('Off')).toBeTruthy();
      fireEvent.click(screen.getByText(`Sign in with ${label}`));
      await screen.findByText('Cancel');
      expect(updateProvider).not.toHaveBeenCalled();
      listProviderAuthStatus.mockResolvedValue({
        providers: [{ id: providerId, signIn: 'done', isAuthenticated: true }],
      });
      await screen.findByText('Add a provider', {}, { timeout: 5000 });
      expect(updateProvider).toHaveBeenCalledExactlyOnceWith('existing', { isEnabled: true });
      expect(createProvider).not.toHaveBeenCalled();
    }
  );
  it('shows a localized retry message when GitHub sign-in fails', async () => {
    locale.value = 'zh-Hans';
    loginProvider.mockResolvedValue({ success: true, authUrl: 'https://example.com' });
    createProvider.mockResolvedValue({ success: true });
    await open();
    fireEvent.click(screen.getByText('GitHub Copilot'));
    fireEvent.click(screen.getByText(t('providers.signInWith', { name: 'GitHub' })));
    await screen.findByText(t('providers.oauth.cancel'));
    listProviderAuthStatus.mockResolvedValue({
      providers: [{ id: 'anthropic-copilot', signIn: 'failed' }],
    });
    const alert = await screen.findByRole('alert', {}, { timeout: 5000 });
    expect(alert.textContent).toContain('GitHub Copilot');
    expect(alert.textContent).toContain(t('live.tryAgain'));
    expect(alert.textContent).not.toContain('sign-in did not finish');
    expect(screen.getByText(t('providers.signInWith', { name: 'GitHub' }))).toBeTruthy();
  });
  it('directs remote ChatGPT users to the daemon computer', async () => {
    await open();
    expect(screen.getByRole('button', { name: /ChatGPT.*computer running HyperNeo/ })).toBeTruthy();
    fireEvent.click(screen.getByText('ChatGPT'));
    expect(screen.getByText(/computer running HyperNeo/)).toBeTruthy();
    expect(screen.queryByText('Sign in with ChatGPT')).toBeNull();
    expect(loginProvider).not.toHaveBeenCalled();
  });
  it('opens ChatGPT sign-in locally without a callback field', async () => {
    getKeyConnection.mockReturnValue({ hub, signal: new AbortController().signal, local: true });
    loginProvider.mockResolvedValue({ success: true, authUrl: 'https://example.com' });
    createProvider.mockResolvedValue({ success: true });
    await open();
    fireEvent.click(screen.getByText('ChatGPT'));
    fireEvent.click(screen.getByText('Sign in with ChatGPT'));
    await screen.findByText('Open sign-in page');
    expect(loginProvider).toHaveBeenCalledExactlyOnceWith('anthropic-codex');
    expect(screen.queryByLabelText('Code from the page')).toBeNull();
  });
  it('checks a typed key once and leaves a refusal editable', async () => {
    await open();
    fireEvent.click(screen.getByText('Claude'));
    expect(screen.getByText('Sign in with Claude')).toBeTruthy();
    hub.request.mockResolvedValue({ success: false, keyCheck: 'refused' });
    submit();
    expect((await screen.findByRole('alert')).textContent).toContain('refused');
    expect(hub.request).toHaveBeenCalledExactlyOnceWith(
      'providers.create',
      {
        checkKey: true,
        credentials: { apiKey: 'candidate' },
        params: expect.objectContaining({
          providerId: 'anthropic',
          kind: 'built_in',
          authType: 'api_key',
        }),
      },
      { timeout: 35000 }
    );
    expect(screen.getByLabelText('API key')).toBeTruthy();
  });
  it('preserves model choices when replacing a Kimi key in another region', async () => {
    listProviders.mockResolvedValue({ providers: [kimi] });
    await open();
    fireEvent.click(screen.getByText('Kimi'));
    const select = screen.getByRole('combobox') as HTMLSelectElement;
    expect(select.value).toBe('global');
    changeTheme(select, 'china');
    hub.request.mockResolvedValue({ success: false, keyCheck: 'unknown' });
    submit();
    expect((await screen.findByRole('alert')).textContent).toContain('Could not check');
    expect(hub.request).toHaveBeenCalledExactlyOnceWith(
      'providers.update',
      {
        id: 'record',
        expectedConfigJson: kimi.configJson,
        checkKey: true,
        credentials: { apiKey: 'candidate' },
        params: expect.objectContaining({ configJson: '{"region":"china","models":[]}' }),
      },
      { timeout: 35000 }
    );
  });
  it('offers removal without a key field on plain network connections', async () => {
    getKeyConnection.mockReturnValue(null);
    listProviders.mockResolvedValue({ providers: [kimi] });
    await open();
    fireEvent.click(screen.getByText('Kimi'));
    expect(screen.getByText(/HTTPS or the relay/)).toBeTruthy();
    expect(screen.queryByLabelText('API key')).toBeNull();
    vi.stubGlobal('confirm', vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true));
    deleteProvider.mockResolvedValue({ success: true });
    try {
      fireEvent.click(screen.getByText('Remove Kimi'));
      expect(deleteProvider).not.toHaveBeenCalled();
      fireEvent.click(screen.getByText('Remove Kimi'));
      expect(deleteProvider).toHaveBeenCalledExactlyOnceWith('record');
      await screen.findByText('Added');
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('identifies an inherited Claude sign-in without offering removal', async () => {
    listProviders.mockResolvedValue({
      providers: [{ ...kimi, providerId: 'anthropic', authType: 'oauth' }],
    });
    listProviderAuthStatus.mockResolvedValue({
      providers: [{ id: 'anthropic', method: 'oauth', credentialSource: 'inherited' }],
    });
    await open();
    fireEvent.click(screen.getByText('Claude'));
    expect(screen.getByText('Using your Claude Code sign-in')).toBeTruthy();
    expect(screen.queryByText('Remove Claude')).toBeNull();
  });
  it('fails a pending save on socket loss and ignores its late reply', async () => {
    const link = new AbortController();
    getKeyConnection.mockReturnValue({ hub, signal: link.signal });
    await open();
    fireEvent.click(screen.getByText('OpenRouter'));
    const pending = Promise.withResolvers<unknown>();
    hub.request.mockReturnValue(pending.promise);
    submit();
    await waitFor(() => expect(hub.request).toHaveBeenCalledOnce());
    link.abort();
    expect((await screen.findByRole('alert')).textContent).toContain('connection');
    await act(async () => {
      pending.resolve({ success: true, keyCheck: 'accepted' });
    });
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(hub.request).toHaveBeenCalledOnce();
  });
});
