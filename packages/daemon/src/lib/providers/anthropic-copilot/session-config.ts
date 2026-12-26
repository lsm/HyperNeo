import { approveAll, type SessionConfig } from '@github/copilot-sdk';
import type { Logger } from '../../logger.js';
import type { ReasoningEffort } from './reasoning-effort.js';

const QUOTA_ERROR_MARKERS = ['402', 'no quota', 'quota exceeded', 'insufficient_quota'];

export function sharedSessionConfig(options: {
  model: string;
  systemMessage: string | undefined;
  cwd: string;
  reasoningEffort: ReasoningEffort | undefined;
  userInputAnswer: string;
  logger: Logger;
}) {
  const { model, systemMessage, cwd, reasoningEffort, userInputAnswer, logger } = options;
  return {
    clientName: 'neokai-anthropic-copilot',
    model,
    streaming: true,
    workingDirectory: cwd,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(systemMessage
      ? { systemMessage: { mode: 'replace' as const, content: systemMessage } }
      : {}),
    onPermissionRequest: approveAll,
    onUserInputRequest: () => Promise.resolve({ answer: userInputAnswer, wasFreeform: true }),
    hooks: {
      onPreToolUse: () => Promise.resolve({ permissionDecision: 'allow' as const }),
      onPostToolUse: () => {},
      onErrorOccurred: (input) => {
        const errorMsg = typeof input.error === 'string' ? input.error : String(input.error);
        logger.warn(
          `SDK error (${input.errorContext}, recoverable=${String(input.recoverable)}): ${errorMsg}`
        );
        const lowerMsg = errorMsg.toLowerCase();
        const isQuotaError = QUOTA_ERROR_MARKERS.some((marker) => lowerMsg.includes(marker));
        if (
          !isQuotaError &&
          input.recoverable &&
          (input.errorContext === 'model_call' || input.errorContext === 'tool_execution')
        ) {
          return { errorHandling: 'retry' as const, retryCount: 2 };
        }
        return undefined;
      },
    },
  } satisfies Partial<SessionConfig>;
}
