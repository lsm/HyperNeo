import type { AnthropicErrorType } from './error-envelope.js';
import {
  GLM_RATE_LIMIT_CODE,
  GLM_TRANSIENT_BODY_SUBSTRINGS,
  OVERLOAD_MESSAGE_PATTERN,
  RATE_LIMIT_MESSAGE_PATTERN,
  SERVER_FAILURE_CODES,
  SERVER_FAILURE_MESSAGE_PATTERN,
  TRANSIENT_OVERLOAD_CODES,
  TRANSIENT_RATE_LIMIT_CODES,
} from '@hyperneo/shared/provider/error-taxonomy';
import { serverFailureMessage } from './server-failure.js';

export type NormalizedUpstreamError = {
  type: AnthropicErrorType;
  status: number;
  message: string;
};

export const GLM_TRANSIENT_ERROR_SUBSTRINGS: readonly string[] = GLM_TRANSIENT_BODY_SUBSTRINGS;

function rateLimit(message: string): NormalizedUpstreamError {
  return { type: 'rate_limit_error', status: 429, message };
}

function overloaded(message: string): NormalizedUpstreamError {
  return { type: 'overloaded_error', status: 529, message };
}

function serverFailure(
  detail: string | undefined,
  status: number,
  code?: string
): NormalizedUpstreamError {
  const own = [status, Number(code)].find((value) => value >= 500 && value < 600) ?? 500;
  return { type: 'api_error', status: own, message: serverFailureMessage(detail, own) };
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function tryParseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return undefined;
  }
}

export function readStringField(
  obj: Record<string, unknown> | undefined,
  key: string
): string | undefined {
  const value = obj?.[key];
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

export function readUnsupportedImageError(body: string): string | undefined {
  const error = tryParseJsonObject(body)?.error;
  if (!error || typeof error !== 'object') return undefined;
  const message = readStringField(error as Record<string, unknown>, 'message');
  return message && /^image input is not supported\b/i.test(message) ? message : undefined;
}

function containsAny(haystack: string, needles: readonly string[]): boolean {
  return needles.some((needle) => haystack.includes(needle));
}

export function isJsonContentType(contentType: string): boolean {
  return /application\/(?:[\w.+-]+\+)?json/i.test(contentType);
}

export function normalizeGlmUpstreamError(
  body: string,
  _status: number
): NormalizedUpstreamError | null {
  if (!body) return null;

  const parsed = tryParseJsonObject(body);
  const errorObj =
    parsed?.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)
      ? (parsed.error as Record<string, unknown>)
      : undefined;
  const codeField = readStringField(errorObj, 'code') ?? readStringField(parsed, 'code');
  const messageForMatching =
    readStringField(errorObj, 'message') ??
    readStringField(parsed, 'message') ??
    readStringField(errorObj, 'detail') ??
    readStringField(parsed, 'detail');
  const messageField = messageForMatching ?? body;

  const isTransientCode = codeField === GLM_RATE_LIMIT_CODE;
  const hasOverloadText = parsed
    ? messageForMatching !== undefined &&
      containsAny(messageForMatching, GLM_TRANSIENT_ERROR_SUBSTRINGS)
    : containsAny(body, GLM_TRANSIENT_ERROR_SUBSTRINGS);

  if (!isTransientCode && !hasOverloadText) return null;

  if (isTransientCode) {
    return rateLimit(messageField);
  }
  return overloaded(messageField);
}

const OPENAI_RATE_LIMIT_PATTERN = RATE_LIMIT_MESSAGE_PATTERN;
const OPENAI_OVERLOAD_PATTERN = OVERLOAD_MESSAGE_PATTERN;
const TRANSIENT_RATE_LIMIT_TYPES = TRANSIENT_RATE_LIMIT_CODES;
const TRANSIENT_OVERLOAD_TYPES = TRANSIENT_OVERLOAD_CODES;

export function isOpenAiTransientErrorType(type: string): boolean {
  const t = type.toLowerCase();
  return (
    TRANSIENT_RATE_LIMIT_TYPES.has(t) ||
    TRANSIENT_OVERLOAD_TYPES.has(t) ||
    SERVER_FAILURE_CODES.has(t)
  );
}

export function normalizeOpenAiUpstreamError(
  body: string,
  status: number
): NormalizedUpstreamError | null {
  const isServerStatus = status >= 500 && status !== 501 && status !== 529;
  if (!body) return isServerStatus ? serverFailure(undefined, status) : null;

  const parsed = tryParseJsonObject(body);
  const errorValue = parsed?.error;
  const errorObj =
    errorValue && typeof errorValue === 'object' && !Array.isArray(errorValue)
      ? (errorValue as Record<string, unknown>)
      : undefined;
  const errorString = typeof errorValue === 'string' ? errorValue : undefined;
  const typeField = (
    readStringField(errorObj, 'type') ?? readStringField(parsed, 'type')
  )?.toLowerCase();
  const codeField = (
    readStringField(errorObj, 'code') ??
    readStringField(parsed, 'code') ??
    readStringField(errorObj, 'status') ??
    readStringField(parsed, 'status') ??
    errorString
  )?.toLowerCase();
  const messageForMatching =
    readStringField(errorObj, 'message') ??
    readStringField(parsed, 'message') ??
    readStringField(errorObj, 'detail') ??
    readStringField(parsed, 'detail') ??
    errorString;
  const messageField = messageForMatching ?? body;

  const hasCode = (codes: ReadonlySet<string>) =>
    [typeField, codeField].some((value) => value !== undefined && codes.has(value));
  const isRateType = hasCode(TRANSIENT_RATE_LIMIT_TYPES);
  const isOverloadType = hasCode(TRANSIENT_OVERLOAD_TYPES);
  const isServerType = hasCode(SERVER_FAILURE_CODES);

  const isExplicitClientStatus = status >= 400 && status < 500;
  if (isExplicitClientStatus && !isRateType && !isOverloadType && !isServerType) return null;

  const plainText = isServerStatus && !parsed && !body.trimStart().startsWith('<') ? body : '';
  const messageEvidence = messageForMatching ?? plainText;
  if (isRateType) return rateLimit(messageField);
  if (isOverloadType || status === 529) return overloaded(messageField);
  if (OPENAI_RATE_LIMIT_PATTERN.test(messageEvidence)) return rateLimit(messageField);
  if (OPENAI_OVERLOAD_PATTERN.test(messageEvidence)) return overloaded(messageField);
  if (isServerType || isServerStatus || SERVER_FAILURE_MESSAGE_PATTERN.test(messageEvidence))
    return serverFailure(messageForMatching ?? (parsed ? undefined : body), status, codeField);
  return null;
}

export function normalizeUpstreamError(
  body: string,
  status: number
): NormalizedUpstreamError | null {
  return normalizeGlmUpstreamError(body, status) ?? normalizeOpenAiUpstreamError(body, status);
}
