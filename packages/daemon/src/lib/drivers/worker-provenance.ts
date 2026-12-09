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
    'Worker provenance (last observed runtime identity):',
    `Agent: ${model} (effort: ${effort}) via ${harness}`,
    identity.model && identity.effort
      ? 'Copy this line exactly: the daemon recorded this model and effort for this worker session.'
      : 'The daemon has not recorded every identity field yet. Keep supplied values; obtain missing fields from the session runtime before publishing. Never guess or publish placeholders; report unavailable metadata to Neo.',
    WORKER_PROVENANCE_EXACT_ID,
    WORKER_PROVENANCE_TEAM_FIELD,
    WORKER_PROVENANCE_OPEN_PRS,
    '',
    instruction.slice(dispatch.length),
  ].join('\n');
  return `${dispatch}${withWorkerDeliveryId(brief)}`;
}
