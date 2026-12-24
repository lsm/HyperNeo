import type { ModelTier } from '@hyperneo/shared/usage-routing';
import { type NeoLine, type NeoPackPreferenceDeclaration, THIS_MACHINE } from './pack-contract.ts';
import type {
  PreferenceEffortPolicy,
  PreferenceHoldRule,
  PreferenceLineRule,
  PreferenceRoute,
} from './preference-operations.ts';

export type CardLocale = 'en' | 'zh-Hans';
type Words = { zh: boolean; mark: (text: string) => string };

const oneLine = (text: string) => (/\r|\n/.test(text) ? JSON.stringify(text) : text);

export function codeText(value: string): string {
  const text = oneLine(value);
  const fence = '`'.repeat(
    Math.max(0, ...Array.from(text.matchAll(/`+/g), (match) => match[0].length)) + 1
  );
  const pad = /`|^ | $/.test(text) ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

const list = (items: readonly string[], { zh, mark }: Words) =>
  items.length ? items.map(mark).join(zh ? '、' : ', ') : zh ? '无' : 'none';

function lineText(line: NeoLine & { stopAtPercent?: number }, { zh, mark }: Words) {
  const { provider, model, harness, effort, daemon, stopAtPercent: stop } = line;
  const name = zh ? `${mark(provider)} 的 ${mark(model)}` : `${mark(model)} from ${mark(provider)}`;
  const details = [
    ...(harness ? [`${zh ? '工具' : 'on'} ${mark(harness)}`] : []),
    ...(effort ? [zh ? `思考等级 ${mark(effort)}` : `at ${mark(effort)} effort`] : []),
    ...(daemon === THIS_MACHINE ? [zh ? '本机' : 'on this machine'] : []),
    ...(daemon && daemon !== THIS_MACHINE ? [`${zh ? '机器' : 'on machine'} ${mark(daemon)}`] : []),
    ...(stop === undefined ? [] : [zh ? `用量上限 ${stop}%` : `up to ${stop}% usage`]),
  ];
  if (!details.length) return name;
  return zh ? `${name}（${details.join('，')}）` : `${name} ${details.join(' ')}`;
}

function workText(filter: NonNullable<PreferenceLineRule['only']>, words: Words) {
  const { kinds, repos, projects } = filter;
  const places = [
    ...(projects ? [`${words.zh ? '项目' : 'project'} ${list(projects, words)}`] : []),
    ...(repos ? [list(repos, words)] : []),
  ];
  if (words.zh)
    return [
      ...places.map((place) => `${place} 的`),
      kinds ? `${list(kinds, words)} 工作` : '任何工作',
    ].join(kinds ? ' ' : '');
  return [
    `${kinds ? list(kinds, words) : 'any'} work`,
    ...places.map((place) => `in ${place}`),
  ].join(' ');
}

function routeText({ kind, repos, lines }: PreferenceRoute, words: Words) {
  const work = workText({ kinds: [kind], repos }, words);
  const named = lines.map((line) => lineText(line, words));
  return words.zh ? `${work}用 ${named.join('，然后 ')}` : `${work} uses ${named.join(', then ')}`;
}

function lineRuleText(
  { line, only, never, allow, minEffort, maxEffort }: PreferenceLineRule,
  words: Words
) {
  const { zh } = words;
  const limits = [
    ...(allow === undefined
      ? []
      : [allow ? 'allow this model and exclude unlisted models from this provider' : 'exclude']),
    ...(minEffort ? [`minimum effort ${minEffort}`] : []),
    ...(maxEffort ? [`maximum effort ${maxEffort}`] : []),
    ...(only ? [`${zh ? '只用于' : 'only for'} ${workText(only, words)}`] : []),
    ...(never ? [`${zh ? '不用于' : 'never for'} ${workText(never, words)}`] : []),
  ];
  const where = limits.join(zh ? '，' : ', ') || (zh ? '不受限制' : 'anywhere');
  return `${lineText(line, words)} ${where}`;
}

const HELD: Record<PreferenceHoldRule['reason'], { en: string; zh: string }> = {
  network: { en: 'has a network problem', zh: '网络出问题' },
  login: { en: 'needs sign-in', zh: '需要登录' },
  limit: { en: 'reaches a usage limit', zh: '用量到上限' },
  overloaded: { en: 'is overloaded', zh: '过载' },
};

function holdRuleText({ reason, line, action, afterMinutes }: PreferenceHoldRule, words: Words) {
  const move = action === 'move';
  if (words.zh) {
    const when = `${line ? `${lineText(line, words)} ` : '线路'}${HELD[reason].zh}时`;
    return `${when}，${move ? `${afterMinutes} 分钟后告诉 Neo` : '一直等待'}`;
  }
  const then = move ? `tell Neo after ${afterMinutes} minutes` : 'keep waiting';
  return `${then} when ${line ? lineText(line, words) : 'a line'} ${HELD[reason].en}`;
}

function effortPolicyText(
  { default: level, raise, never }: PreferenceEffortPolicy,
  { zh, mark }: Words
) {
  const excluded = never.length ? never.map(mark).join(zh ? '、' : ', ') : '';
  if (zh)
    return [
      `从 ${mark(level)} 开始`,
      raise ? '难或高风险的工作可以调高' : '不调高',
      ...(excluded ? [`不用 ${excluded}`] : []),
    ].join('，');
  return [
    `start at ${mark(level)}`,
    raise ? 'raise for clearly hard or high-stakes work' : 'never raise',
    ...(excluded ? [`never use ${excluded}`] : []),
  ].join(', ');
}

const entries = <T>(value: unknown, text: (entry: T, words: Words) => string, words: Words) =>
  (value as T[]).map((entry) => text(entry, words)).join(words.zh ? '；' : '; ') || list([], words);

export function preferenceValueText(
  type: NeoPackPreferenceDeclaration['type'],
  value: unknown,
  locale: CardLocale,
  mark: Words['mark'] = oneLine
): string {
  const words = { zh: locale === 'zh-Hans', mark };
  switch (type.kind) {
    case 'boolean':
      return words.zh ? (value ? '开启' : '关闭') : value ? 'on' : 'off';
    case 'routes':
      return entries(value, routeText, words);
    case 'modelTiers':
      return entries<ModelTier>(
        value,
        (entry, w) => lineText(entry, w) + ' (' + entry.tier + ')',
        words
      );
    case 'lineRules':
      return entries(value, lineRuleText, words);
    case 'holdRules':
      return entries(value, holdRuleText, words);
    case 'effortPolicy':
      return effortPolicyText(value as PreferenceEffortPolicy, words);
    case 'globs':
    case 'repositories':
      return list(value as string[], words);
    default:
      return value === '' ? (words.zh ? '空' : 'empty') : mark(String(value));
  }
}
