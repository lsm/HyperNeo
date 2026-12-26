import type {
  AppMcpServer,
  McpEnablementOverride,
  McpEnablementScopeType,
  Session,
} from '@hyperneo/shared';

export const EXTENSION_SCOPE = 'space' satisfies McpEnablementScopeType;

export interface ResolveMcpServersSession {
  id: string;
  context?: {
    spaceId?: string;
  };
}

export function resolveMcpServers(
  session: ResolveMcpServersSession | Session,
  registry: readonly AppMcpServer[],
  overrides: readonly McpEnablementOverride[]
): AppMcpServer[] {
  const ctx = (session as ResolveMcpServersSession).context ?? {};
  const sessionId = session.id;
  const { spaceId: extensionScopeId } = ctx;

  const sessionOverrides = new Map<string, McpEnablementOverride>();
  const extensionOverrides = new Map<string, McpEnablementOverride>();

  for (const ov of overrides) {
    if (ov.scopeType === 'session' && ov.scopeId === sessionId) {
      sessionOverrides.set(ov.serverId, ov);
    } else if (ov.scopeType === EXTENSION_SCOPE && ov.scopeId === extensionScopeId) {
      extensionOverrides.set(ov.serverId, ov);
    }
  }

  const result: AppMcpServer[] = [];
  for (const entry of registry) {
    if (isEffectivelyEnabled(entry, sessionOverrides, extensionOverrides)) {
      result.push(entry);
    }
  }
  return result;
}

export function scopeChainForSession(
  session: ResolveMcpServersSession | Session
): Array<{ scopeType: McpEnablementScopeType; scopeId: string }> {
  const ctx = (session as ResolveMcpServersSession).context ?? {};
  const chain: Array<{ scopeType: McpEnablementScopeType; scopeId: string }> = [];
  chain.push({ scopeType: 'session', scopeId: session.id });
  if (ctx.spaceId) chain.push({ scopeType: EXTENSION_SCOPE, scopeId: ctx.spaceId });
  return chain;
}

function isEffectivelyEnabled(
  entry: AppMcpServer,
  sessionOverrides: Map<string, McpEnablementOverride>,
  extensionOverrides: Map<string, McpEnablementOverride>
): boolean {
  const sessionOv = sessionOverrides.get(entry.id);
  if (sessionOv) return sessionOv.enabled;

  const extensionOv = extensionOverrides.get(entry.id);
  if (extensionOv) return extensionOv.enabled;

  return entry.enabled;
}
