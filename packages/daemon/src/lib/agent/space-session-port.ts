import type { Session } from '@hyperneo/shared';

export interface SpaceSessionPolicy {
  readonly role: string;
  readonly owner: string;
  readonly spaceId?: string;
  readonly isWorkflowWorker: boolean;
}

export interface ToolErrorGuardrail {
  recordToolUse(toolUseId: string, toolName: string): void;
  observeToolResultErrors(
    message: unknown,
    observedQueryGeneration?: number | null
  ): Promise<boolean>;
}

export interface SpaceSessionPort {
  mcpPolicy(session: Session): SpaceSessionPolicy;
  workflowRunIdForSession(sessionId: string): string | undefined;
  queryStartGuard(getSession: () => Session): (() => void) | undefined;
  toolErrorGuardrail(
    getSession: () => Session,
    routeRecoveryMessage: (text: string, observedQueryGeneration?: number | null) => void
  ): ToolErrorGuardrail;
}
