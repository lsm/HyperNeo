import { anthropicErrorTypeForHttpStatus } from '@hyperneo/shared/provider/error-taxonomy';
import type { Logger } from '../../logger.js';
import type { AnthropicRequest, ToolChoice } from '../provider-anthropic-compat/translator.js';
import { sendJsonError, sendRetryableUpstreamError } from './json-error-response.js';
import {
  asRecord,
  type NormalizedUpstreamError,
  normalizeOpenAiUpstreamError,
  tryParseJsonObject,
} from './normalize-upstream-error.js';

const TOOL_CHOICE_MODES = new Map([
  ['auto', 'auto'],
  ['none', 'none'],
  ['any', 'required'],
] as const);

export function toolChoiceMode(type: ToolChoice['type']) {
  return type === 'tool' ? undefined : TOOL_CHOICE_MODES.get(type);
}

export function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
}

export function probeResponse(
  req: Request,
  pathname: string,
  models: object
): Response | undefined {
  if (pathname === '/health' || pathname === '/v1/health') return new Response('ok');
  if (pathname === '/v1/models' && req.method === 'GET') return jsonResponse(models);
  return undefined;
}

export async function countTokensResponse(
  req: Request,
  count: (body: AnthropicRequest) => number
): Promise<Response> {
  try {
    return jsonResponse({ input_tokens: count((await req.json()) as AnthropicRequest) });
  } catch {
    return sendJsonError(400, 'invalid_request_error', 'Bad Request');
  }
}

export async function readMessagesRequest(
  req: Request,
  pathname: string
): Promise<AnthropicRequest | Response> {
  if (pathname !== '/v1/messages' || req.method !== 'POST') {
    return sendJsonError(501, 'api_error', 'Not implemented');
  }
  let body: AnthropicRequest;
  try {
    body = (await req.json()) as AnthropicRequest;
  } catch {
    return sendJsonError(400, 'invalid_request_error', 'Bad Request: invalid JSON');
  }
  if (!body.model || !Array.isArray(body.messages)) {
    return sendJsonError(
      400,
      'invalid_request_error',
      'Missing required fields: model and messages'
    );
  }
  return body;
}

export function abortOnDisconnect(signal: AbortSignal): AbortController {
  const abort = new AbortController();
  if (signal.aborted) abort.abort();
  else signal.addEventListener('abort', () => abort.abort(), { once: true });
  return abort;
}

export function upstreamErrorMessage(api: string, status: number, text: string): string {
  const message = asRecord(tryParseJsonObject(text)?.error)?.message;
  if (typeof message === 'string' && message) return message;
  return text || `${api} request failed with status ${status}`;
}

export function retryNormalized(
  logger: Logger,
  what: string,
  normalized: NormalizedUpstreamError
): Response {
  logger.warn(
    `${what} to retryable ${normalized.type} (${normalized.status}): ${normalized.message.slice(0, 200)}`
  );
  return sendRetryableUpstreamError(normalized);
}

export function upstreamFailure(
  logger: Logger,
  what: string,
  api: string,
  status: number,
  text: string
): Response {
  const normalized = normalizeOpenAiUpstreamError(text, status);
  if (normalized) return retryNormalized(logger, what, normalized);
  return sendJsonError(
    status,
    anthropicErrorTypeForHttpStatus(status),
    upstreamErrorMessage(api, status, text)
  );
}

export function sseResponse(
  upstreamAbort: AbortController,
  write: (controller: ReadableStreamDefaultController<Uint8Array>) => Promise<void>
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      void write(controller);
    },
    cancel() {
      upstreamAbort.abort();
    },
  });
  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  });
}

export async function* readSseBlocks(
  read: () => Promise<{ value?: Uint8Array; done: boolean }>
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = blocks.pop() ?? '';
    yield* blocks;
  }
  buffer += decoder.decode();
  if (buffer) yield buffer;
}
