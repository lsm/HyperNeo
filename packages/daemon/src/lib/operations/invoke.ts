import { isNeoHelper } from '../neo/session-policy.ts';
import { DESKTOP_OPERATIONS } from '../tools/session-tool-profiles.ts';
import { enabledOperationPacks } from './registry.ts';
import { isLocalUser } from './caller.ts';
import { normalizeOperationInput } from './normalize-input.ts';
import { operationInputExample } from './input-example.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { OperationCaller, OperationDefinition, OperationRegistry } from './registry.ts';

export type OperationFailure = {
  kind: 'failed';
  code: 'unknown_operation' | 'invalid_input' | 'forbidden' | 'execution_failed' | 'invalid_result';
  message: string;
};

export type OperationOutcome = { kind: 'completed'; value: unknown } | OperationFailure;

type Gate<T> = { value: T } | { reason: OperationFailure };
type PreparedOperation = { operation: OperationDefinition; input: unknown };
type ExecutedOperation = { operation: OperationDefinition; result: unknown };

function levenshtein(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  return previous[b.length];
}

function suggestOperationNames(
  registry: OperationRegistry,
  name: string,
  caller?: OperationCaller
): string[] {
  const enabled = caller?.role === 'neo' ? enabledOperationPacks(registry) : [];
  const requestedSegments = name.split('.');
  return registry.entries
    .filter(
      (entry) => !caller || caller.role !== 'neo' || isOperationAdmitted(entry, caller, enabled)
    )
    .map((entry) => entry.name)
    .filter((candidate) => candidate !== name)
    .map((candidate) => ({
      candidate,
      sharedSegments: candidate.split('.').filter((segment) => requestedSegments.includes(segment))
        .length,
      distance: levenshtein(name, candidate),
    }))
    .filter(({ sharedSegments }) => sharedSegments > 0)
    .sort(
      (a, b) =>
        b.sharedSegments - a.sharedSegments ||
        a.distance - b.distance ||
        (a.candidate < b.candidate ? -1 : a.candidate > b.candidate ? 1 : 0)
    )
    .slice(0, 3)
    .map(({ candidate }) => candidate);
}

function unknownOperationMessage(
  registry: OperationRegistry,
  name: string,
  caller?: OperationCaller
): string {
  const suggestions = suggestOperationNames(registry, name, caller);
  return suggestions.length === 0
    ? `Unknown operation: ${name}`
    : `Unknown operation: ${name}. Did you mean: ${suggestions.join(', ')}?`;
}

function forbiddenOperation(name: string, caller?: OperationCaller): { reason: OperationFailure } {
  const kind = caller?.device?.kind;
  const recipient = kind && kind !== 'human' ? `a paired ${kind} device` : 'this caller';
  return {
    reason: {
      kind: 'failed',
      code: 'forbidden',
      message: `Operation ${name} is not available to ${recipient}`,
    },
  };
}

export function resolveOperation(
  registry: OperationRegistry,
  name: string,
  caller?: OperationCaller
): Gate<OperationDefinition> {
  if (caller?.profile === 'desktop' && !DESKTOP_OPERATIONS.has(name))
    return forbiddenOperation(name, caller);
  const operation = registry.get(name);
  return operation
    ? { value: operation }
    : {
        reason: {
          kind: 'failed',
          code: 'unknown_operation',
          message: unknownOperationMessage(registry, name, caller),
        },
      };
}

export async function parseOperationInput(
  operation: OperationDefinition,
  input: unknown
): Promise<Gate<PreparedOperation>> {
  try {
    const normalized = await normalizeOperationInput(operation.inputSchema, input);
    const parsed = await operation.inputSchema.safeParseAsync(normalized);
    return parsed.success
      ? { value: { operation, input: parsed.data } }
      : {
          reason: {
            kind: 'failed',
            code: 'invalid_input',
            message: parsed.error.message + (await operationInputExample(operation.inputSchema)),
          },
        };
  } catch (error) {
    return {
      reason: {
        kind: 'failed',
        code: 'invalid_input',
        message:
          (error instanceof Error ? error.message : String(error)) +
          (await operationInputExample(operation.inputSchema)),
      },
    };
  }
}

const DEVICE_OPERATIONS: Record<'relay' | 'daemon' | 'agent', ReadonlySet<string>> = {
  agent: new Set(),
  relay: new Set([
    'neo.snapshot',
    'neo.matter.read',
    'neo.matter.history',
    'neo.publication.read',
    'client.list',
  ]),
  daemon: new Set([
    'operations.list',
    'message.send',
    'neo.session.archive',
    'neo.session.unarchive',
    'work.adapters',
    'work.find',
    'work.folder.status',
    'work.prepareSend',
    'work.queue',
    'work.read',
    'work.remoteControl',
    'work.release',
    'work.remoteControl.hold',
    'work.rename',
    'work.send',
    'work.start',
    'work.status',
    'work.turns',
    'work.stop',
    'work.withdraw',
  ]),
};

const NEO_HELPER_OPERATIONS: ReadonlySet<string> = new Set([
  'neo.todo.continue',
  'neo.todo.wait',
  'neo.todo.done',
  'neo.helper.report',
]);

function isDeviceAdmitted(operation: OperationDefinition, caller: OperationCaller): boolean {
  const kind = caller.device?.kind;
  if (caller.source === 'rpc' && caller.clientId !== undefined && !kind) return false;
  return !kind || kind === 'human' || DEVICE_OPERATIONS[kind]?.has(operation.name) === true;
}

export function isOperationAdmitted(
  operation: OperationDefinition,
  caller: OperationCaller,
  enabledPacks: readonly string[] = []
): boolean {
  const policy = operation.policy;
  const neoAdmitted =
    caller.role !== 'neo' ||
    (policy?.safetyClass !== 'human_only' &&
      (!policy?.roles || policy.roles.includes('neo')) &&
      (!operation.pack || enabledPacks.includes(operation.pack.id)));
  return (
    (caller.profile !== 'desktop' || DESKTOP_OPERATIONS.has(operation.name)) &&
    neoAdmitted &&
    (!isNeoHelper(caller) ||
      policy?.safetyClass === 'read' ||
      NEO_HELPER_OPERATIONS.has(operation.name)) &&
    (caller.role !== 'goal_round' || policy?.roles?.includes('goal_round') === true) &&
    isDeviceAdmitted(operation, caller) &&
    (operation.policy?.caller !== 'local_user' || isLocalUser(caller))
  );
}

export function admitOperationCaller(
  operation: OperationDefinition,
  caller: OperationCaller,
  registry: OperationRegistry
): Gate<OperationDefinition> {
  const enabled = caller.role === 'neo' && operation.pack ? enabledOperationPacks(registry) : [];
  return isOperationAdmitted(operation, caller, enabled)
    ? { value: operation }
    : forbiddenOperation(operation.name, caller);
}

export async function executeOperation(
  { operation, input }: PreparedOperation,
  caller: OperationCaller,
  { guard }: Pick<OperationRegistry, 'guard'>
): Promise<Gate<ExecutedOperation>> {
  const run = () => operation.execute(input, caller);
  try {
    const ran = guard ? await guard(operation, input, caller, run) : { value: await run() };
    return 'reason' in ran
      ? { reason: { kind: 'failed', code: 'forbidden', message: ran.reason } }
      : { value: { operation, result: ran.value } };
  } catch (error) {
    return {
      reason: {
        kind: 'failed',
        code: 'execution_failed',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

export async function validateOperationResult(
  executed: ExecutedOperation
): Promise<Gate<Extract<OperationOutcome, { kind: 'completed' }>>> {
  try {
    const parsed = await executed.operation.resultSchema.safeParseAsync(executed.result);
    return parsed.success
      ? { value: { kind: 'completed', value: parsed.data } }
      : { reason: { kind: 'failed', code: 'invalid_result', message: parsed.error.message } };
  } catch (error) {
    return {
      reason: {
        kind: 'failed',
        code: 'invalid_result',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

export const invokeOperation = (superpipe({})('invoke-operation') as PipelineAPI)
  .input(['registry', 'name', 'input', 'caller'])
  .pipe(resolveOperation, ['registry', 'name', 'caller'], 'result:invocation')
  .pipe(admitOperationCaller, ['invocation', 'caller', 'registry'], 'result:invocation')
  .pipe(parseOperationInput, ['invocation', 'input'], 'result:invocation')
  .pipe(executeOperation, ['invocation', 'caller', 'registry'], 'result:invocation')
  .pipe(validateOperationResult, 'invocation', 'result:invocation')
  .endAsync('invocation') as (
  registry: OperationRegistry,
  name: string,
  input: unknown,
  caller: OperationCaller
) => Promise<OperationOutcome>;

export function createOperationInvoker(registry: () => OperationRegistry) {
  return (caller: OperationCaller, name: string, input: Record<string, unknown>) =>
    invokeOperation(registry(), name, input, caller);
}
