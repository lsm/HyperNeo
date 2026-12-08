import type { SessionEvent } from '@github/copilot-sdk';
import type { SessionEvent as CurrentEvent } from '@microsoft/copilot-sdk';
import { z } from 'zod';
import type { WorkTurnQuestion } from './types.ts';

const PermissionPrompt = z.object({ intention: z.string().trim().min(1) });

function copilotPermissionPrompt(request: unknown) {
  const parsed = PermissionPrompt.safeParse(request);
  const intention = parsed.success ? parsed.data.intention.slice(0, 200) : undefined;
  return {
    waitingFor: intention ?? 'tool approval',
    text: intention
      ? `Copilot approval requested: ${intention}`
      : 'Review the Copilot approval request.',
  };
}

type PendingPrompt = { question: WorkTurnQuestion; toolCallId?: string; waitingFor?: string };
type PromptState = PendingPrompt[];

const AskUser = z.object({
  question: z.string().trim().min(1),
  choices: z.array(z.string()).optional(),
});
const ElicitationChoices = z.object({ enum: z.array(z.string()).optional() });

export function projectCopilotPrompts(
  pending: PromptState,
  event: SessionEvent | CurrentEvent,
  autoApproved: boolean,
  source: 'live' | 'journal' = 'live'
): PromptState {
  switch (event.type) {
    case 'session.idle':
      return !event.agentId && event.data.aborted ? [] : pending;
    case 'abort':
    case 'session.error':
    case 'session.shutdown':
    case 'session.resume':
      return event.agentId ? pending : [];
    case 'tool.execution_complete':
      return event.data.toolCallId
        ? pending.filter(({ toolCallId }) => toolCallId !== event.data.toolCallId)
        : pending;
    case 'permission.completed':
    case 'user_input.completed':
    case 'elicitation.completed':
      return pending.filter(
        ({ question }) =>
          question.id !== event.type.replace('.completed', `:${event.data.requestId}`)
      );
  }
  const at = Date.parse(event.timestamp);
  switch (event.type) {
    case 'tool.execution_start': {
      const { toolName, arguments: args, toolCallId } = event.data;
      if (
        source !== 'journal' ||
        toolName !== 'ask_user' ||
        !toolCallId ||
        pending.some(
          (prompt) => prompt.toolCallId === toolCallId && isNativeInput(prompt.question.id)
        )
      )
        return pending;
      const parsed = AskUser.safeParse(args);
      return parsed.success
        ? addPrompt(
            pending,
            `ask:${toolCallId}`,
            at,
            parsed.data.question,
            parsed.data.choices ?? [],
            toolCallId
          )
        : pending;
    }
    case 'permission.requested': {
      const { requestId, permissionRequest, promptRequest, resolvedByHook } = event.data;
      if (resolvedByHook || autoApproved || !requestId) return pending;
      const { text, waitingFor } = copilotPermissionPrompt(promptRequest ?? permissionRequest);
      const toolCallId =
        typeof permissionRequest?.toolCallId === 'string'
          ? permissionRequest.toolCallId
          : undefined;
      return addPrompt(
        pending,
        `permission:${requestId}`,
        at,
        text,
        source === 'journal' ? [] : ['Approve once', 'Deny'],
        toolCallId,
        waitingFor
      );
    }
    case 'user_input.requested': {
      const { requestId, question, choices, toolCallId } = event.data;
      if (!requestId) return pending;
      return addPrompt(pending, `user_input:${requestId}`, at, question, choices ?? [], toolCallId);
    }
    case 'elicitation.requested': {
      const { requestId, message, requestedSchema, toolCallId } = event.data;
      if (!requestId) return pending;
      const fields = Object.values(requestedSchema?.properties ?? {});
      const parsed = ElicitationChoices.safeParse(fields.length === 1 ? fields[0] : undefined);
      return addPrompt(
        pending,
        `elicitation:${requestId}`,
        at,
        message,
        parsed.success ? (parsed.data.enum ?? []) : [],
        toolCallId
      );
    }
    default:
      return pending;
  }
}

const isNativeInput = (id: string) => id.startsWith('user_input:') || id.startsWith('elicitation:');

function addPrompt(
  pending: PromptState,
  id: string,
  at: number,
  text: string,
  actions: string[],
  toolCallId?: string,
  waitingFor?: string
): PromptState {
  if (
    typeof text !== 'string' ||
    !text.trim() ||
    !Number.isFinite(at) ||
    pending.some(({ question }) => question.id === id)
  )
    return pending;
  const previous =
    isNativeInput(id) && toolCallId
      ? pending.filter(({ question }) => question.id !== `ask:${toolCallId}`)
      : pending;
  return [
    ...previous,
    { question: { id, at, text, actions, answerInApp: true }, toolCallId, waitingFor },
  ];
}
