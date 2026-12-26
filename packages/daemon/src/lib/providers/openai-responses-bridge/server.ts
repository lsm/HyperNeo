import {
  fitThinking,
  supportedThinking,
  thinkingBudget,
  thinkingForBudget,
} from '@hyperneo/shared/thinking';
import { sendJsonError } from '../shared/json-error-response.js';
import {
  abortOnDisconnect,
  countTokensResponse,
  probeResponse,
  readMessagesRequest,
  readSseBlocks,
  retryNormalized,
  sseResponse,
  toolChoiceMode,
  upstreamErrorMessage,
  upstreamFailure,
} from '../shared/openai-bridge.js';
import {
  type AnthropicContentBlock,
  type AnthropicContentBlockImage,
  type AnthropicContentBlockToolResult,
  type AnthropicRequest,
  type AnthropicTool,
  type ToolChoice,
  contentBlockStartTextSSE,
  contentBlockStartThinkingSSE,
  contentBlockStartToolUseSSE,
  contentBlockStopSSE,
  errorSSE,
  extractSystemText,
  inputJsonDeltaSSE,
  messageDeltaSSE,
  messageStartSSE,
  messageStopSSE,
  textDeltaSSE,
  thinkingDeltaSSE,
} from '../provider-anthropic-compat/translator.js';
import { getModelContextWindow as getCodexModelContextWindow } from '../codex-models.js';
import {
  anthropicErrorTypeForHttpStatus,
  httpStatusForSymbolicErrorType,
  isProviderErrorCodeOrType,
} from '@hyperneo/shared/provider/error-taxonomy';
import {
  asRecord,
  isJsonContentType,
  normalizeOpenAiUpstreamError,
  readStringField,
  tryParseJsonObject,
} from '../shared/normalize-upstream-error.js';
import { serverFailureMessage } from '../shared/server-failure.js';
import { Logger } from '../../logger.js';
import { createMessagesBridgeServer } from '../anthropic-non-streaming.ts';

const logger = new Logger('openai-responses-bridge-server');

const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_CHATGPT_CODEX_BASE_URL = 'https://chatgpt.com/backend-api/codex';
const DEFAULT_RESPONSE_CONTINUATION_TTL_MS = 5 * 60 * 1000;
const SESSION_ROUTE_PREFIX = '/_hyperneo/session/';

export type OpenAIResponsesBridgeAuth = {
  apiKey: string;
  source: 'api_key' | 'chatgpt_oauth';
  accountId?: string;
  isFedrampAccount?: boolean;
  refreshAuthTokens?: (rejectedAccessToken: string) => Promise<{
    accessToken: string;
    accountId: string;
    isFedrampAccount?: boolean;
  } | null>;
};

export type OpenAIResponsesBridgeModel = {
  id: string;
  display_name: string;
  created_at: string;
  context_window: number;
  max_tokens?: number;
};

export type OpenAIResponsesBridgeServer = {
  port: number;
  baseUrlForSession?(sessionId: string): string;
  setSessionThinkingConfig?(sessionId: string, thinking: AnthropicRequest['thinking']): void;
  setSessionModelConfig?(sessionId: string, aliasModelId: string, realModelId: string): void;
  updateModels?(
    models: readonly OpenAIResponsesBridgeModel[],
    modelAliases?: Record<string, string>
  ): void;
  stop(): void;
};

export type OpenAIResponsesBridgeConfig = {
  auth: OpenAIResponsesBridgeAuth;
  models: OpenAIResponsesBridgeModel[];
  modelAliases?: Record<string, string>;
  openAIBaseUrl?: string;
  continuationTtlMs?: number;
  fetchImpl?: typeof fetch;
};

type ResponsesReasoningItem = {
  type: 'reasoning';
  summary: [];
  encrypted_content: string;
};

type ResponsesInputText = { type: 'input_text'; text: string };
type ResponsesInputImage = {
  type: 'input_image';
  image_url: string;
  detail?: 'low' | 'high' | 'auto' | 'original';
};

type ResponsesInputItem =
  | {
      type: 'message';
      role: 'user' | 'system' | 'developer';
      content: Array<ResponsesInputText | ResponsesInputImage>;
    }
  | {
      type: 'message';
      role: 'assistant';
      content: Array<{ type: 'output_text'; text: string; annotations: unknown[] }>;
    }
  | {
      type: 'function_call';
      call_id: string;
      name: string;
      arguments: string;
      status?: 'completed';
    }
  | {
      type: 'function_call_output';
      call_id: string;
      output: string;
    }
  | ResponsesReasoningItem;

type ResponsesTool = {
  type: 'function';
  name: string;
  description?: string;
  parameters: Record<string, unknown>;
};

type ResponsesRequest = {
  model: string;
  instructions?: string;
  input: ResponsesInputItem[];
  previous_response_id?: string;
  tools?: ResponsesTool[];
  tool_choice?: 'auto' | 'none' | 'required' | { type: 'function'; name: string };
  max_output_tokens?: number;
  store: false;
  stream: true;
  parallel_tool_calls?: false;
  reasoning?: {
    effort: 'none' | 'low' | 'medium' | 'high' | 'xhigh';
    summary?: 'auto' | 'concise' | 'detailed';
  };
  include?: string[];
};

type OpenAIStreamEvent = {
  type?: string;
  response?: Record<string, unknown>;
  delta?: string;
  arguments?: string;
  call_id?: string;
  name?: string;
  item?: Record<string, unknown>;
  error?: { message?: string; type?: string; code?: string };
  sseEvent?: string;
};

type ResolvedResponsesAuth = {
  apiKey: string;
  accountId?: string;
  isFedrampAccount?: boolean;
};

function resolveContextWindow(model: string, configContextWindow?: number): number | undefined {
  return configContextWindow ?? getCodexModelContextWindow(model);
}

function generateMsgId(): string {
  return `msg_${Math.random().toString(36).slice(2, 14)}`;
}

function extractSessionId(req: Request): { sessionId: string; pathname: string } {
  const url = new URL(req.url);
  if (url.pathname.startsWith(SESSION_ROUTE_PREFIX)) {
    const remainder = url.pathname.slice(SESSION_ROUTE_PREFIX.length);
    const slashIndex = remainder.indexOf('/');
    if (slashIndex > 0) {
      const encodedSessionId = remainder.slice(0, slashIndex);
      try {
        return {
          sessionId: decodeURIComponent(encodedSessionId),
          pathname: remainder.slice(slashIndex) || '/',
        };
      } catch {}
    }
  }

  const auth =
    req.headers.get('Authorization') ??
    req.headers.get('authorization') ??
    req.headers.get('x-api-key') ??
    '';
  const token = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7) : auth;
  if (token.startsWith('codex-bridge-')) {
    return { sessionId: token.slice('codex-bridge-'.length), pathname: url.pathname };
  }
  return { sessionId: 'default', pathname: url.pathname };
}

function continuationKey(sessionId: string, callId: string): string {
  return `${sessionId}\u0000${callId}`;
}

function stableStringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function estimateTextTokens(text: string | undefined): number {
  if (!text || text.length === 0) return 0;

  const characterEstimate = Math.ceil(text.length / 4);
  const lexicalPieces = text.match(/[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu)?.length ?? 0;

  return Math.max(1, Math.ceil((characterEstimate + lexicalPieces) / 2));
}

const ESTIMATED_IMAGE_TOKENS = 300;

function estimateResponsesContentTokens(item: ResponsesInputItem): number {
  if (item.type === 'function_call_output') {
    return estimateTextTokens(item.output);
  }
  if (item.type === 'function_call') {
    return estimateTextTokens(item.name) + estimateTextTokens(item.arguments);
  }
  if (item.type === 'reasoning') {
    return estimateTextTokens(item.encrypted_content);
  }
  return item.content.reduce((sum, block) => {
    if (block.type === 'input_image') {
      return sum + ESTIMATED_IMAGE_TOKENS;
    }
    return sum + estimateTextTokens(block.text);
  }, 0);
}

function estimateResponsesInputTokens(items: ResponsesInputItem[]): number {
  const requestOverheadTokens = 3;
  const itemOverheadTokens = 4;
  return (
    requestOverheadTokens +
    items.reduce((sum, item) => sum + itemOverheadTokens + estimateResponsesContentTokens(item), 0)
  );
}

function estimateResponsesToolTokens(tool: ResponsesTool): number {
  const toolOverheadTokens = 8;
  return (
    toolOverheadTokens +
    estimateTextTokens(tool.name) +
    (tool.description ? estimateTextTokens(tool.description) : 0) +
    estimateTextTokens(stableStringify(tool.parameters))
  );
}

function estimateResponsesPayloadTokens(
  body: AnthropicRequest,
  input: ResponsesInputItem[]
): number {
  const instructions = extractSystemText(body.system);
  const tools = toolsToResponsesTools(body.tools);
  const toolsOverheadTokens = tools && tools.length > 0 ? 4 : 0;
  return (
    estimateResponsesInputTokens(input) +
    (instructions ? estimateTextTokens(instructions) : 0) +
    toolsOverheadTokens +
    (tools?.reduce((sum, tool) => sum + estimateResponsesToolTokens(tool), 0) ?? 0)
  );
}

function toolResultContent(content: AnthropicContentBlockToolResult['content']): string {
  if (typeof content === 'string') return content;
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === 'text') {
      parts.push(block.text);
      continue;
    }
    if (block.type === 'image') {
      const source = block.source as { type?: string; media_type?: string; url?: string };
      parts.push(
        `[image: ${source.type === 'url' ? (source.url ?? 'url') : (source.media_type ?? 'unknown')}]`
      );
      continue;
    }
    parts.push(`[Unsupported content block: ${(block as { type?: string }).type ?? 'unknown'}]`);
  }
  return parts.filter(Boolean).join('\n');
}

function appendInputMessage(
  items: ResponsesInputItem[],
  role: 'user' | 'system' | 'developer',
  contentParts: Array<ResponsesInputText | ResponsesInputImage>
): void {
  if (contentParts.length === 0) return;
  const merged: Array<ResponsesInputText | ResponsesInputImage> = [];
  let pendingText: string[] = [];
  const flushText = () => {
    const text = pendingText.filter(Boolean).join('\n\n');
    if (text) {
      merged.push({ type: 'input_text', text });
    }
    pendingText = [];
  };
  for (const part of contentParts) {
    if (part.type === 'input_text') {
      pendingText.push(part.text);
    } else {
      flushText();
      merged.push(part);
    }
  }
  flushText();
  if (merged.length === 0) return;
  items.push({
    type: 'message',
    role,
    content: merged,
  });
}

function appendAssistantMessage(items: ResponsesInputItem[], textParts: string[]): void {
  const text = textParts.filter(Boolean).join('\n\n');
  if (!text) return;
  items.push({
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [] }],
  });
}

function imageBlockToInputImage(block: AnthropicContentBlockImage): ResponsesInputImage {
  if (block.source.type === 'url') {
    return { type: 'input_image', image_url: block.source.url };
  }
  if (block.source.type === 'base64') {
    const dataUrl = `data:${block.source.media_type};base64,${block.source.data}`;
    return { type: 'input_image', image_url: dataUrl };
  }
  throw new Error(
    `Unsupported image source type: ${(block.source as { type?: string }).type ?? 'unknown'}`
  );
}

function appendUserBlocks(items: ResponsesInputItem[], blocks: AnthropicContentBlock[]): void {
  const contentParts: Array<ResponsesInputText | ResponsesInputImage> = [];
  for (const block of blocks) {
    if (block.type === 'text') {
      contentParts.push({ type: 'input_text', text: block.text });
      continue;
    }
    if (block.type === 'image') {
      contentParts.push(imageBlockToInputImage(block));
      continue;
    }
    if (block.type === 'tool_result') {
      const result = block as AnthropicContentBlockToolResult & { is_error?: boolean };
      const output = toolResultContent(result.content);
      appendInputMessage(items, 'user', contentParts);
      contentParts.length = 0;
      items.push({
        type: 'function_call_output',
        call_id: result.tool_use_id,
        output: result.is_error ? `[Tool error]\n${output}` : output,
      });
      continue;
    }
    throw new Error(`Unsupported user content block type: ${block.type}`);
  }
  appendInputMessage(items, 'user', contentParts);
}

function appendAssistantBlocks(items: ResponsesInputItem[], blocks: AnthropicContentBlock[]): void {
  const textParts: string[] = [];
  for (const block of blocks) {
    if (block.type === 'text') {
      textParts.push(block.text);
      continue;
    }
    if (block.type === 'tool_use') {
      appendAssistantMessage(items, textParts.splice(0));
      items.push({
        type: 'function_call',
        call_id: block.id,
        name: block.name,
        arguments: stableStringify(block.input),
        status: 'completed',
      });
    }
  }
  appendAssistantMessage(items, textParts);
}

function latestContinuationInputItems(
  messages: AnthropicRequest['messages']
): ResponsesInputItem[] {
  const last = messages.at(-1);
  if (!last || last.role !== 'user' || typeof last.content === 'string') return [];
  if (!last.content.some((block) => block.type === 'tool_result')) return [];

  const items: ResponsesInputItem[] = [];
  appendUserBlocks(items, last.content);
  return items;
}

function resolveContinuation(
  sessionId: string,
  messages: AnthropicRequest['messages'],
  continuations: { get(key: string): string | undefined }
): { previousResponseId: string; input: ResponsesInputItem[]; callIds: string[] } | undefined {
  const input = latestContinuationInputItems(messages);
  if (input.length === 0) return undefined;

  let previousResponseId: string | undefined;
  const callIds: string[] = [];
  for (const item of input) {
    if (item.type !== 'function_call_output') continue;
    const responseId = continuations.get(continuationKey(sessionId, item.call_id));
    if (!responseId) return undefined;
    callIds.push(item.call_id);
    if (!previousResponseId) previousResponseId = responseId;
    else if (previousResponseId !== responseId) return undefined;
  }

  return previousResponseId ? { previousResponseId, input, callIds } : undefined;
}

export function anthropicMessagesToResponsesInput(
  messages: AnthropicRequest['messages'],
  reasoningItems?: ResponsesReasoningItem[]
): ResponsesInputItem[] {
  const items: ResponsesInputItem[] = [];
  let lastUserIndex = -1;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === 'user') {
      lastUserIndex = i;
    }
  }
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (typeof message.content === 'string') {
      if (message.role === 'assistant') {
        appendAssistantMessage(items, [message.content]);
      } else {
        if (reasoningItems && reasoningItems.length > 0 && i === lastUserIndex) {
          items.push(...reasoningItems);
        }
        appendInputMessage(items, 'user', [{ type: 'input_text', text: message.content }]);
      }
      continue;
    }
    if (message.role === 'assistant') {
      appendAssistantBlocks(items, message.content);
    } else {
      if (reasoningItems && reasoningItems.length > 0 && i === lastUserIndex) {
        items.push(...reasoningItems);
      }
      appendUserBlocks(items, message.content);
    }
  }
  return items;
}

function toolsToResponsesTools(tools: AnthropicTool[] | undefined): ResponsesTool[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    type: 'function',
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    parameters: tool.input_schema,
  }));
}

function toolChoiceToResponsesToolChoice(
  toolChoice: ToolChoice | undefined
): ResponsesRequest['tool_choice'] {
  if (!toolChoice) return undefined;
  if (toolChoice.type === 'tool') return { type: 'function', name: toolChoice.name };
  return toolChoiceMode(toolChoice.type);
}

function mapThinkingToReasoningEffort(
  thinking: AnthropicRequest['thinking'],
  model?: string
): ResponsesRequest['reasoning'] {
  if (thinking?.type === 'disabled') return { effort: model?.endsWith('-codex') ? 'low' : 'none' };
  if (!thinking || thinking.type !== 'enabled') return undefined;
  const tokens = thinking.budget_tokens;
  const level =
    thinkingForBudget(tokens) ??
    (['low', 'medium', 'high'] as const).find((step) => tokens <= thinkingBudget(step)) ??
    'xhigh';
  const effort = fitThinking(
    level,
    supportedThinking({ bridge: 'openai-responses', model }),
    'down'
  );
  return effort && { effort, summary: 'auto' };
}

function buildResponsesRequest(
  body: AnthropicRequest,
  model: string,
  continuation?: { previousResponseId: string; input: ResponsesInputItem[] },
  options: {
    includeMaxOutputTokens?: boolean;
    includeParallelToolCalls?: boolean;
    isChatgptOAuth?: boolean;
  } = {},
  reasoningItems?: ResponsesReasoningItem[]
): ResponsesRequest {
  const instructions = extractSystemText(body.system) || undefined;
  const tools = toolsToResponsesTools(body.tools);
  const tool_choice = toolChoiceToResponsesToolChoice(body.tool_choice);
  const includeMaxOutputTokens = options.includeMaxOutputTokens ?? true;
  const includeParallelToolCalls = options.includeParallelToolCalls ?? true;
  const reasoning = mapThinkingToReasoningEffort(body.thinking, model);
  return {
    model,
    ...(instructions ? { instructions } : {}),
    input: continuation?.input ?? anthropicMessagesToResponsesInput(body.messages, reasoningItems),
    ...(continuation ? { previous_response_id: continuation.previousResponseId } : {}),
    ...(tools ? { tools } : {}),
    ...(tool_choice ? { tool_choice } : {}),
    ...(includeMaxOutputTokens && typeof body.max_tokens === 'number'
      ? { max_output_tokens: body.max_tokens }
      : {}),
    store: false,
    stream: true,
    ...(includeParallelToolCalls ? { parallel_tool_calls: false } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(reasoning || (reasoningItems && reasoningItems.length > 0)
      ? {
          include: [
            'reasoning.encrypted_content',
            ...(options.isChatgptOAuth ? [] : ['reasoning.summary_text']),
          ],
        }
      : {}),
  };
}

function defaultBaseUrlForAuth(auth: OpenAIResponsesBridgeAuth): string {
  return auth.source === 'chatgpt_oauth' ? DEFAULT_CHATGPT_CODEX_BASE_URL : DEFAULT_OPENAI_BASE_URL;
}

function buildOpenAIHeaders(
  auth: OpenAIResponsesBridgeAuth,
  resolvedAuth?: ResolvedResponsesAuth
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${resolvedAuth?.apiKey ?? auth.apiKey}`,
    'Content-Type': 'application/json',
  };
  if (auth.source === 'chatgpt_oauth') {
    const accountId = resolvedAuth?.accountId ?? auth.accountId;
    if (accountId) {
      headers['ChatGPT-Account-ID'] = accountId;
    }
    if (resolvedAuth?.isFedrampAccount ?? auth.isFedrampAccount) {
      headers['X-OpenAI-Fedramp'] = 'true';
    }
  }
  return headers;
}

async function refreshOpenAIResponsesAuth(
  auth: OpenAIResponsesBridgeAuth,
  rejectedAccessToken: string
): Promise<ResolvedResponsesAuth | null> {
  if (auth.source !== 'chatgpt_oauth' || !auth.refreshAuthTokens) return null;
  const refreshed = await auth.refreshAuthTokens(rejectedAccessToken);
  if (!refreshed) return null;
  return {
    apiKey: refreshed.accessToken,
    accountId: refreshed.accountId,
    isFedrampAccount: refreshed.isFedrampAccount,
  };
}

function readFirstUsageNumber(
  record: Record<string, unknown> | undefined,
  keys: string[]
): number | null {
  for (const key of keys) {
    const value = record?.[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

function responseUsage(response: Record<string, unknown> | undefined): {
  inputTokens?: number | null;
  outputTokens: number;
  reasoningTokens?: number | null;
} {
  const usage = asRecord(response?.usage);
  return {
    inputTokens: readFirstUsageNumber(usage, ['input_tokens', 'prompt_tokens', 'inputTokens']),
    outputTokens:
      readFirstUsageNumber(usage, ['output_tokens', 'completion_tokens', 'outputTokens']) ?? 0,
    reasoningTokens: readFirstUsageNumber(asRecord(usage?.output_tokens_details), [
      'reasoning_tokens',
    ]),
  };
}

function streamErrorMessage(event: OpenAIStreamEvent): string {
  if (typeof event.error?.message === 'string') return event.error.message;
  const message = asRecord(event.response?.error)?.message;
  return typeof message === 'string' ? message : 'OpenAI Responses API error';
}

function isJsonErrorBody(text: string): boolean {
  const parsed = tryParseJsonObject(text);
  if (!parsed) return false;
  if (parsed.error != null || parsed.detail != null) return true;
  return (
    isProviderErrorCodeOrType(parsed.type) ||
    isProviderErrorCodeOrType(parsed.code) ||
    isProviderErrorCodeOrType(parsed.status)
  );
}

function readEmbeddedErrorStatus(text: string): number | undefined {
  const parsed = tryParseJsonObject(text);
  if (!parsed) return undefined;
  const error = asRecord(parsed.error);
  for (const candidate of [error?.status, parsed.status, error?.code, parsed.code]) {
    const status =
      typeof candidate === 'number'
        ? Math.trunc(candidate)
        : typeof candidate === 'string' && /^\d{3}$/.test(candidate)
          ? Number(candidate)
          : 0;
    if (status >= 400 && status < 600) return status;
  }
  for (const candidate of [error?.type, error?.code, parsed.type, parsed.code]) {
    const status = httpStatusForSymbolicErrorType(
      typeof candidate === 'string' ? candidate : undefined
    );
    if (status !== undefined) return status;
  }
  return undefined;
}

function countBy<T>(arr: T[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of arr) {
    const key = String(item);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function summarizeResponsesRequestFor4xx(body: ResponsesRequest): Record<string, unknown> {
  const input = body.input.map((item) => {
    if (item.type === 'function_call_output') {
      return {
        type: item.type,
        call_id: item.call_id,
        outputType: typeof item.output === 'string' ? 'string' : typeof item.output,
      };
    }
    if (item.type === 'function_call') {
      return {
        type: item.type,
        call_id: item.call_id,
        name: item.name,
        hasStatus: item.status !== undefined,
      };
    }
    if (item.type === 'reasoning') {
      return {
        type: item.type,
        encryptedContentLength: item.encrypted_content.length,
      };
    }
    return {
      type: item.type,
      role: item.role,
      contentBlockTypeCounts: countBy(item.content.map((block) => block.type)),
    };
  });
  return {
    model: body.model,
    inputItemCount: body.input.length,
    inputItemTypeCounts: countBy(body.input.map((i) => i.type)),
    input,
    ...(body.previous_response_id ? { previous_response_id: body.previous_response_id } : {}),
    ...(body.reasoning ? { reasoning: body.reasoning } : {}),
    ...(body.include ? { include: body.include } : {}),
    ...(body.tools ? { toolCount: body.tools.length } : {}),
  };
}

function logUpstream4xx(status: number, requestBody: ResponsesRequest, errorText: string): void {
  if (status < 400 || status >= 500) return;

  if (status === 429 || status === 401 || status === 403) {
    logger.warn(`openai-responses: upstream rejected (HTTP ${status}): ${errorText.slice(0, 300)}`);
    return;
  }

  const summary = summarizeResponsesRequestFor4xx(requestBody);
  const summaryJson = JSON.stringify(summary).slice(0, 1000);
  logger.warn(
    `openai-responses: upstream rejected request (HTTP ${status}): ${errorText.slice(0, 500)} | requestBodySummary=${summaryJson}`
  );
}

function parseSSEBlock(block: string): OpenAIStreamEvent | null {
  let eventType = '';
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith('event:')) {
      eventType = line.slice('event:'.length).trim();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice('data:'.length).trimStart());
    }
  }
  const data = dataLines.join('\n');
  if (!data || data === '[DONE]') return null;
  const parsed = tryParseJsonObject(data);
  if (!parsed) return null;
  return {
    type: eventType || (parsed.type as string | undefined),
    ...parsed,
    ...(eventType ? { sseEvent: eventType } : {}),
  };
}

async function* readOpenAIStream(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<OpenAIStreamEvent> {
  const reader = body.getReader();
  for await (const block of readSseBlocks(() => reader.read())) {
    const event = parseSSEBlock(block);
    if (event) yield event;
  }
}

type PendingFunctionCall = {
  callId: string;
  name: string;
  argumentsText: string;
};

function functionCall(source: Record<string, unknown> | undefined): PendingFunctionCall | null {
  if (typeof source?.call_id !== 'string' || typeof source.name !== 'string') return null;
  return {
    callId: source.call_id,
    name: source.name,
    argumentsText: typeof source.arguments === 'string' ? source.arguments : '{}',
  };
}

function functionCallFromEvent(event: OpenAIStreamEvent): PendingFunctionCall | null {
  if (event.type === 'response.function_call_arguments.done') return functionCall(event);
  if (event.type !== 'response.output_item.done' || event.item?.type !== 'function_call') {
    return null;
  }
  return functionCall(event.item);
}

function isControllerInvalidStateError(err: unknown): boolean {
  return (
    err instanceof TypeError &&
    ((err as { code?: string }).code === 'ERR_INVALID_STATE' ||
      err.message.includes('Controller is already closed'))
  );
}

async function streamResponsesToAnthropic({
  openAIResponse,
  controller,
  model,
  estimatedInputTokens,
  onFunctionCallResponse,
  onReasoningItems,
  onProductive,
  modelContextWindow,
  abortSignal,
}: {
  openAIResponse: Response;
  controller: ReadableStreamDefaultController<Uint8Array>;
  model: string;
  estimatedInputTokens: number;
  abortSignal?: AbortSignal;
  onFunctionCallResponse?: (callId: string, responseId: string) => void;
  onReasoningItems?: (items: ResponsesReasoningItem[]) => void;
  onProductive?: () => void;
  modelContextWindow?: number;
}): Promise<void> {
  const enc = new TextEncoder();
  let closed = false;
  const send = (chunk: string): boolean => {
    if (closed) return false;
    try {
      controller.enqueue(enc.encode(chunk));
      return true;
    } catch (err) {
      if (isControllerInvalidStateError(err)) {
        closed = true;
        logger.warn('openai-responses: SSE controller was already closed while sending');
        return false;
      }
      throw err;
    }
  };
  const closeController = (): void => {
    if (closed) return;
    closed = true;
    try {
      controller.close();
    } catch (err) {
      if (!isControllerInvalidStateError(err)) throw err;
      logger.warn('openai-responses: SSE controller was already closed while closing');
    }
  };
  const messageId = generateMsgId();
  let started = false;
  let textOpen = false;
  let thinkingOpen = false;
  let thinkingBlockIndex = -1;
  let blockIndex = 0;
  let heuristicOutputTokens = 0;
  let completedUsage: {
    inputTokens?: number | null;
    outputTokens: number;
    reasoningTokens?: number | null;
  } | null = null;
  let incomplete = false;
  let producedContent = false;
  let streamedText = false;
  let streamedThinking = false;
  const markProducedContent = (): void => {
    if (producedContent) return;
    producedContent = true;
    onProductive?.();
  };
  const emittedFunctionCalls = new Set<string>();
  const responseReasoningItems: ResponsesReasoningItem[] = [];

  const ensureStarted = (): boolean => {
    if (started) return !closed;
    started = true;
    return send(
      messageStartSSE(
        messageId,
        model,
        estimatedInputTokens,
        resolveContextWindow(model, modelContextWindow)
      )
    );
  };

  const closeTextBlock = () => {
    if (!textOpen) return;
    if (!send(contentBlockStopSSE(blockIndex))) return;
    blockIndex++;
    textOpen = false;
  };

  const startThinkingBlock = () => {
    if (thinkingOpen) return;
    ensureStarted();
    closeTextBlock();
    thinkingBlockIndex = blockIndex;
    send(contentBlockStartThinkingSSE(thinkingBlockIndex));
    thinkingOpen = true;
    markProducedContent();
  };

  const closeThinkingBlock = () => {
    if (!thinkingOpen) return;
    send(contentBlockStopSSE(thinkingBlockIndex));
    blockIndex++;
    thinkingOpen = false;
    thinkingBlockIndex = -1;
  };

  const emitFunctionCall = (call: PendingFunctionCall) => {
    if (emittedFunctionCalls.has(call.callId)) return;
    if (!ensureStarted()) return;
    closeThinkingBlock();
    closeTextBlock();
    if (!send(contentBlockStartToolUseSSE(blockIndex, call.callId, call.name))) return;
    markProducedContent();
    if (!send(inputJsonDeltaSSE(blockIndex, call.argumentsText || '{}'))) return;
    if (!send(contentBlockStopSSE(blockIndex))) return;
    blockIndex++;
    emittedFunctionCalls.add(call.callId);
  };

  const emitTextContent = (delta: string) => {
    if (!delta) return;
    ensureStarted();
    closeThinkingBlock();
    if (!textOpen) {
      send(contentBlockStartTextSSE(blockIndex));
      textOpen = true;
      markProducedContent();
    }
    send(textDeltaSSE(blockIndex, delta));
    heuristicOutputTokens += Math.max(1, Math.ceil(delta.length / 4));
  };

  const addThinking = (text: string) => {
    startThinkingBlock();
    send(thinkingDeltaSSE(thinkingBlockIndex, text));
    heuristicOutputTokens += Math.max(1, Math.ceil(text.length / 4));
  };

  const extractOutputItems = (response: Record<string, unknown> | undefined): void => {
    const output = response?.output;
    if (!Array.isArray(output)) return;
    for (const item of output) {
      const record = asRecord(item);
      if (!record) continue;
      if (record.type === 'function_call' && record.status !== 'incomplete') {
        const call = functionCall(record);
        if (call) emitFunctionCall(call);
      }
      if (record.type === 'reasoning') {
        const encrypted = record.encrypted_content;
        if (typeof encrypted === 'string' && encrypted) {
          responseReasoningItems.push({
            type: 'reasoning',
            summary: [],
            encrypted_content: encrypted,
          });
        }
        const summary = record.summary;
        if (Array.isArray(summary) && !streamedThinking) {
          for (const part of summary) {
            const partRecord = asRecord(part);
            if (partRecord?.type !== 'summary_text') continue;
            const text = partRecord.text;
            if (typeof text === 'string' && text) addThinking(text);
          }
        }
      }
      if (record.type === 'message' && !streamedText && Array.isArray(record.content)) {
        for (const block of record.content) {
          const part = asRecord(block);
          const text =
            part?.type === 'output_text'
              ? part.text
              : part?.type === 'refusal'
                ? part.refusal
                : undefined;
          if (typeof text === 'string') emitTextContent(text);
        }
      }
    }
  };

  try {
    if (!openAIResponse.body) {
      throw new Error('OpenAI API returned an empty streaming body');
    }

    for await (const event of readOpenAIStream(openAIResponse.body)) {
      if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') {
        const delta = typeof event.delta === 'string' ? event.delta : '';
        if (delta) streamedText = true;
        emitTextContent(delta);
        continue;
      }

      if (event.type === 'response.reasoning_summary_part.added') {
        continue;
      }
      if (
        event.type === 'response.reasoning_summary_text.delta' ||
        event.type === 'response.reasoning_text.delta'
      ) {
        const delta = typeof event.delta === 'string' ? event.delta : '';
        if (delta) {
          streamedThinking = true;
          addThinking(delta);
        }
        continue;
      }

      if (
        event.type === 'response.reasoning_summary_part.done' ||
        event.type === 'response.reasoning_summary_text.done' ||
        event.type === 'response.reasoning_text.done'
      ) {
        closeThinkingBlock();
        continue;
      }

      const call = functionCallFromEvent(event);
      if (call) {
        emitFunctionCall(call);
        continue;
      }

      if (event.type === 'response.completed' || event.type === 'response.incomplete') {
        if (event.type === 'response.incomplete') incomplete = true;
        completedUsage = responseUsage(event.response);
        const responseId = typeof event.response?.id === 'string' ? event.response.id : undefined;
        extractOutputItems(event.response);
        if (responseId) {
          for (const callId of emittedFunctionCalls) {
            onFunctionCallResponse?.(callId, responseId);
          }
        }
        continue;
      }

      const flat = event as Record<string, unknown>;
      if (
        event.type === 'response.failed' ||
        event.type === 'error' ||
        event.sseEvent === 'error' ||
        event.sseEvent === 'response.failed' ||
        isProviderErrorCodeOrType(flat.type) ||
        isProviderErrorCodeOrType(flat.code) ||
        isProviderErrorCodeOrType(flat.status)
      ) {
        ensureStarted();
        closeThinkingBlock();
        closeTextBlock();
        const code = readStringField(flat, 'code') ?? readStringField(flat, 'status');
        const message =
          typeof flat.message === 'string'
            ? flat.message
            : typeof flat.detail === 'string'
              ? flat.detail
              : undefined;
        const type =
          typeof flat.type === 'string' && flat.type !== 'error' && flat.type !== 'response.failed'
            ? flat.type
            : undefined;
        const hasFlatError = code !== undefined || message !== undefined || type !== undefined;
        const errorBody =
          event.error ??
          asRecord(event.response)?.error ??
          (hasFlatError ? { code, message, type } : undefined);
        const errorText = JSON.stringify({ type, code, error: errorBody ?? {} });
        const status = readEmbeddedErrorStatus(errorText);
        const normalized = normalizeOpenAiUpstreamError(errorText, status ?? 200);
        const bodyMessage = (errorBody as Record<string, unknown> | undefined)?.message;
        const errorType =
          normalized?.type ??
          (status === undefined ? 'api_error' : anthropicErrorTypeForHttpStatus(status));
        send(
          errorSSE(
            errorType,
            normalized?.type === 'api_error'
              ? normalized.message
              : typeof bodyMessage === 'string'
                ? bodyMessage
                : streamErrorMessage(event)
          )
        );
        send(messageStopSSE());
        closeController();
        return;
      }
    }

    ensureStarted();
    closeThinkingBlock();
    closeTextBlock();
    if (producedContent || incomplete) {
      onReasoningItems?.(responseReasoningItems);
    }
    if (!producedContent && !incomplete) {
      logger.warn(
        'openai-responses: upstream 200 produced an empty stream with no content ' +
          'blocks; surfacing as a retryable server failure instead of an empty end_turn'
      );
      send(errorSSE('api_error', serverFailureMessage('it returned an empty response', 200)));
      send(messageStopSSE());
      closeController();
      return;
    }
    const stopReason =
      emittedFunctionCalls.size > 0 ? 'tool_use' : incomplete ? 'max_tokens' : 'end_turn';
    send(
      messageDeltaSSE(stopReason, {
        inputTokens: completedUsage?.inputTokens ?? estimatedInputTokens,
        outputTokens: completedUsage?.outputTokens || heuristicOutputTokens,
        thinkingTokens: completedUsage?.reasoningTokens,
        modelContextWindow: resolveContextWindow(model, modelContextWindow),
      })
    );
    send(messageStopSSE());
    closeController();
  } catch (err) {
    if (abortSignal?.aborted) {
      closeController();
      return;
    }
    if (isControllerInvalidStateError(err)) {
      closed = true;
      logger.warn('openai-responses: SSE controller closed during streaming');
      return;
    }
    logger.error('openai-responses: streaming failed:', err);
    try {
      ensureStarted();
      closeThinkingBlock();
      closeTextBlock();
      send(errorSSE('api_error', err instanceof Error ? err.message : 'OpenAI streaming failed'));
      send(messageStopSSE());
    } finally {
      closeController();
    }
  }
}

export const _openAIResponsesBridgeServerTesting = {
  streamResponsesToAnthropic,
  summarizeResponsesRequestFor4xx,
  logUpstream4xx,
};

function modelsListResponse(models: readonly OpenAIResponsesBridgeModel[]): object {
  const data = models.map((model) => {
    const autoCompactTokenLimit = Math.floor(model.context_window * 0.9);
    return {
      id: model.id,
      type: 'model',
      display_name: model.display_name,
      created_at: model.created_at,
      max_input_tokens: model.context_window,
      context_window: model.context_window,
      max_context_window: model.context_window,
      model_context_window: model.context_window,
      auto_compact_token_limit: autoCompactTokenLimit,
      model_auto_compact_token_limit: autoCompactTokenLimit,
      max_tokens: model.max_tokens ?? 16384,
    };
  });
  return {
    data,
    has_more: false,
    first_id: data[0]?.id ?? null,
    last_id: data.at(-1)?.id ?? null,
  };
}

function expiringMap<T>(ttlMs: number) {
  const entries = new Map<string, { value: T; timer: ReturnType<typeof setTimeout> }>();
  const remove = (key: string): void => {
    clearTimeout(entries.get(key)?.timer);
    entries.delete(key);
  };
  return {
    get: (key: string): T | undefined => entries.get(key)?.value,
    set(key: string, value: T, expiredMessage: string): void {
      remove(key);
      const timer = setTimeout(() => {
        logger.warn(expiredMessage);
        entries.delete(key);
      }, ttlMs);
      entries.set(key, { value, timer });
    },
    delete: remove,
    clear(): void {
      for (const key of entries.keys()) remove(key);
    },
  };
}

function resolveModelId(model: string, aliases: Record<string, string> | undefined): string {
  return aliases?.[model] ?? model;
}

function buildContextWindowMap(
  models: readonly OpenAIResponsesBridgeModel[],
  modelAliases?: Record<string, string>
): Map<string, number> {
  const map = new Map<string, number>();
  for (const model of models) {
    map.set(model.id, model.context_window);
  }
  if (modelAliases) {
    for (const [alias, modelId] of Object.entries(modelAliases)) {
      const cw = map.get(modelId);
      if (cw !== undefined) {
        map.set(alias, cw);
      }
    }
  }
  return map;
}

export async function createOpenAIResponsesBridgeServer(
  config: OpenAIResponsesBridgeConfig
): Promise<OpenAIResponsesBridgeServer> {
  const fetchImpl = config.fetchImpl ?? fetch;
  const baseUrl = config.openAIBaseUrl ?? defaultBaseUrlForAuth(config.auth);
  let modelsResponse = modelsListResponse(config.models);
  let modelAliases = config.modelAliases;
  let contextWindowByModelId = buildContextWindowMap(config.models, config.modelAliases);
  const continuationTtlMs = config.continuationTtlMs ?? DEFAULT_RESPONSE_CONTINUATION_TTL_MS;
  const continuations = expiringMap<string>(continuationTtlMs);
  const sessionReasoningItems = expiringMap<ResponsesReasoningItem[]>(continuationTtlMs);
  const sessionThinkingConfigs = new Map<string, AnthropicRequest['thinking']>();
  const sessionModelAliasOverrides = new Map<string, string>();
  let resolvedAuth: ResolvedResponsesAuth | undefined;
  const isChatgptOAuth = config.auth.source === 'chatgpt_oauth' && !config.openAIBaseUrl;
  const buildOpts = {
    includeMaxOutputTokens: !isChatgptOAuth,
    includeParallelToolCalls: !isChatgptOAuth,
    isChatgptOAuth,
  };

  const sessionModelKey = (sessionId: string, aliasModelId: string): string =>
    `${sessionId}\0${aliasModelId}`;

  const server = await createMessagesBridgeServer({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeoutSeconds: 0,
    async fetch(req: Request): Promise<Response> {
      const route = extractSessionId(req);

      const probe = probeResponse(req, route.pathname, modelsResponse);
      if (probe) return probe;

      if (route.pathname === '/v1/messages/count_tokens' && req.method === 'POST') {
        return countTokensResponse(req, (body) => {
          const storedReasoning = sessionReasoningItems.get(route.sessionId);
          const continuation = resolveContinuation(route.sessionId, body.messages, continuations);
          return estimateResponsesPayloadTokens(
            body,
            (storedReasoning?.length ? undefined : continuation?.input) ??
              anthropicMessagesToResponsesInput(body.messages, storedReasoning)
          );
        });
      }

      let body = await readMessagesRequest(req, route.pathname);
      if (body instanceof Response) return body;

      const sessionThinking = sessionThinkingConfigs.get(route.sessionId);
      if (sessionThinking && (!body.thinking || body.thinking.type !== 'enabled')) {
        body = { ...body, thinking: sessionThinking };
      }

      let model = resolveModelId(body.model, modelAliases);
      const sessionId = route.sessionId;
      const sessionModelOverride = sessionModelAliasOverrides.get(
        sessionModelKey(sessionId, body.model)
      );
      if (sessionModelOverride) {
        model = sessionModelOverride;
      }
      const resolvedContinuation = isChatgptOAuth
        ? undefined
        : resolveContinuation(sessionId, body.messages, continuations);
      let continuation = resolvedContinuation;
      const storedReasoning = sessionReasoningItems.get(sessionId);
      if (storedReasoning && storedReasoning.length > 0) {
        continuation = undefined;
      }
      const request = body;
      const build = (reasoning?: ResponsesReasoningItem[]): ResponsesRequest | Response => {
        try {
          return buildResponsesRequest(request, model, continuation, buildOpts, reasoning);
        } catch (err) {
          return sendJsonError(
            400,
            'invalid_request_error',
            err instanceof Error ? err.message : 'Bad Request'
          );
        }
      };
      const initialRequest = build(storedReasoning);
      if (initialRequest instanceof Response) return initialRequest;
      let requestBody = initialRequest;
      const upstreamUrl = `${baseUrl.replace(/\/$/, '')}/responses`;
      const upstreamAbort = abortOnDisconnect(req.signal);
      const post = () =>
        fetchImpl(upstreamUrl, {
          method: 'POST',
          headers: buildOpenAIHeaders(config.auth, resolvedAuth),
          body: JSON.stringify(requestBody),
          signal: upstreamAbort.signal,
        });
      let openAIResponse: Response;
      try {
        const sentAccessToken = resolvedAuth?.apiKey ?? config.auth.apiKey;
        openAIResponse = await post();
        if (openAIResponse.status === 401) {
          const refreshed = await refreshOpenAIResponsesAuth(config.auth, sentAccessToken);
          if (refreshed) {
            resolvedAuth = refreshed;
            openAIResponse = await post();
          }
        }
        if (continuation && openAIResponse.status === 400) {
          const errorText = await openAIResponse.text();
          if (!errorText.includes('previous_response_id')) {
            logUpstream4xx(openAIResponse.status, requestBody, errorText);
            return upstreamFailure(
              logger,
              'openai-responses: normalized continuation 400',
              'OpenAI API',
              openAIResponse.status,
              errorText
            );
          }
          logger.warn(
            'openai-responses: endpoint rejects previous_response_id, retrying with full history'
          );
          continuation = undefined;
          const rebuilt = build(storedReasoning);
          if (rebuilt instanceof Response) return rebuilt;
          requestBody = rebuilt;
          openAIResponse = await post();
        }
        if (
          openAIResponse.status === 400 &&
          requestBody.input.some((item) => item.type === 'reasoning')
        ) {
          const errorText = await openAIResponse.text();
          logUpstream4xx(openAIResponse.status, requestBody, errorText);
          const normalized = normalizeOpenAiUpstreamError(errorText, openAIResponse.status);
          if (normalized) {
            return retryNormalized(
              logger,
              'openai-responses: normalized reasoning 400',
              normalized
            );
          }
          logger.warn(
            'openai-responses: 400 with replayed reasoning present — retrying once without reasoning items'
          );
          const rebuilt = build();
          if (rebuilt instanceof Response) return rebuilt;
          requestBody = rebuilt;
          openAIResponse = await post();
        }
      } catch (err) {
        logger.warn('openai-responses: upstream request failed:', err);
        return sendJsonError(
          502,
          'api_error',
          err instanceof Error ? err.message : 'OpenAI API request failed'
        );
      }

      if (!openAIResponse.ok) {
        const text = await openAIResponse.text();
        logUpstream4xx(openAIResponse.status, requestBody, text);
        return upstreamFailure(
          logger,
          'openai-responses: normalized upstream error',
          'OpenAI API',
          openAIResponse.status,
          text
        );
      }

      const upstreamContentType = openAIResponse.headers.get('content-type') ?? '';
      if (isJsonContentType(upstreamContentType)) {
        const bodyText = await openAIResponse.text();
        const normalized = normalizeOpenAiUpstreamError(bodyText, openAIResponse.status);
        if (normalized) {
          return retryNormalized(
            logger,
            'openai-responses: normalized 200-with-body upstream error',
            normalized
          );
        }
        if (isJsonErrorBody(bodyText)) {
          const errorStatus = readEmbeddedErrorStatus(bodyText) ?? 400;
          const message = upstreamErrorMessage('OpenAI API', openAIResponse.status, bodyText);
          logger.warn(
            `openai-responses: upstream returned a non-transient JSON error (HTTP 200 → ${errorStatus}): ` +
              `${message.slice(0, 200)}`
          );
          return sendJsonError(errorStatus, anthropicErrorTypeForHttpStatus(errorStatus), message);
        }
        const parsedResponse = tryParseJsonObject(bodyText);
        if (
          parsedResponse &&
          (parsedResponse.output !== undefined ||
            parsedResponse.object === 'response' ||
            typeof parsedResponse.id === 'string')
        ) {
          const isIncomplete = parsedResponse.status === 'incomplete';
          const terminalType = isIncomplete ? 'response.incomplete' : 'response.completed';
          const sseBody = `event: ${terminalType}\ndata: ${JSON.stringify({
            type: terminalType,
            response: parsedResponse,
          })}\n\n`;
          openAIResponse = new Response(sseBody, {
            status: openAIResponse.status,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        } else {
          openAIResponse = new Response(bodyText, {
            status: openAIResponse.status,
            headers: { 'Content-Type': upstreamContentType },
          });
        }
      }

      const estimatedInputTokens = estimateResponsesPayloadTokens(
        body,
        continuation?.input ?? requestBody.input
      );
      const resolvedModelContextWindow = contextWindowByModelId.get(model);
      return sseResponse(upstreamAbort, (controller) =>
        streamResponsesToAnthropic({
          openAIResponse,
          controller,
          model,
          estimatedInputTokens,
          abortSignal: upstreamAbort.signal,
          ...(resolvedModelContextWindow !== undefined
            ? { modelContextWindow: resolvedModelContextWindow }
            : {}),
          ...(isChatgptOAuth
            ? {}
            : {
                onFunctionCallResponse(callId: string, responseId: string) {
                  continuations.set(
                    continuationKey(sessionId, callId),
                    responseId,
                    `openai-responses: continuation TTL expired sessionId=${sessionId} callId=${callId}`
                  );
                },
              }),
          onReasoningItems(items) {
            sessionReasoningItems.set(
              sessionId,
              items,
              `openai-responses: reasoning items TTL expired sessionId=${sessionId}`
            );
          },
          onProductive() {
            for (const callId of resolvedContinuation?.callIds ?? []) {
              continuations.delete(continuationKey(sessionId, callId));
            }
          },
        })
      );
    },
  });

  const port = server.port;
  if (typeof port !== 'number') {
    throw new Error('OpenAI Responses bridge server did not bind to a TCP port');
  }

  logger.info(`openai-responses: HTTP server listening on port ${port}`);
  return {
    port,
    baseUrlForSession: (sessionId: string) =>
      `http://127.0.0.1:${port}${SESSION_ROUTE_PREFIX}${encodeURIComponent(sessionId)}`,
    setSessionThinkingConfig: (sessionId: string, thinking: AnthropicRequest['thinking']) => {
      sessionThinkingConfigs.set(sessionId, thinking);
    },
    setSessionModelConfig: (sessionId: string, aliasModelId: string, realModelId: string) => {
      sessionModelAliasOverrides.set(sessionModelKey(sessionId, aliasModelId), realModelId);
    },
    updateModels: (models: readonly OpenAIResponsesBridgeModel[], aliases?) => {
      modelAliases = aliases;
      modelsResponse = modelsListResponse(models);
      contextWindowByModelId = buildContextWindowMap(models, aliases);
    },
    stop: () => {
      continuations.clear();
      sessionReasoningItems.clear();
      sessionThinkingConfigs.clear();
      sessionModelAliasOverrides.clear();
      server.stop(true);
    },
  };
}
