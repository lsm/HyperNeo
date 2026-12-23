import { cleanup, fireEvent, render } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GlobalSettings } from '@hyperneo/shared';

const { updateGlobalSettings } = vi.hoisted(() => ({
  updateGlobalSettings: vi.fn(async () => undefined),
}));

vi.mock('../../../lib/api-helpers.ts', () => ({ updateGlobalSettings }));

import { SessionPermissionRow, SettingSourcesSettings } from '../HyperNeoSessionSettings.tsx';
import { globalStore } from '../../../lib/global-store.ts';

function permissionSelect(container: Element) {
  return [...container.querySelectorAll('select')].find((element) =>
    [...element.options].some((option) => option.value === 'acceptEdits')
  )!;
}

function shown(select: HTMLSelectElement) {
  return select.options[select.selectedIndex].textContent;
}

describe('SessionPermissionRow and SettingSourcesSettings', () => {
  afterEach(() => {
    cleanup();
    globalStore.settings.value = null;
    updateGlobalSettings.mockClear();
  });

  it.each([
    ['unset', undefined, 'default', 'Allow everything (no prompts) (default)'],
    ['default', 'default', 'default', 'Allow everything (no prompts) (default)'],
    [
      'bypassPermissions',
      'bypassPermissions',
      'bypassPermissions',
      'Allow everything (no prompts) (saved)',
    ],
    ['acceptEdits', 'acceptEdits', 'acceptEdits', 'Auto-approve file edits'],
    ['plan', 'plan', 'plan', 'Plan only'],
    ['legacy delegate', 'delegate', 'delegate', 'delegate (older setting)'],
    ['other legacy value', 'dontAsk', 'dontAsk', 'Deny unless pre-approved (older setting)'],
  ])(
    'shows a saved %s value by a plain label and writes nothing on open',
    (_name, saved, value, label) => {
      globalStore.settings.value = { permissionMode: saved } as unknown as GlobalSettings;
      const { container } = render(<SessionPermissionRow />);
      const select = permissionSelect(container);
      expect(select.value).toBe(value);
      expect(shown(select)).toBe(label);
      expect(updateGlobalSettings).not.toHaveBeenCalled();
    }
  );

  it('offers only names the SDK path passes through, not delegate', () => {
    globalStore.settings.value = {} as GlobalSettings;
    const { container } = render(<SessionPermissionRow />);
    expect([...permissionSelect(container).options].map((option) => option.textContent)).toEqual([
      'Allow everything (no prompts) (default)',
      'Auto-approve file edits',
      'Plan only',
    ]);
  });

  it('describes the choice without SDK mode names', () => {
    const { container } = render(<SessionPermissionRow />);
    expect(container.textContent).toContain('What it may do without asking.');
    expect(container.textContent).not.toMatch(/bypassPermissions|acceptEdits/);
  });

  it('an unrelated save leaves a legacy permission value untouched', () => {
    globalStore.settings.value = { permissionMode: 'delegate' } as unknown as GlobalSettings;
    const { container } = render(
      <>
        <SessionPermissionRow />
        <SettingSourcesSettings />
      </>
    );
    fireEvent.click(container.querySelector('[role="switch"]')!);
    expect(updateGlobalSettings).toHaveBeenCalledTimes(1);
    expect(updateGlobalSettings).toHaveBeenCalledWith({ settingSources: ['project', 'local'] });
    expect(permissionSelect(container).value).toBe('delegate');
  });

  it('saves the real name the person picks', () => {
    const { container } = render(<SessionPermissionRow />);
    fireEvent.change(permissionSelect(container), { target: { value: 'plan' } });
    expect(updateGlobalSettings).toHaveBeenCalledWith({ permissionMode: 'plan' });
  });
});
