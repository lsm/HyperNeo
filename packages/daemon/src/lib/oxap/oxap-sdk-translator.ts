import { createHash, type UUID } from 'node:crypto';
import type {
  SDKAssistantMessage,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
} from '@hyperneo/shared/sdk';
import superpipe, { type PipelineAPI } from 'superpipe';

export interface OxapTranslatorState {
  sessionId: string;
  terminal: boolean;
  model?: string;
  startedAtMs?: number;
  requestedCompaction?: string;
  tools: ReadonlyArray<{ id: string; settled: boolean }>;
  pending: ReadonlyArray<PendingMessage>;
  segments: ReadonlyArray<{ key: string | null; next: number }>;
}

type ContentPart =
  | { type: 'text'; text: string; citations: null }
  | { type: 'thinking'; thinking: string; signature: string };

interface PendingMessage {
  key: string | null;
  id: string;
  segment: number;
  content: ContentPart[];
}

export interface OxapTranslatorEvent {
  type: string;
  id: string;
  timestamp_ms?: number;
  elapsedMs?: number;
  payload: Record<string, unknown>;
}

export interface OxapTranslation {
  state: OxapTranslatorState;
  messages: SDKMessage[];
}

export function initialOxapTranslatorState(sessionId: string): OxapTranslatorState {
  return { sessionId, terminal: false, tools: [], pending: [], segments: [] };
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function eventUuid(sessionId: string, id: string): UUID {
  const bytes = createHash('sha256')
    .update(JSON.stringify([sessionId, id]))
    .digest('hex');
  return `${bytes.slice(0, 8)}-${bytes.slice(8, 12)}-5${bytes.slice(13, 16)}-a${bytes.slice(17, 20)}-${bytes.slice(20, 32)}` as UUID;
}

function zeroUsage() {
  return {
    input_tokens: 0,
    output_tokens: 0,
    output_tokens_details: { thinking_tokens: 0 },
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
    inference_geo: '',
    iterations: [],
    server_tool_use: { web_fetch_requests: 0, web_search_requests: 0 },
    service_tier: 'standard' as const,
    speed: 'standard' as const,
  };
}

function assistantMessage(
  state: OxapTranslatorState,
  pending: PendingMessage
): SDKAssistantMessage {
  return {
    type: 'assistant',
    uuid: eventUuid(state.sessionId, pending.id),
    session_id: state.sessionId,
    parent_tool_use_id: null,
    message: {
      id: pending.key === null ? pending.id : `${pending.key}:${pending.segment}`,
      type: 'message',
      role: 'assistant',
      model: state.model ?? '',
      container: null,
      context_management: null,
      diagnostics: null,
      stop_details: null,
      stop_reason: null,
      stop_sequence: null,
      usage: zeroUsage(),
      content: pending.content,
    },
  };
}

function translateContent(state: OxapTranslatorState, event: OxapTranslatorEvent): OxapTranslation {
  const part = record(event.payload.part);
  const content: ContentPart | null =
    part.type === 'text' && typeof part.text === 'string'
      ? { type: 'text' as const, text: part.text, citations: null }
      : part.type === 'reasoning' && typeof part.reasoning === 'string'
        ? { type: 'thinking' as const, thinking: part.reasoning, signature: '' }
        : null;
  if (!content) return { state, messages: [] };
  const key =
    typeof event.payload.message_id === 'string' && event.payload.message_id
      ? event.payload.message_id
      : null;
  const index = state.pending.findIndex((message) => message.key === key);
  const prior = state.pending[index];
  const parts = prior ? [...prior.content] : [];
  const last = parts.at(-1);
  if (last?.type === 'text' && content.type === 'text') {
    parts[parts.length - 1] = { ...last, text: last.text + content.text };
  } else if (last?.type === 'thinking' && content.type === 'thinking') {
    parts[parts.length - 1] = { ...last, thinking: last.thinking + content.thinking };
  } else {
    parts.push(content);
  }
  const segment = prior?.segment ?? state.segments.find((entry) => entry.key === key)?.next ?? 0;
  const next: PendingMessage = { key, id: prior?.id ?? event.id, segment, content: parts };
  const pending = [...state.pending];
  if (prior) pending[index] = next;
  else pending.push(next);
  const segments = prior
    ? state.segments
    : [...state.segments.filter((entry) => entry.key !== key), { key, next: segment + 1 }];
  const partial: SDKMessage = {
    type: 'stream_event',
    uuid: eventUuid(state.sessionId, `${event.id}:partial`),
    session_id: state.sessionId,
    parent_tool_use_id: null,
    event: {
      type: 'content_block_delta',
      index: parts.length - 1,
      delta:
        content.type === 'text'
          ? { type: 'text_delta', text: content.text }
          : { type: 'thinking_delta', thinking: content.thinking },
    },
  };
  return { state: { ...state, pending, segments }, messages: [partial] };
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function usageFor(event: OxapTranslatorEvent) {
  const usage = record(event.payload.usage);
  return {
    ...zeroUsage(),
    input_tokens: count(usage.input_tokens),
    output_tokens: count(usage.output_tokens),
    cache_read_input_tokens: count(usage.cache_read_input_tokens),
    cache_creation_input_tokens: count(usage.cache_write_input_tokens),
    output_tokens_details: { thinking_tokens: count(usage.reasoning_tokens) },
  };
}

function toolUse(
  state: OxapTranslatorState,
  event: OxapTranslatorEvent,
  id: string
): SDKAssistantMessage {
  return {
    type: 'assistant',
    uuid: eventUuid(state.sessionId, `${event.id}:tool-use`),
    session_id: state.sessionId,
    parent_tool_use_id: null,
    message: {
      id: event.id,
      type: 'message',
      role: 'assistant',
      model: state.model ?? '',
      container: null,
      context_management: null,
      diagnostics: null,
      stop_details: null,
      stop_reason: null,
      stop_sequence: null,
      usage: zeroUsage(),
      content: [
        {
          type: 'tool_use',
          id,
          name: typeof event.payload.name === 'string' ? event.payload.name : 'unknown',
          input: Object.hasOwn(event.payload, 'arguments_json') ? event.payload.arguments_json : {},
        },
      ],
    },
  };
}

function toolResult(
  state: OxapTranslatorState,
  event: OxapTranslatorEvent,
  id: string
): SDKUserMessage {
  const failed = event.type !== 'action.call.completed';
  const output = failed
    ? (event.payload.error ?? event.payload.reason ?? event.type)
    : event.payload.result;
  const content = typeof output === 'string' ? output : (JSON.stringify(output) ?? '');
  return {
    type: 'user',
    uuid: eventUuid(state.sessionId, `${event.id}:tool-result`),
    session_id: state.sessionId,
    parent_tool_use_id: null,
    isSynthetic: true,
    shouldQuery: false,
    tool_use_result: output,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content, is_error: failed }],
    },
  };
}

function translateTool(state: OxapTranslatorState, event: OxapTranslatorEvent): OxapTranslation {
  const id = event.payload.tool_call_id;
  if (typeof id !== 'string' || !id) return { state, messages: [] };
  const prior = state.tools.find((tool) => tool.id === id);
  if (prior?.settled) return { state, messages: [] };
  const begins = event.type === 'action.call.requested' || event.type === 'action.call.started';
  const ends = ['action.call.completed', 'action.call.failed', 'action.call.cancelled'].includes(
    event.type
  );
  if (!begins && !ends) return { state, messages: [] };
  const messages: SDKMessage[] = [];
  if (!prior) messages.push(toolUse(state, event, id));
  if (ends) messages.push(toolResult(state, event, id));
  const tools = [...state.tools.filter((tool) => tool.id !== id), { id, settled: ends }];
  return { state: { ...state, tools }, messages };
}

function durationMs(state: OxapTranslatorState, event: OxapTranslatorEvent): number | undefined {
  const reported = count(event.payload.duration_ms);
  if (reported > 0) return reported;
  if (state.startedAtMs !== undefined && count(event.timestamp_ms) >= state.startedAtMs)
    return count(event.timestamp_ms) - state.startedAtMs;
  return event.elapsedMs;
}

function terminalMessage(state: OxapTranslatorState, event: OxapTranslatorEvent): SDKResultMessage {
  const failed = event.type !== 'run.completed';
  const error = record(event.payload.error);
  const reason = typeof event.payload.stop_reason === 'string' ? event.payload.stop_reason : null;
  const response = record(event.payload.final_response);
  const base = {
    type: 'result' as const,
    uuid: eventUuid(state.sessionId, event.id),
    session_id: state.sessionId,
    duration_ms: durationMs(state, event),
    num_turns: state.startedAtMs !== undefined || !failed ? 1 : undefined,
    is_error: failed,
    stop_reason: reason,
    usage: usageFor(event),
    modelUsage: {},
    permission_denials: [],
  };
  if (failed) {
    const message =
      typeof error.message === 'string'
        ? error.message
        : typeof event.payload.reason === 'string'
          ? event.payload.reason
          : event.type;
    return {
      ...base,
      subtype: 'error_during_execution',
      errors: [message],
    } as unknown as SDKResultMessage;
  }
  return {
    ...base,
    subtype: 'success',
    result: typeof response.content === 'string' ? response.content : '',
  } as unknown as SDKResultMessage;
}

function translate(state: OxapTranslatorState, event: OxapTranslatorEvent): OxapTranslation {
  if (state.terminal) return { state, messages: [] };
  if (event.type === 'run.started') {
    return {
      state: {
        ...state,
        model: typeof event.payload.model_id === 'string' ? event.payload.model_id : state.model,
        startedAtMs: count(event.payload.started_at_ms) || count(event.timestamp_ms) || undefined,
      },
      messages: [],
    };
  }
  if (
    event.type === 'run.compaction.started' &&
    event.payload.reason === 'requested' &&
    typeof event.payload.compaction_id === 'string'
  ) {
    return { state: { ...state, requestedCompaction: event.payload.compaction_id }, messages: [] };
  }
  if (
    event.type === 'run.compaction.ended' &&
    state.requestedCompaction &&
    event.payload.compaction_id === state.requestedCompaction
  ) {
    return {
      state: { ...state, requestedCompaction: undefined },
      messages:
        event.payload.outcome === 'completed'
          ? [
              {
                type: 'system',
                subtype: 'compact_boundary',
                uuid: eventUuid(state.sessionId, event.id),
                session_id: state.sessionId,
                compact_metadata: { trigger: 'manual', pre_tokens: 0 },
              },
            ]
          : [],
    };
  }
  if (event.type === 'content.delta') {
    return translateContent(state, event);
  }
  if (event.type === 'stream.flush') {
    return {
      state: { ...state, pending: [] },
      messages: state.pending.map((message) => assistantMessage(state, message)),
    };
  }
  if (event.type.startsWith('action.call.')) {
    const tool = translateTool(state, event);
    if (!tool.messages.length) return tool;
    return {
      state: { ...tool.state, pending: [] },
      messages: [
        ...state.pending.map((message) => assistantMessage(state, message)),
        ...tool.messages,
      ],
    };
  }
  if (['run.completed', 'run.failed', 'run.cancelled'].includes(event.type)) {
    const model = event.payload.model_id;
    const completed = { ...state, model: typeof model === 'string' && model ? model : state.model };
    const unavailable =
      event.type === 'run.completed' &&
      String(record(event.payload.final_response).content ?? '')
        .trim()
        .match(/^Error: Execution failed: Model "(.+)" is not available\.$/)?.[1];
    if (unavailable)
      return {
        state: { ...completed, terminal: true, pending: [] },
        messages: [
          terminalMessage(completed, {
            ...event,
            type: 'run.failed',
            payload: {
              ...event.payload,
              error: {
                message: `Copilot cannot use model "${unavailable}" on this account. Choose another model.`,
              },
            },
          }),
        ],
      };
    return {
      state: { ...completed, terminal: true, pending: [] },
      messages: [
        ...state.pending.map((message) => assistantMessage(completed, message)),
        terminalMessage(completed, event),
      ],
    };
  }
  return { state, messages: [] };
}

export const translateOxapEvent = (superpipe({})('oap.sdk.translate') as PipelineAPI)
  .input(['state', 'event'])
  .pipe(translate, ['state', 'event'], 'translation')
  .end('translation') as (
  state: OxapTranslatorState,
  event: OxapTranslatorEvent
) => OxapTranslation;
