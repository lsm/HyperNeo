import type { NeoDesktopApp } from '@hyperneo/shared/types/neo-ask';
import { defineDbOp } from '../../storage/db-gateway/db-op.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import type { DesktopPayment } from './call-audit.ts';
import { desktopTaskGrant } from './app-scope.ts';

export type DesktopTodoRow = {
  worker: string;
  id: string;
  title: string;
  named: string | null;
  matter?: string;
  apps?: string | null;
  askApps?: string | null;
  ownerSession?: string;
  open?: number;
  active: number;
  finished?: number;
  doing?: number;
};

export function readDesktopTodos(
  db: Pick<Database, 'prepare'>,
  worker?: string,
  includeActive = worker === undefined
) {
  return db
    .prepare(
      `SELECT * FROM (SELECT json_extract(s.ref, '$.id') AS worker, t.id, t.matter_id AS matter, t.title, t.named, t.desktop_apps AS apps,
        a.desktop_apps AS askApps, a.session_id AS ownerSession,
        (a.status = 'open' AND t.state IN ('todo', 'doing', 'blocked')) AS open,
        (t.state IN ('todo', 'doing', 'blocked') AND t.approved_at IS NOT NULL AND a.status = 'open') AS active,
        (t.state IN ('done', 'removed')) AS finished,
        (t.state = 'doing') AS doing
      FROM neo_todo_sessions s CROSS JOIN neo_todos t ON t.id = s.todo_id
        JOIN neo_matters a ON a.id = t.matter_id
      WHERE json_extract(s.ref, '$.daemon') IS NULL AND s.todo_id IN (
        SELECT todo_id FROM neo_todo_sessions WHERE json_extract(ref, '$.id') = ?1
        UNION SELECT id FROM neo_todos
          WHERE ?2 AND state IN ('todo', 'doing', 'blocked') AND approved_at IS NOT NULL))
      WHERE worker IS NOT NULL AND (worker = ?1 OR (?2 AND active))`
    )
    .all(worker ?? null, Number(includeActive)) as DesktopTodoRow[];
}

export const desktopApps = (row: DesktopTodoRow): string[] =>
  (JSON.parse(row.apps ?? '[]') as NeoDesktopApp[]).map((app) => app.bundleId);

export const desktopPayment = (
  row: DesktopTodoRow | undefined,
  record: DesktopPayment['record']
): DesktopPayment | undefined =>
  row?.matter
    ? {
        matter: row.matter,
        seen: (JSON.parse(row.askApps ?? '[]') as NeoDesktopApp[])
          .filter((app) => app.paymentSeen)
          .map((app) => app.bundleId),
        record,
      }
    : undefined;

export const desktopRowTaskGrant = (row: DesktopTodoRow | undefined) =>
  row && desktopTaskGrant(JSON.parse(row.askApps ?? '[]') as NeoDesktopApp[]);

export function desktopConsent(row: DesktopTodoRow) {
  const requested = desktopApps(row);
  if (!requested.length || JSON.parse(row.named ?? '{}').desktopControl === false)
    return 'desktop_not_enabled';
  const approved = JSON.parse(row.askApps ?? '[]') as NeoDesktopApp[];
  const own = JSON.parse(row.apps ?? '[]') as NeoDesktopApp[];
  const scope = requested.map((id) => {
    const bundleId = id.toLowerCase();
    const named = (app: NeoDesktopApp) => app.bundleId.toLowerCase() === bundleId;
    const seen = (app: NeoDesktopApp) => named(app) && app.seen === 'all';
    return approved.find(seen) ?? own.find(seen) ?? approved.find(named);
  });
  if (scope.some((app) => !app)) return 'desktop_not_enabled';
  if (scope.some((app) => app?.seen !== 'all')) return 'desktop_consent_outdated';
  return null;
}

export const desktopAllowedRow = (row: DesktopTodoRow) => desktopConsent(row) === null;

export const desktopTodosRead = defineDbOp<
  { worker?: string; includeActive?: boolean },
  DesktopTodoRow[]
>({
  name: 'desktop.todosRead',
  mode: 'read',
  run: (db, { worker, includeActive }) => readDesktopTodos(db, worker, includeActive),
});

export const liveDesktopTodos = (
  rows: readonly DesktopTodoRow[],
  getSession: (id: string) => { status?: string } | null
) =>
  rows
    .filter(
      (row) =>
        row.active &&
        desktopAllowedRow(row) &&
        ['active', 'paused'].includes(getSession(row.worker)?.status ?? '')
    )
    .map((row) => row.id);

export function desktopAllowed(rows: readonly DesktopTodoRow[], worker: string) {
  const own = rows.filter((row) => row.worker === worker && row.active);
  const doing = own.filter((row) => row.doing);
  const candidates = doing.length ? doing : own.filter(desktopAllowedRow);
  return candidates.length === 1 && desktopAllowedRow(candidates[0]) ? candidates[0] : null;
}

export function todoWorkerReportRow(db: Pick<Database, 'prepare'>, worker: string) {
  return selectTodoWorkerReportRow(readDesktopTodos(db, worker));
}

function selectTodoWorkerReportRow(rows: DesktopTodoRow[]) {
  const active = rows.filter((row) => row.active);
  const doing = active.filter((row) => row.doing);
  const candidates = doing.length ? doing : active;
  return candidates.length === 1 ? candidates[0] : undefined;
}

export function todoWorkerReportTarget(db: Pick<Database, 'prepare'>, worker: string) {
  return selectTodoWorkerReportTarget(readDesktopTodos(db, worker));
}

export function selectTodoWorkerReportTarget(rows: DesktopTodoRow[]) {
  const target = selectTodoWorkerReportRow(rows);
  return target?.ownerSession ? { to: target.ownerSession, todoId: target.id } : undefined;
}
