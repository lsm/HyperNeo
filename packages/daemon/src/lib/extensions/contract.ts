import { z } from 'zod';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { Session, StructuredLogEvent } from '@hyperneo/shared';
import type { Database as AppDatabase } from '../../storage/database.ts';
import type { ReactiveDatabase } from '../../storage/reactive-database.ts';
import type { SchemaExtension } from '../../storage/schema/extensions.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import type { AgentSession } from '../agent/agent-session.ts';
import type { BuiltinCommandSkill } from '../builtins.ts';
import type { BridgeMapping } from '../client-event-bridge.ts';
import type { ExternalEventPublisher } from '../external-events/external-event-service.ts';
import type { ExternalEventReads } from '../external-events/types.ts';
import type {
  GitHubDelivery,
  GitHubDeliveryHost,
} from '../external-events/github/github-delivery.ts';
import type { DaemonInternalEventMap, InternalEventBus } from '../internal-event-bus.ts';
import type { MailboxDeliveryDeps } from '../mailbox/delivery.ts';
import type { SessionReportHandler } from '../messaging/message-send.ts';
import type { createNeoCodingReaders } from '../neo/packs/runtime.ts';
import type { FamilyOperationContext } from '../rpc-handlers/family-operations/context.ts';
import type { RPCHandlerDependencies } from '../rpc-handlers/index.ts';
import type { NamedQuery } from '../rpc-handlers/live-query-handlers.ts';
import type { SessionHandlerDeps } from '../rpc-handlers/session-handlers.ts';
import type { WorkAdapter } from '../drivers/types.ts';
import type { WorkChatMatch } from '../../storage/work-chat-search.ts';
import {
  defineOperation,
  type OperationCaller,
  type OperationDefinition,
} from '../operations/registry.ts';

export interface DaemonWebRoute {
  path: string;
  label: string;
}

export interface DaemonAdapterHost {
  searchChats(text: string): Promise<readonly WorkChatMatch[]>;
}

export interface SessionPolicy {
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

export interface SessionOpenOptions {
  startQuery?: boolean;
  replayPendingMessages?: boolean;
}

export interface SessionHooks {
  usable?(session: Session): boolean;
  preparation?(
    session: AgentSession,
    options: SessionOpenOptions
  ): (() => Promise<void>) | undefined;
  policy?(session: Session): SessionPolicy;
  sessionSpaceId?(session: Session): string | undefined;
  sessionOwnership?(session: Session): string | undefined;
  systemPromptText?(session: AgentSession): Promise<string | undefined>;
  liveSession?(sessionId: string): AgentSession | undefined;
  isRuntimeSettingsPreparing?(sessionId: string): boolean;
  readonly ownsSessionEvents?: boolean;
  queryStartGuard?(getSession: () => Session): (() => void) | undefined;
  toolErrorGuardrail?(
    getSession: () => Session,
    routeRecoveryMessage: (text: string, observedQueryGeneration?: number | null) => void
  ): ToolErrorGuardrail;
  watchWork?(getSession: () => Session, settled: () => void): (() => void)[];
  escalateStalledRequery?(
    session: Session,
    stalled: { attempts: number; episode: number }
  ): Promise<boolean>;
  removed?(sessionId: string, spaceId: string): Promise<void>;
  allowsSessionSettings?(
    caller: OperationCaller,
    target: Session,
    access: 'read' | 'write'
  ): boolean;
  ensureSession?: SessionHandlerDeps['ensureSession'];
  primaryAgentFor?: SessionHandlerDeps['primaryAgentFor'];
  indexedSession?(sessionId: string): AgentSession | undefined;
  isHeldByLimit?(sessionId: string): boolean;
  cooldownRetryAt?(sessionId: string): number | null;
  trackedRootPids?(): { live: number[]; exited: number[] };
}

export interface ExtensionExternalEvents {
  readonly store: ExternalEventReads;
  readonly service: ExternalEventPublisher;
  subscribedTopics(scopeId: string): string[];
}

export interface ExtensionLogs {
  capture(event: StructuredLogEvent): void;
  flush(): Promise<void>;
}

export interface ExtensionSkill extends BuiltinCommandSkill {
  readonly assets: string;
}

export interface ExtensionServices {}

export interface DaemonExtensionHost {
  readonly db: AppDatabase;
  readonly reactiveDb: ReactiveDatabase;
  readonly internalEventBus: InternalEventBus<DaemonInternalEventMap>;
  readonly logInfo: (...args: unknown[]) => void;
  readonly logError: (...args: unknown[]) => void;
}

type CodingReaders = ReturnType<typeof createNeoCodingReaders>;

export interface ExtensionCoreCalls {
  readonly readGithubPr: CodingReaders['readConnectorPr'];
  readonly readGithubReviewThreads: CodingReaders['readReviewThreads'];
  readonly readPrState: (prUrl: string) => ReturnType<CodingReaders['readPrState']>;
  readonly handleWorkerQuestion: SessionReportHandler;
}

export interface DaemonExtension {
  id: string;
  schema?(db: Database): void;
  defaultOperations?(db: AppDatabase): readonly OperationDefinition[];
  liveQueries?: ReadonlyMap<string, NamedQuery>;
  clientEvents?: readonly BridgeMapping[];
  skills?: readonly ExtensionSkill[];
  completedJobMaxAgesMs?: Readonly<Record<string, number>>;
  operationNotes?: Readonly<Record<string, string>>;
  logs?: ExtensionLogs;
  externalEvents?: ExtensionExternalEvents;
  captureMailboxAdmission?: MailboxDeliveryDeps['captureAdmission'];
  githubDelivery?(host: GitHubDeliveryHost): GitHubDelivery;
  setup?(deps: RPCHandlerDependencies, core: ExtensionCoreCalls): Promise<SessionHooks>;
  operations?(context: FamilyOperationContext): readonly OperationDefinition[];
  connect?(operations: readonly OperationDefinition[]): void;
  services?(): ExtensionServices;
  ready?(): Promise<unknown>;
  start?(): void | Promise<void>;
  stop?(): void | Promise<void>;
  stopSessions?(): void | Promise<void>;
  dispose?(): void | Promise<void>;
  adapters?(host: DaemonAdapterHost): readonly WorkAdapter[];
  webRoutes?: readonly DaemonWebRoute[];
}

export interface DaemonExtensionModule {
  readonly schema: SchemaExtension;
  create(host: DaemonExtensionHost): DaemonExtension;
}

export class DaemonExtensions {
  private readonly loaded: DaemonExtension[] = [];
  readonly sessions: SessionHooks = {};

  constructor(private readonly db: Database) {}

  register(extension: DaemonExtension): void {
    extension.schema?.(this.db);
    this.loaded.push(extension);
  }

  async setup(deps: RPCHandlerDependencies, core: ExtensionCoreCalls): Promise<void> {
    for (const extension of this.loaded)
      Object.assign(this.sessions, await extension.setup?.(deps, core));
  }

  operations(context: FamilyOperationContext): OperationDefinition[] {
    return this.loaded.flatMap((extension) => extension.operations?.(context) ?? []);
  }

  describe(operations: readonly OperationDefinition[]): OperationDefinition[] {
    return operations.map((operation) => {
      const notes = this.loaded.flatMap(
        (extension) => extension.operationNotes?.[operation.name] ?? []
      );
      return notes.length
        ? { ...operation, description: [operation.description, ...notes].join('\n') }
        : operation;
    });
  }

  completedJobMaxAgesMs(): Record<string, number> {
    return Object.assign({}, ...this.loaded.map((extension) => extension.completedJobMaxAgesMs));
  }

  connect(operations: readonly OperationDefinition[]): void {
    for (const extension of this.loaded) extension.connect?.(operations);
  }

  liveQueries(): Map<string, NamedQuery> {
    return new Map(this.loaded.flatMap((extension) => [...(extension.liveQueries ?? [])]));
  }

  clientEvents(): BridgeMapping[] {
    return this.loaded.flatMap((extension) => extension.clientEvents ?? []);
  }

  skills(): ExtensionSkill[] {
    return this.loaded.flatMap((extension) => extension.skills ?? []);
  }

  get externalEvents(): ExtensionExternalEvents | undefined {
    return this.loaded.find((extension) => extension.externalEvents)?.externalEvents;
  }

  captureMailboxAdmission: NonNullable<MailboxDeliveryDeps['captureAdmission']> = (entry) => {
    for (const extension of this.loaded) {
      const admission = extension.captureMailboxAdmission?.(entry);
      if (admission) return admission;
    }
    return undefined;
  };

  githubDelivery(host: GitHubDeliveryHost): GitHubDelivery | undefined {
    return this.loaded.find((extension) => extension.githubDelivery)?.githubDelivery?.(host);
  }

  captureLog(event: StructuredLogEvent): void {
    for (const extension of this.loaded) extension.logs?.capture(event);
  }

  async flushLogs(): Promise<void> {
    await Promise.all(this.loaded.map((extension) => extension.logs?.flush()));
  }

  services(): ExtensionServices {
    return Object.assign({}, ...this.loaded.map((extension) => extension.services?.()));
  }

  async ready(): Promise<void> {
    await Promise.all(this.loaded.map((extension) => extension.ready?.()));
  }

  private readonly built = new Map<DaemonExtension, readonly WorkAdapter[]>();

  adapters(host: DaemonAdapterHost): WorkAdapter[] {
    return this.loaded.flatMap((extension) => {
      const built = this.built.get(extension) ?? extension.adapters?.(host) ?? [];
      this.built.set(extension, built);
      return built;
    });
  }

  manifest(): { extensions: { id: string; webRoutes: DaemonWebRoute[] }[] } {
    return {
      extensions: this.loaded.map(({ id, webRoutes = [] }) => ({ id, webRoutes: [...webRoutes] })),
    };
  }

  async start(): Promise<void> {
    for (const extension of this.loaded) await extension.start?.();
  }

  async stop(): Promise<{ id: string; error: unknown }[]> {
    const failures: { id: string; error: unknown }[] = [];
    for (const extension of [...this.loaded].reverse()) {
      try {
        await extension.stop?.();
      } catch (error) {
        failures.push({ id: extension.id, error });
      }
    }
    return failures;
  }

  async stopSessions(): Promise<void> {
    for (const extension of this.loaded) await extension.stopSessions?.();
  }

  async dispose(): Promise<void> {
    for (const extension of this.loaded) await extension.dispose?.();
  }
}

const DaemonExtensionsResultSchema = z.object({
  extensions: z.array(
    z.object({
      id: z.string(),
      webRoutes: z.array(z.object({ path: z.string(), label: z.string() })),
    })
  ),
});

export function createDaemonExtensionsOperation(extensions: DaemonExtensions) {
  const list = (superpipe({})('daemon.extensions') as PipelineAPI)
    .input('input')
    .pipe(() => extensions.manifest(), 'input', 'manifest')
    .endAsync('manifest') as () => Promise<ReturnType<DaemonExtensions['manifest']>>;
  return defineOperation({
    name: 'daemon.extensions',
    description:
      'List the extensions loaded in this daemon, each with the web routes it serves. An extension missing from the list is not available here.',
    inputSchema: z.object({}).default({}),
    resultSchema: DaemonExtensionsResultSchema,
    policy: { safetyClass: 'read' },
    execute: list,
  });
}
