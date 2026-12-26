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
    let onAnswerStage: CallerIdentity['onAnswerStage'];
    let onQuestionKind: CallerIdentity['onQuestionKind'];
    if (parsed.data.name === 'neo.question.answer') {
      const times = { wait: 0, lookup: 0, write: 0, other: 0, send: 0 };
      let stage: keyof typeof times = 'wait';
      const start = context.receivedAtMs ?? performance.now();
      let since = start;
      const advance = (next: keyof typeof times, now = performance.now()) => {
        times[stage] += now - since;
        since = now;
        stage = next;
      };
      onAnswerStage = advance;
      context.onSending = () => advance('send');
      const period = 20;
      let last = start;
      let maxLag = 0;
      const sample = (now = performance.now()) => {
        maxLag = Math.max(maxLag, now - last - period);
        last = now;
      };
      const timer =
        context.receivedAtMs === undefined ? undefined : setInterval(() => sample(), period);
      let cardKind = 'unknown';
      onQuestionKind = (kind) => {
        if (kind === 'choice' || kind === 'yesno' || kind === 'reply') cardKind = kind;
      };
      context.onReply = (elapsedMs, result) => {
        clearInterval(timer);
        advance('send', start + elapsedMs);
        sample(start + elapsedMs);
        const round = (ms: number) => Math.round(ms * 100) / 100;
        const ok = (result as { ok?: boolean } | undefined)?.ok;
        emitStructuredLogEvent({
          level: 'info',
          source: 'logger',
          module: 'hyperneo:daemon:operations',
          args: ['neo.question.answer.reply'],
          metadata: {
            cardKind,
            elapsedMs: round(elapsedMs),
            waitMs: round(times.wait),
            lookupMs: round(times.lookup),
            writeMs: round(times.write),
            otherMs: round(times.other),
            sendMs: round(times.send),
            maxLagMs: round(maxLag),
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
        ...(onQuestionKind && { onQuestionKind, onAnswerStage }),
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
