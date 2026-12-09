import type {
  NeoBilingualText,
  NeoSettingCardSubject,
  NeoStatusCode,
} from '@hyperneo/shared/types/neo-ask';
import type { LanguageSetting } from '@hyperneo/shared/types/settings';
import type { z } from 'zod';
import type { NeoQuestionDraft } from '../../storage/repositories/neo-ask-todo-repository.ts';
import { choiceCard } from './human-card.ts';
import type { NeoPack, NeoSystemCard, NeoSystemCardCodes } from './pack-contract.ts';
import type { PackPreferenceInput } from './preference-operations.ts';
import { type CardLocale, codeText, preferenceValueText } from './preference-value-text.ts';

export const NEO_SETTING_PROPOSAL = 'setting-proposal';

type Input = z.infer<typeof PackPreferenceInput>;
type Card = { text: string; options: string[] };

function markdown(text: string): string {
  return text
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/[\\`*_[\]{}()#+.!|<>]/g, '\\$&');
}

function proposalLocale(language: LanguageSetting | undefined): CardLocale {
  return language === 'en' || language === 'zh-Hans'
    ? language
    : Intl.DateTimeFormat().resolvedOptions().locale.startsWith('zh')
      ? 'zh-Hans'
      : 'en';
}

function settingCard(
  render: (locale: CardLocale) => Card,
  language: LanguageSetting | undefined
): NeoQuestionDraft & { subject: NeoSettingCardSubject } {
  const en = render('en');
  const zh = render('zh-Hans');
  const { text, options } = proposalLocale(language) === 'en' ? en : zh;
  return {
    ...choiceCard(text, options),
    cause: NEO_SETTING_PROPOSAL,
    subject: {
      text: { en: en.text, zh: zh.text },
      options: en.options.map((option, index) => ({ en: option, zh: zh.options[index] })),
    },
  };
}

export const repeatsSettingOption = ({ options }: NeoSettingCardSubject) =>
  (['en', 'zh'] as const).some(
    (locale) => new Set(options.map((option) => option[locale])).size !== options.length
  );

const settingCode = ({ en, zh }: NeoBilingualText): NeoStatusCode => ({
  code: 'question.setting',
  params: { en, zh },
});

export function neoSettingProposalCodes({
  subject,
  text,
  options,
}: NeoSystemCard): NeoSystemCardCodes {
  if (!subject || !('options' in subject)) return {};
  const shows = (locale: 'en' | 'zh') =>
    options?.join('\n') === subject.options.map((option) => option[locale]).join('\n');
  return {
    ...(text === subject.text.en || text === subject.text.zh
      ? { textCodes: [settingCode(subject.text)] }
      : {}),
    ...(shows('en') || shows('zh') ? { optionCodes: subject.options.map(settingCode) } : {}),
  };
}

function describeInput(input: Input, packs: readonly NeoPack[], locale: CardLocale) {
  const declaration = packs.find((pack) => pack.id === input.pack)!.preferences![input.key];
  const valueKey = Array.isArray(input.value) ? JSON.stringify(input.value) : String(input.value);
  const label = Object.hasOwn(declaration.valueLabels, valueKey)
    ? declaration.valueLabels[valueKey][locale]
    : undefined;
  const value = label ?? preferenceValueText(declaration.type, input.value, locale);
  return {
    declaration,
    label,
    value,
    description: declaration.valueDescriptions?.[valueKey]?.[locale] ?? value,
  };
}

const EVERYWHERE = {
  global: { en: '', 'zh-Hans': '' },
  repo: { en: ' for all repositories', 'zh-Hans': '所有仓库的' },
  project: { en: ' for all projects', 'zh-Hans': '所有项目的' },
};

function scopeText(
  { kind, key }: Input['scope'],
  declared: keyof typeof EVERYWHERE,
  locale: CardLocale
) {
  if (kind === 'global') return EVERYWHERE[declared][locale];
  const project = kind === 'project';
  return locale === 'en'
    ? ` for ${project ? 'project ' : ''}${codeText(key)}`
    : `${project ? '项目' : ''} ${codeText(key)} 的`;
}

function changeSentence(input: Input, packs: readonly NeoPack[], locale: CardLocale) {
  const { declaration, label } = describeInput(input, packs, locale);
  const scope = scopeText(input.scope, declaration.scope, locale);
  const name = markdown(declaration.label[locale]);
  const literal = preferenceValueText(declaration.type, input.value, locale, codeText);
  return locale === 'en'
    ? `- Set “${name}”${scope} to ${label ? `“${markdown(label)}”` : literal}.`
    : `- 把${scope}「${name}」设为${label ? `「${markdown(label)}」` : `：${literal}`}。`;
}

export function formatPreferenceProposal(
  values: readonly Input[],
  packs: readonly NeoPack[],
  language: LanguageSetting | undefined
) {
  return settingCard((locale) => {
    const zh = locale === 'zh-Hans';
    const changes = values.map((input) => changeSentence(input, packs, locale));
    return {
      text: `${zh ? '应用这些设置？' : 'Apply these settings?'}\n\n${changes.join('\n')}`,
      options: zh
        ? ['应用这些设置', '保留当前设置']
        : ['Apply these settings', 'Keep current settings'],
    };
  }, language);
}

export function formatPreferenceChoice(
  alternatives: readonly (readonly Input[])[],
  packs: readonly NeoPack[],
  language: LanguageSetting | undefined,
  saved = false,
  continues = false
) {
  return settingCard(
    (locale) => preferenceChoice(alternatives, packs, locale, saved, continues),
    language
  );
}

function preferenceChoice(
  alternatives: readonly (readonly Input[])[],
  packs: readonly NeoPack[],
  locale: CardLocale,
  saved: boolean,
  continues: boolean
): Card {
  const zh = locale === 'zh-Hans';
  const options = alternatives.map((values) =>
    values.map((input) => describeInput(input, packs, locale).value).join('; ')
  );
  const keys = new Set(alternatives.flat().map(({ pack, key }) => `${pack}\0${key}`));
  const first = describeInput(alternatives[0][0], packs, locale).declaration;
  const title =
    keys.size === 1
      ? (first.question?.[locale] ?? first.label[locale])
      : zh
        ? '选择一项设置？'
        : 'Choose one of these settings?';
  const scopes = new Map(
    alternatives
      .flat()
      .filter(({ scope }) => scope.kind !== 'global')
      .map(({ scope }) => [`${scope.kind}\0${scope.key}`, scope])
  );
  const targets = [...scopes.values()].map(({ kind, key }) =>
    kind === 'project'
      ? `${zh ? '项目：' : 'Project: '}${markdown(key)}`
      : `${zh ? '仓库：' : 'Repository: '}${markdown(key)}`
  );
  const lines = alternatives.map((values, index) => {
    const description = values
      .map((input) => {
        const { declaration, description } = describeInput(input, packs, locale);
        return keys.size === 1 ? description : `${declaration.label[locale]}: ${description}`;
      })
      .join('; ');
    return description === options[index]
      ? `- ${markdown(options[index])}`
      : `- ${markdown(options[index])}: ${markdown(description)}`;
  });
  return {
    text: [
      title,
      ...targets,
      lines.join('\n'),
      ...(!saved
        ? [
            continues
              ? zh
                ? '回答之前，工作将继续使用默认设置。'
                : 'Work continues using the default until you answer.'
              : zh
                ? '回答之前，将使用默认设置。'
                : 'The default applies until you answer.',
          ]
        : []),
    ].join('\n\n'),
    options: [
      ...options,
      saved
        ? zh
          ? '保留当前设置'
          : 'Keep current settings'
        : zh
          ? '暂时使用默认设置'
          : 'Use the default for now',
    ],
  };
}
