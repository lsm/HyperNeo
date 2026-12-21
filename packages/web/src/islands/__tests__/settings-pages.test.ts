import { describe, expect, it } from 'vitest';
import { SETTINGS_PAGES, settingsPageLabel, settingsPageOf } from '../settings-pages.ts';

describe('settingsPageLabel', () => {
  it('names the page a sub-tab belongs to', () => {
    expect(settingsPageOf('devices')).toBe('providers');
    expect(settingsPageOf('coding-pack')).toBe('skills');
    expect(settingsPageLabel('devices')).toBe('Connections & Services');
    expect(settingsPageLabel('coding-pack')).toBe('Capabilities');
    expect(settingsPageLabel('neo')).toBe('Neo');
  });
});

describe('SETTINGS_PAGES', () => {
  it('gives every page its own icon', () => {
    const icons = SETTINGS_PAGES.map((page) => page.icon);
    expect(new Set(icons).size).toBe(icons.length);
  });
});
