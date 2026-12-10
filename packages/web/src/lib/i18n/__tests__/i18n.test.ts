import { afterEach, describe, expect, it, vi } from 'vitest';
import { en } from '../en.ts';
import { applyLanguage, locale, systemLocale, t } from '../index.ts';
import { zhHans } from '../zh-Hans.ts';

afterEach(() => {
  locale.value = 'en';
});

describe('i18n', () => {
  it('describes fast replies without the old session names', () => {
    for (const language of [en, zhHans]) {
      expect(language['dual.description']).toContain('Neo');
      expect(language['dual.description']).not.toMatch(/Convo|Front|双模型/);
    }
  });
  it('has a non-empty Simplified Chinese value for every English key', () => {
    expect(Object.keys(zhHans).sort()).toEqual(Object.keys(en).sort());
    for (const value of Object.values(zhHans)) expect(value.trim()).not.toBe('');
  });

  it('picks zh-Hans only when the first browser language is Chinese', () => {
    expect(systemLocale(['zh-CN', 'en'])).toBe('zh-Hans');
    expect(systemLocale(['zh-Hant-TW'])).toBe('zh-Hans');
    expect(systemLocale(['en-US', 'zh-CN'])).toBe('en');
    expect(systemLocale([])).toBe('en');
  });

  it.each([
    ['no navigator', undefined],
    ['a navigator without languages', {}],
  ])('loads in English with %s', async (_name, value) => {
    vi.stubGlobal('navigator', value);
    vi.resetModules();
    try {
      expect((await import('../index.ts')).locale.value).toBe('en');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('interpolates named parameters in the current locale', () => {
    expect(t('todo.openTitle', { title: 'Fix login' })).toBe('Open Fix login');
    locale.value = 'zh-Hans';
    expect(t('todo.openTitle', { title: 'Fix login' })).toBe('打开 Fix login');
    expect(t('todo.doneWhen')).toBe('做完 = {doneWhen}');
  });

  it('lets the saved language win over the browser, and system follow the browser', () => {
    applyLanguage('zh-Hans');
    expect(locale.value).toBe('zh-Hans');
    applyLanguage('en');
    expect(locale.value).toBe('en');
    locale.value = 'zh-Hans';
    applyLanguage('system');
    expect(locale.value).toBe(systemLocale(navigator.languages));
    locale.value = 'zh-Hans';
    applyLanguage(undefined);
    expect(locale.value).toBe(systemLocale(navigator.languages));
  });
});
