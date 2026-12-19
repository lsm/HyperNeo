import type {
  CustomEndpointConfig,
  CustomEndpointType,
  CustomEndpointModelCapabilities,
} from '@hyperneo/shared';

export interface CustomEndpointPreset {
  key: string;
  label: string;
  logo?: string;
  description: string;
  template: Omit<CustomEndpointConfig, 'models'> & {
    models?: CustomEndpointConfig['models'];
  };
  defaultModelCapabilities?: Partial<CustomEndpointModelCapabilities>;
}

const TYPE_OPENAI: CustomEndpointType = 'openai-chat';
const TYPE_OLLAMA: CustomEndpointType = 'ollama-native';
const TYPE_ANTHROPIC: CustomEndpointType = 'anthropic-messages';

export const CUSTOM_ENDPOINT_PRESETS: CustomEndpointPreset[] = [
  {
    key: 'ollama',
    label: 'Ollama server',
    logo: 'ollama',
    description: 'Ollama on another computer',
    template: {
      id: 'ollama-local',
      type: TYPE_OLLAMA,
      name: 'Ollama (local)',
      baseUrl: 'http://localhost:11434',
    },
    defaultModelCapabilities: {
      thinking: false,
      caching: false,
      vision: false,
      toolUse: true,
    },
  },
  {
    key: 'lmstudio',
    label: 'LM Studio',
    description: 'Models on this computer',
    template: {
      id: 'lmstudio',
      type: TYPE_OPENAI,
      name: 'LM Studio',
      baseUrl: 'http://localhost:1234/v1',
    },
  },
  {
    key: 'litellm',
    label: 'LiteLLM',
    description: 'Your LiteLLM proxy',
    template: {
      id: 'litellm',
      type: TYPE_OPENAI,
      name: 'LiteLLM',
      baseUrl: '',
    },
    defaultModelCapabilities: {
      streamUsage: true,
    },
  },
  {
    key: 'blank',
    label: 'OpenAI-compatible server',
    logo: 'anthropic-codex',
    description: 'Any Chat Completions address',
    template: {
      id: 'custom',
      type: TYPE_OPENAI,
      name: 'Custom Endpoint',
      baseUrl: '',
    },
  },
  {
    key: 'anthropic-shim',
    label: 'Anthropic-compatible server',
    logo: 'anthropic',
    description: 'Any Messages API address',
    template: {
      id: 'anthropic-shim',
      type: TYPE_ANTHROPIC,
      name: 'Anthropic Proxy',
      baseUrl: '',
    },
  },
];
