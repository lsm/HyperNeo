import { CloseGlyph } from '../components/icons/common-glyphs.tsx';
import { GOAL_CHILD_MESSAGE } from '../hooks/useSessionActions.ts';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
  CloneChildrenChoice,
  CloneSummary,
  Session,
  WorkspaceHistoryEntry,
  WorktreeCommitStatus,
} from '@hyperneo/shared';
import { navigateToSession, navigateToSessions } from '../lib/router.ts';
import { globalSettings, projectArchivedVisibility, sidebarSessions } from '../lib/state.ts';
import { newChatProjectSignal, workspaceHistoryVersionSignal } from '../lib/signals.ts';
import {
  getWorkspaceHistory,
  listSystemProjects,
  findProjectWork,
  forgetSystemProject,
  type SystemProject,
  addWorkspaceToHistory,
  removeWorkspaceFromHistory,
  archiveSession,
} from '../lib/api-helpers.ts';
import { connectionManager } from '../lib/connection-manager.ts';
import { toast } from '../lib/toast.ts';
import { isUserSession } from '../lib/session-utils.ts';
import { getCollapsedProjects, setCollapsedProjects } from '../lib/sidebar-prefs.ts';
import { projectRootOf, projectName } from '../lib/projects.ts';
import {
  hasNativeFolderPicker,
  NATIVE_FOLDER_PICKER_TIMEOUT_MS,
} from '../lib/runtime-capabilities.ts';
import { SessionConversationGroup } from '../components/SessionConversationGroup.tsx';
import { SessionProjectGroup } from '../components/SessionProjectGroup.tsx';
import { ArchiveConfirmDialog } from '../components/ArchiveConfirmDialog.tsx';
import { CloneChoiceDialog } from '../components/CloneChoiceDialog.tsx';
import { CollapsibleSection } from '../components/ui/CollapsibleSection.tsx';
import { ConfirmModal } from '../components/ui/ConfirmModal.tsx';

interface SessionsSidebarProps {
  onSessionSelect?: () => void;
  onClose?: () => void;
}

function lastActive(session: Session): number {
  const time = new Date(session.lastActiveAt).getTime();
  return Number.isNaN(time) ? 0 : time;
}

function unarchived(sessionsList: Session[]): Session[] {
  return sessionsList.filter((session) => session.status !== 'archived');
}

function chatCount(count: number): string {
  return `${count} ${count === 1 ? 'chat' : 'chats'}`;
}

interface ProjectGroup {
  path: string;
  name: string;
  sessions: Session[];
  sortTime: number;
  folders: string[];
  system: boolean;
}

function buildView(
  sessionsList: Session[],
  history: WorkspaceHistoryEntry[],
  systemProjects: SystemProject[],
  showsArchived: (path?: string) => boolean
): { projects: ProjectGroup[]; ungrouped: Session[]; childrenByParent: Map<string, Session[]> } {
  const byRoot = new Map<string, Session[]>();
  const memberships = new Map(
    history.flatMap((entry) =>
      entry.project ? entry.project.folders.map((folder) => [folder, entry.project!] as const) : []
    )
  );
  const systemTime = new Map<string, number>();
  const systemDefinitions = systemProjects.flatMap((project) => {
    const free = project.folders.filter((folder) => !memberships.has(folder));
    if (project.folders.length > 0 && free.length === 0) return [];
    const definition = {
      id: `neo:${project.id}`,
      name: project.name,
      folders: free.slice(0, 1),
    };
    for (const folder of free) memberships.set(folder, definition);
    systemTime.set(definition.id, project.updatedAt);
    return [definition];
  });
  const repositories = new Map<string, NonNullable<WorkspaceHistoryEntry['project']>>();
  for (const { path, repositoryProject } of history) {
    if (!repositoryProject || memberships.has(path)) continue;
    const definition = repositories.get(repositoryProject.id) ?? {
      ...repositoryProject,
      folders: [],
    };
    definition.folders.push(path);
    repositories.set(definition.id, definition);
  }
  for (const repository of repositories.values()) {
    if (repository.folders.length < 2) continue;
    for (const folder of repository.folders) memberships.set(folder, repository);
  }
  const projectKey = (path: string) => memberships.get(path)?.id ?? path;
  const definitions = new Map(
    [...memberships.values(), ...systemDefinitions].map((project) => [project.id, project])
  );
  const ungrouped: Session[] = [];
  const visibleSessions = sessionsList.filter((session) => {
    if (session.status !== 'archived') return true;
    const folder = projectRootOf(session);
    return showsArchived(folder ? projectKey(folder) : undefined);
  });
  const ids = new Set(visibleSessions.map((session) => session.id));
  const childrenByParent = new Map<string, Session[]>();

  for (const session of visibleSessions) {
    const parentId = session.parentSessionId;
    if (parentId && ids.has(parentId)) {
      const siblings = childrenByParent.get(parentId) ?? [];
      siblings.push(session);
      childrenByParent.set(parentId, siblings);
      continue;
    }
    const folder = projectRootOf(session);
    const root = folder ? projectKey(folder) : null;
    if (root) {
      const existing = byRoot.get(root);
      if (existing) existing.push(session);
      else byRoot.set(root, [session]);
    } else {
      ungrouped.push(session);
    }
  }

  const historyTime = new Map<string, number>();
  for (const entry of history) {
    const key = projectKey(entry.path);
    historyTime.set(key, Math.max(historyTime.get(key) ?? 0, entry.lastUsedAt));
    if (!byRoot.has(key)) byRoot.set(key, []);
  }
  for (const [key, updatedAt] of systemTime) {
    historyTime.set(key, Math.max(historyTime.get(key) ?? 0, updatedAt));
    if (!byRoot.has(key)) byRoot.set(key, []);
  }

  const projects: ProjectGroup[] = [...byRoot.entries()]
    .map(([path, grouped]) => {
      const sorted = grouped.slice().sort((a, b) => lastActive(b) - lastActive(a));
      const sortTime = sorted.length > 0 ? lastActive(sorted[0]) : (historyTime.get(path) ?? 0);
      const project = definitions.get(path);
      return {
        path,
        name: project?.name ?? projectName(path),
        folders: project?.folders ?? [path],
        system: systemTime.has(path),
        sessions: sorted,
        sortTime,
      };
    })
    .sort((a, b) => b.sortTime - a.sortTime);

  ungrouped.sort((a, b) => lastActive(b) - lastActive(a));
  for (const siblings of childrenByParent.values()) {
    siblings.sort((a, b) => lastActive(b) - lastActive(a));
  }

  return { projects, ungrouped, childrenByParent };
}

export function SessionsSidebar({ onSessionSelect, onClose }: SessionsSidebarProps) {
  const [history, setHistory] = useState<WorkspaceHistoryEntry[]>([]);
  const [systemProjects, setSystemProjects] = useState<SystemProject[]>([]);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => getCollapsedProjects());
  const [archiveConfirm, setArchiveConfirm] = useState<{
    sessionId: string;
    commitStatus: WorktreeCommitStatus;
    children?: CloneChildrenChoice;
  } | null>(null);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [cloneChoice, setCloneChoice] = useState<{
    sessionId: string;
    clones: CloneSummary[];
  } | null>(null);
  const [removeProjectPath, setRemoveProjectPath] = useState<string | null>(null);
  const [removeProjectBusy, setRemoveProjectBusy] = useState(false);
  const [systemWork, setSystemWork] = useState<Record<string, { key: string; reason: string }>>({});
  const systemWorkRef = useRef<Record<string, { key: string; reason: string }>>({});
  const failedWorkRef = useRef(new Set<string>());
  const [workRefresh, setWorkRefresh] = useState(0);
  const [addProjectOpen, setAddProjectOpen] = useState(false);
  const [addProjectPath, setAddProjectPath] = useState('');
  const [addProjectError, setAddProjectError] = useState<string | null>(null);
  const [addProjectBusy, setAddProjectBusy] = useState(false);
  const [nativeFolderPickerAvailable] = useState(() => hasNativeFolderPicker());

  const historyVersion = workspaceHistoryVersionSignal.value;
  useEffect(() => {
    let current = true;
    getWorkspaceHistory({ includeRepositoryProjects: true })
      .catch(() => (current ? getWorkspaceHistory() : undefined))
      .then((entries) => {
        if (current && entries) setHistory(entries);
      })
      .catch(() => {});
    listSystemProjects()
      .then((projects) => {
        setSystemProjects(projects);
        const ids = new Set(projects.map((project) => project.id));
        for (const id of failedWorkRef.current) if (!ids.has(id)) failedWorkRef.current.delete(id);
        if (failedWorkRef.current.size > 0) setWorkRefresh((version) => version + 1);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [historyVersion, sidebarSessions.value]);

  const workKey = (project: SystemProject) =>
    JSON.stringify([
      project.id,
      [...project.folders].sort(),
      project.hasSessions,
      project.unknownWork,
      project.isProtected,
    ]);
  const workSignature = JSON.stringify(systemProjects.map(workKey).sort());
  useEffect(() => {
    let current = true;
    for (const project of systemProjects) {
      const key = workKey(project);
      if (project.hasSessions || project.unknownWork || project.isProtected) {
        failedWorkRef.current.delete(project.id);
        if (systemWorkRef.current[project.id]) {
          delete systemWorkRef.current[project.id];
          setSystemWork((previous) => {
            const next = { ...previous };
            delete next[project.id];
            return next;
          });
        }
        continue;
      }
      if (systemWorkRef.current[project.id]?.key === key) continue;
      failedWorkRef.current.delete(project.id);
      findProjectWork(project.folders)
        .then((busy) => {
          if (!current) return;
          const entry = { key, reason: busy ? 'Project has active work' : '' };
          systemWorkRef.current[project.id] = entry;
          setSystemWork((previous) => ({ ...previous, [project.id]: entry }));
        })
        .catch(() => {
          if (!current) return;
          const entry = { key, reason: 'Could not check project work' };
          failedWorkRef.current.add(project.id);
          setSystemWork((previous) => ({ ...previous, [project.id]: entry }));
        });
    }
    return () => {
      current = false;
    };
  }, [workSignature, workRefresh]);

  const showArchivedByDefault = globalSettings.value?.showArchived ?? false;
  const showsArchived = (path?: string) =>
    (path === undefined ? undefined : projectArchivedVisibility.value.get(path)) ??
    showArchivedByDefault;
  const { projects, ungrouped, childrenByParent } = buildView(
    sidebarSessions.value.filter(isUserSession),
    history,
    systemProjects,
    showsArchived
  );
  const hasContent = ungrouped.length > 0 || projects.length > 0;
  const childrenOf = (sessionId: string) => childrenByParent.get(sessionId) ?? [];
  const removeProjectTarget = projects.find((project) => project.path === removeProjectPath);

  const handleSessionClick = (sessionId: string) => {
    navigateToSession(sessionId);
    onSessionSelect?.();
  };

  const toggleProject = (path: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      setCollapsedProjects(next);
      return next;
    });
  };

  const addProjectFromPath = async (path: string) => {
    const trimmed = path.trim();
    if (!trimmed) {
      setAddProjectError('Enter an absolute project path.');
      return;
    }
    setAddProjectBusy(true);
    setAddProjectError(null);
    try {
      const entry = await addWorkspaceToHistory(trimmed);
      setHistory((prev) => [entry, ...prev.filter((e) => e.path !== entry.path)]);
      workspaceHistoryVersionSignal.value += 1;
      setAddProjectPath('');
      setAddProjectOpen(false);
    } catch (err) {
      setAddProjectOpen(true);
      setAddProjectError(err instanceof Error ? err.message : 'Failed to add project');
    } finally {
      setAddProjectBusy(false);
    }
  };

  const handleBrowseProject = async () => {
    const hub = connectionManager.getHubIfConnected();
    if (!hub) {
      setAddProjectOpen(true);
      setAddProjectError('Not connected to server. Please wait...');
      return;
    }
    try {
      const picked = await hub.request<{ path: string | null }>('dialog.pickFolder', undefined, {
        timeout: NATIVE_FOLDER_PICKER_TIMEOUT_MS,
      });
      if (!picked?.path) {
        setAddProjectOpen(true);
        setAddProjectError('Enter a path manually if the folder picker is unavailable.');
        return;
      }
      await addProjectFromPath(picked.path);
    } catch (err) {
      setAddProjectOpen(true);
      setAddProjectError(err instanceof Error ? err.message : 'Failed to add project');
    }
  };

  const handleAddProjectSubmit = (e: Event) => {
    e.preventDefault();
    addProjectFromPath(addProjectPath);
  };

  const clearArchiveVisibility = (projectPath: string) => {
    if (!projectArchivedVisibility.value.has(projectPath)) return;
    const next = new Map(projectArchivedVisibility.value);
    next.delete(projectPath);
    projectArchivedVisibility.value = next;
  };

  const handleRemoveProject = async (project: ProjectGroup) => {
    try {
      for (const path of project.folders) {
        if (!(await removeWorkspaceFromHistory(path))) throw new Error('Failed to remove project');
      }
      clearArchiveVisibility(project.path);
    } catch {
      toast.error('Failed to remove project');
    } finally {
      workspaceHistoryVersionSignal.value += 1;
    }
  };

  const handleConfirmRemoveProject = async () => {
    if (!removeProjectTarget) return;
    setRemoveProjectBusy(true);
    if (removeProjectTarget.system) {
      try {
        if (
          await findProjectWork(
            systemProjects.find((project) => `neo:${project.id}` === removeProjectTarget.path)
              ?.folders ?? []
          )
        )
          throw new Error('Project has active work');
        await forgetSystemProject(removeProjectTarget.path.slice(4));
        clearArchiveVisibility(removeProjectTarget.path);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : 'Failed to forget project');
      } finally {
        setRemoveProjectBusy(false);
        setRemoveProjectPath(null);
        workspaceHistoryVersionSignal.value += 1;
      }
      return;
    }
    let kept = 0;
    for (const session of unarchived(removeProjectTarget.sessions)) {
      try {
        const result = await archiveSession(session.id);
        if (!result.success) kept += 1;
      } catch {
        kept += 1;
      }
    }
    setRemoveProjectBusy(false);
    setRemoveProjectPath(null);
    if (kept > 0) {
      toast.error(
        `${chatCount(kept)} still ${kept === 1 ? 'needs' : 'need'} to be archived one by one before the project can be removed`
      );
      return;
    }
    await handleRemoveProject(removeProjectTarget);
  };

  const handleArchive = async (sessionId: string, children?: CloneChildrenChoice) => {
    setArchiveBusy(true);
    try {
      const result = await archiveSession(sessionId, false, children);
      if (result.reason === 'owns_goals') {
        setCloneChoice(null);
        toast.error(GOAL_CHILD_MESSAGE);
      } else if (result.reason === 'has_clones' && result.clones) {
        setCloneChoice({ sessionId, clones: result.clones });
      } else if (result.requiresConfirmation && result.commitStatus) {
        setCloneChoice(null);
        setArchiveConfirm({ sessionId, commitStatus: result.commitStatus, children });
      } else if (result.success) {
        setCloneChoice(null);
        toast.success('Chat archived');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to archive chat');
    } finally {
      setArchiveBusy(false);
    }
  };

  const latest = useRef({ handleSessionClick, handleArchive });
  latest.current = { handleSessionClick, handleArchive };
  const rowHandlers = useMemo(
    () => ({
      click: (sessionId: string) => latest.current.handleSessionClick(sessionId),
      archive: (sessionId: string) => latest.current.handleArchive(sessionId),
    }),
    []
  );

  const handleConfirmArchive = async () => {
    if (!archiveConfirm) return;
    setArchiveBusy(true);
    try {
      const result = await archiveSession(archiveConfirm.sessionId, true, archiveConfirm.children);
      if (result.reason === 'owns_goals') {
        toast.error(GOAL_CHILD_MESSAGE);
        setArchiveConfirm(null);
      } else if (result.success) {
        toast.success('Chat archived');
        setArchiveConfirm(null);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to archive chat');
    } finally {
      setArchiveBusy(false);
    }
  };

  const handleNewChat = () => {
    navigateToSessions();
    onSessionSelect?.();
  };

  return (
    <div class="flex flex-col h-full">
      <div class="p-2">
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            class="md:hidden mb-1 ml-auto flex p-1.5 rounded-lg text-fg-muted hover:text-fg hover:bg-fill-soft transition-colors"
            title="Close panel"
            aria-label="Close panel"
          >
            <CloseGlyph class="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" />
          </button>
        )}
        <button
          type="button"
          data-testid="new-chat-button"
          onClick={handleNewChat}
          class="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-sm font-medium text-fg-soft hover:bg-fill-soft hover:text-fg transition-colors"
        >
          <svg class="w-4 h-4 text-fg-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path
              stroke-linecap="round"
              stroke-linejoin="round"
              stroke-width={2}
              d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L10.582 16.07a4.5 4.5 0 01-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 011.13-1.897l8.932-8.931zm0 0L19.5 7.125M18 14v4.75A2.25 2.25 0 0115.75 21H5.25A2.25 2.25 0 013 18.75V8.25A2.25 2.25 0 015.25 6H10"
            />
          </svg>
          <span>New chat</span>
        </button>
      </div>

      <div class="flex-1 overflow-y-auto px-2 pb-2">
        <CollapsibleSection
          title="Projects"
          count={projects.length}
          headerRight={
            <button
              type="button"
              data-testid="add-project-button"
              disabled={addProjectBusy}
              onClick={() => {
                setAddProjectError(null);
                if (nativeFolderPickerAvailable) {
                  void handleBrowseProject();
                } else {
                  setAddProjectOpen(true);
                }
              }}
              title="Add project"
              aria-label="Add project"
              class="p-0.5 rounded text-fg-faint hover:text-fg-soft hover:bg-fill-soft transition-colors"
            >
              <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  stroke-width={2}
                  d="M12 4v16m8-8H4"
                />
              </svg>
            </button>
          }
        >
          {addProjectOpen && (
            <form
              data-testid="add-project-form"
              onSubmit={handleAddProjectSubmit}
              class="mx-2 mb-2 rounded-lg border border-line bg-surface-overlay p-2"
            >
              <div class="flex items-center gap-1.5">
                <input
                  type="text"
                  data-testid="add-project-path-input"
                  disabled={addProjectBusy}
                  value={addProjectPath}
                  onInput={(e) => {
                    setAddProjectPath((e.currentTarget as HTMLInputElement).value);
                    setAddProjectError(null);
                  }}
                  placeholder="Project path"
                  autoFocus
                  class="min-w-0 flex-1 rounded-md border border-line bg-surface px-2 py-1.5 text-xs text-fg placeholder:text-fg-faint focus:border-line-strong focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={addProjectBusy}
                  class="rounded-md bg-fill-strong px-2 py-1.5 text-xs font-medium text-fg-soft transition-colors hover:bg-line-strong disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {addProjectBusy ? 'Adding…' : 'Add'}
                </button>
              </div>
              <p class="mt-1.5 text-[11px] leading-4 text-fg-faint">
                Use an absolute path accessible to HyperNeo.
              </p>
              {addProjectError && (
                <p class="mt-1.5 text-[11px] leading-4 text-danger">{addProjectError}</p>
              )}
            </form>
          )}
          {projects.length > 0 && (
            <div class="flex flex-col gap-0.5">
              {projects.map((project) => (
                <SessionProjectGroup
                  key={project.path}
                  name={project.name}
                  path={project.path}
                  folders={project.folders}
                  onNewSession={
                    project.folders.length > 0
                      ? () => {
                          newChatProjectSignal.value = project.folders[0];
                          handleNewChat();
                        }
                      : undefined
                  }
                  sessions={project.sessions}
                  collapsed={collapsed.has(project.path)}
                  onToggle={() => toggleProject(project.path)}
                  onSessionClick={rowHandlers.click}
                  onArchive={rowHandlers.archive}
                  childrenOf={childrenOf}
                  showArchived={showsArchived(project.path)}
                  onToggleArchived={() => {
                    const next = new Map(projectArchivedVisibility.value);
                    next.set(project.path, !showsArchived(project.path));
                    projectArchivedVisibility.value = next;
                  }}
                  removeDisabledReason={
                    project.system
                      ? (() => {
                          const item = systemProjects.find(
                            (entry) => `neo:${entry.id}` === project.path
                          );
                          if (!item) return 'Checking project work';
                          if (item.isProtected) return 'This project cannot be forgotten.';
                          if (unarchived(project.sessions).length > 0) return 'Project has chats';
                          if (item.hasSessions) return 'Project has active work';
                          if (item.unknownWork) return 'Cannot check all work for this project';
                          const checked = systemWork[item.id];
                          return checked?.key === workKey(item)
                            ? checked.reason || undefined
                            : 'Checking project work';
                        })()
                      : undefined
                  }
                  onRemove={() =>
                    project.system || unarchived(project.sessions).length > 0
                      ? setRemoveProjectPath(project.path)
                      : handleRemoveProject(project)
                  }
                />
              ))}
            </div>
          )}
        </CollapsibleSection>
        {ungrouped.length > 0 && (
          <CollapsibleSection title="Chats" count={ungrouped.length}>
            <div class="flex flex-col gap-0.5">
              {ungrouped.map((session) => (
                <SessionConversationGroup
                  key={session.id}
                  session={session}
                  childSessions={childrenOf(session.id)}
                  onSessionClick={rowHandlers.click}
                  onArchive={rowHandlers.archive}
                />
              ))}
            </div>
          </CollapsibleSection>
        )}
        {!hasContent && (
          <div class="px-2 py-10 text-center">
            <p class="text-sm text-fg-faint">No chats yet</p>
            <p class="text-xs text-fg-faint mt-1">Start a new chat to begin.</p>
          </div>
        )}
      </div>

      {cloneChoice && (
        <CloneChoiceDialog
          clones={cloneChoice.clones}
          action="archive"
          subject="session"
          busy={archiveBusy}
          onChoose={(choice) => handleArchive(cloneChoice.sessionId, choice)}
          onCancel={() => setCloneChoice(null)}
        />
      )}

      {removeProjectTarget && (
        <ConfirmModal
          isOpen
          onClose={() => setRemoveProjectPath(null)}
          onConfirm={handleConfirmRemoveProject}
          title={`Remove ${removeProjectTarget.name}?`}
          message={
            removeProjectTarget.system
              ? 'Your files and chats stay. The folder leaves the sidebar, and this project is permanently forgotten.'
              : `This archives ${chatCount(unarchived(removeProjectTarget.sessions).length)} in this project, then removes it from the sidebar. Chats with unmerged worktree commits or child chats are kept for you to archive one by one.`
          }
          confirmText={removeProjectTarget.system ? 'Forget project' : 'Archive chats and remove'}
          confirmTestId="project-remove-confirm"
          isLoading={removeProjectBusy}
        />
      )}

      {archiveConfirm && (
        <ArchiveConfirmDialog
          commitStatus={archiveConfirm.commitStatus}
          archiving={archiveBusy}
          onConfirm={handleConfirmArchive}
          onCancel={() => setArchiveConfirm(null)}
        />
      )}
    </div>
  );
}
