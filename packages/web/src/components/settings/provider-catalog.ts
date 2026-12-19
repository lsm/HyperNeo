export interface BuiltInProviderPreset {
  providerId: string;
  displayName: string;
  authType: 'api_key' | 'oauth' | 'none';
  description: string;
  keyUrl?: string;
  signIn?: { label: string; hint: string };
  setup?: string;
}

export const BUILT_IN_PROVIDERS: BuiltInProviderPreset[] = [
  {
    providerId: 'anthropic',
    displayName: 'Anthropic',
    authType: 'api_key',
    description: 'Claude subscription or API key',
    keyUrl: 'https://platform.claude.com/settings/keys',
    signIn: {
      label: 'Sign in with Claude',
      hint: 'Use the Claude Pro, Max or Team plan you already pay for.',
    },
  },
  {
    providerId: 'anthropic-codex',
    displayName: 'OpenAI Codex',
    authType: 'oauth',
    description: 'ChatGPT subscription',
    signIn: {
      label: 'Sign in with ChatGPT',
      hint: 'Use the GPT models in the ChatGPT plan you already pay for.',
    },
  },
  {
    providerId: 'anthropic-copilot',
    displayName: 'GitHub Copilot',
    authType: 'oauth',
    description: 'Copilot subscription',
    signIn: {
      label: 'Sign in with GitHub',
      hint: 'Use the models in your GitHub Copilot plan.',
    },
  },
  {
    providerId: 'openrouter',
    displayName: 'OpenRouter',
    authType: 'api_key',
    description: 'Hundreds of models, one key',
    keyUrl: 'https://openrouter.ai/settings/keys',
  },
  {
    providerId: 'kimi',
    displayName: 'Kimi',
    authType: 'api_key',
    description: 'Moonshot AI models',
  },
  {
    providerId: 'glm',
    displayName: 'Z.ai',
    authType: 'api_key',
    description: 'GLM models',
    keyUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
  },
  {
    providerId: 'command-code',
    displayName: 'Command Code',
    authType: 'api_key',
    description: 'Open and closed models. The Go plan has no API access',
    keyUrl: 'https://commandcode.ai/settings/keys',
  },
  {
    providerId: 'deepseek',
    displayName: 'DeepSeek',
    authType: 'api_key',
    description: 'DeepSeek models',
    keyUrl: 'https://platform.deepseek.com/api_keys',
  },
  {
    providerId: 'minimax',
    displayName: 'MiniMax',
    authType: 'api_key',
    description: 'MiniMax models',
    keyUrl: 'https://platform.minimax.io/user-center/basic-information/interface-key',
  },
  {
    providerId: 'opencode',
    displayName: 'OpenCode Go',
    authType: 'api_key',
    description: 'Open coding models, flat price',
    keyUrl: 'https://opencode.ai/auth',
  },
  {
    providerId: 'ollama-cloud',
    displayName: 'Ollama Cloud',
    authType: 'api_key',
    description: 'Open models hosted by Ollama',
    keyUrl: 'https://ollama.com/settings/keys',
  },
  {
    providerId: 'ollama',
    displayName: 'Ollama',
    authType: 'none',
    description: 'Models on this computer',
    setup: 'Start Ollama on this computer first. HyperNeo finds its models on its own.',
  },
];

export const KIMI_REGIONS = {
  china: {
    label: 'China (api.kimi.com)',
    keyUrl: 'https://www.kimi.com/code/console',
  },
  global: {
    label: 'Global (api.moonshot.ai)',
    keyUrl: 'https://platform.moonshot.ai/console/api-keys',
  },
} as const;

export type KimiRegion = keyof typeof KIMI_REGIONS;

export function matchesQuery(query: string, ...texts: string[]): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const haystack = texts.join(' ').toLowerCase();
  return words.every((word) => haystack.includes(word));
}
