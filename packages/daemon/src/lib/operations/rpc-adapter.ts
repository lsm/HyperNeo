import { resolveOperationRegistry } from './registry.ts';
import {
  emitStructuredLogEvent,
  ErrorCode,
  MessageHubHandlerError,
  type CallContext,
  type RequestHandler,
} from '@hyperneo/shared';
import { z } from 'zod';
import { invokeOperation } from './invoke.ts';
import { LOCAL_RPC_PRINCIPAL, type CallerIdentity } from './caller.ts';
import type { OperationRegistrySource } from './registry.ts';

const InvocationSchema = z.object({ name: z.string().min(1), input: z.unknown().optional() });

export function createOperationRpcHandler(
  registry: OperationRegistrySource,
  resolveCaller: (context: CallContext) => CallerIdentity | Promise<CallerIdentity>
): RequestHandler {
  return async (data, context) => {
    const parsed = InvocationSchema.safeParse(data);
    if (!parsed.success) {
      throw new MessageHubHandlerError(parsed.error.message, ErrorCode.INVALID_PARAMS);
    }
    let onQuestionKind: CallerIdentity['onQuestionKind'];
    if (parsed.data.name === 'neo.question.answer') {
      let cardKind = 'unknown';
      onQuestionKind = (kind) => {
        if (kind === 'choice' || kind === 'yesno' || kind === 'reply') cardKind = kind;
      };
      context.onReply = (elapsedMs, result) => {
        const ok = (result as { ok?: boolean } | undefined)?.ok;
        emitStructuredLogEvent({
          level: 'info',
          source: 'logger',
          module: 'hyperneo:daemon:operations',
          args: ['neo.question.answer.reply'],
          metadata: {
            cardKind,
            elapsedMs: Math.round(elapsedMs * 100) / 100,
            outcome: ok === true ? 'accepted' : ok === false ? 'rejected' : 'error',
          },
        });
      };
    }
    const caller = await resolveCaller(context);
    const outcome = await invokeOperation(
      resolveOperationRegistry(registry),
      parsed.data.name,
      parsed.data.input,
      {
        ...caller,
        ...(onQuestionKind && { onQuestionKind }),
        source: 'rpc',
        clientId: context.clientId,
        principal: LOCAL_RPC_PRINCIPAL,
      }
    );
    if (outcome.kind === 'completed') return outcome.value;
    const code =
      outcome.code === 'unknown_operation'
        ? ErrorCode.METHOD_NOT_FOUND
        : outcome.code === 'invalid_input'
          ? ErrorCode.INVALID_PARAMS
          : ErrorCode.HANDLER_ERROR;
    throw new MessageHubHandlerError(outcome.message, code);
  };
}
