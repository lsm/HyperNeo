import { COPILOT_QUOTA_MARKER } from './quota-error.js';
import { sendNodeJsonError as sendJsonError } from '../shared/json-error-response.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CopilotSession, MessageOptions, SessionEvent } from '@github/copilot-sdk';
import type { ToolBridgeRegistry } from './tool-bridge.js';
import { attachUserImagesToToolResults, type ToolResult } from './conversation.js';
import type { BridgeImage } from './prompt.js';
import { AnthropicStreamWriter, estimateTokens } from './sse.js';
import type { ContextUsageStore, CopilotUsageInfoData } from './context-usage.js';
import type { AnthropicErrorType } from '../shared/error-envelope.js';
import { Logger } from '../../logger.js';

const logger = new Logger('anthropic-copilot-streaming');

export const STREAMING_TIMEOUT_MS = 5 * 60 * 1000;

export type StreamingOutcome = { kind: 'completed' } | { kind: 'tool_use'; toolCallIds: string[] };

export interface StreamingContextUsageOptions {
  store: ContextUsageStore;
  requestKey: string;
  outputTokenLimit?: number;
}

export interface ResumeUserInput {
  text: string;
  images: BridgeImage[];
}

const STATUS_ERROR_TYPES: Record<number, AnthropicErrorType> = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  402: 'rate_limit_error',
  403: 'authentication_error',
  404: 'not_found_error',
  413: 'request_too_large',
  429: 'rate_limit_error',
  529: 'overloaded_error',
};

function classifyError(message: string): { status: number; type: AnthropicErrorType } {
  const status = Number(message.match(/\b([45]\d{2})\b/)?.[1] ?? 500);
  return { status, type: STATUS_ERROR_TYPES[status] ?? 'api_error' };
}

function streamSession(
  session: CopilotSession,
  model: string,
  req: IncomingMessage,
  res: ServerResponse,
  registry: ToolBridgeRegistry | undefined,
  startFn: (finish: () => void, writeFailed: () => void) => void,
  onDone: () => void,
  inputText = '',
  contextUsage?: StreamingContextUsageOptions
): Promise<StreamingOutcome> {
  const writer = new AnthropicStreamWriter();
  writer.configure(model, estimateTokens(inputText.length));

  let sessionDone = false;
  let pendingDeltas: string[] = [];
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

  function flushDeltas(): void {
    if (pendingDeltas.length === 0) return;
    writer.flushDeltas(res, pendingDeltas);
    pendingDeltas = [];
  }

  const { promise, resolve } = Promise.withResolvers<StreamingOutcome>();

  function settle(): boolean {
    if (sessionDone) return false;
    sessionDone = true;
    clearTimeout(timeoutHandle);
    unsubscribe();
    return true;
  }

  function release(): void {
    registry?.clearActiveResponse();
    onDone();
    session.disconnect().catch(() => {});
  }

  function replyFailure(message: string, status = 500, type: AnthropicErrorType = 'api_error') {
    if (writer.hasStarted()) {
      writer.sendFailed(res, type, message);
      res.end();
    } else {
      sendJsonError(res, status, type, message);
    }
  }

  function finishCompleted(): void {
    if (!settle()) return;
    release();
    resolve({ kind: 'completed' });
  }

  function finishToolUse(toolCallIds: string[]): void {
    if (settle()) resolve({ kind: 'tool_use', toolCallIds });
  }

  if (registry) {
    registry.setActiveResponse(writer, res);
    registry.setOnToolUseEmitted(finishToolUse);
  }

  const unsubscribe = session.on((event: SessionEvent) => {
    switch (event.type) {
      case 'assistant.message_delta':
        if (typeof event.data.deltaContent === 'string' && event.data.deltaContent)
          pendingDeltas.push(event.data.deltaContent);
        break;

      case 'assistant.message':
        if (
          pendingDeltas.length === 0 &&
          typeof event.data.content === 'string' &&
          event.data.content
        ) {
          pendingDeltas.push(event.data.content);
        }
        flushDeltas();
        break;

      case 'session.usage_info': {
        const snapshot = contextUsage?.store.updateForSession(
          session as object,
          contextUsage.requestKey,
          model,
          event.data as CopilotUsageInfoData,
          contextUsage.outputTokenLimit
        );
        if (snapshot) writer.updateInputTokens(snapshot.totalTokens);
        break;
      }

      case 'session.idle':
        flushDeltas();
        writer.sendCompleted(res);
        res.end();
        finishCompleted();
        break;

      case 'session.error': {
        const { errorCode, providerErrorCode, message } = event.data;
        const detail = message || 'Session error';
        logger.warn(`Copilot session error: ${detail}`);
        flushDeltas();
        const quotaExhausted =
          errorCode === 'quota_exceeded' ||
          providerErrorCode === 'quota_exceeded' ||
          /^You have exceeded your monthly quota\b/i.test(detail);
        if (quotaExhausted) {
          replyFailure(`${COPILOT_QUOTA_MARKER} ${detail}`, 402, 'rate_limit_error');
        } else {
          const { status, type } = classifyError(detail);
          replyFailure(detail, status, type);
        }
        finishCompleted();
        break;
      }

      default:
        break;
    }
  });

  timeoutHandle = setTimeout(() => {
    if (!settle()) return;
    logger.warn(`Copilot streaming timed out after ${STREAMING_TIMEOUT_MS}ms — aborting session`);
    registry?.clearActiveResponse();
    registry?.rejectAll(new Error('Streaming timeout'));
    onDone();
    session.abort().catch(() => {});
    session.disconnect().catch(() => {});
    replyFailure('Streaming timeout');
    resolve({ kind: 'completed' });
  }, STREAMING_TIMEOUT_MS);
  timeoutHandle.unref();

  req.on('close', () => {
    if (sessionDone) return;
    sessionDone = true;
    clearTimeout(timeoutHandle);
    session.abort().catch(() => {});
    registry?.rejectAll(new Error('Client disconnected'));
    unsubscribe();
    release();
    res.end();
    resolve({ kind: 'completed' });
  });

  startFn(finishCompleted, () => {
    if (!sessionDone) replyFailure('Internal streaming error');
  });

  return promise;
}

export function runSessionStreaming(
  session: CopilotSession,
  prompt: string,
  model: string,
  req: IncomingMessage,
  res: ServerResponse,
  registry?: ToolBridgeRegistry,
  onDone: () => void = () => {},
  inputText = '',
  contextUsage?: StreamingContextUsageOptions,
  attachments?: MessageOptions['attachments']
): Promise<StreamingOutcome> {
  return streamSession(
    session,
    model,
    req,
    res,
    registry,
    (finish, writeFailed) => {
      session
        .send({ prompt, ...(attachments?.length ? { attachments } : {}) })
        .catch((err: unknown) => {
          logger.error('Failed to send prompt to Copilot session:', err);
          writeFailed();
          session.abort().catch(() => {});
          finish();
        });
    },
    onDone,
    inputText,
    contextUsage
  );
}

export function resumeSessionStreaming(
  session: CopilotSession,
  model: string,
  req: IncomingMessage,
  res: ServerResponse,
  registry: ToolBridgeRegistry,
  toolResults: ToolResult[],
  onDone: () => void = () => {},
  inputText = '',
  contextUsage?: StreamingContextUsageOptions,
  userInput?: ResumeUserInput
): Promise<StreamingOutcome> {
  const resolveAll = (results: ToolResult[]) => {
    for (const { toolUseId, result, isError, images } of results) {
      registry.resolveToolResult(toolUseId, result, isError, images);
    }
  };
  return streamSession(
    session,
    model,
    req,
    res,
    registry,
    () => {
      if (!userInput) {
        resolveAll(toolResults);
        return;
      }
      session
        .send({
          prompt: userInput.text || 'See the attached image.',
          attachments: userInput.images.map((i) => ({
            type: 'blob' as const,
            data: i.data,
            mimeType: i.mediaType,
          })),
          mode: 'immediate',
        })
        .then(
          () => resolveAll(toolResults),
          (err: unknown) => {
            logger.warn(
              'Failed to steer Copilot session with user images, using tool result:',
              err
            );
            resolveAll(
              attachUserImagesToToolResults(toolResults, userInput.text, userInput.images)
            );
          }
        );
    },
    onDone,
    inputText,
    contextUsage
  );
}
