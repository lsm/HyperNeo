// @ts-nocheck

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/preact';
import { signal } from '@preact/signals';
import type { Session } from '@hyperneo/shared';
import { GOAL_CHILD_MESSAGE, useSessionActions } from '../useSessionActions.ts';

const mockConnectionState = signal<'connected' | 'disconnected' | 'connecting'>('connected');

vi.mock('../../lib/state', () => ({
  connectionState: {
    get value() {
      return mockConnectionState.value;
    },
  },
}));

const mockRequest = vi.fn();
const mockGetHubIfConnected = vi.fn();

vi.mock('../../lib/connection-manager', () => ({
  connectionManager: {
    getHubIfConnected: () => mockGetHubIfConnected(),
  },
}));

const mockToastSuccess = vi.fn();
const mockToastError = vi.fn();

vi.mock('../../lib/toast', () => ({
  toast: {
    success: (msg: string) => mockToastSuccess(msg),
    error: (msg: string) => mockToastError(msg),
  },
}));

const mockDeleteSession = vi.fn();
const mockListSessions = vi.fn();
const mockArchiveSession = vi.fn();
const mockResetSessionQuery = vi.fn();
const mockUnarchiveSession = vi.fn();

vi.mock('../../lib/api-helpers', () => ({
  deleteSession: (sessionId: string, children?: string) => mockDeleteSession(sessionId, children),
  listSessions: () => mockListSessions(),
  archiveSession: (sessionId: string, force: boolean, children?: string) =>
    mockArchiveSession(sessionId, force, children),
  resetSessionQuery: (sessionId: string) => mockResetSessionQuery(sessionId),
  unarchiveSession: (sessionId: string) => mockUnarchiveSession(sessionId),
}));

const { mockCurrentSessionIdSignal, mockSessionsSignal } = vi.hoisted(() => ({
  mockCurrentSessionIdSignal: { value: 'session-1' as string | null },
  mockSessionsSignal: { value: [] as Session[] },
}));

vi.mock('../../lib/signals', () => ({
  currentSessionIdSignal: mockCurrentSessionIdSignal,
  sessionsSignal: mockSessionsSignal,
}));

describe('useSessionActions', () => {
  const defaultSession: Session = {
    id: 'session-1',
    title: 'Test Session',
    status: 'active',
    createdAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    workspacePath: '/test',
    config: {},
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockConnectionState.value = 'connected';
    mockGetHubIfConnected.mockReturnValue({ request: mockRequest });
    mockRequest.mockResolvedValue({ success: true });
    mockDeleteSession.mockResolvedValue({});
    mockListSessions.mockResolvedValue({ sessions: [] });
    mockArchiveSession.mockResolvedValue({ success: true });
    mockResetSessionQuery.mockResolvedValue({ success: true });
    mockCurrentSessionIdSignal.value = 'session-1';
    mockSessionsSignal.value = [];
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  describe('initialization', () => {
    it('should initialize with default state', () => {
      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      expect(result.current.archiving).toBe(false);
      expect(result.current.resettingAgent).toBe(false);
      expect(result.current.archiveConfirmDialog).toBeNull();
    });

    it('should provide all action handlers', () => {
      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      expect(typeof result.current.handleDeleteSession).toBe('function');
      expect(typeof result.current.handleArchiveClick).toBe('function');
      expect(typeof result.current.handleConfirmArchive).toBe('function');
      expect(typeof result.current.handleCancelArchive).toBe('function');
      expect(typeof result.current.handleResetAgent).toBe('function');
      expect(typeof result.current.handleExportChat).toBe('function');
    });
  });

  describe('handleDeleteSession', () => {
    it('should delete session successfully', async () => {
      const onDeleteModalClose = vi.fn();
      const updatedSessions = [{ id: 'session-2', title: 'Other Session' }];
      mockListSessions.mockResolvedValue({ sessions: updatedSessions });

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose,
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleDeleteSession();
      });

      expect(onDeleteModalClose).toHaveBeenCalled();
      expect(mockDeleteSession).toHaveBeenCalledWith('session-1', undefined);
      expect(mockListSessions).toHaveBeenCalled();
      expect(mockSessionsSignal.value).toEqual(updatedSessions);
      expect(mockToastSuccess).toHaveBeenCalledWith('Session deleted');

      await act(async () => {
        vi.runAllTimers();
      });

      expect(mockCurrentSessionIdSignal.value).toBeNull();
    });

    it('should handle delete error with Error instance', async () => {
      const onDeleteModalClose = vi.fn();
      mockDeleteSession.mockRejectedValue(new Error('Delete failed'));

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose,
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleDeleteSession();
      });

      expect(onDeleteModalClose).not.toHaveBeenCalled();
      expect(mockToastError).toHaveBeenCalledWith('Delete failed');
    });

    it('should handle delete error with non-Error exception', async () => {
      const onDeleteModalClose = vi.fn();
      mockDeleteSession.mockRejectedValue('Unknown error');

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose,
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleDeleteSession();
      });

      expect(mockToastError).toHaveBeenCalledWith('Failed to delete session');
    });
  });

  describe('handleUnarchive', () => {
    const render = () =>
      renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: { ...defaultSession, status: 'archived' },
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

    it('restores the chat and reports a fresh worktree base', async () => {
      let finish: (value: unknown) => void = () => {};
      mockUnarchiveSession.mockReturnValue(new Promise((resolve) => (finish = resolve)));
      const { result } = render();
      let pending: Promise<void>;
      act(() => {
        pending = result.current.handleUnarchive();
      });
      expect(result.current.unarchiving).toBe(true);
      await act(async () => {
        finish({ success: true, worktreeBaseBranch: 'dev' });
        await pending;
      });
      expect(mockUnarchiveSession).toHaveBeenCalledWith('session-1');
      expect(mockToastSuccess).toHaveBeenCalledWith(
        'Chat unarchived with a fresh worktree from dev'
      );
      expect(result.current.unarchiving).toBe(false);
    });

    it('reports a plain restore', async () => {
      mockUnarchiveSession.mockResolvedValue({ success: true });
      const { result } = render();
      await act(async () => {
        await result.current.handleUnarchive();
      });
      expect(mockToastSuccess).toHaveBeenCalledWith('Chat unarchived');
    });

    it('shows the refusal or error and clears the busy state', async () => {
      mockUnarchiveSession.mockResolvedValueOnce({ success: false, reason: 'Session not found' });
      mockUnarchiveSession.mockRejectedValueOnce(new Error('offline'));
      const { result } = render();
      await act(async () => {
        await result.current.handleUnarchive();
      });
      await act(async () => {
        await result.current.handleUnarchive();
      });
      expect(mockToastError.mock.calls).toEqual([['Session not found'], ['offline']]);
      expect(mockToastSuccess).not.toHaveBeenCalled();
      expect(result.current.unarchiving).toBe(false);
    });
  });

  describe('handleArchiveClick', () => {
    it('should archive session without confirmation', async () => {
      const updatedSessions = [{ id: 'session-2' }];
      mockArchiveSession.mockResolvedValue({ success: true });
      mockListSessions.mockResolvedValue({ sessions: updatedSessions });

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleArchiveClick();
      });

      expect(mockArchiveSession).toHaveBeenCalledWith('session-1', false, undefined);
      expect(mockToastSuccess).toHaveBeenCalledWith('Session archived successfully');
      expect(mockSessionsSignal.value).toEqual(updatedSessions);
      expect(result.current.archiving).toBe(false);
    });

    it('should show confirmation dialog when required', async () => {
      mockArchiveSession.mockResolvedValue({
        requiresConfirmation: true,
        commitStatus: { uncommittedChanges: true, aheadOfRemote: 2 },
      });

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleArchiveClick();
      });

      expect(result.current.archiveConfirmDialog).toEqual({
        show: true,
        commitStatus: { uncommittedChanges: true, aheadOfRemote: 2 },
      });
      expect(mockToastSuccess).not.toHaveBeenCalled();
    });

    it('asks for a clone choice and repeats the archive with it', async () => {
      mockArchiveSession
        .mockResolvedValueOnce({
          success: false,
          reason: 'has_clones',
          clones: [{ id: 'c1', title: 'Clone' }],
        })
        .mockResolvedValueOnce({ success: true });

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleArchiveClick();
      });
      expect(result.current.cloneChoiceDialog).toEqual({
        action: 'archive',
        clones: [{ id: 'c1', title: 'Clone' }],
      });
      expect(mockToastSuccess).not.toHaveBeenCalled();

      await act(async () => {
        await result.current.handleCloneChoice('flatten');
      });
      expect(mockArchiveSession).toHaveBeenLastCalledWith('session-1', false, 'flatten');
      expect(result.current.cloneChoiceDialog).toBeNull();
      expect(mockToastSuccess).toHaveBeenCalledWith('Session archived successfully');
    });

    it('keeps the clone choice through the commit confirmation', async () => {
      mockArchiveSession
        .mockResolvedValueOnce({
          success: false,
          reason: 'has_clones',
          clones: [{ id: 'c1', title: 'Clone' }],
        })
        .mockResolvedValueOnce({
          success: false,
          requiresConfirmation: true,
          commitStatus: { hasCommitsAhead: true, commits: [] },
        })
        .mockResolvedValueOnce({
          success: true,
          worktree: { directory: '/worker', removed: false, reason: 'Unpublished commits kept.' },
        });

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleArchiveClick();
      });
      await act(async () => {
        await result.current.handleCloneChoice('cascade');
      });
      expect(result.current.cloneChoiceDialog).toBeNull();
      expect(result.current.archiveConfirmDialog?.children).toBe('cascade');

      await act(async () => {
        await result.current.handleConfirmArchive();
      });
      expect(mockArchiveSession).toHaveBeenLastCalledWith('session-1', true, 'cascade');
    });

    it('tells the user to act on the agent when the chat is an agent primary session', async () => {
      const onDeleteModalClose = vi.fn();
      mockDeleteSession.mockResolvedValue({
        success: false,
        reason: 'agent_primary_session',
        agentName: 'Scout',
      });
      mockArchiveSession.mockResolvedValue({
        success: false,
        reason: 'agent_primary_session',
        agentName: 'Scout',
      });
      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose,
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleDeleteSession();
      });
      await act(async () => {
        await result.current.handleArchiveClick();
      });

      expect(mockToastError).toHaveBeenCalledWith(
        'This chat belongs to the agent "Scout". Delete the agent instead.'
      );
      expect(mockToastError).toHaveBeenCalledWith(
        'This chat belongs to the agent "Scout". Archive the agent instead.'
      );
      expect(onDeleteModalClose).toHaveBeenCalled();
      expect(result.current.cloneChoiceDialog).toBeNull();
      expect(mockListSessions).not.toHaveBeenCalled();
    });

    it('closes the clone choice and delete dialogs when a chat runs a goal', async () => {
      const onDeleteModalClose = vi.fn();
      const hasClones = {
        success: false,
        reason: 'has_clones',
        clones: [{ id: 'c1', title: 'Clone' }],
      };
      const ownsGoals = {
        success: false,
        reason: 'owns_goals',
        clones: [{ id: 'c1', title: 'Clone' }],
      };
      mockDeleteSession.mockResolvedValueOnce(hasClones).mockResolvedValueOnce(ownsGoals);
      mockArchiveSession.mockResolvedValueOnce(hasClones).mockResolvedValueOnce(ownsGoals);
      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose,
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleDeleteSession();
      });
      await act(async () => {
        await result.current.handleCloneChoice('flatten');
      });
      expect(result.current.cloneChoiceDialog).toBeNull();
      expect(onDeleteModalClose).toHaveBeenCalled();

      await act(async () => {
        await result.current.handleArchiveClick();
      });
      await act(async () => {
        await result.current.handleCloneChoice('flatten');
      });
      expect(result.current.cloneChoiceDialog).toBeNull();
      expect(mockToastError).toHaveBeenCalledTimes(2);
      expect(mockToastError).toHaveBeenCalledWith(GOAL_CHILD_MESSAGE);
    });

    it('asks for a clone choice before deleting', async () => {
      const onDeleteModalClose = vi.fn();
      mockDeleteSession
        .mockResolvedValueOnce({
          success: false,
          reason: 'has_clones',
          clones: [{ id: 'c1', title: 'Clone' }],
        })
        .mockResolvedValueOnce({ success: true });

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose,
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleDeleteSession();
      });
      expect(result.current.cloneChoiceDialog?.action).toBe('delete');
      expect(onDeleteModalClose).not.toHaveBeenCalled();

      await act(async () => {
        await result.current.handleCloneChoice('cascade');
      });
      expect(mockDeleteSession).toHaveBeenLastCalledWith('session-1', 'cascade');
      expect(onDeleteModalClose).toHaveBeenCalled();

      await act(async () => {
        vi.runAllTimers();
      });
    });

    it('should handle archive error with Error instance', async () => {
      mockArchiveSession.mockRejectedValue(new Error('Archive failed'));

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleArchiveClick();
      });

      expect(mockToastError).toHaveBeenCalledWith('Archive failed');
      expect(result.current.archiving).toBe(false);
    });

    it('should handle archive error with non-Error exception', async () => {
      mockArchiveSession.mockRejectedValue('Unknown error');

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleArchiveClick();
      });

      expect(mockToastError).toHaveBeenCalledWith('Failed to archive session');
    });

    it('should set archiving state during operation', async () => {
      mockArchiveSession.mockResolvedValue({ success: true });

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      expect(result.current.archiving).toBe(false);

      await act(async () => {
        await result.current.handleArchiveClick();
      });

      expect(result.current.archiving).toBe(false);
      expect(mockArchiveSession).toHaveBeenCalledWith('session-1', false, undefined);
    });
  });

  describe('handleConfirmArchive', () => {
    it('should confirm archive successfully', async () => {
      const updatedSessions = [{ id: 'session-2' }];
      mockArchiveSession.mockResolvedValue({
        success: true,
        worktree: { directory: '/worker', removed: false, reason: 'Unpublished commits kept.' },
      });
      mockListSessions.mockResolvedValue({ sessions: updatedSessions });

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleConfirmArchive();
      });

      expect(mockArchiveSession).toHaveBeenCalledWith('session-1', true, undefined);
      expect(mockToastSuccess).toHaveBeenCalledWith('Unpublished commits kept.');
      expect(result.current.archiveConfirmDialog).toBeNull();
      expect(mockSessionsSignal.value).toEqual(updatedSessions);
    });

    it('reports a child that runs a goal and closes the confirmation', async () => {
      mockArchiveSession.mockResolvedValue({
        success: false,
        reason: 'owns_goals',
        clones: [{ id: 'g1', title: 'Goal: Grow' }],
      });

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleConfirmArchive();
      });

      expect(mockToastError).toHaveBeenCalledWith(GOAL_CHILD_MESSAGE);
      expect(mockToastSuccess).not.toHaveBeenCalled();
      expect(result.current.archiveConfirmDialog).toBeNull();
    });

    it('should handle confirm archive error with Error instance', async () => {
      mockArchiveSession.mockRejectedValue(new Error('Confirm failed'));

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleConfirmArchive();
      });

      expect(mockToastError).toHaveBeenCalledWith('Confirm failed');
      expect(result.current.archiving).toBe(false);
    });

    it('should handle confirm archive error with non-Error exception', async () => {
      mockArchiveSession.mockRejectedValue('Unknown error');

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleConfirmArchive();
      });

      expect(mockToastError).toHaveBeenCalledWith('Failed to archive session');
    });

    it('should not update sessions if result.success is false', async () => {
      mockArchiveSession.mockResolvedValue({ success: false });

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleConfirmArchive();
      });

      expect(mockToastSuccess).not.toHaveBeenCalled();
      expect(mockListSessions).not.toHaveBeenCalled();
    });
  });

  describe('handleCancelArchive', () => {
    it('should clear archive confirm dialog', () => {
      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      act(() => {
        result.current.handleCancelArchive();
      });

      expect(result.current.archiveConfirmDialog).toBeNull();
    });
  });

  describe('handleResetAgent', () => {
    it('should reset agent successfully', async () => {
      const onStateReset = vi.fn();

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset,
        })
      );

      await act(async () => {
        await result.current.handleResetAgent();
      });

      expect(mockResetSessionQuery).toHaveBeenCalledWith('session-1');
      expect(mockToastSuccess).toHaveBeenCalledWith('Agent reset successfully.');
      expect(onStateReset).toHaveBeenCalled();
      expect(result.current.resettingAgent).toBe(false);
    });

    it('should handle reset agent failure', async () => {
      mockResetSessionQuery.mockResolvedValue({ success: false, error: 'Reset failed' });

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleResetAgent();
      });

      expect(mockToastError).toHaveBeenCalledWith('Reset failed');
    });

    it('should handle reset agent failure without error message', async () => {
      mockResetSessionQuery.mockResolvedValue({ success: false });

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleResetAgent();
      });

      expect(mockToastError).toHaveBeenCalledWith('Failed to reset agent');
    });

    it('should not reset when disconnected', async () => {
      mockConnectionState.value = 'disconnected';

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleResetAgent();
      });

      expect(mockToastError).toHaveBeenCalledWith('Not connected to server');
      expect(mockResetSessionQuery).not.toHaveBeenCalled();
    });

    it('should handle no hub connection (resetSessionQuery throws)', async () => {
      mockResetSessionQuery.mockRejectedValue(new Error('Not connected to server'));

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleResetAgent();
      });

      expect(mockToastError).toHaveBeenCalledWith('Not connected to server');
    });

    it('should handle reset agent exception with Error instance', async () => {
      mockResetSessionQuery.mockRejectedValue(new Error('Network error'));

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleResetAgent();
      });

      expect(mockToastError).toHaveBeenCalledWith('Network error');
      expect(result.current.resettingAgent).toBe(false);
    });

    it('should handle reset agent exception with non-Error', async () => {
      mockResetSessionQuery.mockRejectedValue('Unknown error');

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleResetAgent();
      });

      expect(mockToastError).toHaveBeenCalledWith('Failed to reset agent');
    });

    it('should set resettingAgent state during operation', async () => {
      let resolveCall: (value: unknown) => void;
      const callPromise = new Promise((resolve) => {
        resolveCall = resolve;
      });
      mockResetSessionQuery.mockImplementation(() => callPromise);

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      act(() => {
        result.current.handleResetAgent();
      });

      await waitFor(() => {
        expect(result.current.resettingAgent).toBe(true);
      });

      await act(async () => {
        resolveCall!({ success: true });
      });

      await waitFor(() => {
        expect(result.current.resettingAgent).toBe(false);
      });
    });
  });

  describe('handleExportChat', () => {
    it('should call export API successfully', async () => {
      mockRequest.mockResolvedValue({ markdown: '# Test Chat\n\nContent here' });

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleExportChat();
      });

      expect(mockRequest).toHaveBeenCalledWith('session.export', {
        sessionId: 'session-1',
        format: 'markdown',
      });
      expect(mockToastSuccess).toHaveBeenCalledWith('Chat exported!');
    });

    it('should not export when disconnected', async () => {
      mockConnectionState.value = 'disconnected';

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleExportChat();
      });

      expect(mockToastError).toHaveBeenCalledWith('Not connected to server');
      expect(mockRequest).not.toHaveBeenCalled();
    });

    it('should handle no hub connection', async () => {
      mockGetHubIfConnected.mockReturnValue(null);

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleExportChat();
      });

      expect(mockToastError).toHaveBeenCalledWith('Not connected to server');
    });

    it('should handle export error', async () => {
      mockRequest.mockRejectedValue(new Error('Export failed'));

      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      await act(async () => {
        await result.current.handleExportChat();
      });

      expect(mockToastError).toHaveBeenCalledWith('Failed to export chat');
    });
  });

  describe('function stability', () => {
    it('should return stable handleCancelArchive reference', () => {
      const { result, rerender } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: defaultSession,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      const firstHandleCancelArchive = result.current.handleCancelArchive;

      rerender();

      expect(result.current.handleCancelArchive).toBe(firstHandleCancelArchive);
    });

    it('should update handlers when sessionId changes', () => {
      const { result, rerender } = renderHook(
        ({ sessionId }) =>
          useSessionActions({
            sessionId,
            session: defaultSession,
            onDeleteModalClose: vi.fn(),
            onStateReset: vi.fn(),
          }),
        { initialProps: { sessionId: 'session-1' } }
      );

      const firstHandleDeleteSession = result.current.handleDeleteSession;

      rerender({ sessionId: 'session-2' });

      expect(result.current.handleDeleteSession).not.toBe(firstHandleDeleteSession);
    });
  });

  describe('null session handling', () => {
    it('should handle null session', () => {
      const { result } = renderHook(() =>
        useSessionActions({
          sessionId: 'session-1',
          session: null,
          onDeleteModalClose: vi.fn(),
          onStateReset: vi.fn(),
        })
      );

      expect(result.current.archiving).toBe(false);
      expect(result.current.resettingAgent).toBe(false);
    });
  });
});
