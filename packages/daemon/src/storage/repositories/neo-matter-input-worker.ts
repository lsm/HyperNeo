import superpipe, { type PipelineAPI } from 'superpipe';
import { readReleaseReuseRow, readSameMatterWorkers } from './work-started-sessions-worker.ts';
import type { Database } from '../sqlite-compat.ts';
import { NeoMatterRepository } from './neo-matter-repository.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import { getNeoPackPreference } from '../../lib/neo/preferences.ts';
import { SESSION_REUSE_VALUES } from '../../lib/neo/session-reuse.ts';
import type { NeoDesktopApp } from '@hyperneo/shared/types/neo-ask';

export function mergeMatterDesktopApps(
  held: readonly NeoDesktopApp[],
  apps: readonly NeoDesktopApp[]
): NeoDesktopApp[] {
  const scope = [...held];
  for (const app of apps)
    if (!scope.some(({ bundleId }) => bundleId === app.bundleId)) scope.push(app);
  return scope;
}

export type NeoMatterInputClaim = {
  sessionId: string;
  messageId: string;
  matterId?: string;
  title: string;
  topic?: string;
  sourcePlan: string | null;
  request: string;
};

export function paymentSeenApps(apps: readonly NeoDesktopApp[], bundles: readonly string[]) {
  const wanted = new Set(bundles.map((bundle) => bundle.toLowerCase()));
  const mark = (app: NeoDesktopApp) => wanted.has(app.bundleId.toLowerCase());
  return apps.some((app) => mark(app) && !app.paymentSeen)
    ? { value: apps.map((app) => (mark(app) ? { ...app, paymentSeen: true as const } : app)) }
    : { reason: 'not_new' };
}

const recordPaymentSeen = (superpipe({})('desktop.recordPaymentSeen') as PipelineAPI)
  .input(['db', 'matter', 'bundles'])
  .pipe(
    (db: Database, matter: string) =>
      JSON.parse(
        (
          db.prepare('SELECT desktop_apps AS apps FROM neo_matters WHERE id = ?').get(matter) as
            | { apps: string | null }
            | undefined
        )?.apps ?? '[]'
      ) as NeoDesktopApp[],
    ['db', 'matter'],
    'apps'
  )
  .pipe(paymentSeenApps, ['apps', 'bundles'], 'result:marked')
  .pipe(
    (db: Database, matter: string, marked: NeoDesktopApp[]) =>
      db
        .prepare('UPDATE neo_matters SET desktop_apps = ? WHERE id = ?')
        .run(JSON.stringify(marked), matter),
    ['db', 'matter', 'marked'],
    'written'
  )
  .end('marked') as (
  db: Database,
  matter: string,
  bundles: readonly string[]
) => NeoDesktopApp[] | string;

function sessionReuseFacts(
  db: Database,
  adapter: string,
  todoId: string,
  sessionId: string,
  daemon?: string
) {
  const row = db
    .prepare(`SELECT a.id AS matterId, a.project_id AS projectId
    FROM neo_todos t JOIN neo_matters a ON a.id = t.matter_id
    WHERE t.id = ? AND a.session_id = ? AND a.status = 'open'`)
    .get(todoId, sessionId) as { matterId: string; projectId: string | null } | null;
  if (!row) return null;
  const scope = row.projectId
    ? { kind: 'project' as const, key: row.projectId }
    : { kind: 'global' as const, key: '' };
  const saved = getNeoPackPreference(db, 'core', scope, 'sessionReuse');
  const mode = SESSION_REUSE_VALUES.find((value) => value === saved?.value) ?? 'long_lived';
  const workers = readSameMatterWorkers(db, row.matterId, todoId, adapter, daemon);
  return { ...row, scope, saved: !!saved, mode, sameMatter: workers.map(({ id }) => id) };
}

export function readOtherReleases(
  db: Database,
  ref: { adapter: string; id: string; daemon?: string },
  todoId: string
): unknown[] {
  return (
    db
      .prepare(
        `SELECT f.value_json AS released FROM neo_todo_sessions s
           JOIN pack_facts f ON f.todo_id = s.todo_id AND f.pack = 'core' AND f.key = 'released'
          WHERE json_extract(s.ref, '$.adapter') = ? AND json_extract(s.ref, '$.id') = ?
            AND json_extract(s.ref, '$.daemon') IS ? AND s.todo_id != ?`
      )
      .all(ref.adapter, ref.id, ref.daemon ?? null, todoId) as { released: string }[]
  ).map((row) => JSON.parse(row.released));
}

export function releaseReuseFacts(
  db: Database,
  todoId: string
): {
  mode: (typeof SESSION_REUSE_VALUES)[number];
  matterOpen: boolean;
  hasFolder: boolean;
} | null {
  const row = readReleaseReuseRow(db, todoId);
  if (!row) return null;
  const scope = row.projectId
    ? { kind: 'project' as const, key: row.projectId }
    : { kind: 'global' as const, key: '' };
  const saved = getNeoPackPreference(db, 'core', scope, 'sessionReuse')?.value;
  return {
    mode: SESSION_REUSE_VALUES.find((value) => value === saved) ?? 'long_lived',
    matterOpen: row.matterOpen === 1,
    hasFolder: row.hasFolder === 1,
  };
}

export type SessionReuseFacts = NonNullable<ReturnType<typeof sessionReuseFacts>>;

class NeoMatterInputs {
  constructor(private readonly db: Database) {}

  sessionReuseFacts(adapter: string, todoId: string, sessionId: string, daemon?: string) {
    return sessionReuseFacts(this.db, adapter, todoId, sessionId, daemon);
  }

  sessionReuseQuestionState(prefix: string) {
    return (
      (
        this.db
          .prepare(`SELECT q.state FROM neo_pack_preference_proposals p
      JOIN neo_questions q ON q.id = p.question_id
      WHERE substr(p.request_id, 1, length(?)) = ?
      ORDER BY q.created_at DESC, q.rowid DESC LIMIT 1`)
          .get(prefix, prefix) as { state: string } | null
      )?.state ?? null
    );
  }

  latestHumanContent() {
    return (
      (
        this.db
          .prepare(`SELECT payload_json AS payload FROM neo_conversation_asks
      ORDER BY sequence DESC LIMIT 1`)
          .get() as { payload: string } | null
      )?.payload ?? null
    );
  }

  matterOwner(sessionId: string, messageId: string): string | null {
    const row = this.db
      .prepare(`SELECT matter_id AS matterId FROM neo_ask_inputs
        WHERE session_id = ? AND message_id = ?
        AND matter_id IN (SELECT id FROM neo_matters WHERE status = 'open')`)
      .get(sessionId, messageId) as { matterId: string } | null;
    return row?.matterId ?? null;
  }

  findMatterByOrigin(sessionId: string, originMessageId: string) {
    const row = this.db
      .prepare(
        'SELECT id FROM neo_matters WHERE session_id = ? AND origin_message_id = ? ORDER BY created_at, id LIMIT 1'
      )
      .get(sessionId, originMessageId) as { id: string } | null;
    return new NeoMatterRepository(this.db).getMatter(row?.id);
  }

  claimNeoInputMatter(input: NeoMatterInputClaim): string | { reason: string } {
    const store = new NeoMatterRepository(this.db);
    const owner =
      store.findMatter(input.sessionId, input.messageId, null)?.id ??
      this.matterOwner(input.sessionId, input.messageId);
    if (owner) return owner;
    const target = input.matterId ? store.getMatter(input.matterId) : null;
    if (input.matterId && target?.sessionId !== input.sessionId)
      return { reason: 'not_owned: this ask is unknown or belongs to another session.' };
    if (input.matterId && target?.status !== 'open')
      return { reason: 'ask_settled: this ask is no longer open. Omit askId to open a new card.' };
    const now = Date.now();
    const matterId =
      input.matterId ??
      store.openMatter({
        id: crypto.randomUUID(),
        projectId: null,
        sessionId: input.sessionId,
        originMessageId: input.messageId,
        title: input.title,
        topic: input.topic ?? null,
        request: input.request,
        sourcePlan: input.sourcePlan,
        createdAt: now,
      }).id;
    this.db
      .prepare(`INSERT INTO neo_ask_inputs (session_id, message_id, matter_id, bound_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(session_id, message_id) DO UPDATE
        SET matter_id = excluded.matter_id, bound_at = excluded.bound_at`)
      .run(input.sessionId, input.messageId, matterId, now);
    return matterId;
  }

  addMatterDesktopApps(id: string, apps: readonly NeoDesktopApp[], now: number): boolean {
    const ask = new NeoMatterRepository(this.db).getMatter(id);
    if (!ask || ask.status !== 'open') return false;
    const scope = mergeMatterDesktopApps(ask.desktopApps ?? [], apps);
    this.db
      .prepare(
        "UPDATE neo_matters SET desktop_apps = ?, updated_at = ? WHERE id = ? AND status = 'open'"
      )
      .run(JSON.stringify(scope), now, id);
    return true;
  }

  markMatterPaymentSeen(id: string, bundles: readonly string[]) {
    return recordPaymentSeen(this.db, id, bundles);
  }
}

export const neoMatterInputReads = defineRepositoryOp(
  'neo.matterInputs.read',
  'read',
  NeoMatterInputs,
  [
    'matterOwner',
    'findMatterByOrigin',
    'sessionReuseFacts',
    'sessionReuseQuestionState',
    'latestHumanContent',
  ]
);
export const neoMatterInputWrites = defineRepositoryOp(
  'neo.matterInputs.write',
  'write',
  NeoMatterInputs,
  ['claimNeoInputMatter', 'addMatterDesktopApps', 'markMatterPaymentSeen']
);
