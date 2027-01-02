import superpipe, { type PipelineAPI } from 'superpipe';
import { worktreeKeepMarker } from '../../lib/drivers/work-placement.ts';
import { realpathSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join, relative, isAbsolute, sep } from 'node:path';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { WorkRef } from '../../lib/drivers/types.ts';
import type { WorkOwner } from '../../lib/work-cleanup/plan.ts';
import { mentionsFolder } from '../../lib/work-cleanup/references.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';

const QUESTION_COLUMNS = [
  'text',
  'options',
  'labels',
  'no_label',
  'yes_label',
  'todos',
  'confirm_json',
  'document',
  'reply_to_json',
  'todo_id',
  'artifacts_json',
  'source_session_json',
  'worker_answers_json',
  'retire_when_json',
  'answer',
  'cause',
  'hold_requests',
].join(', ');
const TODO_COLUMNS = [
  'title',
  'done_when',
  'check_json',
  'instruction',
  'named',
  'reason',
  'report',
  'evidence',
  'blocked_reason',
  'next_action',
  'blocked_by',
  'artifacts_json',
  'depends_on',
].join(', ');

const BOUND_WORKER = "json_array(json_extract(s.ref, '$.adapter'), json_extract(s.ref, '$.id'))";
const BOUND_ADAPTER = "json_extract(s.ref, '$.adapter')";
const BOUND_ID = "json_extract(s.ref, '$.id')";
const workerKeys = (refs: string) =>
  `(SELECT json_array(json_extract(value, '$.adapter'), json_extract(value, '$.id')) FROM json_each(${refs}))`;
const sessionCheckout = (session: string) =>
  `COALESCE(${session}.worktree_path, CASE WHEN json_valid(${session}.metadata)
    THEN json_extract(${session}.metadata, '$.archivedWorktree.worktreePath') END)`;
const removedDirectory = "json_extract(f.value_json, '$.value.worktree.directory')";
const worktreeRemoved = (adapter: string, id: string, path: string, canonical = path) =>
  `EXISTS (SELECT 1 FROM neo_todo_sessions gone JOIN pack_facts f ON f.todo_id = gone.todo_id
    WHERE json_extract(gone.ref, '$.adapter') = ${adapter} AND json_extract(gone.ref, '$.id') = ${id}
      AND json_extract(gone.ref, '$.daemon') IS NULL
      AND f.pack = 'core' AND f.key = 'released'
      AND json_extract(f.value_json, '$.ok') = 1
      AND json_extract(f.value_json, '$.value.worktree.removed') = 1
      AND ${removedDirectory} IN (${path}, ${canonical}))`;

const reconcile = (superpipe({})('work.cleanup.reconcileClaudeCheckout') as PipelineAPI)
  .input(['db', 'id', 'directory'])
  .pipe(
    (db: Database, id: string, directory: string) =>
      db
        .prepare(`SELECT checkout FROM work_started_sessions w
          WHERE w.adapter = 'claude-desktop' AND w.id = ?1 AND w.kind = 'worker' AND w.machine = ?2
          AND w.checkout IS NOT NULL AND NOT ${worktreeRemoved('+w.adapter', '+w.id', 'w.checkout', '?3')}`)
        .get(id, hostname(), realpathSync(directory)) as { checkout: string } | null,
    ['db', 'id', 'directory'],
    'saved'
  )
  .pipe(
    (row: { checkout: string | null } | null, directory: string) => {
      if (row?.checkout) return { reason: row.checkout === directory };
      const project = dirname(dirname(dirname(directory)));
      return isAbsolute(directory) && dirname(directory) === join(project, '.claude', 'worktrees')
        ? { value: project }
        : { reason: false };
    },
    ['saved', 'directory'],
    'result:outcome'
  )
  .pipe(
    (db: Database, id: string, directory: string, project: string) =>
      db
        .prepare(`UPDATE work_started_sessions SET checkout = ?1, folder = ?1, machine = ?2, kind = 'worker'
      WHERE adapter = 'claude-desktop' AND id = ?3 AND released_at IS NOT NULL
        AND checkout IS NULL AND claimed_by IS NULL
        AND NOT ${worktreeRemoved("'claude-desktop'", '?3', '?1', '?5')}
        AND ((kind = 'worker' AND machine = ?2 AND folder IN (?1, ?4) AND archived_at IS NOT NULL)
          OR (kind IS NULL AND machine IS NULL AND folder IS NULL AND EXISTS (
            SELECT 1 FROM neo_todo_sessions s JOIN neo_todos t ON t.id = s.todo_id
            WHERE json_extract(s.ref, '$.adapter') = 'claude-desktop' AND json_extract(s.ref, '$.id') = ?3
              AND json_extract(s.ref, '$.daemon') IS NULL AND t.state IN ('done', 'removed')
              AND json_extract(s.target, '$.verb') = 'start' AND json_extract(s.target, '$.adapter') = 'claude-desktop'
              AND COALESCE(json_extract(s.target, '$.name'), '') = ''
              AND json_extract(s.target, '$.place.machine') = ?2 AND json_extract(s.target, '$.place.folder') = ?4
          )))`)
        .run(directory, hostname(), id, project, realpathSync(directory)).changes === 1,
    ['db', 'id', 'directory', 'outcome'],
    'outcome'
  )
  .end('outcome') as (db: Database, id: string, directory: string) => boolean;

const interruptedArchive = `w.adapter = 'codex-desktop' AND w.kind = 'worker' AND w.machine = ?1
  AND w.released_at IS NOT NULL AND w.archived_at IS NULL AND w.folder IS NOT NULL
  AND EXISTS (SELECT 1 FROM neo_todos t WHERE t.id = w.todo_id AND t.state IN ('done','removed'))
  AND (w.claimed_by IS NULL OR EXISTS (SELECT 1 FROM neo_todos t
    WHERE t.id = w.claimed_by AND t.state IN ('done','removed')))
  AND NOT EXISTS (SELECT 1 FROM neo_todo_sessions s JOIN neo_todos t ON t.id = s.todo_id
    WHERE t.state NOT IN ('done','removed')
      AND COALESCE(json_extract(s.ref,'$.adapter'), json_extract(s.target,'$.ref.adapter')) = w.adapter
      AND COALESCE(json_extract(s.ref,'$.id'), json_extract(s.target,'$.ref.id')) = w.id)`;

const reconcileCodex = (superpipe({})('work.cleanup.reconcileCodexArchive') as PipelineAPI)
  .input(['db', 'id', 'directory'])
  .pipe(
    (db: Database, id: string, directory: string) =>
      db
        .prepare(`UPDATE work_started_sessions AS w SET archived_at = ?4, archive_reason = 'todo release'
        WHERE w.id = ?2 AND COALESCE(w.checkout,w.folder) = ?3 AND ${interruptedArchive}`)
        .run(hostname(), id, directory, Date.now()).changes === 1,
    ['db', 'id', 'directory'],
    'recorded'
  )
  .end('recorded') as (db: Database, id: string, directory: string) => boolean;

class WorkCleanupRepository {
  constructor(private db: Database) {}

  owners(
    refs?: readonly WorkRef[],
    folder?: string,
    finished: readonly WorkRef[] = []
  ): {
    ref: WorkRef;
    owner: WorkOwner;
    path: string | null;
    repo: string | null;
    todoId: string | null;
  }[] {
    const selected = refs ? JSON.stringify(refs) : null;
    const requested = selected
      ? `(SELECT DISTINCT json_extract(value, '$.adapter') AS adapter, json_extract(value, '$.id') AS id
          FROM json_each(?1)) wanted CROSS JOIN neo_todo_sessions s
          ON json_extract(s.ref, '$.adapter') = wanted.adapter AND json_extract(s.ref, '$.id') = wanted.id`
      : 'neo_todo_sessions s';
    const bindings = this.db
      .prepare(`SELECT s.ref, t.state, t.id AS todoId,
        ${BOUND_WORKER} IN (
          SELECT json_array(COALESCE(json_extract(peer.ref, '$.adapter'), json_extract(peer.target, '$.ref.adapter')),
            COALESCE(json_extract(peer.ref, '$.id'), json_extract(peer.target, '$.ref.id')))
          FROM (
            SELECT id FROM neo_todos WHERE state IN ('todo', 'doing', 'blocked')
            UNION ALL
            SELECT k.todo_id FROM pack_facts k WHERE k.pack = 'core' AND k.key = 'release_kept'
              AND NOT EXISTS (SELECT 1 FROM pack_facts r WHERE r.todo_id = k.todo_id AND r.pack = 'core' AND r.key = 'released')
          ) live CROSS JOIN neo_todo_sessions peer ON peer.todo_id = live.id
          WHERE COALESCE(json_extract(peer.ref, '$.daemon'), json_extract(peer.target, '$.ref.daemon')) IS NULL
        ) AS live
      FROM ${requested} JOIN neo_todos t ON t.id = s.todo_id
      WHERE s.ref IS NOT NULL AND json_extract(s.ref, '$.daemon') IS NULL
        AND (NOT ${worktreeRemoved(
          BOUND_ADAPTER,
          BOUND_ID,
          `CASE WHEN ${BOUND_ADAPTER} = 'hyperneo' THEN
              (SELECT ${sessionCheckout('h')} FROM sessions h WHERE h.id = ${BOUND_ID})
            ELSE (SELECT w.checkout FROM work_started_sessions w
              WHERE w.adapter = ${BOUND_ADAPTER} AND w.id = ${BOUND_ID} AND w.kind = 'worker') END`
        )}
          OR (json_extract(s.ref, '$.adapter') = 'claude-desktop' AND EXISTS (
            SELECT 1 FROM work_started_sessions w WHERE w.adapter = 'claude-desktop'
            AND w.id = json_extract(s.ref, '$.id') AND w.released_at IS NOT NULL
            AND (w.checkout IS NULL OR NOT ${worktreeRemoved('+w.adapter', '+w.id', 'w.checkout')}))))
        AND json_extract(s.target, '$.verb') = 'start'
        AND COALESCE(json_extract(s.target, '$.name'), '') = ''
      ORDER BY s.rowid`)
      .all(...(selected ? [selected] : [])) as {
      ref: string;
      state: NeoTodo['state'];
      todoId: string;
      live: number;
    }[];
    const owned = bindings.map(({ ref, state, todoId, live }) => ({
      todoId,
      ref: JSON.parse(ref) as WorkRef,
      owner: { kind: 'todo' as const, state, boundToLiveTodo: live === 1 },
      path: null as string | null,
      repo: null as string | null,
    }));
    const workers = new Set(
      owned.filter(({ ref }) => ref.adapter === 'hyperneo').map(({ ref }) => ref.id)
    );
    const sessions = this.db
      .prepare(`SELECT id, status, COALESCE(worktree_path, workspace_path) AS path,
      main_repo_path AS repo FROM sessions WHERE (worktree_path IS NOT NULL
          OR ?2 IS NOT NULL AND status != 'archived')
        AND NOT ${worktreeRemoved("'hyperneo'", '+sessions.id', sessionCheckout('sessions'))}
        AND (?1 IS NULL OR COALESCE(worktree_path, workspace_path) = ?2
          OR ?2 IS NOT NULL AND status != 'archived' OR EXISTS (SELECT 1 FROM json_each(?1) requested
          WHERE json_extract(requested.value, '$.adapter') = 'hyperneo'
            AND json_extract(requested.value, '$.id') = sessions.id))`)
      .all(selected, folder ?? null) as {
      id: string;
      status: string;
      path: string;
      repo: string | null;
    }[];
    const settled = this.db
      .prepare(`SELECT w.adapter, w.id, w.archived_at IS NOT NULL AS wasArchived,
        CASE WHEN s.status = 'archived' AND w.checkout = ${sessionCheckout('s')}
          THEN w.checkout ELSE w.folder END AS path
      FROM work_started_sessions w
      LEFT JOIN sessions s ON w.adapter = 'hyperneo' AND s.id = w.id
      WHERE w.kind = 'worker' AND w.machine = ?1 AND w.folder IS NOT NULL
      AND json_array(w.adapter, w.id) NOT IN ${workerKeys('?2')}
      AND ((w.archived_at IS NOT NULL AND (w.adapter <> 'hyperneo' OR s.status = 'archived'))
        OR json_array(w.adapter, w.id) IN ${workerKeys('?3')})
      AND (s.id IS NULL OR NOT ${worktreeRemoved("'hyperneo'", '+w.id', sessionCheckout('s'))})
      AND (?4 IS NULL OR path = ?5 OR json_array(w.adapter, w.id) IN ${workerKeys('?4')})`)
      .all(
        hostname(),
        JSON.stringify(owned.map(({ ref }) => ref)),
        JSON.stringify(finished),
        selected,
        folder ?? null
      ) as {
      adapter: string;
      id: string;
      path: string;
      wasArchived: number;
    }[];
    for (const row of settled) if (row.adapter === 'hyperneo') workers.add(row.id);
    return [
      ...owned,
      ...settled.map(({ adapter, id, path, wasArchived }) => ({
        ref: { adapter, id },
        owner: { kind: 'finished_worker' as const, wasArchived: wasArchived === 1 },
        path,
        repo: null,
        todoId: null,
      })),
      ...sessions
        .filter((session) => !workers.has(session.id))
        .map((session) => ({
          todoId: null,
          ref: { adapter: 'hyperneo', id: session.id },
          owner: { kind: 'session' as const, archived: session.status === 'archived' },
          path: session.path,
          repo: session.repo,
        })),
    ];
  }

  evidence(name: string): {
    todo: { state: NeoTodo['state']; since: number } | null;
    goneAt: number | null;
  } {
    const todo = this.db
      .prepare(
        'SELECT state, COALESCE(finished_at, updated_at) AS since FROM neo_todos WHERE id = ?'
      )
      .get(name) as { state: NeoTodo['state']; since: number } | null;
    const gone = this.db
      .prepare('SELECT gone_at AS goneAt FROM work_cleanup_gone WHERE key = ?')
      .get(name) as { goneAt: number } | null;
    return { todo, goneAt: gone?.goneAt ?? null };
  }

  referenced(paths: readonly string[]): string[] {
    const stored = [
      ...this.db
        .prepare(`SELECT ${QUESTION_COLUMNS} FROM neo_questions WHERE state = 'open'`)
        .all(),
      ...this.db
        .prepare(
          `SELECT ${TODO_COLUMNS} FROM neo_todos WHERE state IN ('todo', 'doing', 'blocked')`
        )
        .all(),
    ]
      .flatMap((row) => Object.values(row as Record<string, unknown>))
      .filter((value) => typeof value === 'string');
    return paths.filter((path) => stored.some((value) => mentionsFolder(value, path)));
  }

  markedDirectories(): string[] {
    const rows = this.db
      .prepare(`SELECT ${removedDirectory} AS directory,
        json_extract(f.value_json, '$.value.worktree.reason') AS reason
      FROM pack_facts f LEFT JOIN neo_todo_sessions t ON t.todo_id = f.todo_id
      WHERE f.pack = 'core' AND f.key = 'released' AND json_extract(t.ref, '$.daemon') IS NULL
        AND ${removedDirectory} IS NOT NULL
      UNION ALL SELECT json_extract(metadata, '$.worktreeCleanup.directory'),
        json_extract(metadata, '$.worktreeCleanup.reason')
      FROM sessions WHERE json_extract(metadata, '$.worktreeCleanup.directory') IS NOT NULL`)
      .all() as { directory: string; reason: string | null }[];
    return rows.flatMap(({ directory, reason }) =>
      reason && worktreeKeepMarker(reason) ? [directory] : []
    );
  }

  protection(
    directory: string,
    ref: WorkRef,
    project?: string,
    recheckKept = false,
    prior?: { root: string; marked: boolean }
  ): 'unowned' | 'referenced' | 'marked' | 'human_input' | undefined {
    const canonical = (path: string) => {
      try {
        return realpathSync(path);
      } catch {
        return path;
      }
    };
    const root = canonical(directory);
    const within = (parent: string, path: string) => {
      const child = relative(parent, canonical(path));
      return child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
    };
    const legacyProject =
      project &&
      isAbsolute(project) &&
      (ref.adapter === 'codex-desktop' || ref.adapter === 'claude-desktop')
        ? canonical(project)
        : null;
    const native = this.db
      .prepare(`SELECT adapter, id, folder, archived_at AS archivedAt
      FROM work_started_sessions WHERE kind = 'worker' AND machine = ? AND folder IS NOT NULL`)
      .all(hostname()) as {
      adapter: string;
      id: string;
      folder: string;
      archivedAt: number | null;
    }[];
    const own = (row: { adapter: string; id: string }) =>
      row.adapter === ref.adapter && row.id === ref.id;
    if (
      ref.adapter !== 'hyperneo' &&
      !native.some(
        (row) =>
          own(row) &&
          (canonical(row.folder) === root || (legacyProject && within(legacyProject, row.folder)))
      )
    )
      return 'unowned';
    if (
      !recheckKept &&
      this.db
        .prepare('SELECT 1 FROM work_cleanup_gone WHERE key IN (?, ?)')
        .get(`keep:${directory}`, `keep:${root}`)
    )
      return 'marked';

    if (!recheckKept) {
      if (
        prior?.root === root
          ? prior.marked
          : this.markedDirectories().some((path) => path === directory || path === root)
      )
        return 'marked';
    }
    if (
      ref.adapter === 'hyperneo' &&
      this.db
        .prepare(`SELECT 1 FROM sdk_messages m JOIN sessions s ON s.id = m.session_id
          WHERE s.id = ? AND s.status = 'archived'
            AND m.message_type = 'user' AND m.input_kind = 'human' LIMIT 1`)
        .get(ref.id)
    )
      return 'human_input';
    const sessions = this.db
      .prepare(`SELECT id, workspace_path AS workspace, worktree_path AS tree
      FROM sessions WHERE status != 'archived'`)
      .all() as {
      id: string;
      workspace: string | null;
      tree: string | null;
    }[];
    if (
      native.some((row) => !own(row) && row.archivedAt === null && within(root, row.folder)) ||
      sessions.some(
        (row) =>
          !own({ adapter: 'hyperneo', id: row.id }) &&
          ((row.workspace && within(root, row.workspace)) || (row.tree && within(root, row.tree)))
      ) ||
      this.referenced([directory, root]).length ||
      this.liveBindings().some((row) => row.ref && own(row.ref)) ||
      this.db
        .prepare(`SELECT 1 FROM neo_questions WHERE state = 'open'
        AND json_extract(source_session_json, '$.adapter') = ?
        AND json_extract(source_session_json, '$.id') = ? LIMIT 1`)
        .get(ref.adapter, ref.id)
    )
      return 'referenced';
  }

  interruptedArchives() {
    return this.db
      .prepare(`SELECT id, COALESCE(checkout,folder) directory FROM work_started_sessions w
      WHERE ${interruptedArchive}`)
      .all(hostname()) as { id: string; directory: string }[];
  }

  reconcileCodexArchive(id: string, directory: string) {
    return reconcileCodex(this.db, id, directory);
  }

  finishedOutputs(ref?: WorkRef, path?: string, workspace?: string) {
    if (path && this.referenced([path]).length) return [];
    const rows = this.db
      .prepare(`WITH local AS (
      SELECT w.adapter,w.id,w.kind,w.folder,w.todo_id,w.claimed_by,CASE WHEN w.archive_reason IS NOT NULL THEN w.archived_at END archived_at,
        s.status = 'archived' AND CASE WHEN w.exclusive_workspace IS NOT NULL
          THEN json_extract(s.metadata, '$.exclusiveWorkspaceReleased') = 1
          ELSE json_extract(s.metadata, '$.workerResourcesReleasedAt') = s.archived_at
        END AS released
      FROM work_started_sessions w
      LEFT JOIN sessions s ON w.adapter = 'hyperneo' AND s.id = w.id
      WHERE w.machine = ?1 AND w.folder IS NOT NULL
    ), live AS (
      SELECT COALESCE(json_extract(n.ref, '$.adapter'), json_extract(n.target, '$.ref.adapter')) adapter,
        COALESCE(json_extract(n.ref, '$.id'), json_extract(n.target, '$.ref.id')) id
      FROM neo_todo_sessions n JOIN neo_todos t ON t.id = n.todo_id
      WHERE t.state IN ('todo','doing','blocked')
    )
    SELECT w.folder, w.job, json_group_array(json_object('adapter', w.adapter, 'id', w.id)) owners
    FROM (
      SELECT *, NULL job FROM local
      UNION ALL SELECT *, todo_id job FROM local WHERE todo_id <> ''
    ) w
    LEFT JOIN live l ON l.adapter = w.adapter AND l.id = w.id
    LEFT JOIN neo_todos t ON t.id = w.todo_id
    WHERE (?5 IS NULL OR w.folder = ?5) AND (w.job IS NOT NULL OR w.folder NOT IN (SELECT COALESCE(worktree_path, workspace_path) FROM sessions
      WHERE status <> 'archived' AND COALESCE(worktree_path, workspace_path) IS NOT NULL))
      AND NOT EXISTS (SELECT 1 FROM sessions s WHERE ?4 IS NOT NULL AND s.status <> 'archived'
        AND (COALESCE(s.worktree_path,s.workspace_path) = ?4 OR
          instr(COALESCE(s.worktree_path,s.workspace_path), ?4 || '/') = 1))
      AND NOT EXISTS (SELECT 1 FROM local peer WHERE ?4 IS NOT NULL AND peer.archived_at IS NULL
        AND (peer.folder = ?4 OR instr(peer.folder, ?4 || '/') = 1))
    GROUP BY w.folder, w.job HAVING MAX(?2 IS NULL OR (w.adapter = ?2 AND w.id = ?3))
      AND MIN(CASE WHEN w.kind = 'worker' AND l.id IS NULL
        AND (w.todo_id IS NULL OR t.state IN ('done', 'removed'))
        AND (w.claimed_by IS NULL OR EXISTS (SELECT 1 FROM neo_todos c
          WHERE c.id = w.claimed_by AND c.state IN ('done','removed')))
        AND CASE WHEN w.adapter = 'hyperneo' THEN w.released
          ELSE w.archived_at IS NOT NULL END THEN 1 ELSE 0 END)`)
      .all(hostname(), ref?.adapter ?? null, ref?.id ?? null, path ?? null, workspace ?? null) as {
      folder: string;
      job: string | null;
      owners: string;
    }[];
    return rows.map(({ folder, job, owners }) => ({
      folder,
      job: job ?? undefined,
      owners: JSON.parse(owners) as WorkRef[],
    }));
  }

  workerFolders(): string[] {
    return (
      this.db
        .prepare(`SELECT json_extract(value_json, '$.value.worktree.directory') AS path
        FROM pack_facts f LEFT JOIN neo_todo_sessions t ON t.todo_id = f.todo_id
        WHERE f.pack = 'core' AND f.key = 'released' AND json_extract(t.ref, '$.daemon') IS NULL
          AND json_extract(value_json, '$.value.worktree.directory') IS NOT NULL
        UNION SELECT path FROM (SELECT CASE WHEN json_valid(metadata)
          THEN json_extract(metadata, '$.archivedWorktree.worktreePath') END AS path FROM sessions)
        WHERE path IS NOT NULL`)
        .all() as { path: string }[]
    ).map(({ path }) => path);
  }

  reclaimedProjects(): { project: string; historyVersion: number | null }[] {
    return this.db
      .prepare(`SELECT project, MAX(historyVersion) AS historyVersion FROM (
        SELECT CASE WHEN json_valid(s.metadata) THEN
      CASE WHEN json_extract(s.metadata, '$.exclusiveWorkspaceReleased') = 1
        AND json_extract(s.metadata, '$.worktreeCleanup.removed') = 1
        THEN json_extract(s.metadata, '$.archivedWorktree.mainRepoPath') END END AS project,
        NULL AS historyVersion
      FROM sessions s JOIN work_started_sessions w ON w.adapter = 'hyperneo' AND w.id = s.id
      WHERE s.status = 'archived' AND w.exclusive_workspace IS NOT NULL AND project IS NOT NULL
      UNION ALL SELECT substr(key, 9), gone_at FROM work_cleanup_gone WHERE key GLOB 'history:*'
      ) GROUP BY project`)
      .all() as { project: string; historyVersion: number | null }[];
  }

  gone(): { key: string; goneAt: number }[] {
    return this.db.prepare('SELECT key, gone_at AS goneAt FROM work_cleanup_gone').all() as {
      key: string;
      goneAt: number;
    }[];
  }

  markGone(key: string, at: number, refresh = false): void {
    this.db
      .prepare(`INSERT INTO work_cleanup_gone (key, gone_at) VALUES (?1, ?2)
        ON CONFLICT(key) DO UPDATE SET gone_at = excluded.gone_at WHERE ?3`)
      .run(key, at, Number(refresh));
  }

  forgetGone(keys: readonly string[], expectedAt: number | null = null): void {
    const forget = this.db.prepare(
      'DELETE FROM work_cleanup_gone WHERE key = ?1 AND (?2 IS NULL OR gone_at = ?2)'
    );
    for (const key of keys) forget.run(key, expectedAt);
  }

  reconcileClaudeCheckout(id: string, directory: string): boolean {
    return reconcile(this.db, id, directory);
  }

  liveBindings() {
    return (
      this.db
        .prepare(`SELECT COALESCE(s.ref, json_extract(s.target, '$.ref')) AS ref, t.id AS todoId, t.state,
          CASE WHEN s.ref IS NULL AND json_extract(s.target, '$.ref') IS NULL THEN (
            SELECT CASE WHEN COUNT(*) = 1 THEN json_extract(d.target, '$.reservedCheckout') END
            FROM work_delivery_inputs d WHERE d.todo_id = t.id AND d.accepted_at >= t.started_at
              AND json_extract(d.target, '$.verb') = 'start'
          ) ELSE w.folder END AS folder
        FROM neo_todo_sessions s JOIN neo_todos t ON t.id = s.todo_id
        LEFT JOIN work_started_sessions w ON w.adapter = 'claude-code' AND w.kind = 'worker'
          AND w.machine = ? AND w.adapter = COALESCE(json_extract(s.ref, '$.adapter'), json_extract(s.target, '$.ref.adapter'))
          AND w.id = COALESCE(json_extract(s.ref, '$.id'), json_extract(s.target, '$.ref.id'))
        WHERE t.state IN ('todo', 'doing', 'blocked')
          AND COALESCE(json_extract(s.ref, '$.daemon'), json_extract(s.target, '$.ref.daemon')) IS NULL
          AND (COALESCE(s.ref, json_extract(s.target, '$.ref')) IS NOT NULL OR t.state = 'doing')`)
        .all(hostname()) as {
        folder: string | null;
        ref: string | null;
        todoId: string;
        state: NeoTodo['state'];
      }[]
    ).map((row) => ({ ...row, ref: row.ref ? (JSON.parse(row.ref) as WorkRef) : null }));
  }
}

const cleanupReads = [
  'interruptedArchives',
  'owners',
  'liveBindings',
  'evidence',
  'referenced',
  'markedDirectories',
  'protection',
  'finishedOutputs',
  'workerFolders',
  'reclaimedProjects',
  'gone',
] as const;

export const workCleanupReads = defineRepositoryOp(
  'work.cleanup.reads',
  'read',
  WorkCleanupRepository,
  cleanupReads,
  cleanupReads
);

export const workCleanupWrites = defineRepositoryOp(
  'work.cleanup.writes',
  'write',
  WorkCleanupRepository,
  ['markGone', 'forgetGone', 'reconcileClaudeCheckout', 'reconcileCodexArchive']
);
