import superpipe, { type PipelineAPI } from 'superpipe';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database as BunDatabase } from '../sqlite-compat.ts';
import type { WorkerReuseFacts } from '../../lib/drivers/worker-reuse.ts';
import { workerWorkKey } from '../../lib/work-locations.ts';
import { sdkMessageBodyAt } from './sdk-message-body-read.ts';

const LINKED_PUBLICATION_MS = 60 * 60_000;
const OPEN_LINKED_CARD_CAP_MS = 2 * LINKED_PUBLICATION_MS;

export interface StartedWork {
  adapter: string;
  id: string;
}

export interface StartedWorkFacts extends StartedWork {
  releasedAt: number | null;
  claimedBy: string | null;
}

export function readStartedIdentity(
  db: BunDatabase,
  ref: StartedWork
): { provider?: string; model?: string; effort?: string } | null {
  const row = db
    .prepare(
      'SELECT provider, model, effort FROM work_started_sessions WHERE adapter = ? AND id = ?'
    )
    .get(ref.adapter, ref.id) as
    | { provider: string | null; model: string | null; effort: string | null }
    | undefined;
  return row
    ? {
        ...(row.provider ? { provider: row.provider } : {}),
        ...(row.model ? { model: row.model } : {}),
        ...(row.effort ? { effort: row.effort } : {}),
      }
    : null;
}

export function workerStartedIn(db: BunDatabase, machine: string, folder: string): boolean {
  return !!db
    .prepare('SELECT 1 FROM work_started_sessions WHERE machine = ? AND folder = ? LIMIT 1')
    .get(machine, folder);
}

export function recordStartedWork(
  db: BunDatabase,
  ref: StartedWork,
  at = Date.now(),
  unusable = false,
  released = false,
  claim?: { todoId: string | null },
  kind: 'worker' | null = null
): void {
  db.prepare(
    `INSERT INTO work_started_sessions
       (adapter, id, started_at, unusable_at, released_at, claimed_by, kind)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?8) ON CONFLICT (adapter, id) DO UPDATE SET
       unusable_at = COALESCE(excluded.unusable_at, unusable_at),
       released_at = COALESCE(released_at, excluded.released_at),
       claimed_by = CASE WHEN ?7 THEN excluded.claimed_by ELSE claimed_by END,
       kind = COALESCE(excluded.kind, kind)`
  ).run(
    ref.adapter,
    ref.id,
    at,
    unusable ? at : null,
    released ? at : null,
    claim?.todoId ?? null,
    Number(!!claim),
    kind
  );
}

export function recordWorkerStarted(
  db: BunDatabase,
  ref: StartedWork,
  facts?: {
    startedBy: string;
    todoId?: string;
    machine: string;
    folder?: string;
    checkout?: string;
    harness: string;
    provider?: string;
    model?: string;
    effort?: string;
    preparation?: unknown;
    released?: boolean;
    role?: string;
  }
): void {
  if (!facts) {
    recordStartedWork(db, ref, Date.now(), false, false, undefined, 'worker');
    return;
  }
  db.transaction(() => {
    recordStartedWork(db, ref, Date.now(), false, facts.released, undefined, 'worker');
    db.prepare(`UPDATE work_started_sessions SET started_by = ?, todo_id = ?,
    matter_id = (SELECT matter_id FROM neo_todos WHERE id = ?), machine = ?,
    folder = CASE WHEN exclusive_workspace IS NULL THEN ? ELSE folder END, checkout = ?, harness = ?,
    provider = ?, model = ?, effort = ?, preparation = ? WHERE adapter = ? AND id = ?`).run(
      facts.startedBy,
      facts.todoId ?? null,
      facts.todoId ?? null,
      facts.machine,
      facts.folder ?? null,
      facts.checkout ?? null,
      facts.harness,
      facts.provider ?? null,
      facts.model ?? null,
      facts.effort ?? null,
      facts.preparation ? JSON.stringify(facts.preparation) : null,
      ref.adapter,
      ref.id
    );
    if (facts.todoId && facts.role)
      recordTodoRole(db, facts.todoId, facts.role, ref, facts.model, facts.effort);
  })();
}

export function recordTodoRole(
  db: BunDatabase,
  todoId: string,
  role: string,
  ref: StartedWork,
  model?: string,
  effort?: string
): void {
  db.prepare(`INSERT INTO neo_todo_roles (todo_id, role, adapter, id, at, model, effort)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    todoId,
    role,
    ref.adapter,
    ref.id,
    Date.now(),
    model ?? null,
    effort ?? null
  );
}

export function readTodoRoles(db: BunDatabase, todoId: string) {
  return db
    .prepare(`SELECT role, adapter, id, model, effort, at FROM neo_todo_roles
    WHERE todo_id = ? ORDER BY at DESC, rowid DESC`)
    .all(todoId) as {
    role: string;
    at: number;
    adapter: string;
    id: string;
    model: string | null;
    effort: string | null;
  }[];
}

export function claimTodoWorker(
  db: BunDatabase,
  ref: StartedWork,
  todoId: string | null,
  role: string,
  model: string | undefined,
  effort: string | undefined,
  checks: {
    liveTodo: (id: string | null) => boolean;
    isBound: (states: readonly string[]) => boolean;
    liveStates: readonly string[];
    shareWith: readonly string[];
  }
): boolean {
  return db.transaction(() => {
    const workers = readStartedWork(db);
    const own = workers.find((worker) => worker.adapter === ref.adapter && worker.id === ref.id);
    if (own?.releasedAt) return false;
    if (own?.claimedBy !== todoId && checks.liveTodo(own?.claimedBy ?? null)) return false;
    const holders = todoId ? checks.liveStates : [...checks.liveStates, 'done', 'removed'];
    if (checks.isBound(holders)) return false;
    if (!todoId) return true;
    if (!checks.liveTodo(todoId)) return false;
    const roles = readTodoRoles(db, todoId);
    const held = workers.filter((worker) => worker.claimedBy === todoId);
    const ownRole =
      roles.find((entry) => entry.adapter === ref.adapter && entry.id === ref.id)?.role ?? 'do';
    if (own?.claimedBy === todoId && ownRole !== role && !checks.shareWith.includes(ownRole))
      return false;
    if (own?.claimedBy !== todoId && held.length >= 4) return false;
    if (
      workers.some(
        (worker) =>
          worker.claimedBy === todoId &&
          worker !== own &&
          (roles.find((entry) => entry.adapter === worker.adapter && entry.id === worker.id)
            ?.role ?? 'do') === role
      )
    )
      return false;
    recordStartedWork(db, ref, Date.now(), false, false, { todoId });
    recordTodoRole(db, todoId, role, ref, model, effort);
    return true;
  })();
}

export function unclaimTodoWorker(
  db: BunDatabase,
  todoId: string,
  ref: StartedWork,
  role: string
): void {
  db.transaction(() => {
    const own = readStartedWork(db).find(
      (worker) => worker.adapter === ref.adapter && worker.id === ref.id
    );
    if (own?.claimedBy !== todoId) return;
    const currentRole =
      readTodoRoles(db, todoId).find(
        (entry) => entry.adapter === ref.adapter && entry.id === ref.id
      )?.role ?? 'do';
    if (currentRole !== role) return;
    db.prepare(`DELETE FROM neo_todo_roles WHERE rowid = (SELECT rowid FROM neo_todo_roles
      WHERE todo_id = ? AND role = ? AND adapter = ? AND id = ? ORDER BY at DESC, rowid DESC LIMIT 1)`).run(
      todoId,
      role,
      ref.adapter,
      ref.id
    );
    if (
      !readTodoRoles(db, todoId).some(
        (entry) => entry.adapter === ref.adapter && entry.id === ref.id && entry.role !== role
      )
    )
      recordStartedWork(db, ref, Date.now(), false, false, { todoId: null });
  })();
}

export function readWorkerLastTurn(
  db: BunDatabase,
  sessionId: string
): { at: number; oneHourCache: boolean } | null {
  const row = db
    .prepare(
      `SELECT timestamp, COALESCE(json_extract(${sdkMessageBodyAt('sdk_messages.rowid')},
         '$.message.usage.cache_creation.ephemeral_1h_input_tokens'), 0) AS oneHour
       FROM sdk_messages WHERE session_id = ? AND message_type = 'assistant'
         AND parent_tool_use_id IS NULL
       ORDER BY timestamp DESC, rowid DESC LIMIT 1`
    )
    .get(sessionId) as { timestamp: string; oneHour: number } | null;
  const at = row ? Date.parse(row.timestamp) : Number.NaN;
  return Number.isFinite(at) ? { at, oneHourCache: Number(row?.oneHour) > 0 } : null;
}

export function readWorkerPreparations(db: BunDatabase, adapter: string) {
  return db
    .prepare(`SELECT id, preparation FROM work_started_sessions
    WHERE adapter = ? AND kind = 'worker' AND released_at IS NULL
      AND (unusable_at IS NULL OR unusable_at <= ?)`)
    .all(adapter, Date.now() - 60 * 60_000) as {
    id: string;
    preparation: string | null;
  }[];
}

export function forgetWorkGone(db: BunDatabase, root: string): void {
  db.run('DELETE FROM work_cleanup_gone WHERE key = ?', workerWorkKey(root));
}

export function markWorkUnusable(
  db: BunDatabase,
  ref: StartedWork,
  reason = 'worker unavailable'
): void {
  db.transaction(() => {
    recordStartedWork(db, ref, Date.now(), true);
    db.prepare(
      'UPDATE work_started_sessions SET unusable_reason = ? WHERE adapter = ? AND id = ?'
    ).run(reason, ref.adapter, ref.id);
  })();
}

export function recordWorkArchived(db: BunDatabase, ref: StartedWork, reason: string | null): void {
  db.prepare(`UPDATE work_started_sessions SET archived_at = COALESCE(?, archived_at), archive_reason = ?
    WHERE adapter = ? AND id = ? AND kind = 'worker'`).run(
    reason === null ? null : Date.now(),
    reason,
    ref.adapter,
    ref.id
  );
}

export const supersededWorkerSql = `t.state IN ('doing', 'blocked') AND json_extract(t.named, '$.session') IS NULL
  AND w.adapter IN ('codex-desktop', 'claude-desktop', 'hyperneo')
  AND w.claimed_by IS NULL AND s.ref IS NOT NULL AND json_extract(s.ref, '$.daemon') IS NULL
  AND (json_extract(s.ref, '$.adapter') != w.adapter OR json_extract(s.ref, '$.id') != w.id)
  AND NOT EXISTS (SELECT 1 FROM work_delivery_inputs d
    WHERE json_extract(d.target, '$.ref.adapter') = w.adapter AND json_extract(d.target, '$.ref.id') = w.id
      AND json_extract(d.target, '$.ref.daemon') IS NULL
      AND (d.outcome IS NULL OR json_extract(d.outcome, '$.delivery.delivered') = 0))
  AND NOT EXISTS (SELECT 1 FROM work_adoptions a JOIN neo_todos named ON named.id = a.todo_id
    WHERE a.adapter = w.adapter AND a.id = w.id AND a.daemon IS NULL AND json_extract(named.named, '$.session') IS NOT NULL)
  AND EXISTS (SELECT 1 FROM work_sessions idle
    WHERE idle.adapter = w.adapter AND idle.id = w.id AND idle.status = 'done')
  AND EXISTS (SELECT 1 FROM neo_todo_roles prior JOIN neo_todo_roles current
    ON current.todo_id = prior.todo_id AND current.role = 'do' AND current.rowid > prior.rowid
    WHERE prior.todo_id = t.id AND prior.role = 'do' AND prior.adapter = w.adapter AND prior.id = w.id
      AND current.adapter = json_extract(s.ref, '$.adapter') AND current.id = json_extract(s.ref, '$.id')
      AND current.rowid = (SELECT rowid FROM neo_todo_roles
        WHERE todo_id = t.id AND role = 'do' ORDER BY at DESC, rowid DESC LIMIT 1))
  AND NOT EXISTS (SELECT 1 FROM neo_todo_roles other WHERE other.todo_id = t.id
    AND other.adapter = w.adapter AND other.id = w.id AND other.role != 'do')`;

export function fenceSupersededWorker(
  db: BunDatabase,
  ref: StartedWork,
  startedAt: number,
  release: () => boolean
) {
  return db.transaction(() => {
    const replaced = db
      .prepare(`SELECT 1 FROM work_started_sessions w JOIN neo_todos t ON t.id = w.todo_id
      JOIN neo_todo_sessions s ON s.todo_id = t.id
      WHERE w.adapter = ? AND w.id = ? AND w.started_at = ? AND w.kind = 'worker' AND ${supersededWorkerSql}
        AND NOT EXISTS (SELECT 1 FROM neo_todo_sessions b WHERE json_extract(b.ref, '$.adapter') = w.adapter
          AND json_extract(b.ref, '$.id') = w.id AND json_extract(b.ref, '$.daemon') IS NULL)`)
      .get(ref.adapter, ref.id, startedAt);
    return !!replaced && release();
  }, 'immediate')();
}

export function recordWorkRelease(
  db: BunDatabase,
  ref: StartedWork,
  at: number,
  reason: string
): void {
  db.transaction(() => {
    recordStartedWork(db, ref, at, false, true);
    db.prepare(`UPDATE work_started_sessions SET release_reason = ?
      WHERE adapter = ? AND id = ? AND kind = 'worker'`).run(reason, ref.adapter, ref.id);
  })();
}

const UNUSABLE_FOR_MS = 60 * 60_000;

const liveWorkers = `SELECT json_array(json_extract(worker, '$.adapter'),
  json_extract(worker, '$.id'), json_extract(worker, '$.daemon'))
  FROM (SELECT COALESCE(bound.ref, json_extract(bound.target, '$.ref')) AS worker
    FROM neo_matters matter JOIN neo_todos todo ON todo.matter_id = matter.id
    JOIN neo_todo_sessions bound ON bound.todo_id = todo.id
    WHERE matter.status = 'open' AND todo.state NOT IN ('done', 'removed'))`;

export function readStartedWork(
  db: BunDatabase,
  freeOn: string | null = null,
  reuse?: { todoId?: string; sessionId?: string },
  worker?: StartedWork
): (StartedWorkFacts & Partial<WorkerReuseFacts>)[] {
  const history = reuse
    ? `WITH uses AS NOT MATERIALIZED (
         SELECT json_extract(bound.ref, '$.adapter') AS adapter,
                json_extract(bound.ref, '$.id') AS id, todo.matter_id AS matterId,
                MAX(todo.created_at,
                    COALESCE(todo.started_at, bound.started_at, todo.created_at)) AS usedAt,
                CASE WHEN matter.status != 'open' THEN matter.settled_at END AS settledAt
         FROM neo_todo_sessions bound JOIN neo_todos todo ON todo.id = bound.todo_id
         JOIN neo_matters matter ON matter.id = todo.matter_id
         WHERE bound.ref IS NOT NULL AND json_extract(bound.ref, '$.daemon') IS NULL
       ), request AS (
         SELECT todo.matter_id FROM neo_todos todo JOIN neo_matters matter ON matter.id = todo.matter_id
         WHERE todo.id = ?3 AND matter.session_id = ?4 AND matter.status = 'open'
       )`
    : '';
  const ranks = reuse
    ? `, (
           SELECT MAX(usedAt) FROM uses, request
           WHERE uses.adapter = worker.adapter AND uses.id = worker.id
             AND uses.matterId = request.matter_id
         ) AS sameMatterAt, (
           SELECT settledAt FROM uses WHERE uses.adapter = worker.adapter AND uses.id = worker.id
           ORDER BY usedAt DESC, matterId DESC LIMIT 1
         ) AS settledAt`
    : '';
  const sql = `${history} SELECT worker.adapter, worker.id${ranks},
         (SELECT released_at FROM work_started_sessions own
           WHERE own.adapter = worker.adapter AND own.id = worker.id) AS releasedAt,
         (SELECT claimed_by FROM work_started_sessions own
           WHERE own.adapter = worker.adapter AND own.id = worker.id) AS claimedBy
       FROM (
         SELECT adapter, id FROM work_started_sessions
         WHERE (?1 IS NULL OR kind = 'worker')
           AND (?5 IS NULL OR (adapter = ?5 AND id = ?6 AND kind = 'worker'))
         UNION SELECT json_extract(ref, '$.adapter'), json_extract(ref, '$.id') FROM neo_todo_sessions
         WHERE ?1 IS NULL AND ?5 IS NULL AND ref IS NOT NULL AND json_extract(ref, '$.daemon') IS NULL
       ) worker
       WHERE ?1 IS NULL OR (worker.adapter = ?1
         AND NOT EXISTS (SELECT 1 FROM work_started_sessions marked
           WHERE marked.adapter = worker.adapter AND marked.id = worker.id
             AND (marked.unusable_at > ?2 OR marked.released_at IS NOT NULL
               OR EXISTS (SELECT 1 FROM neo_todos claim WHERE claim.id = marked.claimed_by
                 AND claim.id IS NOT ?3 AND claim.state IN ('todo', 'doing', 'blocked'))))
         AND json_array(worker.adapter, worker.id, NULL) NOT IN (${liveWorkers}))`;
  return db
    .prepare(sql)
    .all(
      freeOn,
      Date.now() - UNUSABLE_FOR_MS,
      reuse?.todoId ?? null,
      reuse?.sessionId ?? null,
      worker?.adapter ?? null,
      worker?.id ?? null
    ) as (StartedWorkFacts & Partial<WorkerReuseFacts>)[];
}

export function readTrustedWorkers(db: BunDatabase, refs: readonly StartedWork[]): Set<string> {
  const rows = db
    .prepare(`SELECT DISTINCT own.adapter, own.id FROM json_each(?) AS requested
    JOIN work_started_sessions AS own
      ON own.adapter = json_extract(requested.value, '$.adapter')
      AND own.id = json_extract(requested.value, '$.id')
    WHERE own.kind = 'worker'`)
    .all(JSON.stringify(refs)) as StartedWork[];
  return new Set(rows.map((ref) => JSON.stringify([ref.adapter, ref.id])));
}

export function readFreeWorkers(db: BunDatabase, adapter: string): Set<string> {
  return new Set(readStartedWork(db, adapter).map((worker) => worker.id));
}

export function readReusableWorkers(
  db: BunDatabase,
  adapter: string,
  todoId?: string,
  sessionId?: string
): ReadonlyMap<string, WorkerReuseFacts> {
  return new Map(
    readStartedWork(db, adapter, { todoId, sessionId }).map((worker) => [
      worker.id,
      { sameMatterAt: worker.sameMatterAt ?? null, settledAt: worker.settledAt ?? null },
    ])
  );
}

class WorkStartedSessionReads {
  constructor(private readonly db: BunDatabase) {}

  exclusiveWorkspace(id: string): { folder: string; identity: string } | undefined {
    return this.db
      .prepare(`SELECT folder, exclusive_workspace AS identity FROM work_started_sessions
      WHERE adapter = 'hyperneo' AND id = ? AND exclusive_workspace IS NOT NULL`)
      .get(id) as { folder: string; identity: string } | undefined;
  }

  todoRoles(todoId: string) {
    return readTodoRoles(this.db, todoId);
  }

  workerPreparations(adapter: string) {
    return readWorkerPreparations(this.db, adapter);
  }

  startedWork(): StartedWorkFacts[] {
    return readStartedWork(this.db);
  }

  startedIdentity(ref: StartedWork) {
    return readStartedIdentity(this.db, ref);
  }

  outputJob(ref: StartedWork) {
    const row = this.db
      .prepare(
        "SELECT todo_id FROM work_started_sessions WHERE adapter = ? AND id = ? AND kind = 'worker'"
      )
      .get(ref.adapter, ref.id) as { todo_id: string | null } | null;
    return row?.todo_id ?? undefined;
  }

  trustedWorker(ref: StartedWork): boolean {
    return readTrustedWorkers(this.db, [ref]).size > 0;
  }

  openClaudeCard(ref: { id: string; daemon?: string }): boolean {
    return !!this.db
      .prepare(
        `SELECT 1 FROM neo_questions
         WHERE state = 'open'
           AND json_extract(source_session_json, '$.adapter') = 'claude-desktop'
           AND json_extract(source_session_json, '$.id') = ?
           AND json_extract(source_session_json, '$.daemon') IS ?
         LIMIT 1`
      )
      .get(ref.id, ref.daemon ?? null);
  }

  linkedClaudeSession(id: string, now: number): boolean {
    return !!this.db
      .prepare(
        `SELECT 1 FROM neo_publications
         WHERE conversation_id = (SELECT id FROM neo_conversation)
           AND created_at > ?1
           AND json_extract(payload_json, '$.session') IN (?2, 'claude-desktop:' || ?2)
         UNION ALL
         SELECT 1 FROM neo_questions
         WHERE state = 'open' AND created_at > ?3
           AND json_extract(source_session_json, '$.adapter') = 'claude-desktop'
           AND json_extract(source_session_json, '$.id') = ?2
           AND json_extract(source_session_json, '$.daemon') IS NULL
         LIMIT 1`
      )
      .get(new Date(now - LINKED_PUBLICATION_MS).toISOString(), id, now - OPEN_LINKED_CARD_CAP_MS);
  }

  attachedClaudeLinks(now: number) {
    const rows = this.db
      .prepare(
        `SELECT 'publication' AS kind, json_extract(payload_json, '$.session') AS publication,
                NULL AS id, NULL AS daemon, created_at AS createdAt
         FROM neo_publications
         WHERE conversation_id = (SELECT id FROM neo_conversation)
           AND created_at > ?1
           AND json_extract(payload_json, '$.session') LIKE 'daemon:%'
         UNION ALL
         SELECT 'card', NULL, json_extract(source_session_json, '$.id'),
                json_extract(source_session_json, '$.daemon'), created_at
         FROM neo_questions
         WHERE state = 'open' AND created_at > ?2
           AND json_extract(source_session_json, '$.adapter') = 'claude-desktop'
           AND json_extract(source_session_json, '$.daemon') <> ''`
      )
      .all(new Date(now - LINKED_PUBLICATION_MS).toISOString(), now - OPEN_LINKED_CARD_CAP_MS) as (
      | { kind: 'publication'; publication: string; createdAt: string }
      | { kind: 'card'; id: string; daemon: string; createdAt: number }
    )[];
    return rows.map((row) =>
      row.kind === 'card'
        ? {
            ref: { adapter: 'claude-desktop', id: row.id, daemon: row.daemon },
            publication: null,
            until: row.createdAt + OPEN_LINKED_CARD_CAP_MS,
          }
        : {
            ref: null,
            publication: row.publication,
            until: Date.parse(row.createdAt) + LINKED_PUBLICATION_MS,
          }
    );
  }

  slotWorkers(adapter: string): { id: string; released: boolean; named: boolean }[] {
    const rows = this.db
      .prepare(
        `SELECT w.id, w.released_at IS NOT NULL AS released,
          w.id IN (SELECT COALESCE(json_extract(s.ref, '$.id'), json_extract(s.target, '$.ref.id'))
            FROM neo_todo_sessions s JOIN neo_todos t ON t.id = s.todo_id
            WHERE json_extract(t.named, '$.session') IS NOT NULL
              AND COALESCE(json_extract(s.ref, '$.adapter'), json_extract(s.target, '$.ref.adapter')) = ?1) AS named
        FROM work_started_sessions w WHERE w.adapter = ?1 AND w.kind = 'worker'`
      )
      .all(adapter) as { id: string; released: number; named: number }[];
    return rows.map((row) => ({
      id: row.id,
      released: row.released === 1,
      named: row.named === 1,
    }));
  }

  archiveInputSince(ref: StartedWork): number | null {
    const row = this.db
      .prepare(
        `SELECT COALESCE((
        SELECT MAX(COALESCE(t.finished_at, t.updated_at))
        FROM neo_todos t
        WHERE t.state IN ('done', 'removed') AND (
          t.id IN (w.todo_id, w.claimed_by) OR t.id IN (
            SELECT s.todo_id FROM neo_todo_sessions s
            WHERE json_extract(s.ref, '$.adapter') = ?1 AND json_extract(s.ref, '$.id') = ?2
              AND json_extract(s.ref, '$.daemon') IS NULL
          )
        )
      ), w.started_at) AS since
      FROM work_started_sessions w WHERE w.adapter = ?1 AND w.id = ?2 AND w.kind = 'worker'`
      )
      .get(ref.adapter, ref.id) as { since: number } | null;
    return row?.since ?? null;
  }

  startedByUs(ref: StartedWork): boolean {
    return readStartedWork(this.db, null, undefined, ref).length > 0;
  }

  workerCheckout(ref: StartedWork): string | null {
    const row = this.db
      .prepare(
        "SELECT checkout FROM work_started_sessions WHERE adapter = ? AND id = ? AND kind = 'worker'"
      )
      .get(ref.adapter, ref.id) as { checkout: string | null } | null;
    return row?.checkout ?? null;
  }

  startedFolders(adapter: string): [string, string][] {
    const rows = this.db
      .prepare(
        "SELECT id, folder FROM work_started_sessions WHERE adapter = ? AND kind = 'worker' AND folder IS NOT NULL"
      )
      .all(adapter) as { id: string; folder: string }[];
    return rows.map(({ id, folder }) => [id, folder]);
  }

  reusableWorkers(
    adapter: string,
    todoId?: string,
    sessionId?: string
  ): [string, WorkerReuseFacts][] {
    return [...readReusableWorkers(this.db, adapter, todoId, sessionId)];
  }
}

export const claimExclusiveWorkspace = (
  superpipe({})('work.claim-exclusive-workspace') as PipelineAPI
)
  .input(['db', 'id', 'folder', 'identity'])
  .pipe(
    (db: BunDatabase, id: string, folder: string, identity: string) => {
      db.prepare(`INSERT INTO work_started_sessions
      (adapter, id, kind, started_at, folder, exclusive_workspace)
      VALUES ('hyperneo', ?, 'worker', ?, ?, ?)`).run(id, Date.now(), folder, identity);
    },
    ['db', 'id', 'folder', 'identity'],
    'done'
  )
  .end('done') as (db: BunDatabase, id: string, folder: string, identity: string) => void;

class WorkStartedSessionWrites {
  constructor(private readonly db: BunDatabase) {}

  recordStarted(
    ref: StartedWork,
    directory?: string,
    facts?: Parameters<typeof recordWorkerStarted>[2]
  ): void {
    recordWorkerStarted(this.db, ref, facts);
    if (directory) forgetWorkGone(this.db, directory);
  }

  markUnusable(ref: StartedWork, reason?: string): void {
    markWorkUnusable(this.db, ref, reason);
  }

  recordArchived(ref: StartedWork, reason: string | null): void {
    recordWorkArchived(this.db, ref, reason);
  }
}

export const workStartedSessionReads = defineRepositoryOp(
  'work.startedSessionReads',
  'read',
  WorkStartedSessionReads,
  [
    'startedWork',
    'startedByUs',
    'archiveInputSince',
    'trustedWorker',
    'outputJob',
    'linkedClaudeSession',
    'attachedClaudeLinks',
    'openClaudeCard',
    'slotWorkers',
    'startedIdentity',
    'workerCheckout',
    'startedFolders',
    'reusableWorkers',
    'todoRoles',
    'workerPreparations',
    'exclusiveWorkspace',
  ],
  ['startedWork', 'reusableWorkers']
);

export const workStartedSessionWrites = defineRepositoryOp(
  'work.startedSessionWrites',
  'write',
  WorkStartedSessionWrites,
  ['recordStarted', 'markUnusable', 'recordArchived']
);

export function readReleaseState(db: BunDatabase, ref: StartedWork) {
  const row = db
    .prepare(
      "SELECT released_at, archived_at FROM work_started_sessions WHERE adapter = ? AND id = ? AND kind = 'worker'"
    )
    .get(ref.adapter, ref.id) as {
    released_at: number | null;
    archived_at: number | null;
  } | null;
  return { owned: !!row, released: row?.released_at != null, archivedAt: row?.archived_at ?? null };
}

export function readReleaseReuseRow(db: BunDatabase, todoId: string) {
  return db
    .prepare(
      `SELECT a.status = 'open' AS matterOpen, a.project_id AS projectId,
           EXISTS (SELECT 1 FROM neo_todo_sessions o
             LEFT JOIN work_started_sessions w ON w.adapter = json_extract(o.ref, '$.adapter')
               AND w.id = json_extract(o.ref, '$.id') AND w.kind = 'worker' AND w.released_at IS NULL
             WHERE json_extract(o.ref, '$.adapter') = json_extract(s.ref, '$.adapter')
               AND json_extract(o.ref, '$.id') = json_extract(s.ref, '$.id')
               AND json_extract(o.ref, '$.daemon') IS json_extract(s.ref, '$.daemon')
               AND (w.id IS NOT NULL OR json_extract(o.ref, '$.daemon') IS NOT NULL)
               AND json_extract(o.target, '$.place.folder') IS NOT NULL) AS hasFolder
         FROM neo_todo_sessions s JOIN neo_todos t ON t.id = s.todo_id
         JOIN neo_matters a ON a.id = t.matter_id
         WHERE s.todo_id = ?`
    )
    .get(todoId) as { matterOpen: number; projectId: string | null; hasFolder: number } | null;
}

export function readWorkerOwnershipRows(db: BunDatabase) {
  return db
    .prepare(
      `SELECT adapter, id, started_at AS startedAt, claimed_by AS claimedBy, released_at AS releasedAt, kind AS role FROM work_started_sessions ORDER BY adapter, id`
    )
    .all();
}

export function markReviewedWorkers(db: BunDatabase, refs: StartedWork[]): void {
  const update = db.prepare(
    "UPDATE work_started_sessions SET kind = 'worker' WHERE adapter = ? AND id = ? AND (kind IS NULL OR kind = '') AND released_at IS NULL AND claimed_by IS NULL"
  );
  for (const ref of refs) update.run(ref.adapter, ref.id);
}

export function readSendRecord(db: BunDatabase, ref: StartedWork) {
  return db
    .prepare(`SELECT machine, folder, provider, model, effort, preparation,
      released_at AS releasedAt FROM work_started_sessions
      WHERE adapter = ? AND id = ? AND kind = 'worker'`)
    .get(ref.adapter, ref.id) as {
    machine: string | null;
    folder: string | null;
    provider: string | null;
    model: string | null;
    effort: string | null;
    preparation: string | null;
    releasedAt: number | null;
  } | null;
}

export function readCleanWorkerRecord(
  db: BunDatabase,
  todoId: string,
  matterId: string,
  ref: StartedWork & { daemon?: string }
) {
  const record = ref.daemon ? null : readSendRecord(db, ref);
  const role =
    !ref.daemon &&
    db
      .prepare('SELECT 1 FROM neo_todo_roles WHERE todo_id = ? AND adapter = ? AND id = ? LIMIT 1')
      .get(todoId, ref.adapter, ref.id);
  const sameMatter = db
    .prepare(`SELECT 1 FROM neo_todo_sessions s JOIN neo_todos t ON t.id = s.todo_id
      WHERE t.matter_id = ? AND t.id <> ? AND json_extract(s.ref, '$.adapter') = ?
      AND json_extract(s.ref, '$.id') = ? AND json_extract(s.ref, '$.daemon') IS ? LIMIT 1`)
    .get(matterId, todoId, ref.adapter, ref.id, ref.daemon ?? null);
  return { record, role, sameMatter };
}

export function readSameMatterWorkers(
  db: BunDatabase,
  matterId: string,
  todoId: string,
  adapter: string,
  daemon?: string
): { id: string }[] {
  return db
    .prepare(`SELECT json_extract(s.ref, '$.id') AS id,
      MAX(MAX(t.created_at, COALESCE(t.started_at, s.started_at, t.created_at))) AS usedAt
    FROM neo_todo_sessions s JOIN neo_todos t ON t.id = s.todo_id
    LEFT JOIN work_started_sessions w ON ?4 IS NULL AND w.adapter = json_extract(s.ref, '$.adapter')
      AND w.id = json_extract(s.ref, '$.id') AND w.kind = 'worker'
    WHERE t.matter_id = ?1 AND t.id <> ?2 AND json_extract(s.ref, '$.adapter') = ?3
      AND json_extract(s.ref, '$.daemon') IS ?4
      AND (?4 IS NOT NULL OR (w.id IS NOT NULL AND w.released_at IS NULL
        AND (w.unusable_at IS NULL OR w.unusable_at <= ?5)))
      AND (?4 IS NULL OR json_array(?3, json_extract(s.ref, '$.id'), ?4) NOT IN (${liveWorkers}))
    GROUP BY json_extract(s.ref, '$.id') ORDER BY usedAt DESC`)
    .all(matterId, todoId, adapter, daemon ?? null, Date.now() - UNUSABLE_FOR_MS) as {
    id: string;
  }[];
}
