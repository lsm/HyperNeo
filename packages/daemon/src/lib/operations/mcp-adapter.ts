import { explainNeoRefusal } from '@hyperneo/shared/types/neo-refusals';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { resolveOperationRegistry } from './registry.ts';
import { z } from 'zod';
import { invokeOperation, type OperationOutcome } from './invoke.ts';
import type { CallerIdentity } from './caller.ts';
import type { OperationRegistrySource } from './registry.ts';
import { Logger } from '../logger.ts';
import { MAX_IMAGE_BASE64_SIZE } from '../session/message-persistence.ts';

const log = new Logger('operations-mcp');

export const OperationMcpInvocationSchema = z.object({
  name: z.string().min(1),
  input: z.looseObject({}).optional(),
});

type TextBlock = { type: 'text'; text: string };
export type McpResult = { content: [TextBlock, ...CallToolResult['content']]; isError?: boolean };

function mcpResult(value: unknown, isError = false): McpResult {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value ?? null) }],
    ...(isError ? { isError: true } : {}),
  };
}

function desktopCallResult(value: unknown, timing: { at: string; ms: number }): McpResult {
  const { content = [], ...rest } = value as {
    content?: CallToolResult['content'];
    reason?: unknown;
  };
  return {
    content: [
      mcpResult({ ...rest, ...timing }).content[0],
      ...content.map((block) =>
        block.type === 'image' &&
        typeof block.data === 'string' &&
        block.data.length > MAX_IMAGE_BASE64_SIZE
          ? {
              type: 'text' as const,
              text: `Screenshot omitted: ${block.data.length} base64 bytes exceeds the ${MAX_IMAGE_BASE64_SIZE}-byte model image limit. Call get_window_state again with a smaller max_image_dimension.`,
            }
          : block
      ),
    ],
    ...(rest.reason === 'driver_error' ? { isError: true } : {}),
  };
}

export type OperationRefusal = { operation: string; reason: string; accepted?: true };

const AcceptedRecords = z.object({ ok: z.literal(true), records: z.array(z.string()) });

export function operationRefusal(
  operation: string,
  outcome: OperationOutcome
): OperationRefusal | null {
  if (outcome.kind === 'failed') return { operation, reason: outcome.code };
  const value = outcome.value as { ok?: unknown; accepted?: unknown; reason?: unknown } | null;
  return value &&
    typeof value === 'object' &&
    (value.ok === false || value.accepted === false) &&
    typeof value.reason === 'string'
    ? { operation, reason: value.reason }
    : null;
}

export function createOperationMcpHandler(
  registry: OperationRegistrySource,
  resolveCaller: (operation: string) => CallerIdentity | Promise<CallerIdentity>,
  recordRefusal: (refusal: OperationRefusal) => void | Promise<void> = () => {},
  fullDesktopSnapshots?: () => boolean
) {
  return async (args: unknown) => {
    const parsed = OperationMcpInvocationSchema.safeParse(args);
    if (!parsed.success) {
      return mcpResult({ code: 'invalid_input', message: parsed.error.message }, true);
    }
    const started = performance.now();
    const timing = () => ({
      at: new Date().toISOString(),
      ms: Math.round(performance.now() - started),
    });
    const desktop = parsed.data.name === 'desktop.call';
    try {
      const caller = await resolveCaller(parsed.data.name);
      let input = parsed.data.input;
      if (desktop && input?.tool === 'get_window_state' && fullDesktopSnapshots?.()) {
        const read = z.looseObject({ since: z.unknown().optional() }).safeParse(input.args);
        if (read.success) {
          const { since: _since, ...full } = read.data;
          input = { ...input, args: full };
        }
      }
      const outcome = await invokeOperation(
        resolveOperationRegistry(registry),
        parsed.data.name,
        input,
        {
          ...caller,
          source: 'mcp',
        }
      );
      const refusal = operationRefusal(parsed.data.name, outcome);
      if (refusal) await recordRefusal(refusal);
      if (!refusal && outcome.kind === 'completed') {
        const recorded = AcceptedRecords.safeParse(outcome.value);
        if (recorded.success)
          for (const reason of recorded.data.records) {
            try {
              await recordRefusal({ operation: parsed.data.name, reason, accepted: true });
            } catch (error) {
              log.warn('Accepted operation record audit failed', parsed.data.name, error);
            }
          }
      }
      if (outcome.kind === 'completed' && desktop)
        return desktopCallResult(outcome.value, timing());
      return outcome.kind === 'completed'
        ? mcpResult(
            /^(neo|memory)\./.test(parsed.data.name)
              ? explainNeoRefusal(outcome.value)
              : outcome.value
          )
        : mcpResult(
            { code: outcome.code, message: outcome.message, ...(desktop ? timing() : {}) },
            true
          );
    } catch (error) {
      return mcpResult(
        {
          code: 'invocation_failed',
          message: error instanceof Error ? error.message : String(error),
          ...(desktop ? timing() : {}),
        },
        true
      );
    }
  };
}
