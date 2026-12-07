import { Database } from './sqlite-compat.ts';
import { runLagPhase } from '../lib/event-loop-activity.ts';
import { join } from 'node:path';
import { readdirSync } from 'node:fs';
import type {
  CodexSnapshot,
  CodexRootRow,
  CodexFolderRow,
  CodexThreadRow,
} from '../lib/drivers/codex-desktop-adapter.ts';

export const OWN_THREADS = `cwd IS NOT NULL AND COALESCE(source, '') NOT LIKE '%subagent%'`;
const THREAD_TITLE = `substr(COALESCE(NULLIF(name, ''), NULLIF(title, ''), NULLIF(first_user_message, '')), 1, 200)`;
export const THREAD_COLUMNS = `id, COALESCE(NULLIF(substr(trim(replace(replace(${THREAD_TITLE}, char(13), ' '), char(10), ' ')), 1, 80), ''), 'Untitled thread') AS title,
  cwd AS folder, COALESCE(archived, 0) AS archived, COALESCE(updated_at_ms, 0) AS updatedAt`;
const CLOSED_THREADS = 500;
const BUSY_TIMEOUT_MS = 2_000;

export function codexStatePath(home: string): string {
  const directory = join(home, '.codex');
  let selected = 'state_5.sqlite';
  let newest = -1n;
  try {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const match = entry.name.match(/^state_(\d+)\.sqlite$/);
      if (!entry.isFile() || !match) continue;
      const version = BigInt(match[1]);
      if (version > newest) {
        newest = version;
        selected = entry.name;
      }
    }
  } catch {}
  return join(directory, selected);
}

function readCodexStateOnce<T>(path: string, read: (db: Database) => T, busyTimeoutMs: number): T {
  const db = runLagPhase(
    'scanner:codex_desktop:open',
    () => new Database(path, { readonly: true })
  );
  try {
    runLagPhase('scanner:codex_desktop:configure', () =>
      db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
    );
    return runLagPhase('scanner:codex_desktop:query', () => read(db));
  } catch (error) {
    if (/no such (?:table|column)/.test(String(error)))
      throw new Error(`Unsupported Codex state schema: ${String(error)}`, { cause: error });
    throw error;
  } finally {
    runLagPhase('scanner:codex_desktop:close', () => db.close());
  }
}

export function withCodexState<T>(
  statePath: string,
  read: (db: Database) => T,
  busyTimeoutMs = BUSY_TIMEOUT_MS
): T {
  try {
    return readCodexStateOnce(statePath, read, busyTimeoutMs);
  } catch (error) {
    if (!/unable to open database file|readonly database/.test(String(error))) throw error;
    return readCodexStateOnce(`file:${encodeURI(statePath)}?immutable=1`, read, busyTimeoutMs);
  }
}

export function readOpenCodexApprovalReviews(
  statePath: string
): { id: string; rolloutPath: string }[] {
  return withCodexState(statePath, (db) => {
    const supportsReviewSource = db
      .prepare("SELECT 1 FROM pragma_table_info('threads') WHERE name = 'thread_source'")
      .get();
    if (!supportsReviewSource) return [];
    return db
      .prepare(
        `SELECT id, rollout_path AS rolloutPath FROM threads
         WHERE thread_source = 'guardian_review' AND archived = 0`
      )
      .all() as { id: string; rolloutPath: string }[];
  });
}

export function readCodexSnapshot(
  statePath: string,
  includeClosed: boolean,
  idPrefix = '',
  fullTitles = false
): CodexSnapshot {
  const columns = fullTitles
    ? `id, COALESCE(NULLIF(name, ''), NULLIF(title, ''), NULLIF(substr(first_user_message, 1, 200), ''), 'Untitled thread') AS title,
       cwd AS folder, COALESCE(archived, 0) AS archived, COALESCE(updated_at_ms, 0) AS updatedAt`
    : THREAD_COLUMNS;
  return withCodexState(statePath, (db) => ({
    roots: runLagPhase(
      'scanner:codex_desktop:roots',
      () =>
        db
          .prepare(
            `SELECT p.id AS projectId, COALESCE(p.name, '') AS name, r.path AS folder,
             COALESCE(p.updated_at_ms, 0) AS lastActiveAt
             FROM projects p JOIN project_roots r ON r.project_id = p.id WHERE r.path IS NOT NULL`
          )
          .all() as CodexRootRow[]
    ),
    folders: runLagPhase(
      'scanner:codex_desktop:folders',
      () =>
        db
          .prepare(
            `SELECT cwd AS folder, SUM(COALESCE(archived, 0) = 0) AS openCount,
             SUM(COALESCE(archived, 0) != 0) AS archivedCount,
             COALESCE(MAX(updated_at_ms), 0) AS lastActiveAt FROM threads WHERE ${OWN_THREADS} GROUP BY cwd`
          )
          .all() as CodexFolderRow[]
    ),
    threads: runLagPhase(
      'scanner:codex_desktop:threads',
      () =>
        db
          .prepare(
            `SELECT * FROM (
             SELECT ${columns} FROM threads WHERE ${OWN_THREADS} AND COALESCE(archived, 0) = 0
               AND substr(id, 1, length(?2)) = ?2
             UNION ALL
             SELECT * FROM (SELECT ${columns} FROM threads
               WHERE ${OWN_THREADS} AND ?1 = 1 AND COALESCE(archived, 0) != 0
                 AND substr(id, 1, length(?2)) = ?2
               ORDER BY updatedAt DESC LIMIT ${CLOSED_THREADS}))
           ORDER BY updatedAt DESC`
          )
          .all(includeClosed ? 1 : 0, idPrefix) as CodexThreadRow[]
    ),
  }));
}
