import { createHttpWsServer, type ServerOptions } from '../../runtime-server/index.js';
import { collapseDesktopObservations } from '../desktop-observation-collapse.ts';
import { sendJsonError, sendRetryableUpstreamError } from '../shared/json-error-response.js';
import {
  abortOnDisconnect,
  countTokensResponse,
  probeResponse,
  readMessagesRequest,
  readSseBlocks,
  retryNormalized,
  sseResponse,
  toolChoiceMode,
  upstreamFailure,
} from '../shared/openai-bridge.js';
import type { ThinkingOffEffort } from '@hyperneo/shared';
import { deepSeekThinking, usesDeepSeekThinking } from '@hyperneo/shared/types/oxap-harnesses';
import {
  fitThinking,
  parseThinking,
  supportedThinking,
  thinkingBudget,
  thinkingForBudget,
} from '@hyperneo/shared/thinking';
import {
  type AnthropicContentBlockImage,
  type AnthropicContentBlockText,
  type AnthropicContentBlockToolResult,
  type AnthropicContentBlockToolUse,
  type AnthropicRequest,
  extractSystemText,
  contentBlockStartTextSSE,
  contentBlockStartThinkingSSE,
  contentBlockStartToolUseSSE,
  contentBlockStopSSE,
  errorSSE,
  inputJsonDeltaSSE,
  messageDeltaSSE,
  messageStartSSE,
  messageStopSSE,
  textDeltaSSE,
  thinkingDeltaSSE,
} from '../provider-anthropic-compat/translator.js';
import { estimateAnthropicInputTokens } from '../provider-anthropic-compat/token-estimator.js';
import type { AnthropicErrorType } from '../shared/error-envelope.js';
import {
  isJsonContentType,
  isOpenAiTransientErrorType,
  normalizeOpenAiUpstreamError,
  readStringField,
  tryParseJsonObject,
} from '../shared/normalize-upstream-error.js';
import { serverFailureMessage } from '../shared/server-failure.js';
import { Logger } from '../../logger.js';
import { createMessagesBridgeServer } from '../anthropic-non-streaming.ts';

const logger = new Logger('openai-chat-bridge-server');

const KNOWN_MODEL_THINKING_OFF_EFFORT: Readonly<Record<string, ThinkingOffEffort>> = {
  o1: 'low',
  o3: 'low',
  'o3-mini': 'low',
  'o4-mini': 'low',
  'gpt-5': 'minimal',
  'gpt-5-mini': 'minimal',
  'gpt-5-nano': 'minimal',
  'gpt-5.1': 'none',
  'gpt-5.2': 'none',
  'gpt-5.4': 'none',
  'gpt-5.5': 'none',
};

export type OpenAIChatBridgeServer = {
  port: number;
  setSessionThinkingConfig?(sessionId: string, thinking: AnthropicRequest['thinking']): void;
  stop(): void;
};

export type OpenAIChatBridgeConfig = {
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  sessionTokenPrefix?: string;
  provider?: string;
  sessionHeaders?: (sessionId: string) => Record<string, string>;
  fetchImpl?: typeof fetch;
  collapseDesktopObservations?: () => boolean;
  toolUseSupported?: boolean;
  visionSupported?: boolean;
  thinkingSupported?: boolean;
  modelContextWindow?: number;
  streamUsageSupported?: boolean;
  chatTemplateKwargs?: Record<string, unknown>;
  thinkingOffEffort?: ThinkingOffEffort;
  upstreamSilenceMs?: number;
};

const UPSTREAM_SILENCE_MS = 120_000;

class UpstreamSilenceError extends Error {
  constructor(ms: number) {
    super(serverFailureMessage(`it sent nothing for ${Math.round(ms / 1000)}s`, 504));
    this.name = 'UpstreamSilenceError';
  }
}

function within<T>(pending: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const silence = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new UpstreamSilenceError(ms)), ms);
  });
  return Promise.race([pending, silence]).finally(() => clearTimeout(timer));
}

type OpenAIChatTextPart = { type: 'text'; text: string };
type OpenAIChatImagePart = {
  type: 'image_url';
  image_url: { url: string; detail?: 'low' | 'high' | 'auto' };
};
type OpenAIChatContentPart = OpenAIChatTextPart | OpenAIChatImagePart;

type OpenAIChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | OpenAIChatContentPart[] }
  | {
      role: 'assistant';
      content: string | null;
      tool_calls?: Array<{
        id: string;
        type: 'function';
        function: { name: string; arguments: string };
      }>;
    }
  | { role: 'tool'; content: string; tool_call_id: string };

type OpenAIChatTool = {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
  };
};

type OpenAIChatRequest = {
  model: string;
  messages: OpenAIChatMessage[];
  tools?: OpenAIChatTool[];
  tool_choice?: 'auto' | 'none' | 'required' | { type: 'function'; function: { name: string } };
  max_tokens?: number;
  stream: true;
  stream_options?: { include_usage: boolean };
  reasoning_effort?: ThinkingOffEffort | 'medium' | 'high' | 'max';
  thinking?: { type: 'disabled' | 'enabled' };
  chat_template_kwargs?: Record<string, unknown>;
};

type OpenAIChatStreamChoice = {
  index?: number;
  delta?: {
    role?: string;
    content?: string | null;
    reasoning_content?: string | null;
    tool_calls?: Array<{
      index?: number;
      id?: string;
      type?: 'function';
      function?: { name?: string; arguments?: string };
    }>;
  };
  finish_reason?: string | null;
};

type OpenAIChatStreamChunk = {
  id?: string;
  object?: string;
  choices?: OpenAIChatStreamChoice[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: { message?: string; type?: string };
};

function genMessageId(): string {
  return `msg_oai_${Math.random().toString(36).slice(2, 14)}`;
}

function genToolUseId(): string {
  return `toolu_oai_${Math.random().toString(36).slice(2, 14)}`;
}

function imageBlockToImageUrl(block: AnthropicContentBlockImage): string {
  if (block.source.type === 'url') return block.source.url;
  return `data:${block.source.media_type};base64,${block.source.data}`;
}

function toolResultToText(result: AnthropicContentBlockToolResult): string {
  if (typeof result.content === 'string') return result.content;
  return result.content
    .map((part) => (part.type === 'text' ? part.text : `[${part.type}]`))
    .join('\n');
}

function toOpenAIMessages(body: AnthropicRequest, visionSupported: boolean): OpenAIChatMessage[] {
  const out: OpenAIChatMessage[] = [];
  const system = extractSystemText(body.system);
  if (system) out.push({ role: 'system', content: system });

  for (const message of body.messages) {
    const content = message.content;
    if (typeof content === 'string') {
      out.push({ role: message.role, content });
      continue;
    }

    if (message.role === 'assistant') {
      const textParts = content
        .filter((b): b is AnthropicContentBlockText => b.type === 'text')
        .map((b) => b.text)
        .join('\n');
      const toolUses = content.filter(
        (b): b is AnthropicContentBlockToolUse => b.type === 'tool_use'
      );
      out.push({
        role: 'assistant',
        content: textParts || (toolUses.length > 0 ? null : ''),
        ...(toolUses.length > 0
          ? {
              tool_calls: toolUses.map((u) => ({
                id: u.id,
                type: 'function' as const,
                function: {
                  name: u.name,
                  arguments: JSON.stringify(u.input ?? {}),
                },
              })),
            }
          : {}),
      });
      continue;
    }

    const toolResults = content.filter(
      (b): b is AnthropicContentBlockToolResult => b.type === 'tool_result'
    );
    const userParts: OpenAIChatContentPart[] = [];
    for (const block of content) {
      if (block.type === 'text') {
        userParts.push({ type: 'text', text: block.text });
      } else if (block.type === 'image' && visionSupported) {
        userParts.push({ type: 'image_url', image_url: { url: imageBlockToImageUrl(block) } });
      }
    }
    for (const result of toolResults) {
      out.push({
        role: 'tool',
        content: toolResultToText(result),
        tool_call_id: result.tool_use_id,
      });
    }
    if (userParts.length > 0) {
      const onlyText = userParts.every((p) => p.type === 'text');
      if (onlyText) {
        const joined = userParts.map((p) => (p as OpenAIChatTextPart).text).join('\n');
        if (joined) out.push({ role: 'user', content: joined });
      } else {
        out.push({ role: 'user', content: userParts });
      }
    }
  }

  return out;
}

function toOpenAITools(body: AnthropicRequest): OpenAIChatTool[] | undefined {
  if (!body.tools || body.tools.length === 0) return undefined;
  return body.tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      parameters: tool.input_schema,
    },
  }));
}

function toOpenAIToolChoice(body: AnthropicRequest): OpenAIChatRequest['tool_choice'] {
  if (!body.tool_choice) return undefined;
  if (body.tool_choice.type === 'tool') {
    return { type: 'function', function: { name: body.tool_choice.name } };
  }
  return toolChoiceMode(body.tool_choice.type);
}

function buildChatRequest(
  body: AnthropicRequest & { output_config?: { effort?: string } },
  model: string,
  toolUseSupported: boolean,
  visionSupported: boolean,
  thinkingSupported: boolean,
  streamUsageSupported = false,
  chatTemplateKwargs?: Record<string, unknown>,
  thinkingOffEffort?: ThinkingOffEffort,
  provider?: string
): OpenAIChatRequest {
  const request: OpenAIChatRequest = {
    model,
    messages: toOpenAIMessages(body, visionSupported),
    stream: true,
  };
  if (streamUsageSupported) {
    request.stream_options = { include_usage: true };
  }
  if (body.max_tokens && body.max_tokens > 0) request.max_tokens = body.max_tokens;
  if (toolUseSupported) {
    const tools = toOpenAITools(body);
    if (tools) request.tools = tools;
    const choice = toOpenAIToolChoice(body);
    if (choice) request.tool_choice = choice;
  }
  if (thinkingSupported && usesDeepSeekThinking('sdk', provider, model)) {
    const budget = body.thinking?.type === 'enabled' ? body.thinking.budget_tokens : undefined;
    const effort =
      body.thinking?.type === 'disabled'
        ? 'off'
        : (parseThinking(body.output_config?.effort) ??
          (budget && budget >= thinkingBudget('max') ? 'max' : thinkingForBudget(budget)));
    const level = effort && deepSeekThinking(effort);
    if (level === 'off') request.thinking = { type: 'disabled' };
    else if (level) {
      request.thinking = { type: 'enabled' };
      request.reasoning_effort = level;
    }
  } else if (thinkingSupported) {
    const knownModel = model.replace(/-\d{4}-\d{2}-\d{2}$/, '');
    const offEffort =
      thinkingOffEffort ??
      (Object.hasOwn(KNOWN_MODEL_THINKING_OFF_EFFORT, knownModel)
        ? KNOWN_MODEL_THINKING_OFF_EFFORT[knownModel]
        : undefined);
    const effort = thinkingToReasoningEffort(body.thinking, offEffort);
    if (effort) request.reasoning_effort = effort;
  }
  if (chatTemplateKwargs) {
    request.chat_template_kwargs = chatTemplateKwargs;
  }
  return request;
}

function thinkingToReasoningEffort(
  thinking: AnthropicRequest['thinking'],
  thinkingOffEffort?: ThinkingOffEffort
): OpenAIChatRequest['reasoning_effort'] {
  if (!thinking || thinking.type === 'disabled') return thinkingOffEffort;
  if (thinking.type === 'adaptive') return 'medium';
  const level = thinking.type === 'enabled' && thinkingForBudget(thinking.budget_tokens);
  return level
    ? fitThinking(level, supportedThinking({ bridge: 'openai-chat' }), 'down')
    : undefined;
}

export function buildChatCompletionsUrl(input: string): string {
  const trimmed = input.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw new Error(
      `Custom endpoint baseUrl is not a valid URL: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  let path = parsed.pathname.replace(/\/+$/, '');
  path = path.replace(/\/chat\/completions$/i, '');
  parsed.pathname = `${path}/chat/completions`;
  return parsed.toString();
}

export function normaliseChatBaseUrl(input: string): string {
  const full = buildChatCompletionsUrl(input);
  const parsed = new URL(full);
  parsed.pathname = parsed.pathname.replace(/\/chat\/completions$/i, '');
  return parsed.toString().replace(/\/$/, '');
}

function parseSseDataPayload(data: string): OpenAIChatStreamChunk | null {
  const trimmed = data.trim();
  if (!trimmed || trimmed === '[DONE]') return null;
  return (tryParseJsonObject(trimmed) as OpenAIChatStreamChunk | undefined) ?? null;
}

function joinSseDataLines(block: string): string | null {
  const parts: string[] = [];
  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine.startsWith('data:')) continue;
    let value = rawLine.slice('data:'.length);
    if (value.startsWith(' ')) value = value.slice(1);
    parts.push(value);
  }
  return parts.length === 0 ? null : parts.join('\n');
}

async function* readChatStream(
  body: ReadableStream<Uint8Array>,
  silenceMs: number
): AsyncGenerator<OpenAIChatStreamChunk> {
  const reader = body.getReader();
  const read = () =>
    within(reader.read(), silenceMs).catch((error: unknown) => {
      void reader.cancel().catch(() => undefined);
      throw error;
    });
  for await (const block of readSseBlocks(read)) {
    const payload = joinSseDataLines(block);
    if (payload === null) continue;
    const chunk = parseSseDataPayload(payload);
    if (chunk) yield chunk;
  }
}

function chatChunkError(chunk: OpenAIChatStreamChunk): { message?: unknown } | undefined {
  if (chunk.error) return chunk.error;
  if (chunk.choices?.length || chunk.usage) return undefined;
  const flat = chunk as Record<string, unknown>;
  const message = typeof flat.message === 'string' ? flat.message : undefined;
  const detail = typeof flat.detail === 'string' ? flat.detail : undefined;
  const type = typeof flat.type === 'string' ? flat.type : undefined;
  const code = readStringField(flat, 'code');
  const status = readStringField(flat, 'status');
  const transient = type !== undefined && isOpenAiTransientErrorType(type);
  if (!(message || detail || code || status || transient)) return undefined;
  return {
    message: (message ?? detail) || undefined,
    ...(type ? { type } : {}),
    ...((code ?? status) ? { code: code ?? status } : {}),
  };
}

async function streamChatToAnthropic(params: {
  upstreamResponse: Response;
  controller: ReadableStreamDefaultController<Uint8Array>;
  model: string;
  inputTokens: number;
  modelContextWindow?: number;
  upstreamSilenceMs?: number;
}): Promise<void> {
  const { upstreamResponse, controller, model, inputTokens, modelContextWindow } = params;
  const silenceMs = params.upstreamSilenceMs ?? UPSTREAM_SILENCE_MS;
  const encoder = new TextEncoder();
  const send = (chunk: string) => controller.enqueue(encoder.encode(chunk));
  const messageId = genMessageId();
  let started = false;
  let textOpen = false;
  let textBlockIndex = -1;
  let thinkingOpen = false;
  let thinkingBlockIndex = -1;
  let nextBlockIndex = 0;
  let heuristicOutputText = '';
  let heuristicOutputThinking = '';
  let finalPromptTokens: number | undefined;
  let finalCompletionTokens: number | undefined;
  let finishReason: string | null = null;
  type PendingToolCall = {
    blockIndex: number;
    id: string;
    name: string;
    argumentsText: string;
    opened: boolean;
  };
  const pendingByIdx = new Map<number, PendingToolCall>();
  const emittedIds = new Set<string>();

  const ensureStarted = () => {
    if (started) return;
    started = true;
    send(messageStartSSE(messageId, model, inputTokens, modelContextWindow));
  };

  const closeTextBlock = () => {
    if (!textOpen) return;
    send(contentBlockStopSSE(textBlockIndex));
    textOpen = false;
  };

  const startThinkingBlock = () => {
    if (thinkingOpen) return;
    ensureStarted();
    closeTextBlock();
    thinkingBlockIndex = nextBlockIndex++;
    send(contentBlockStartThinkingSSE(thinkingBlockIndex));
    thinkingOpen = true;
  };

  const closeThinkingBlock = () => {
    if (!thinkingOpen) return;
    send(contentBlockStopSSE(thinkingBlockIndex));
    thinkingOpen = false;
    thinkingBlockIndex = -1;
  };

  const openToolCall = (call: PendingToolCall) => {
    if (call.opened) return;
    ensureStarted();
    closeThinkingBlock();
    closeTextBlock();
    call.blockIndex = nextBlockIndex++;
    send(contentBlockStartToolUseSSE(call.blockIndex, call.id, call.name));
    call.opened = true;
  };

  const finishToolCall = (call: PendingToolCall) => {
    if (!call.opened) return;
    send(inputJsonDeltaSSE(call.blockIndex, call.argumentsText || '{}'));
    send(contentBlockStopSSE(call.blockIndex));
    emittedIds.add(call.id);
  };

  try {
    if (!upstreamResponse.body) throw new Error('Upstream returned empty stream body');

    let sawAnyChunk = false;
    for await (const chunk of readChatStream(upstreamResponse.body, silenceMs)) {
      sawAnyChunk = true;
      const failure = chatChunkError(chunk);
      if (failure) {
        const { message } = failure;
        const streamErr = new Error(
          typeof message === 'string' && message ? message : 'OpenAI stream error'
        );
        throw Object.assign(streamErr, {
          upstreamErrorBody: JSON.stringify({ error: failure }),
        });
      }
      if (chunk.usage) {
        finalPromptTokens = chunk.usage.prompt_tokens ?? finalPromptTokens;
        finalCompletionTokens = chunk.usage.completion_tokens ?? finalCompletionTokens;
      }
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;

      const delta = choice.delta;
      if (!delta) continue;

      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
        startThinkingBlock();
        send(thinkingDeltaSSE(thinkingBlockIndex, delta.reasoning_content));
        heuristicOutputThinking += delta.reasoning_content;
      }

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        ensureStarted();
        closeThinkingBlock();
        if (!textOpen) {
          textBlockIndex = nextBlockIndex++;
          send(contentBlockStartTextSSE(textBlockIndex));
          textOpen = true;
        }
        send(textDeltaSSE(textBlockIndex, delta.content));
        heuristicOutputText += delta.content;
      }

      if (delta.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          let pending = pendingByIdx.get(idx);
          if (!pending) {
            pending = {
              blockIndex: -1,
              id: tc.id ?? '',
              name: tc.function?.name ?? '',
              argumentsText: '',
              opened: false,
            };
            pendingByIdx.set(idx, pending);
          } else {
            if (tc.id && !pending.id) pending.id = tc.id;
            if (tc.function?.name) pending.name = tc.function.name;
          }
          if (tc.function?.arguments) pending.argumentsText += tc.function.arguments;
        }
      }
    }

    if (!sawAnyChunk) {
      throw new Error(
        'Upstream returned a non-SSE 200 response. Check that the endpoint supports streaming Chat Completions and that any proxy preserves text/event-stream framing.'
      );
    }

    ensureStarted();
    for (const call of pendingByIdx.values()) {
      if (!call.opened && call.name) {
        if (!call.id) call.id = genToolUseId();
        openToolCall(call);
      }
      if (call.opened && !emittedIds.has(call.id)) finishToolCall(call);
    }

    closeThinkingBlock();
    closeTextBlock();

    const stopReason: 'tool_use' | 'max_tokens' | 'end_turn' =
      emittedIds.size > 0 || finishReason === 'tool_calls'
        ? 'tool_use'
        : finishReason === 'length'
          ? 'max_tokens'
          : 'end_turn';

    const textTokens = Math.ceil(heuristicOutputText.length / 4);
    const thinkingTokens = Math.ceil(heuristicOutputThinking.length / 4);
    send(
      messageDeltaSSE(stopReason, {
        inputTokens: finalPromptTokens ?? inputTokens,
        outputTokens: finalCompletionTokens ?? Math.max(1, textTokens + thinkingTokens),
        modelContextWindow,
      })
    );
    send(messageStopSSE());
  } catch (error) {
    logger.warn(
      'openai-chat-bridge: streaming failed:',
      error instanceof Error ? error.message : String(error)
    );
    const upstreamErrorBody = (error as { upstreamErrorBody?: string }).upstreamErrorBody;
    const normalized = upstreamErrorBody
      ? normalizeOpenAiUpstreamError(upstreamErrorBody, 200)
      : undefined;
    const errorType: AnthropicErrorType = normalized?.type ?? 'api_error';
    const errorMessage =
      normalized?.type === 'api_error'
        ? normalized.message
        : error instanceof Error
          ? error.message
          : 'OpenAI stream failed';
    try {
      ensureStarted();
      closeThinkingBlock();
      closeTextBlock();
    } catch {}
    try {
      send(errorSSE(errorType, errorMessage));
    } catch {}
    try {
      send(messageStopSSE());
    } catch {}
  } finally {
    try {
      controller.close();
    } catch {}
  }
}

export async function createOpenAIChatBridgeServer(
  config: OpenAIChatBridgeConfig,
  listen = createHttpWsServer
): Promise<OpenAIChatBridgeServer> {
  const fetchImpl = config.fetchImpl ?? fetch;
  const chatCompletionsUrl = buildChatCompletionsUrl(config.baseUrl);
  const toolUseSupported = config.toolUseSupported ?? true;
  const visionSupported = config.visionSupported ?? false;
  const thinkingSupported = config.thinkingSupported ?? false;
  const streamUsageSupported = config.streamUsageSupported ?? false;
  const chatTemplateKwargs = config.chatTemplateKwargs;
  const thinkingOffEffort = config.thinkingOffEffort;
  const modelContextWindow = config.modelContextWindow;
  const upstreamSilenceMs = config.upstreamSilenceMs ?? UPSTREAM_SILENCE_MS;

  const sessionThinkingConfigs = new Map<string, AnthropicRequest['thinking']>();
  const sessionTokenPrefix = `Bearer ${config.sessionTokenPrefix ?? 'custom-endpoint'}:`;

  const startServer = (options: ServerOptions) => createMessagesBridgeServer(options, listen);
  const server = await startServer({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeoutSeconds: 0,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const authHeader = req.headers.get('Authorization') ?? '';
      const sessionId = authHeader.startsWith(sessionTokenPrefix)
        ? authHeader.slice(sessionTokenPrefix.length)
        : 'default';

      const probe = probeResponse(req, url.pathname, {
        data: [{ id: 'default', type: 'model', display_name: 'Custom OpenAI Endpoint' }],
      });
      if (probe) return probe;

      if (url.pathname === '/v1/messages/count_tokens' && req.method === 'POST') {
        return countTokensResponse(req, (request) =>
          estimateAnthropicInputTokens(
            config.collapseDesktopObservations?.() ? collapseDesktopObservations(request) : request
          )
        );
      }

      let body = await readMessagesRequest(req, url.pathname);
      if (body instanceof Response) return body;

      if (config.collapseDesktopObservations?.()) body = collapseDesktopObservations(body);

      const sessionThinking = sessionThinkingConfigs.get(sessionId);
      if (sessionThinking && (!body.thinking || body.thinking.type === 'adaptive')) {
        body = { ...body, thinking: sessionThinking };
      }

      const chatRequest = buildChatRequest(
        body,
        body.model,
        toolUseSupported,
        visionSupported,
        thinkingSupported,
        streamUsageSupported,
        chatTemplateKwargs,
        thinkingOffEffort,
        config.provider
      );
      const inputTokens = estimateAnthropicInputTokens(body);
      const requestModel = body.model;

      const upstreamAbort = abortOnDisconnect(req.signal);
      const silentUpstream = (error: UpstreamSilenceError): Response => {
        upstreamAbort.abort();
        logger.warn(`openai-chat-bridge: ${error.message}; returning a retryable error`);
        return sendRetryableUpstreamError({
          type: 'api_error',
          status: 504,
          message: error.message,
        });
      };
      const readUpstreamText = (response: Response): Promise<string | UpstreamSilenceError> =>
        within(response.text(), upstreamSilenceMs).catch((error: unknown) => {
          if (error instanceof UpstreamSilenceError) return error;
          throw error;
        });
      let upstreamResponse: Response;
      try {
        upstreamResponse = await within(
          fetchImpl(chatCompletionsUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
              ...config.headers,
              ...config.sessionHeaders?.(sessionId),
            },
            body: JSON.stringify(chatRequest),
            signal: upstreamAbort.signal,
          }),
          upstreamSilenceMs
        );
      } catch (error) {
        if (error instanceof UpstreamSilenceError) return silentUpstream(error);
        return sendJsonError(
          502,
          'api_error',
          error instanceof Error ? error.message : 'Upstream API request failed'
        );
      }

      if (!upstreamResponse.ok) {
        const text = await readUpstreamText(upstreamResponse);
        if (text instanceof UpstreamSilenceError) return silentUpstream(text);
        return upstreamFailure(
          logger,
          'openai-chat-bridge: normalized upstream error',
          'Upstream API',
          upstreamResponse.status,
          text
        );
      }

      const upstreamContentType = upstreamResponse.headers.get('content-type') ?? '';
      if (isJsonContentType(upstreamContentType)) {
        const bodyText = await readUpstreamText(upstreamResponse);
        if (bodyText instanceof UpstreamSilenceError) return silentUpstream(bodyText);
        const normalized = normalizeOpenAiUpstreamError(bodyText, upstreamResponse.status);
        if (normalized) {
          return retryNormalized(
            logger,
            'openai-chat-bridge: normalized 200-with-body upstream error',
            normalized
          );
        }
        upstreamResponse = new Response(bodyText, {
          status: upstreamResponse.status,
          headers: { 'Content-Type': upstreamContentType },
        });
      }

      return sseResponse(upstreamAbort, (controller) =>
        streamChatToAnthropic({
          upstreamResponse,
          controller,
          model: requestModel,
          inputTokens,
          upstreamSilenceMs,
          ...(modelContextWindow !== undefined ? { modelContextWindow } : {}),
        })
      );
    },
  });

  const port = server.port;
  if (typeof port !== 'number')
    throw new Error('OpenAI chat bridge server did not bind to a TCP port');
  logger.info(`openai-chat-bridge: HTTP server listening on port ${port}`);

  return {
    port,
    setSessionThinkingConfig: (sessionId: string, thinking: AnthropicRequest['thinking']) => {
      if (!thinking) {
        sessionThinkingConfigs.delete(sessionId);
        return;
      }
      sessionThinkingConfigs.set(sessionId, thinking);
    },
    stop: () => {
      sessionThinkingConfigs.clear();
      server.stop(true);
    },
  };
}

export const _openAIChatBridgeTesting = {
  toOpenAIMessages,
  toOpenAITools,
  toOpenAIToolChoice,
  buildChatRequest,
  streamChatToAnthropic,
  normaliseChatBaseUrl,
  buildChatCompletionsUrl,
  thinkingToReasoningEffort,
};
