import { humanSessionColumnsPredicate } from '../../../storage/schema/session-counters.ts';
import { parseJsonOptional, parseJson } from '@hyperneo/shared';

export const DEBOUNCE_SESSION_LIST_MS = 150;

export const SESSION_LIST_EXCLUDED_TYPES = new Set<string>([
  'lobby',
  'spaces_global',
  'room_chat',
  'planner',
  'coder',
  'leader',
  'space_chat',
]);

export const SESSIONS_LIST_SQL = `
SELECT
  s.id as id,
  s.title as title,
  s.workspace_path as workspacePath,
  s.created_at as createdAt,
  s.last_active_at as lastActiveAt,
  s.status as status,
  s.config as config,
  s.metadata as metadata,
  s.is_worktree as is_worktree,
  s.worktree_path as worktree_path,
  s.main_repo_path as main_repo_path,
  s.worktree_branch as worktree_branch,
  s.git_branch as gitBranch,
  s.sdk_session_id as sdkSessionId,
  s.acp_session_id as acpSessionId,
  s.available_commands as available_commands,
  CASE WHEN json_valid(s.processing_state) THEN json_remove(s.processing_state, '$.heldPrompt') ELSE s.processing_state END as processingState,
  s.archived_at as archivedAt,
  s.type as type,
  s.session_context as session_context,
  s.parent_id as parentSessionId
FROM sessions s
WHERE ${humanSessionColumnsPredicate('s')}
  AND (s.status != 'archived' OR ?1 = 1)
ORDER BY s.last_active_at DESC, s.id DESC
`.trim();

export const SESSION_COUNTERS_SQL = `
SELECT total_count, archived_count FROM session_counters WHERE id = 1
`.trim();

export function mapSessionRow(row: Record<string, unknown>): Record<string, unknown> {
  const isWorktree = row.is_worktree === 1;
  const worktree = isWorktree
    ? {
        isWorktree: true as const,
        worktreePath: row.worktree_path as string,
        mainRepoPath: row.main_repo_path as string,
        branch: row.worktree_branch as string,
      }
    : undefined;

  const availableCommands =
    row.available_commands && typeof row.available_commands === 'string'
      ? (JSON.parse(row.available_commands) as string[])
      : undefined;

  const sessionContext =
    row.session_context && typeof row.session_context === 'string'
      ? parseJsonOptional(row.session_context)
      : undefined;

  return {
    id: row.id,
    title: row.title,
    workspacePath: row.workspacePath,
    createdAt: row.createdAt,
    lastActiveAt: row.lastActiveAt,
    status: row.status,
    config: parseJson(row.config as string, {}),
    metadata: parseJson(row.metadata as string, {
      messageCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalCost: 0,
      toolCallCount: 0,
    }),
    worktree,
    gitBranch: (row.gitBranch as string | null) ?? undefined,
    sdkSessionId: (row.sdkSessionId as string | null) ?? undefined,
    acpSessionId: (row.acpSessionId as string | null) ?? undefined,
    availableCommands,
    processingState: (row.processingState as string | null) ?? undefined,
    archivedAt: (row.archivedAt as string | null) ?? undefined,
    type: (row.type as string | null) ?? 'worker',
    context: sessionContext,
    parentSessionId: (row.parentSessionId as string | null) ?? null,
  };
}
