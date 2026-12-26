import type { ModelInfo } from '../models.ts';
import { parseThinking, supportedThinking, toNative } from '../thinking.ts';
import { THINKING_OPTIONS, type Thinking } from '../types.ts';
import type { SessionToolChoiceKey } from './session-tool-choice.ts';

export type OxapSkill = { name: string; description: string; enabled: boolean };
export type OxapPartialCatalog = { reason?: string };
export type OxapChoiceCatalog = Partial<
  Record<
    'tool' | 'skill',
    {
      scope: 'session' | 'run';
      degradedFeature?: string;
      entries: { key: SessionToolChoiceKey; names: string[] }[];
    }
  >
>;

export type OxapInitDetails = {
  client: string;
  version: string;
  contextWindow?: number;
  toolsPartial?: OxapPartialCatalog;
  skills?: OxapSkill[];
  skillsPartial?: OxapPartialCatalog;
  choices?: OxapChoiceCatalog;
};

export type OxapHarness = {
  label: string;
  adapter: string;
  providers: readonly string[];
  thinking: boolean;
  settings: readonly string[];
  environment: readonly string[];
  key?: string;
  approvalPolicy?: string;
  entry: (
    settings: Readonly<Record<string, string>>,
    environment: readonly string[],
    stateDirectory: string
  ) => Record<string, unknown>;
  nativeId: (link: string) => string | undefined;
};

export function oxapCompactCommand(text: string, hasImages: boolean) {
  const command = text.trim();
  if (!/^\/compact(?:\s|$)/i.test(command)) return;
  return !hasImages && command.toLowerCase() === '/compact'
    ? { accepted: true as const }
    : {
        accepted: false as const,
        reason: 'Codex accepts /compact without instructions or attachments.',
      };
}

const CODEX_APPROVAL_POLICY = 'on-request';
const DEEPSEEK_SESSION_PREFIX = 'deepseek://sessions/';
export const OPENCODE_DSH_OVERLAY = 'opencode-go.dsh.json';

function deepSeekNativeId(link: string): string | undefined {
  return link.startsWith(DEEPSEEK_SESSION_PREFIX)
    ? link.slice(DEEPSEEK_SESSION_PREFIX.length)
    : undefined;
}

const ACP_SESSION_PREFIX = 'acp://sessions/';
export const COPILOT_ADAPTER_PREFIX = 'anthropic-copilot:';

function percentEncode(value: string): string {
  return Array.from(new TextEncoder().encode(value), (byte) => {
    const char = String.fromCharCode(byte);
    return /[A-Za-z0-9._~-]/.test(char)
      ? char
      : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }).join('');
}

function acpNativeId(link: string): string | undefined {
  if (!link.startsWith(ACP_SESSION_PREFIX)) return undefined;
  const encoded = link.slice(ACP_SESSION_PREFIX.length);
  if (!/^(?:[A-Za-z0-9._~-]|%[0-9A-F]{2})+$/.test(encoded)) return undefined;
  try {
    const id = decodeURIComponent(encoded);
    return percentEncode(id) === encoded ? id : undefined;
  } catch {
    return undefined;
  }
}

export function copilotAdapter(model: string): string {
  return `${COPILOT_ADAPTER_PREFIX}${percentEncode(model)}`;
}

export function oxapModelProvider(settings: Readonly<Record<string, string>>): string | undefined {
  const value = settings.model_provider;
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

export const OXAP_HARNESSES = {
  'oxap-codex': {
    label: 'OXAP Codex',
    adapter: 'codex',
    providers: ['anthropic-codex'],
    thinking: true,
    settings: ['executable'],
    environment: ['HOME', 'CODEX_HOME'],
    approvalPolicy: CODEX_APPROVAL_POLICY,
    entry: (settings: Readonly<Record<string, string>>, environment: readonly string[]) => ({
      type: 'codex',
      executable: settings.executable,
      environment,
      any_directory: true,
      approval_policy: CODEX_APPROVAL_POLICY,
      sandbox: 'workspace-write',
    }),
    nativeId: (link: string) => /^codex:\/\/threads\/([a-zA-Z0-9._~-]+)$/.exec(link)?.[1],
  },
  'oxap-deepseek': {
    label: 'OXAP DeepSeek',
    adapter: 'deepseek',
    providers: ['deepseek'],
    thinking: true,
    settings: ['executable'],
    environment: ['HOME', 'PATH', 'DSH_HOME'],
    key: 'DEEPSEEK_API_KEY',
    entry: (settings: Readonly<Record<string, string>>, environment: readonly string[]) => ({
      type: 'deepseek',
      executable: settings.executable,
      args: ['--profile', 'sdk'],
      environment,
      any_directory: true,
      provider: 'deepseek-official',
      model_provider: oxapModelProvider(settings),
      model: 'deepseek-v4-pro',
    }),
    nativeId: deepSeekNativeId,
  },
  'oxap-opencode-dsh': {
    label: 'OXAP DeepSeek',
    adapter: 'deepseek',
    providers: ['opencode'],
    thinking: true,
    settings: ['executable'],
    environment: ['HOME', 'PATH'],
    key: 'OPENCODE_API_KEY',
    entry: (
      settings: Readonly<Record<string, string>>,
      environment: readonly string[],
      stateDirectory: string
    ) => ({
      type: 'deepseek',
      executable: settings.executable,
      args: ['--profile', 'sdk', '--patch', `${stateDirectory}/${OPENCODE_DSH_OVERLAY}`],
      environment: [...environment, `DSH_HOME=${stateDirectory}/opencode-dsh`],
      any_directory: true,
      provider: 'opencode-go',
      model: 'deepseek-v4-pro',
    }),
    nativeId: deepSeekNativeId,
  },
  'oxap-copilot': {
    label: 'OXAP Copilot',
    adapter: 'acp',
    providers: ['anthropic-copilot'],
    thinking: false,
    settings: ['executable'],
    environment: ['HOME', 'PATH', 'COPILOT_HOME'],
    entry: (settings: Readonly<Record<string, string>>, environment: readonly string[]) => ({
      type: 'acp',
      executable: settings.executable,
      environment,
      any_directory: true,
    }),
    nativeId: acpNativeId,
  },
} as const satisfies Record<string, OxapHarness>;

export type OxapHarnessId = keyof typeof OXAP_HARNESSES;

export function isOxapHarness(harness: unknown): harness is OxapHarnessId {
  return typeof harness === 'string' && Object.hasOwn(OXAP_HARNESSES, harness);
}

export function oxapHarness(harness: OxapHarnessId): OxapHarness {
  return OXAP_HARNESSES[harness];
}

export function oxapHarnessesForProvider(provider: string): OxapHarnessId[] {
  return Object.keys(OXAP_HARNESSES)
    .filter(isOxapHarness)
    .filter((harness) => oxapHarness(harness).providers.includes(provider));
}

export function oxapSupportsImages(harness: OxapHarnessId, model: string | undefined): boolean {
  return (
    harness === 'oxap-deepseek' &&
    (model === 'deepseek-flash' ||
      model === 'deepseek-v4-flash' ||
      model === 'deepseek-v4-flash-vision-exp')
  );
}

export function isOxapModelLocked(
  harness: unknown,
  nativeSessionId: string | null | undefined
): boolean {
  if (!nativeSessionId || !isOxapHarness(harness)) return false;
  const { adapter } = oxapHarness(harness);
  return adapter === 'deepseek' || adapter === 'acp';
}

export const DEEPSEEK_EFFORTS = ['low', 'high', 'max'] as const;

export function deepSeekThinking(level: Thinking) {
  if (level === 'ultra') return 'max';
  if (level === 'medium' || level === 'xhigh') return 'high';
  return level;
}

export function isDeepSeekHarness(harness: unknown) {
  return isOxapHarness(harness) && oxapHarness(harness).adapter === 'deepseek';
}

export function usesDeepSeekThinking(harness: unknown, provider?: string, model?: string) {
  if (isOxapHarness(harness)) return isDeepSeekHarness(harness);
  return provider === 'deepseek' || (provider === 'opencode' && !!model?.startsWith('deepseek-'));
}

export function oxapThinkingOptions(harness: unknown, model: ModelInfo | null | undefined) {
  if (usesDeepSeekThinking(harness, model?.provider, model?.id))
    return THINKING_OPTIONS.filter(
      ({ value }) => value === 'off' || DEEPSEEK_EFFORTS.some((level) => level === value)
    );
  if (!isOxapHarness(harness)) return THINKING_OPTIONS;
  if (harness !== 'oxap-codex') return [];
  return supportedThinking({ harness, publishedEfforts: model?.codexReasoning?.levels }).map(
    (level) => ({ value: level, label: level === 'off' ? 'none' : level })
  );
}

export function oxapCodexReasoning(level: Thinking | undefined): string | undefined {
  const thinking = parseThinking(level);
  return (
    thinking &&
    toNative(thinking, {
      harness: 'oxap-codex',
      reopening: true,
      ...(thinking === 'off' ? { publishedEfforts: ['none'] } : {}),
    })
  );
}

export function oxapCodexDefaultThinking(model: ModelInfo | null | undefined) {
  return oxapThinkingOptions('oxap-codex', model).find(
    ({ label }) => label === model?.codexReasoning?.defaultLevel
  )?.value;
}
