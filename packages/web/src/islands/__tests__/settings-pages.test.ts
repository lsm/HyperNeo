import { describe, expect, it } from 'vitest';
import { SETTINGS_PAGES, settingsPageLabel } from '../settings-pages.ts';

describe('settingsPageLabel', () => {
  it('names the open page', () => {
    expect(settingsPageLabel('tools')).toBe('Tools');
    expect(settingsPageLabel('devices')).toBe('Devices');
    expect(settingsPageLabel('packs')).toBe('Packs');
  });
});

describe('SETTINGS_PAGES', () => {
  it('gives every page its own icon', () => {
    const icons = SETTINGS_PAGES.map((page) => page.icon);
    expect(new Set(icons).size).toBe(icons.length);
  });
});
