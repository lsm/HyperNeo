import type { AnthropicErrorType } from '../shared/error-envelope.js';
export type { AnthropicErrorType } from '../shared/error-envelope.js';

export type AnthropicContentBlockText = {
  type: 'text';
  text: string;
};

export type AnthropicContentBlockToolUse = {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
};

export type AnthropicContentBlockToolResult = {
  type: 'tool_result';
  tool_use_id: string;
  content: string | Array<{ type: 'text'; text: string } | AnthropicContentBlockImage>;
};

export type AnthropicContentBlockImage =
  | {
      type: 'image';
      source: {
        type: 'base64';
        media_type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
        data: string;
      };
    }
  | {
      type: 'image';
      source: {
        type: 'url';
        url: string;
      };
    };

export type AnthropicContentBlock =
  | AnthropicContentBlockText
  | AnthropicContentBlockToolUse
  | AnthropicContentBlockToolResult
  | AnthropicContentBlockImage;

export type AnthropicMessage = {
  role: 'user' | 'assistant';
  content: string | AnthropicContentBlock[];
};

export type AnthropicTool = {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
};

export type ToolChoice =
  { type: 'auto' } | { type: 'none' } | { type: 'any' } | { type: 'tool'; name: string };

export type AnthropicRequest = {
  model: string;
  messages: AnthropicMessage[];
  system?: string | Array<{ type: 'text'; text: string }>;
  tools?: AnthropicTool[];
  max_tokens?: number;
  stream?: boolean;
  tool_choice?: ToolChoice;
  thinking?:
    | { type: 'enabled'; budget_tokens: number }
    | { type: 'adaptive' }
    | { type: 'disabled' };
};

export { extractSystemText } from '../shared/system-text.js';

function sseEvent(type: string, fields: object = {}): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
}

export function messageStartSSE(
  messageId: string,
  model: string,
  inputTokens: number,
  modelContextWindow?: number | null
): string {
  return sseEvent('message_start', {
    message: {
      id: messageId,
      type: 'message',
      role: 'assistant',
      content: [],
      model,
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: inputTokens,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        model_context_window: modelContextWindow ?? null,
      },
    },
  });
}

function blockStartSSE(index: number, content_block: object): string {
  return sseEvent('content_block_start', { index, content_block });
}

function blockDeltaSSE(index: number, delta: object): string {
  return sseEvent('content_block_delta', { index, delta });
}

export const contentBlockStartTextSSE = (index: number): string =>
  blockStartSSE(index, { type: 'text', text: '' });

export const contentBlockStartToolUseSSE = (
  index: number,
  toolUseId: string,
  name: string
): string => blockStartSSE(index, { type: 'tool_use', id: toolUseId, name, input: {} });

export const contentBlockStartThinkingSSE = (index: number): string =>
  blockStartSSE(index, { type: 'thinking', thinking: '' });

export const thinkingDeltaSSE = (index: number, thinking: string): string =>
  blockDeltaSSE(index, { type: 'thinking_delta', thinking });

export const textDeltaSSE = (index: number, text: string): string =>
  blockDeltaSSE(index, { type: 'text_delta', text });

export const inputJsonDeltaSSE = (index: number, partialJson: string): string =>
  blockDeltaSSE(index, { type: 'input_json_delta', partial_json: partialJson });

export const contentBlockStopSSE = (index: number): string =>
  sseEvent('content_block_stop', { index });

export type MessageDeltaUsage = {
  outputTokens: number;
  inputTokens?: number | null;
  cacheCreationInputTokens?: number | null;
  cacheReadInputTokens?: number | null;
  modelContextWindow?: number | null;
  thinkingTokens?: number | null;
};

export function messageDeltaSSE(
  stopReason: 'end_turn' | 'tool_use' | 'max_tokens',
  usage: MessageDeltaUsage
): string {
  return sseEvent('message_delta', {
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: {
      input_tokens: usage.inputTokens ?? null,
      output_tokens: usage.outputTokens,
      cache_creation_input_tokens: usage.cacheCreationInputTokens ?? null,
      cache_read_input_tokens: usage.cacheReadInputTokens ?? null,
      model_context_window: usage.modelContextWindow ?? null,
      thinking_tokens: usage.thinkingTokens ?? null,
    },
  });
}

export const messageStopSSE = (): string => sseEvent('message_stop');

export const errorSSE = (errorType: AnthropicErrorType, message: string): string =>
  sseEvent('error', { error: { type: errorType, message } });
