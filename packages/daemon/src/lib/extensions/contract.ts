import { z } from 'zod';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { MessageHub, Session } from '@hyperneo/shared';
import type { Database } from '../../storage/sqlite-compat.ts';
import type { AgentSession } from '../agent/agent-session.ts';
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

export interface SessionHooks {
  policy?(session: Session): SessionPolicy;
  sessionSpaceId?(session: Session): string | undefined;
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
  copyRefusal?(parent: Session): Promise<string | null>;
  copied?(parent: Session, sessionId: string): Promise<void>;
  reportRefusal?(parent: Session): Promise<string | null>;
  removed?(sessionId: string, spaceId: string): Promise<void>;
  allowsSessionSettings?(
    caller: OperationCaller,
    target: Session,
    access: 'read' | 'write'
  ): boolean;
}

export interface DaemonExtension {
  id: string;
  sessions?: SessionHooks;
  schema?(db: Database): void;
  operations?(): readonly OperationDefinition[];
  rpc?(hub: MessageHub): void;
  start?(): void | Promise<void>;
  stop?(): void | Promise<void>;
  adapters?(host: DaemonAdapterHost): readonly WorkAdapter[];
  webRoutes?: readonly DaemonWebRoute[];
}

export class DaemonExtensions {
  private readonly loaded: DaemonExtension[] = [];
  readonly sessions: SessionHooks = {};

  constructor(
    private readonly db: Database,
    private readonly hub: MessageHub
  ) {}

  register(extension: DaemonExtension): void {
    extension.schema?.(this.db);
    extension.rpc?.(this.hub);
    Object.assign(this.sessions, extension.sessions);
    this.loaded.push(extension);
  }

  operations(): OperationDefinition[] {
    return this.loaded.flatMap((extension) => extension.operations?.() ?? []);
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
    const routes = new Map<string, DaemonWebRoute[]>();
    for (const { id, webRoutes = [] } of this.loaded) {
      const earlier = routes.get(id) ?? [];
      routes.delete(id);
      routes.set(id, [...earlier, ...webRoutes]);
    }
    return { extensions: [...routes].map(([id, webRoutes]) => ({ id, webRoutes })) };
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
