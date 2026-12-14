import {
  WORKER_PROVENANCE_EXACT_ID,
  WORKER_PROVENANCE_TEAM_FIELD,
  WORKER_PROVENANCE_OPEN_PRS,
} from '@hyperneo/prompts';
import { workerEngine } from '@hyperneo/shared/types/worker-identity';

const TODO_DISPATCH_PREFIX = 'Todo dispatch: ';

export const todoDispatchMarker = (id: string, claimedAt: number) =>
  `${TODO_DISPATCH_PREFIX}${id}/${claimedAt}`;

export function withWorkerDeliveryId(instruction: string): string {
  return `Worker delivery: ${crypto.randomUUID()}\n${instruction}`;
}

export function withWorkerProvenance(
  instruction: string,
  identity: { model: string | null; effort: string | null; harness: string }
): string {
  const lineEnd = instruction.indexOf('\n');
  const dispatch =
    instruction.startsWith(TODO_DISPATCH_PREFIX) && lineEnd >= 0
      ? instruction.slice(0, lineEnd + 1)
      : '';
  const model = identity.model ?? 'unknown';
  const effort = identity.effort ?? 'unknown';
  const harness = workerEngine(identity.harness);
  const brief = [
    'Worker provenance (copy verbatim):',
    `Agent: ${model} (effort: ${effort}) via ${harness}`,
    ...(identity.model && identity.effort
      ? []
      : [
          'Missing identity: obtain from the session runtime before publishing or report to Neo; never guess.',
        ]),
    WORKER_PROVENANCE_EXACT_ID,
    WORKER_PROVENANCE_TEAM_FIELD,
    WORKER_PROVENANCE_OPEN_PRS,
    '',
    instruction.slice(dispatch.length),
  ].join('\n');
  return `${dispatch}${withWorkerDeliveryId(brief)}`;
}
