import type { WorkSummary } from './types.ts';

export type ClaudeRuntimeIdentity = Pick<WorkSummary, 'model' | 'effort' | 'identityObservation'>;

type AssistantIdentityEntry = {
  type?: unknown;
  isSidechain?: unknown;
  uuid?: unknown;
  effort?: unknown;
  perTurnEffort?: unknown;
  message?: { model?: unknown };
};

function recordedValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() && value !== 'unknown' ? value : undefined;
}

export function observeClaudeIdentity(
  entry: AssistantIdentityEntry,
  at: number | undefined
): ClaudeRuntimeIdentity | null {
  if (entry.type !== 'assistant' || entry.isSidechain === true) return null;
  const model = recordedValue(entry.message?.model);
  const effort = recordedValue(
    entry.perTurnEffort !== undefined ? entry.perTurnEffort : entry.effort
  );
  if (!model && !effort) return {};
  return {
    ...(model && !model.startsWith('<') ? { model } : {}),
    ...(effort ? { effort } : {}),
    identityObservation: {
      source: 'assistant-transcript',
      ...(at !== undefined ? { at } : {}),
      ...(typeof entry.uuid === 'string' && entry.uuid ? { messageId: entry.uuid } : {}),
    },
  };
}

export function withClaudeIdentity(
  identity: ClaudeRuntimeIdentity | null | undefined
): ClaudeRuntimeIdentity {
  return {
    ...(identity?.model ? { model: identity.model } : {}),
    ...(identity?.effort ? { effort: identity.effort } : {}),
    ...(identity?.identityObservation ? { identityObservation: identity.identityObservation } : {}),
  };
}

type ClaudeModelChoice = Pick<WorkSummary, 'model' | 'effort'>;

export function claudeResumeChoice(
  saved: ClaudeModelChoice,
  imported: string | undefined,
  started: ClaudeModelChoice | null
): ClaudeModelChoice {
  const switched = !!imported && !!saved.model && saved.model !== imported;
  return {
    model: switched ? saved.model : (started?.model ?? saved.model),
    effort: saved.effort ?? started?.effort,
  };
}

export function claudeModelArgs({ model, effort }: ClaudeModelChoice): string[] {
  return [...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : [])];
}
