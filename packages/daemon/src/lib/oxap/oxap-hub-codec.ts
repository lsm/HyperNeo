import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';

export const OXAP_ENVELOPE = {
  protocol: 'oxap',
  version: '0.2',
  profile: 'oxap.agent-control-core',
} as const;

export type OxapHubFrame =
  | { kind: 'response'; id: number; result: unknown }
  | {
      kind: 'refusal';
      id: number;
      code: string;
      message: string;
      feature?: string;
      retryable: boolean;
    }
  | {
      kind: 'event';
      id: number;
      event: string;
      data: Record<string, unknown>;
    };

const HubId = z.number().refine(Number.isSafeInteger, 'Hub id must be a safe integer');
const WireFrame = z.union([
  z.looseObject({ id: HubId, event: z.string().min(1), ok: z.never().optional() }),
  z
    .looseObject({
      id: HubId,
      ok: z.literal(true),
      result: z.unknown(),
      event: z.never().optional(),
    })
    .refine((frame) => Object.hasOwn(frame, 'result'), 'Response needs a result'),
  z.looseObject({
    id: HubId,
    ok: z.literal(false),
    event: z.never().optional(),
    result: z.null().optional(),
    error: z.looseObject({ code: z.string().min(1), message: z.string() }),
  }),
]);
const Request = z.object({
  id: HubId,
  op: z.string().min(1),
  parameters: z
    .record(z.string(), z.unknown())
    .refine(
      (parameters) => !Object.hasOwn(parameters, 'id') && !Object.hasOwn(parameters, 'op'),
      'Parameters cannot replace id or op'
    ),
});

function readFrame(line: string): z.infer<typeof WireFrame> {
  return WireFrame.parse(JSON.parse(line));
}

function classifyFrame(frame: z.infer<typeof WireFrame>): OxapHubFrame {
  if (frame.ok === undefined)
    return { kind: 'event', id: frame.id, event: frame.event, data: frame };
  if (!frame.ok) {
    const details = frame.error.details;
    const feature =
      details && typeof details === 'object' && !Array.isArray(details)
        ? (details as Record<string, unknown>).feature
        : undefined;
    return {
      kind: 'refusal',
      id: frame.id,
      code: frame.error.code,
      message: frame.error.message,
      ...(typeof feature === 'string' && feature ? { feature } : {}),
      retryable: frame.error.code === 'busy',
    };
  }
  return { kind: 'response', id: frame.id, result: frame.result };
}

function prepareRequest(id: number, op: string, parameters: Record<string, unknown>) {
  return Request.parse({ id, op, parameters });
}

function writeRequest(request: z.infer<typeof Request>): string {
  return `${JSON.stringify({ id: request.id, op: request.op, ...request.parameters })}\n`;
}

const encode = (superpipe({})('oap.hub.encode') as PipelineAPI)
  .input(['id', 'op', 'parameters'])
  .pipe(prepareRequest, ['id', 'op', 'parameters'], 'request')
  .pipe(writeRequest, 'request', 'line')
  .end('line') as (id: number, op: string, parameters: Record<string, unknown>) => string;

export function encodeOxapHubRequest(
  id: number,
  op: string,
  parameters: Record<string, unknown> = {}
): string {
  return encode(id, op, parameters);
}

export const decodeOxapHubLine = (superpipe({})('oap.hub.decode') as PipelineAPI)
  .input('line')
  .pipe(readFrame, 'line', 'frame')
  .pipe(classifyFrame, 'frame', 'decoded')
  .end('decoded') as (line: string) => OxapHubFrame;
