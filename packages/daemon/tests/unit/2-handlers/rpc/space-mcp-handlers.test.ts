import { describe, test, expect, beforeEach, afterEach, mock } from 'bun:test';
import { Database as BunDatabase } from '../../../../src/storage/sqlite-compat';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MessageHub, Space } from '@hyperneo/shared';
import { DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { createTables } from '../../../../src/storage/schema';
import { createReactiveDatabase } from '../../../../src/storage/reactive-database';
import { AppMcpServerRepository } from '../../../../src/storage/repositories/app-mcp-server-repository';
import { McpEnablementRepository } from '../../../../src/storage/repositories/mcp-enablement-repository';
import { SpaceRepository } from '../../../../../space/src/storage/space-repository';
import { SpaceWorkspaceRepository } from '../../../../../space/src/storage/space-workspace-repository';
import { WorkspaceHistoryRepository } from '../../../../src/storage/repositories/workspace-history-repository';
import { setupSpaceMcpHandlers } from '../../../../../space/src/rpc/space-mcp-handlers';
import { createSpaceTables } from '../../helpers/space-test-db';
import type { Database } from '../../../../src/storage/database';
import type { DaemonHub } from '../../../helpers/daemon-hub';
import type { InternalEventBus } from '../../../../src/lib/internal-event-bus';
import type { SpaceManager } from '../../../../../space/src/managers/space-manager';
import type { ReactiveDatabase } from '../../../../src/storage/reactive-database';

type RequestHandler = (data: unknown, context?: unknown) => unknown;

function createMockHub(): { hub: MessageHub; handlers: Map<string, RequestHandler> } {
  const handlers = new Map<string, RequestHandler>();
  const hub = {
    onRequest: mock((method: string, handler: RequestHandler) => {
      handlers.set(method, handler);
      return () => handlers.delete(method);
    }),
    onEvent: mock(() => () => {}),
    onClientDisconnect: mock(() => () => {}),
    request: mock(async () => {}),
    event: mock(() => {}),
    joinChannel: mock(async () => {}),
    leaveChannel: mock(async () => {}),
    isConnected: mock(() => true),
    getState: mock(() => 'connected' as const),
    onConnection: mock(() => () => {}),
    onMessage: mock(() => () => {}),
    cleanup: mock(() => {}),
    registerTransport: mock(() => () => {}),
    registerRouter: mock(() => {}),
    getRouter: mock(() => null),
    getPendingCallCount: mock(() => 0),
  } as unknown as MessageHub;
  return { hub, handlers };
}

function createMockDaemonHub(): { daemonHub: DaemonHub; emit: ReturnType<typeof mock> } {
  const emit = mock(async () => {});
  const daemonHub = {
    emit,
    on: mock(() => () => {}),
    off: mock(() => {}),
    once: mock(async () => {}),
  } as unknown as DaemonHub;
  return { daemonHub, emit };
}

function createMockInternalEventBus(): InternalEventBus<any> {
  return {
    publish: mock(async () => {}),
    subscribe: mock(() => () => {}),
  } as unknown as InternalEventBus<any>;
}

function fakeSpace(id: string, workspacePath?: string): Space {
  return {
    id,
    name: id,
    slug: id,
    workspacePath: workspacePath ?? `/tmp/${id}`,
    archivedAt: null,
    createdAt: 0,
    updatedAt: 0,
  } as unknown as Space;
}

function createSpaceManagerMock(spaces: Space[]): SpaceManager {
  return {
    getSpace: mock(async (id: string) => spaces.find((s) => s.id === id) ?? null),
    listSpaces: mock(async () => spaces),
  } as unknown as SpaceManager;
}

describe('space-mcp-handlers', () => {
  let bunDb: BunDatabase;
  let gateway: DbGateway;
  let reactiveDb: ReactiveDatabase;
  let db: Database;
  let appMcpRepo: AppMcpServerRepository;
  let enablementRepo: McpEnablementRepository;
  let tmpRoot: string;
  let originalHome: string | undefined;

  beforeEach(() => {
    bunDb = new BunDatabase(':memory:');
    bunDb.exec('PRAGMA foreign_keys = ON');
    createTables(bunDb);
    createSpaceTables(bunDb);
    gateway = new DbGateway(':memory:', bunDb);
    bunDb
      .prepare(
        "INSERT INTO spaces (id,slug,name,workspace_path,config,created_at,updated_at) VALUES ('space-A','space-a','Space A','/tmp/space-A','{}',1,1)"
      )
      .run();
    reactiveDb = createReactiveDatabase({ getDatabase: () => bunDb } as never);

    appMcpRepo = new AppMcpServerRepository(bunDb, reactiveDb);
    enablementRepo = new McpEnablementRepository(bunDb, reactiveDb);

    const workspaceHistory = new WorkspaceHistoryRepository(bunDb);
    db = {
      gateway,
      appMcpServers: appMcpRepo,
      mcpEnablement: enablementRepo,
      getDatabase: () => bunDb,
      workspaceHistory,
    } as unknown as Database;

    tmpRoot = mkdtempSync(join(tmpdir(), 'space-mcp-handlers-'));
    originalHome = process.env.HOME;
    process.env.HOME = tmpRoot;
  });

  afterEach(async () => {
    await gateway.close();
    bunDb.close();
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  describe('space.mcp.setEnabled', () => {
    test('upserts an override row and emits mcp.registry.changed', async () => {
      const srv = appMcpRepo.create({
        name: 's1',
        sourceType: 'stdio',
        command: 'x',
        enabled: true,
      });

      const { hub, handlers } = createMockHub();
      const spaceManager = createSpaceManagerMock([fakeSpace('space-A')]);
      const internalEventBus = createMockInternalEventBus();
      const publish = internalEventBus.publish as ReturnType<typeof mock>;
      setupSpaceMcpHandlers(hub, internalEventBus, db, spaceManager);

      const handler = handlers.get('space.mcp.setEnabled')!;
      const result = (await handler({
        spaceId: 'space-A',
        serverId: srv.id,
        enabled: false,
      })) as { ok: boolean };

      expect(result.ok).toBe(true);
      expect(enablementRepo.getOverride('space', 'space-A', srv.id)).toEqual({
        scopeType: 'space',
        scopeId: 'space-A',
        serverId: srv.id,
        enabled: false,
      });
      expect(publish).toHaveBeenCalledWith('mcp.registry.changed', {
        sessionId: 'global',
      });
    });

    test('flip — second call replaces the prior override', async () => {
      const srv = appMcpRepo.create({
        name: 'flipper',
        sourceType: 'stdio',
        command: 'x',
        enabled: true,
      });

      const { hub, handlers } = createMockHub();
      const spaceManager = createSpaceManagerMock([fakeSpace('space-A')]);
      setupSpaceMcpHandlers(hub, createMockInternalEventBus(), db, spaceManager);

      const handler = handlers.get('space.mcp.setEnabled')!;
      await handler({ spaceId: 'space-A', serverId: srv.id, enabled: false });
      await handler({ spaceId: 'space-A', serverId: srv.id, enabled: true });

      expect(enablementRepo.getOverride('space', 'space-A', srv.id)).toEqual({
        scopeType: 'space',
        scopeId: 'space-A',
        serverId: srv.id,
        enabled: true,
      });
    });

    test('throws when serverId does not exist', async () => {
      const { hub, handlers } = createMockHub();
      const spaceManager = createSpaceManagerMock([fakeSpace('space-A')]);
      setupSpaceMcpHandlers(hub, createMockInternalEventBus(), db, spaceManager);

      const handler = handlers.get('space.mcp.setEnabled')!;
      await expect(
        handler({ spaceId: 'space-A', serverId: 'ghost', enabled: true })
      ).rejects.toThrow('MCP server not found');
    });

    test('throws on missing required fields', async () => {
      const { hub, handlers } = createMockHub();
      const spaceManager = createSpaceManagerMock([fakeSpace('space-A')]);
      setupSpaceMcpHandlers(hub, createMockInternalEventBus(), db, spaceManager);

      const handler = handlers.get('space.mcp.setEnabled')!;
      await expect(handler({ serverId: 'x', enabled: true })).rejects.toThrow(
        'spaceId is required'
      );
      await expect(handler({ spaceId: 'space-A', enabled: true })).rejects.toThrow(
        'serverId is required'
      );
      await expect(
        handler({ spaceId: 'space-A', serverId: 'x', enabled: 'nope' as never })
      ).rejects.toThrow('enabled must be a boolean');
    });

    test('throws when space does not exist', async () => {
      const { hub, handlers } = createMockHub();
      const spaceManager = createSpaceManagerMock([fakeSpace('space-A')]);
      setupSpaceMcpHandlers(hub, createMockInternalEventBus(), db, spaceManager);

      const handler = handlers.get('space.mcp.setEnabled')!;
      await expect(handler({ spaceId: 'missing', serverId: 'x', enabled: true })).rejects.toThrow(
        'Space not found'
      );
    });
  });

  describe('space.mcp.clearOverride', () => {
    test('removes the override row and emits changed', async () => {
      const srv = appMcpRepo.create({
        name: 'c1',
        sourceType: 'stdio',
        command: 'x',
        enabled: true,
      });
      enablementRepo.setOverride('space', 'space-A', srv.id, false);

      const { hub, handlers } = createMockHub();
      const spaceManager = createSpaceManagerMock([fakeSpace('space-A')]);
      const internalEventBus = createMockInternalEventBus();
      const publish = internalEventBus.publish as ReturnType<typeof mock>;
      setupSpaceMcpHandlers(hub, internalEventBus, db, spaceManager);

      const handler = handlers.get('space.mcp.clearOverride')!;
      const result = (await handler({ spaceId: 'space-A', serverId: srv.id })) as {
        ok: boolean;
      };

      expect(result.ok).toBe(true);
      expect(enablementRepo.getOverride('space', 'space-A', srv.id)).toBeNull();
      expect(publish).toHaveBeenCalledWith('mcp.registry.changed', {
        sessionId: 'global',
      });
    });

    test('idempotent — no override row still returns ok:true and no emit', async () => {
      const srv = appMcpRepo.create({
        name: 'noop',
        sourceType: 'stdio',
        command: 'x',
        enabled: true,
      });

      const { hub, handlers } = createMockHub();
      const { emit } = createMockDaemonHub();
      const spaceManager = createSpaceManagerMock([fakeSpace('space-A')]);
      setupSpaceMcpHandlers(hub, createMockInternalEventBus(), db, spaceManager);

      const handler = handlers.get('space.mcp.clearOverride')!;
      const result = (await handler({ spaceId: 'space-A', serverId: srv.id })) as {
        ok: boolean;
      };
      expect(result.ok).toBe(true);
      expect(emit).not.toHaveBeenCalled();
    });

    test('throws on missing ids', async () => {
      const { hub, handlers } = createMockHub();
      const spaceManager = createSpaceManagerMock([fakeSpace('space-A')]);
      setupSpaceMcpHandlers(hub, createMockInternalEventBus(), db, spaceManager);

      const handler = handlers.get('space.mcp.clearOverride')!;
      await expect(handler({ serverId: 'x' })).rejects.toThrow('spaceId is required');
      await expect(handler({ spaceId: 'space-A' })).rejects.toThrow('serverId is required');
    });
  });
});
