import { Database } from './sqlite-compat.ts';
import { runLagPhase } from '../lib/event-loop-activity.ts';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readdirSync, type Dirent } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import type {
  CodexSnapshot,
  CodexRootRow,
  CodexThreadDetail,
  CodexFolderRow,
  CodexThreadRow,
} from '../lib/drivers/codex-desktop-adapter.ts';

export const OWN_THREADS = `cwd IS NOT NULL AND COALESCE(source, '') NOT LIKE '%subagent%'`;
const THREAD_TITLE = `substr(COALESCE(NULLIF(name, ''), NULLIF(title, ''), NULLIF(first_user_message, '')), 1, 200)`;
export const THREAD_COLUMNS = `id, COALESCE(NULLIF(substr(trim(replace(replace(${THREAD_TITLE}, char(13), ' '), char(10), ' ')), 1, 80), ''), 'Untitled thread') AS title,
  cwd AS folder, COALESCE(archived, 0) AS archived, COALESCE(updated_at_ms, 0) AS updatedAt`;
const CLOSED_THREADS = 500;
const BUSY_TIMEOUT_MS = 2_000;

function newestCodexState(entries: readonly Dirent[]): string {
  let selected = 'state_5.sqlite';
  let newest = -1n;
  for (const entry of entries) {
    const match = entry.name.match(/^state_(\d+)\.sqlite$/);
    if (!entry.isFile() || !match) continue;
    const version = BigInt(match[1]);
    if (version > newest) {
      newest = version;
      selected = entry.name;
    }
  }
  return selected;
}

export function codexStatePath(home: string): string {
  const directory = join(home, '.codex');
  let entries: Dirent[] = [];
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {}
  return join(directory, newestCodexState(entries));
}

export async function findCodexStatePath(home: string, strict = false): Promise<string> {
  const directory = join(home, '.codex');
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (strict && error.code !== 'ENOENT') throw error;
      return [];
    }
  );
  return join(directory, newestCodexState(entries));
}

function readCodexStateOnce<T>(
  path: string,
  read: (db: Database) => T,
  busyTimeoutMs = BUSY_TIMEOUT_MS
): T {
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

export function readCodexSnapshot(
  statePath: string,
  includeClosed: boolean,
  idPrefix = '',
  fullTitles = false,
  { sessionSyncIds, strict }: { sessionSyncIds?: readonly string[]; strict?: boolean } = {}
): CodexSnapshot {
  const columns = fullTitles
    ? `id, COALESCE(NULLIF(name, ''), NULLIF(title, ''), NULLIF(substr(first_user_message, 1, 200), ''), 'Untitled thread') AS title,
       cwd AS folder, COALESCE(archived, 0) AS archived, COALESCE(updated_at_ms, 0) AS updatedAt`
    : THREAD_COLUMNS;
  const archivedThreads = `SELECT ${columns} FROM threads
    WHERE ${OWN_THREADS} AND ?1 = 1 AND COALESCE(archived, 0) != 0
      AND substr(id, 1, length(?2)) = ?2`;
  const readState = strict ? readCodexStateOnce : withCodexState;
  return readState(statePath, (db) => ({
    roots: sessionSyncIds
      ? []
      : runLagPhase(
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
    folders: sessionSyncIds
      ? []
      : runLagPhase(
          'scanner:codex_desktop:folders',
          () =>
            db
              .prepare(
                `SELECT cwd AS folder, SUM(COALESCE(archived, 0) = 0) AS openCount,
             SUM(COALESCE(archived, 0) != 0) AS archivedCount,
             COALESCE(MAX(updated_at_ms), 0) AS lastActiveAt FROM threads WHERE ${OWN_THREADS} GROUP BY cwd
             ${strict && !includeClosed ? 'HAVING SUM(COALESCE(archived, 0) = 0) > 0' : ''}`
              )
              .all() as CodexFolderRow[]
        ),
    threads: runLagPhase(
      'scanner:codex_desktop:threads',
      () =>
        db
          .prepare(
            `WITH dated AS (
               ${archivedThreads} AND updated_at_ms IS NOT NULL
               ORDER BY updated_at_ms DESC LIMIT ${CLOSED_THREADS}
             ), undated AS (
               ${archivedThreads} AND updated_at_ms IS NULL
               LIMIT ${CLOSED_THREADS}
             ), recent_closed AS (
               SELECT * FROM dated UNION ALL SELECT * FROM undated
               ORDER BY updatedAt DESC LIMIT ${CLOSED_THREADS}
             )
             SELECT ${columns} FROM threads WHERE ${OWN_THREADS} AND (archived = 0 OR archived IS NULL)
               AND substr(id, 1, length(?2)) = ?2
             UNION ALL SELECT * FROM recent_closed
             UNION ALL
             ${archivedThreads}
               AND id IN (SELECT value FROM json_each(?3))
               AND NOT EXISTS (SELECT 1 FROM recent_closed WHERE recent_closed.id = threads.id)
             ORDER BY updatedAt DESC`
          )
          .all(
            includeClosed ? 1 : 0,
            idPrefix,
            JSON.stringify(sessionSyncIds ?? [])
          ) as CodexThreadRow[]
    ),
  }));
}

function codexThreadIn(
  db: Database,
  id: string,
  batch: { roots?: CodexRootRow[] }
): CodexThreadDetail | null {
  const thread = db
    .prepare(
      `SELECT ${THREAD_COLUMNS}, rollout_path AS rolloutPath, ${
        db.prepare("SELECT 1 FROM pragma_table_info('threads') WHERE name = 'git_branch'").get()
          ? 'git_branch'
          : 'NULL'
      } AS branch, ${
        db.prepare("SELECT 1 FROM pragma_table_info('threads') WHERE name = 'approval_mode'").get()
          ? 'approval_mode'
          : 'NULL'
      } AS approvalMode FROM threads
          WHERE id = ? AND ${OWN_THREADS}`
    )
    .get(id) as CodexThreadDetail['thread'] | null | undefined;
  if (!thread) return null;
  batch.roots ??= db
    .prepare(
      `SELECT COALESCE(p.name, '') AS name, r.path AS folder, 0 AS lastActiveAt
           FROM projects p JOIN project_roots r ON r.project_id = p.id WHERE r.path IS NOT NULL`
    )
    .all() as CodexRootRow[];
  const links = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'thread_attachments'")
    .get()
    ? (db
        .prepare(
          `SELECT json_extract(payload, '$.url') AS url FROM thread_attachments
              WHERE thread_id = ? AND attachment_type = 'pull_request' ORDER BY created_at`
        )
        .all(id) as { url: string | null }[])
    : null;
  return {
    thread,
    roots: batch.roots,
    ...(links ? { linkedPrs: links.flatMap((row) => (row.url ? [row.url] : [])) } : {}),
  };
}

export function readCodexThread(statePath: string, id: string): CodexThreadDetail | null {
  return readCodexThreads(statePath, [id])[0] ?? null;
}

export function readCodexThreads(
  statePath: string,
  ids: readonly string[]
): (CodexThreadDetail | null)[] {
  return withCodexState(statePath, (db) => {
    const batch = {};
    return ids.map((id) => codexThreadIn(db, id, batch));
  });
}

async function walSize(statePath: string): Promise<number> {
  try {
    return (await stat(`${statePath}-wal`)).size;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? -1 : Number.POSITIVE_INFINITY;
  }
}

async function mainFile(statePath: string): Promise<string> {
  const file = await stat(statePath, { bigint: true });
  return `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}`;
}

export async function readCompleteCodexSnapshot(
  statePath: string,
  includeClosed: boolean,
  idPrefix = '',
  fullTitles = false
): Promise<CodexSnapshot> {
  const read = (path: string) =>
    readCodexSnapshot(path, includeClosed, idPrefix, fullTitles, { strict: true });
  try {
    return read(statePath);
  } catch (error) {
    if (!/unable to open database file|readonly database/.test(String(error))) throw error;
    const wal = await walSize(statePath);
    if (wal > 0) throw error;
    const main = await mainFile(statePath);
    const snapshot = read(`${pathToFileURL(statePath).href}?immutable=1`);
    if ((await walSize(statePath)) !== wal || (await mainFile(statePath)) !== main) throw error;
    return snapshot;
  }
}
