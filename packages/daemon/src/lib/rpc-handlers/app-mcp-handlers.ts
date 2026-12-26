import { writeToolDefaults } from '../tools/write-tool-defaults.ts';
import type { SessionToolPreferenceWriter } from '../tools/write-session-tool-preferences.ts';
import type { MessageHub, RequestHandler } from '@hyperneo/shared';
import type {
  AppMcpServer,
  CreateAppMcpServerRequest,
  SessionMcpListRequest,
  UpdateAppMcpServerRequest,
} from '@hyperneo/shared';
import type { DaemonInternalEventMap, InternalEventBus } from '../internal-event-bus.ts';
import type { Database } from '../../storage/database.ts';
import type {
  McpEnablementClearOverrideRequest,
  McpEnablementClearOverrideResponse,
  McpEnablementSetOverrideRequest,
  McpEnablementSetOverrideResponse,
} from '@hyperneo/shared';
import { isBuiltInMcpServerName } from '../mcp/built-in-servers.ts';
import { sessionMcpListRead } from '../../storage/repositories/session-mcp-list.ts';
import { Logger } from '../logger.ts';
import {
  appMcpRegistryRead,
  retargetsOAuth,
} from '../../storage/repositories/app-mcp-server-repository.ts';

const log = new Logger('app-mcp-handlers');

export interface AppMcpHandlerContext {
  db: Pick<Database, 'appMcpServers' | 'gateway'>;
  internalEventBus: InternalEventBus<DaemonInternalEventMap>;
  invoke?: RequestHandler;
}

export function requireUnreservedName(name: string): void {
  if (!isBuiltInMcpServerName(name)) return;
  throw new Error(
    `"${name}" is reserved for a built-in MCP server. Choose another name — a server registered ` +
      `under a reserved name is attached to sessions under a suffixed name instead.`
  );
}

export function emitChanged(internalEventBus: InternalEventBus<DaemonInternalEventMap>): void {
  internalEventBus.publish('mcp.registry.changed', { sessionId: 'global' }).catch((err) => {
    log.warn('Failed to emit mcp.registry.changed:', err);
  });
}

export function registerAppMcpHandlers(messageHub: MessageHub, ctx: AppMcpHandlerContext): void {
  const { db, internalEventBus, invoke } = ctx;

  messageHub.onRequest('mcp.registry.list', async () => {
    const servers = await db.gateway.run(appMcpRegistryRead, undefined);
    return { servers } satisfies { servers: AppMcpServer[] };
  });

  messageHub.onRequest('mcp.registry.create', async (data) => {
    const params = data as CreateAppMcpServerRequest;

    if (!params.name || params.name.trim() === '') {
      throw new Error('name is required');
    }
    if (!params.sourceType) {
      throw new Error('sourceType is required');
    }
    requireUnreservedName(params.name.trim());

    const result = await writeToolDefaults(db, {
      mutations: [{ repository: 'registry', method: 'create', args: [params] }],
      edits: [],
    });
    const server = result.results[0] as AppMcpServer;
    emitChanged(internalEventBus);
    log.info(`mcp.registry.create: created entry "${server.name}" (${server.id})`);
    return { server } satisfies { server: AppMcpServer };
  });

  messageHub.onRequest('mcp.registry.update', async (data, context) => {
    const params = data as UpdateAppMcpServerRequest;

    if (!params.id) {
      throw new Error('id is required');
    }

    const { id, ...updates } = params;
    if (updates.name !== undefined) requireUnreservedName(updates.name.trim());
    const current = db.appMcpServers.get(id);
    if (!current) throw new Error(`MCP server not found: ${id}`);
    if (invoke && current.auth && retargetsOAuth(current, updates)) {
      const reply = (await invoke(
        { name: 'mcp.registry.replace', input: { ...updates, id } },
        context
      )) as { ok: true } | { ok: false; reason: string };
      if (!reply.ok) throw new Error(reply.reason);
      return { server: db.appMcpServers.get(id) };
    }

    const result = await writeToolDefaults(db, {
      mutations: [{ repository: 'registry', method: 'update', args: [id, updates] }],
      edits:
        updates.enabled === undefined ? [] : [{ key: `mcp:${id}`, selected: !!updates.enabled }],
    });
    const server = result.results[0] as AppMcpServer;
    if (Object.keys(updates).length > 0) {
      emitChanged(internalEventBus);
    }
    log.info(`mcp.registry.update: updated entry "${server.name}" (${id})`);
    return { server } satisfies { server: AppMcpServer };
  });

  messageHub.onRequest('mcp.registry.delete', async (data, context) => {
    const { id } = data as { id: string };

    if (!id) {
      throw new Error('id is required');
    }

    const existing = db.appMcpServers.get(id);
    if (!existing) {
      throw new Error(`MCP server not found: ${id}`);
    }
    if (existing.auth) {
      if (!invoke) throw new Error(`MCP server "${existing.name}" uses OAuth; disconnect it first`);
      const reply = (await invoke({ name: 'mcp.registry.remove', input: { id } }, context)) as
        | { ok: true }
        | { ok: false; reason: string };
      if (!reply.ok) throw new Error(reply.reason);
      return { success: true } satisfies { success: boolean };
    }

    await writeToolDefaults(db, {
      mutations: [{ repository: 'registry', method: 'delete', args: [id] }],
      edits: [],
    });
    emitChanged(internalEventBus);
    log.info(`mcp.registry.delete: deleted entry ${id}`);
    return { success: true } satisfies { success: boolean };
  });

  messageHub.onRequest('mcp.registry.setEnabled', async (data) => {
    const { id, enabled } = data as { id: string; enabled: boolean };

    if (!id) {
      throw new Error('id is required');
    }
    if (typeof enabled !== 'boolean') {
      throw new Error('enabled must be a boolean');
    }

    if (!db.appMcpServers.get(id)) {
      throw new Error(`MCP server not found: ${id}`);
    }

    const result = await writeToolDefaults(db, {
      mutations: [{ repository: 'registry', method: 'update', args: [id, { enabled }] }],
      edits: [{ key: `mcp:${id}`, selected: enabled }],
    });
    const server = result.results[0] as AppMcpServer;
    emitChanged(internalEventBus);
    log.info(`mcp.registry.setEnabled: set entry ${id} enabled=${enabled}`);
    return { server } satisfies { server: AppMcpServer };
  });
}

function assertSessionScope(value: unknown): asserts value is 'session' {
  if (!value) throw new Error('scopeType is required');
  if (value !== 'session') {
    throw new Error(`Unsupported scopeType: ${String(value)}`);
  }
}

export function setupAppMcpHandlers(
  messageHub: MessageHub,
  internalEventBus: InternalEventBus<DaemonInternalEventMap>,
  db: Database,
  writePreferences: SessionToolPreferenceWriter
): void {
  messageHub.onRequest('mcp.enablement.setOverride', async (data) => {
    const { scopeType, scopeId, serverId, enabled } = data as McpEnablementSetOverrideRequest;
    assertSessionScope(scopeType);
    if (!scopeId) throw new Error('scopeId is required');
    if (!serverId) throw new Error('serverId is required');
    if (typeof enabled !== 'boolean') throw new Error('enabled must be a boolean');

    const server = db.appMcpServers.get(serverId);
    if (!server) {
      throw new Error(`MCP server not found: ${serverId}`);
    }

    const result = await writePreferences(scopeId, { kind: 'mcp', serverId, enabled });
    if (!result.ok) throw new Error(result.reason);
    const override = { scopeType, scopeId, serverId, enabled };

    internalEventBus
      .publish('mcp.registry.changed', { sessionId: 'global' })
      .catch((err) => log.warn('Failed to emit mcp.registry.changed:', err));

    return { override } satisfies McpEnablementSetOverrideResponse;
  });

  messageHub.onRequest('mcp.enablement.clearOverride', async (data) => {
    const { scopeType, scopeId, serverId } = data as McpEnablementClearOverrideRequest;
    assertSessionScope(scopeType);
    if (!scopeId) throw new Error('scopeId is required');
    if (!serverId) throw new Error('serverId is required');

    const result = await writePreferences(scopeId, { kind: 'mcp', serverId, enabled: null });
    if (!result.ok) throw new Error(result.reason);
    const deleted = !!result.deleted;
    if (deleted || result.changed) {
      internalEventBus
        .publish('mcp.registry.changed', { sessionId: 'global' })
        .catch((err) => log.warn('Failed to emit mcp.registry.changed:', err));
    }
    return { deleted } satisfies McpEnablementClearOverrideResponse;
  });

  messageHub.onRequest('session.mcp.list', (data) => {
    const { sessionId } = data as SessionMcpListRequest;
    if (!sessionId) throw new Error('sessionId is required');

    return db.gateway.run(sessionMcpListRead, sessionId);
  });
}
