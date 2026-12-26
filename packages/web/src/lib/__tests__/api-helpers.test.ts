// @ts-nocheck

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../connection-manager.js', () => {
  const mockHub = {
    request: vi.fn().mockResolvedValue({ acknowledged: true }),
    onEvent: vi.fn(() => () => {}),
    joinRoom: vi.fn(),
    leaveRoom: vi.fn(),
    subscribe: vi.fn(),
    subscribeOptimistic: vi.fn(),
    forceResubscribe: vi.fn(),
    isConnected: vi.fn(() => true),
  };
  return {
    connectionManager: {
      getHubIfConnected: vi.fn(() => mockHub),
      getHub: vi.fn(async () => mockHub),
    },
  };
});

import { ConnectionNotReadyError } from '../errors.js';

import * as apiHelpers from '../api-helpers.js';

import { connectionManager } from '../connection-manager.js';

describe('api-helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (
      connectionManager as unknown as {
        getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
        getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
      }
    ).getHubIfConnected.mockReturnValue({
      request: vi.fn().mockResolvedValue({ acknowledged: true }),
      onEvent: vi.fn(() => () => {}),
      joinRoom: vi.fn(),
      leaveRoom: vi.fn(),
      subscribe: vi.fn(),
      subscribeOptimistic: vi.fn(),
      forceResubscribe: vi.fn(),
      isConnected: vi.fn(() => true),
    });
    (
      connectionManager as unknown as {
        getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
        getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
      }
    ).getHub.mockResolvedValue({
      request: vi.fn().mockResolvedValue({ acknowledged: true }),
      onEvent: vi.fn(() => () => {}),
      joinRoom: vi.fn(),
      leaveRoom: vi.fn(),
      subscribe: vi.fn(),
      subscribeOptimistic: vi.fn(),
      forceResubscribe: vi.fn(),
      isConnected: vi.fn(() => true),
    });
  });

  describe('ConnectionNotReadyError', () => {
    it('should be throwable with default message', () => {
      const error = new ConnectionNotReadyError();
      expect(error.message).toBe('Connection not ready');
      expect(error.name).toBe('ConnectionNotReadyError');
    });

    it('should be throwable with custom message', () => {
      const error = new ConnectionNotReadyError('Not connected to server');
      expect(error.message).toBe('Not connected to server');
    });

    it('should be instanceof Error', () => {
      const error = new ConnectionNotReadyError();
      expect(error).toBeInstanceOf(Error);
    });
  });

  describe('session operations', () => {
    describe('createSession', () => {
      it('should create a session with 15000ms timeout', async () => {
        const mockHub = {
          request: vi
            .fn()
            .mockResolvedValue({ acknowledged: true })
            .mockResolvedValue({ sessionId: 'sess-123', title: 'Test Session' }),
        };
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(mockHub);

        const result = await apiHelpers.createSession({ workspacePath: '/test/path' });

        expect(result).toEqual({ sessionId: 'sess-123', title: 'Test Session' });
        expect(mockHub.request).toHaveBeenCalledWith(
          'session.create',
          { workspacePath: '/test/path' },
          { timeout: 15000 }
        );
      });

      it('should pass through request data', async () => {
        const mockHub = {
          request: vi
            .fn()
            .mockResolvedValue({ acknowledged: true })
            .mockResolvedValue({ sessionId: 'sess-456' }),
        };
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(mockHub);

        const req = {
          workspacePath: '/workspace',
          modelId: 'claude-sonnet-4',
        };

        await apiHelpers.createSession(req);

        expect(mockHub.request).toHaveBeenCalledWith('session.create', req, { timeout: 15000 });
      });

      it('should throw ConnectionNotReadyError when not connected', async () => {
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(null);

        await expect(apiHelpers.createSession({ workspacePath: '/test' })).rejects.toThrow(
          'Not connected to server'
        );
      });

      it('should propagate errors from hub', async () => {
        const mockHub = {
          request: vi
            .fn()
            .mockResolvedValue({ acknowledged: true })
            .mockRejectedValue(new Error('Network error')),
        };
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(mockHub);

        await expect(apiHelpers.createSession({ workspacePath: '/test' })).rejects.toThrow(
          'Network error'
        );
      });
    });

    describe('listSessions', () => {
      it('should list all sessions', async () => {
        const mockHub = {
          request: vi
            .fn()
            .mockResolvedValue({ acknowledged: true })
            .mockResolvedValue({
              sessions: [
                { id: 'sess-1', title: 'Session 1' },
                { id: 'sess-2', title: 'Session 2' },
              ],
            }),
        };
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(mockHub);

        const result = await apiHelpers.listSessions();

        expect(result).toEqual({
          sessions: [
            { id: 'sess-1', title: 'Session 1' },
            { id: 'sess-2', title: 'Session 2' },
          ],
        });
        expect(mockHub.request).toHaveBeenCalledWith('session.list');
      });

      it('should handle empty sessions list', async () => {
        const mockHub = {
          request: vi
            .fn()
            .mockResolvedValue({ acknowledged: true })
            .mockResolvedValue({ sessions: [] }),
        };
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(mockHub);

        const result = await apiHelpers.listSessions();

        expect(result).toEqual({ sessions: [] });
      });

      it('should throw ConnectionNotReadyError when not connected', async () => {
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(null);

        await expect(apiHelpers.listSessions()).rejects.toThrow('Not connected to server');
      });
    });

    describe('updateSession', () => {
      it('should update session metadata', async () => {
        const mockHub = {
          request: vi
            .fn()
            .mockResolvedValue({ acknowledged: true })
            .mockResolvedValue({ ok: true }),
        };
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(mockHub);

        await apiHelpers.updateSession('sess-123', { title: 'New Title' });

        expect(mockHub.request).toHaveBeenCalledWith('session.update', {
          sessionId: 'sess-123',
          title: 'New Title',
        });
      });

      it('should update session status', async () => {
        const mockHub = {
          request: vi
            .fn()
            .mockResolvedValue({ acknowledged: true })
            .mockResolvedValue({ ok: true }),
        };
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(mockHub);

        await apiHelpers.updateSession('sess-123', { status: 'archived' });

        expect(mockHub.request).toHaveBeenCalledWith('session.update', {
          sessionId: 'sess-123',
          status: 'archived',
        });
      });

      it('should update multiple fields', async () => {
        const mockHub = {
          request: vi
            .fn()
            .mockResolvedValue({ acknowledged: true })
            .mockResolvedValue({ ok: true }),
        };
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(mockHub);

        await apiHelpers.updateSession('sess-123', {
          title: 'Updated Title',
          status: 'active',
        });

        expect(mockHub.request).toHaveBeenCalledWith('session.update', {
          sessionId: 'sess-123',
          title: 'Updated Title',
          status: 'active',
        });
      });

      it('should throw ConnectionNotReadyError when not connected', async () => {
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(null);

        await expect(apiHelpers.updateSession('sess-123', { title: 'New' })).rejects.toThrow(
          'Not connected to server'
        );
      });
    });

    describe('deleteSession', () => {
      it('should delete a session', async () => {
        const mockHub = {
          request: vi
            .fn()
            .mockResolvedValue({ acknowledged: true })
            .mockResolvedValue({ ok: true }),
        };
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(mockHub);

        await apiHelpers.deleteSession('sess-123');

        expect(mockHub.request).toHaveBeenCalledWith('session.delete', {
          sessionId: 'sess-123',
        });
      });

      it('should propagate delete errors', async () => {
        const mockHub = {
          request: vi
            .fn()
            .mockResolvedValue({ acknowledged: true })
            .mockRejectedValue(new Error('Session not found')),
        };
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(mockHub);

        await expect(apiHelpers.deleteSession('sess-123')).rejects.toThrow('Session not found');
      });

      it('should throw ConnectionNotReadyError when not connected', async () => {
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(null);

        await expect(apiHelpers.deleteSession('sess-123')).rejects.toThrow(
          'Not connected to server'
        );
      });
    });

    describe('resetSessionQuery', () => {
      it('should reset session query with restartQuery flag', async () => {
        const mockHub = {
          request: vi
            .fn()
            .mockResolvedValue({ acknowledged: true })
            .mockResolvedValue({ success: true }),
        };
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(mockHub);

        const result = await apiHelpers.resetSessionQuery('sess-123');

        expect(result).toEqual({ success: true });
        expect(mockHub.request).toHaveBeenCalledWith('session.resetQuery', {
          sessionId: 'sess-123',
          restartQuery: true,
        });
      });

      it('should throw ConnectionNotReadyError when not connected', async () => {
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(null);

        await expect(apiHelpers.resetSessionQuery('sess-123')).rejects.toThrow(
          'Not connected to server'
        );
      });
    });

    describe('switchCoordinatorMode', () => {
      it('should call session.coordinator.switch with correct params', async () => {
        const mockHub = {
          request: vi
            .fn()
            .mockResolvedValue({ acknowledged: true })
            .mockResolvedValue({ success: true, coordinatorMode: true }),
        };
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(mockHub);

        const result = await apiHelpers.switchCoordinatorMode('sess-123', true);

        expect(result).toEqual({ success: true, coordinatorMode: true });
        expect(mockHub.request).toHaveBeenCalledWith('session.coordinator.switch', {
          sessionId: 'sess-123',
          coordinatorMode: true,
        });
      });

      it('should throw ConnectionNotReadyError when not connected', async () => {
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(null);

        await expect(apiHelpers.switchCoordinatorMode('sess-123', true)).rejects.toThrow(
          'Not connected to server'
        );
      });
    });

    describe('archiveSession', () => {
      it('should archive session with confirmation', async () => {
        const mockHub = {
          request: vi
            .fn()
            .mockResolvedValue({ acknowledged: true })
            .mockResolvedValue({ success: true, deleted: true }),
        };
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(mockHub);

        const result = await apiHelpers.archiveSession('sess-123', true);

        expect(result).toEqual({ success: true, deleted: true });
        expect(mockHub.request).toHaveBeenCalledWith('session.archive', {
          sessionId: 'sess-123',
          confirmed: true,
        });
      });

      it('should archive session without confirmation (default)', async () => {
        const mockHub = {
          request: vi
            .fn()
            .mockResolvedValue({ acknowledged: true })
            .mockResolvedValue({ success: true, deleted: false }),
        };
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(mockHub);

        const result = await apiHelpers.archiveSession('sess-123');

        expect(result).toEqual({ success: true, deleted: false });
        expect(mockHub.request).toHaveBeenCalledWith('session.archive', {
          sessionId: 'sess-123',
          confirmed: false,
        });
      });

      it('should handle unconfirmed archive response', async () => {
        const mockHub = {
          request: vi.fn().mockResolvedValue({ acknowledged: true }).mockResolvedValue({
            success: true,
            deleted: false,
            confirmationRequired: true,
          }),
        };
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(mockHub);

        const result = await apiHelpers.archiveSession('sess-456', false);

        expect(result.deleted).toBe(false);
      });

      it('should throw ConnectionNotReadyError when not connected', async () => {
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(null);

        await expect(apiHelpers.archiveSession('sess-123')).rejects.toThrow(
          'Not connected to server'
        );
      });
    });
  });

  describe('authentication', () => {
    describe('getAuthStatus', () => {
      it('should get auth status', async () => {
        const mockHub = {
          request: vi.fn().mockResolvedValue({ acknowledged: true }).mockResolvedValue({
            method: 'anthropic-api-key',
            authenticated: true,
            username: 'user@example.com',
          }),
        };
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(mockHub);

        const result = await apiHelpers.getAuthStatus();

        expect(result).toEqual({
          method: 'anthropic-api-key',
          authenticated: true,
          username: 'user@example.com',
        });
        expect(mockHub.request).toHaveBeenCalledWith('auth.status');
      });

      it('should handle unauthenticated status', async () => {
        const mockHub = {
          request: vi.fn().mockResolvedValue({ acknowledged: true }).mockResolvedValue({
            method: null,
            authenticated: false,
          }),
        };
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(mockHub);

        const result = await apiHelpers.getAuthStatus();

        expect(result.authenticated).toBe(false);
      });

      it('should handle OAuth auth status', async () => {
        const mockHub = {
          request: vi.fn().mockResolvedValue({ acknowledged: true }).mockResolvedValue({
            method: 'oauth',
            authenticated: true,
            username: 'oauth-user',
          }),
        };
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(mockHub);

        const result = await apiHelpers.getAuthStatus();

        expect(result.method).toBe('oauth');
      });

      it('should throw ConnectionNotReadyError when not connected', async () => {
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(null);

        await expect(apiHelpers.getAuthStatus()).rejects.toThrow('Not connected to server');
      });
    });
  });

  describe('providers', () => {
    describe('listProviderRemoteModels', () => {
      it('should request providers.listRemoteModels with id and options', async () => {
        const mockHub = {
          request: vi.fn().mockResolvedValue({
            models: [{ id: 'kimi-k3', name: 'Kimi K3' }],
          }),
        };
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(mockHub);

        const result = await apiHelpers.listProviderRemoteModels('k1', {
          baseUrl: 'https://models.invalid',
        });

        expect(result).toEqual({ models: [{ id: 'kimi-k3', name: 'Kimi K3' }] });
        expect(mockHub.request).toHaveBeenCalledWith(
          'providers.listRemoteModels',
          { id: 'k1', options: { baseUrl: 'https://models.invalid' } },
          { timeout: 30000 }
        );
      });

      it('should pass options through as undefined when omitted', async () => {
        const mockHub = {
          request: vi.fn().mockResolvedValue({ models: [] }),
        };
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(mockHub);

        await apiHelpers.listProviderRemoteModels('k1');

        expect(mockHub.request).toHaveBeenCalledWith(
          'providers.listRemoteModels',
          { id: 'k1', options: undefined },
          { timeout: 30000 }
        );
      });

      it('should throw ConnectionNotReadyError when not connected', async () => {
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHubIfConnected.mockReturnValue(null);

        await expect(apiHelpers.listProviderRemoteModels('k1')).rejects.toThrow(
          'Not connected to server'
        );
      });
    });
  });

  describe('settings operations', () => {
    describe('updateGlobalSettings', () => {
      it('should update global settings using getHub (async)', async () => {
        const mockHub = {
          request: vi
            .fn()
            .mockResolvedValue({ acknowledged: true })
            .mockResolvedValue({
              success: true,
              settings: { permissionMode: 'bypassPermissions' },
            }),
        };
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHub.mockResolvedValue(mockHub);

        const result = await apiHelpers.updateGlobalSettings({
          permissionMode: 'bypassPermissions',
        });

        expect(result).toEqual({
          success: true,
          settings: { permissionMode: 'bypassPermissions' },
        });
        expect(mockHub.request).toHaveBeenCalledWith(
          'settings.global.update',
          {
            updates: { permissionMode: 'bypassPermissions' },
          },
          undefined
        );
      });

      it('should update multiple settings', async () => {
        const mockHub = {
          request: vi
            .fn()
            .mockResolvedValue({ acknowledged: true })
            .mockResolvedValue({
              success: true,
              settings: {
                permissionMode: 'acceptEdits',
                outputLimiter: { enabled: true },
              },
            }),
        };
        (
          connectionManager as unknown as {
            getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
            getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
          }
        ).getHub.mockResolvedValue(mockHub);

        const updates = {
          permissionMode: 'acceptEdits' as const,
          outputLimiter: { enabled: true },
        };

        const result = await apiHelpers.updateGlobalSettings(updates);

        expect(result.success).toBe(true);
      });
    });
  });

  describe('provider operations', () => {
    function mockConnectedHub(resolveValue: unknown) {
      const mockHub = { request: vi.fn().mockResolvedValue(resolveValue) };
      (
        connectionManager as unknown as {
          getHubOrConnected: { mockReturnValue: (arg: unknown) => void };
          getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
          getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
        }
      ).getHubIfConnected.mockReturnValue(mockHub);
      return mockHub;
    }

    describe('updateProvider', () => {
      it('should update provider with 35000ms timeout', async () => {
        const mockHub = mockConnectedHub({ success: true, provider: { id: 'p-1' } });

        const result = await apiHelpers.updateProvider('p-1', { displayName: 'ACP Agent' });

        expect(result).toEqual({ success: true, provider: { id: 'p-1' } });
        expect(mockHub.request).toHaveBeenCalledWith(
          'providers.update',
          { id: 'p-1', params: { displayName: 'ACP Agent' }, credentials: undefined },
          { timeout: 35000 }
        );
      });
    });

    describe('testProvider', () => {
      it('should test provider with 25000ms timeout', async () => {
        const mockHub = mockConnectedHub({ healthy: true });

        const result = await apiHelpers.testProvider('p-1');

        expect(result).toEqual({ healthy: true });
        expect(mockHub.request).toHaveBeenCalledWith(
          'providers.test',
          { id: 'p-1' },
          { timeout: 25000 }
        );
      });
    });
  });

  describe('Non-blocking pattern', () => {
    it('should throw immediately when not connected (< 10ms)', async () => {
      (
        connectionManager as unknown as {
          getHubIfConnected: { mockReturnValue: (arg: unknown) => void };
          getHub: { mockResolvedValue: (arg: unknown) => Promise<void> };
        }
      ).getHubIfConnected.mockReturnValue(null);

      const start = Date.now();

      try {
        await apiHelpers.createSession({ workspacePath: '/test' });
      } catch {}

      const elapsed = Date.now() - start;

      expect(elapsed).toBeLessThan(10);
    });
  });
});
