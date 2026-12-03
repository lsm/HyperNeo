import { useState, useCallback } from 'preact/hooks';
import type {
  ArchiveSessionResponse,
  CloneChildrenChoice,
  CloneSummary,
  Session,
} from '@hyperneo/shared';
import { connectionManager } from '../lib/connection-manager';
import {
  deleteSession,
  listSessions,
  archiveSession,
  resetSessionQuery,
  unarchiveSession,
} from '../lib/api-helpers';
import { toast } from '../lib/toast';
import { currentSessionIdSignal, sessionsSignal } from '../lib/signals';
import { connectionState } from '../lib/state';

export const GOAL_CHILD_MESSAGE =
  'A chat here runs a goal. Close the goal first, or archive it with its parent chat.';

function agentPrimarySessionMessage(
  agentName: string | undefined,
  action: 'archive' | 'delete'
): string {
  const owner = agentName ? `the agent "${agentName}"` : 'an agent';
  return `This chat belongs to ${owner}. ${action === 'delete' ? 'Delete' : 'Archive'} the agent instead.`;
}

export interface ArchiveConfirmState {
  show: boolean;
  commitStatus?: ArchiveSessionResponse['commitStatus'];
  children?: CloneChildrenChoice;
}

export interface CloneChoiceState {
  action: 'archive' | 'delete';
  clones: CloneSummary[];
}

export interface UseSessionActionsOptions {
  sessionId: string;
  session: Session | null;
  onDeleteModalClose: () => void;
  onStateReset: () => void;
}

export interface UseSessionActionsResult {
  archiving: boolean;
  unarchiving: boolean;
  deleting: boolean;
  resettingAgent: boolean;
  archiveConfirmDialog: ArchiveConfirmState | null;
  cloneChoiceDialog: CloneChoiceState | null;

  handleDeleteSession: () => Promise<void>;
  handleCloneChoice: (choice: CloneChildrenChoice) => Promise<void>;
  handleCancelCloneChoice: () => void;
  handleArchiveClick: () => Promise<void>;
  handleConfirmArchive: () => Promise<void>;
  handleCancelArchive: () => void;
  handleUnarchive: () => Promise<void>;
  handleResetAgent: () => Promise<void>;
  handleExportChat: () => Promise<void>;
}

export function useSessionActions({
  sessionId,
  session,
  onDeleteModalClose,
  onStateReset,
}: UseSessionActionsOptions): UseSessionActionsResult {
  const [archiving, setArchiving] = useState(false);
  const [unarchiving, setUnarchiving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [resettingAgent, setResettingAgent] = useState(false);
  const [archiveConfirmDialog, setArchiveConfirmDialog] = useState<ArchiveConfirmState | null>(
    null
  );
  const [cloneChoiceDialog, setCloneChoiceDialog] = useState<CloneChoiceState | null>(null);

  const isConnected = connectionState.value === 'connected';

  const handleDeleteSession = useCallback(
    async (children?: CloneChildrenChoice) => {
      try {
        setDeleting(true);
        const result = await deleteSession(sessionId, children);
        if (result.reason === 'agent_primary_session') {
          onDeleteModalClose();
          toast.error(agentPrimarySessionMessage(result.agentName, 'delete'));
          return;
        }
        if (result.reason === 'has_clones' && result.clones) {
          setCloneChoiceDialog({ action: 'delete', clones: result.clones });
          return;
        }
        if (result.reason === 'owns_goals') {
          setCloneChoiceDialog(null);
          onDeleteModalClose();
          toast.error(GOAL_CHILD_MESSAGE);
          return;
        }
        setCloneChoiceDialog(null);
        onDeleteModalClose();
        const response = await listSessions();
        sessionsSignal.value = response.sessions;
        setTimeout(() => {
          currentSessionIdSignal.value = null;
        }, 0);
        toast.success('Session deleted');
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Failed to delete session');
      } finally {
        setDeleting(false);
      }
    },
    [sessionId, onDeleteModalClose]
  );

  const handleArchiveClick = useCallback(
    async (children?: CloneChildrenChoice) => {
      try {
        setArchiving(true);
        const result = await archiveSession(sessionId, false, children);
        if (result.reason === 'agent_primary_session') {
          toast.error(agentPrimarySessionMessage(result.agentName, 'archive'));
        } else if (result.reason === 'owns_goals') {
          setCloneChoiceDialog(null);
          toast.error(GOAL_CHILD_MESSAGE);
        } else if (result.reason === 'has_clones' && result.clones) {
          setCloneChoiceDialog({ action: 'archive', clones: result.clones });
        } else if (result.requiresConfirmation && result.commitStatus) {
          setCloneChoiceDialog(null);
          setArchiveConfirmDialog({
            show: true,
            commitStatus: result.commitStatus,
            children,
          });
        } else if (result.success) {
          setCloneChoiceDialog(null);
          toast.success(result.worktree?.reason ?? 'Session archived successfully');
          const response = await listSessions();
          sessionsSignal.value = response.sessions;
        }
      } catch (error) {
        toast.error(error instanceof Error ? error.message : 'Failed to archive session');
      } finally {
        setArchiving(false);
      }
    },
    [sessionId]
  );

  const handleCloneChoice = useCallback(
    async (choice: CloneChildrenChoice) => {
      if (!cloneChoiceDialog) return;
      await (cloneChoiceDialog.action === 'delete'
        ? handleDeleteSession(choice)
        : handleArchiveClick(choice));
    },
    [cloneChoiceDialog, handleDeleteSession, handleArchiveClick]
  );

  const handleCancelCloneChoice = useCallback(() => {
    setCloneChoiceDialog(null);
  }, []);

  const handleConfirmArchive = useCallback(async () => {
    try {
      setArchiving(true);
      const result = await archiveSession(sessionId, true, archiveConfirmDialog?.children);
      if (result.reason === 'owns_goals') {
        toast.error(GOAL_CHILD_MESSAGE);
        setArchiveConfirmDialog(null);
      } else if (result.success) {
        toast.success(result.worktree?.reason ?? 'Session archived successfully');
        setArchiveConfirmDialog(null);
        const response = await listSessions();
        sessionsSignal.value = response.sessions;
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to archive session');
    } finally {
      setArchiving(false);
    }
  }, [sessionId, archiveConfirmDialog?.children]);

  const handleCancelArchive = useCallback(() => {
    setArchiveConfirmDialog(null);
  }, []);

  const handleUnarchive = useCallback(async () => {
    setUnarchiving(true);
    try {
      const result = await unarchiveSession(sessionId);
      if (!result.success) {
        toast.error(result.reason);
        return;
      }
      toast.success(
        result.worktreeBaseBranch
          ? `Chat unarchived with a fresh worktree from ${result.worktreeBaseBranch}`
          : 'Chat unarchived'
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to unarchive chat');
    } finally {
      setUnarchiving(false);
    }
  }, [sessionId]);

  const handleResetAgent = useCallback(async () => {
    if (!isConnected) {
      toast.error('Not connected to server');
      return;
    }

    try {
      setResettingAgent(true);
      const result = await resetSessionQuery(sessionId);

      if (result.success) {
        toast.success('Agent reset successfully.');
        onStateReset();
      } else {
        toast.error(result.error || 'Failed to reset agent');
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to reset agent');
    } finally {
      setResettingAgent(false);
    }
  }, [sessionId, isConnected, onStateReset]);

  const handleExportChat = useCallback(async () => {
    if (!isConnected) {
      toast.error('Not connected to server');
      return;
    }
    try {
      const hub = connectionManager.getHubIfConnected();
      if (!hub) {
        toast.error('Not connected to server');
        return;
      }
      const result = await hub.request<{ markdown: string }>('session.export', {
        sessionId,
        format: 'markdown',
      });
      const blob = new Blob([result.markdown], { type: 'text/markdown' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${session?.title || 'chat'}-export.md`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      toast.success('Chat exported!');
    } catch {
      toast.error('Failed to export chat');
    }
  }, [sessionId, session?.title, isConnected]);

  return {
    archiving,
    unarchiving,
    deleting,
    resettingAgent,
    archiveConfirmDialog,
    cloneChoiceDialog,
    handleDeleteSession,
    handleCloneChoice,
    handleCancelCloneChoice,
    handleArchiveClick,
    handleConfirmArchive,
    handleCancelArchive,
    handleUnarchive,
    handleResetAgent,
    handleExportChat,
  };
}
