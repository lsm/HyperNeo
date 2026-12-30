import { callerRoleAccess } from '../../storage/schema/extensions.ts';
import type { ScheduledTodoClaim } from '../scheduler/scheduled-task.ts';
import type { OperationName } from '@hyperneo/shared/types/operation-names';
import type { z } from 'zod';
import type { SessionToolProfile } from '@hyperneo/shared/types/session-tool-choice';
import type { DesktopTurn } from '../desktop/host-dispatch.ts';
import type { UpgradeIdentity } from '../pairing/upgrade-auth.ts';
import type { WaitProbeOccurrence } from '../neo/wait-probe.ts';

export interface ExtensionCallerRoles {}

export type OperationCallerRole = 'neo' | 'universal_read' | keyof ExtensionCallerRoles;

export type CallerAccess = 'agent' | 'artifacts' | 'handoff' | 'settings.read' | 'settings.write';

export function admitsCallerRole(
  roles: readonly (OperationCallerRole | CallerAccess)[],
  role: OperationCallerRole | undefined
): boolean {
  return (
    role !== undefined &&
    (roles.includes(role) || callerRoleAccess(role).some((access) => roles.includes(access)))
  );
}

export interface OperationCaller {
  readonly onAnswerStage?: (stage: 'wait' | 'lookup' | 'write' | 'other') => void;
  readonly onQuestionKind?: (
    kind: import('@hyperneo/shared/types/neo-ask').NeoQuestionKind
  ) => void;
  readonly releaseSince?: number;
  readonly releaseCheckout?: string;
  readonly releaseRequiresCleanFolder?: boolean;
  readonly scheduledTodo?: ScheduledTodoClaim;
  readonly consumedInputId?: string;
  readonly consumedInputIds?: readonly string[];
  readonly planCheckAttempt?: string;
  readonly desktopTurn?: DesktopTurn | null;
  readonly clientId?: string;
  readonly source: 'rpc' | 'mcp' | 'internal';
  readonly principal?: string;
  readonly device?: Readonly<UpgradeIdentity>;
  readonly sessionId?: string;
  readonly cloneSessionId?: string;
  readonly spaceId?: string;
  readonly role?: OperationCallerRole;
  readonly profile?: SessionToolProfile;
  readonly workerTemplate?: string;
  readonly waitProbe?: WaitProbeOccurrence;
  readonly quietRefusal?: true;
  readonly agentId?: string;
  readonly agentName?: string;
  readonly hookReplay?: {
    readonly targetNode?: string;
    readonly isFollowUp: boolean;
  };
}

export function isAgentSessionCaller(caller: OperationCaller): boolean {
  return (
    caller.source === 'mcp' &&
    !!caller.sessionId &&
    !!caller.role &&
    caller.role !== 'universal_read'
  );
}

export type OperationSafetyClass = 'read' | 'mutate' | 'destructive' | 'human_only';

export interface OperationPolicy {
  readonly safetyClass: OperationSafetyClass;
  readonly caller?: 'local_user';
  readonly roles?: readonly (OperationCallerRole | CallerAccess)[];
}

export interface OperationEntry<Input, Output> {
  readonly name: OperationName | (string & {});
  readonly description: string;
  readonly inputSchema: z.ZodType<Input>;
  readonly resultSchema: z.ZodType<Output>;
  readonly policy?: OperationPolicy;
  readonly pack?: {
    readonly id: string;
    readonly enabledIds: () => readonly string[];
  };
  readonly execute: (input: Input, caller: OperationCaller) => Promise<Output>;
}

export type OperationDefinition = OperationEntry<unknown, unknown>;

function operationDefinition<Input, Output>(
  entry: OperationEntry<Input, Output>
): OperationDefinition {
  const { execute, ...definition } = entry;
  return {
    ...definition,
    execute: (input, caller) => execute(input as Input, caller),
  };
}

export function defineOperation<Input, Output>(
  entry: OperationEntry<Input, Output>
): OperationDefinition {
  return operationDefinition(entry);
}

export type OperationGuard = (
  operation: OperationDefinition,
  input: unknown,
  caller: OperationCaller,
  run: () => Promise<unknown>
) => Promise<{ value: unknown } | { reason: string }>;

export interface OperationRegistry {
  readonly guard?: OperationGuard;
  readonly entries: readonly OperationDefinition[];
  get(name: string): OperationDefinition | undefined;
}

export function createOperationRegistry(
  definitions: readonly OperationDefinition[]
): OperationRegistry {
  const byName = new Map<string, OperationDefinition>();
  for (const definition of definitions) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)*$/.test(definition.name)) {
      throw new Error(`Invalid operation name: ${definition.name}`);
    }
    if (byName.has(definition.name)) {
      throw new Error(`Duplicate operation name: ${definition.name}`);
    }
    const registered = { ...definition };
    Reflect.deleteProperty(registered, 'pipelineRunner');
    byName.set(definition.name, Object.freeze(registered));
  }
  return {
    entries: Object.freeze([...byName.values()]),
    get: (name) => byName.get(name),
  };
}

export type OperationRegistryProvider = () => OperationRegistry;
export type OperationRegistrySource = OperationRegistry | OperationRegistryProvider;

export function resolveOperationRegistry(source: OperationRegistrySource): OperationRegistry {
  return typeof source === 'function' ? source() : source;
}

export function enabledOperationPacks(registry: OperationRegistry): readonly string[] {
  const readers = new Set(
    registry.entries.flatMap((entry) => (entry.pack ? [entry.pack.enabledIds] : []))
  );
  try {
    return [...new Set([...readers].flatMap((read) => [...read()]))];
  } catch {
    return [];
  }
}
