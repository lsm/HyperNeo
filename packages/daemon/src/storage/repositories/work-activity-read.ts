import type { WORKER_REPORT_KINDS } from '@hyperneo/shared/types/worker-report';
import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import type { ACTIVITY_MARK_KINDS } from './activity-marks-worker.ts';

export type ActivitySource = 'deliveries' | 'marks' | 'messages' | 'sessions';
export type ActivityPositions = Record<ActivitySource, number>;
export type ActivityPosition = ActivityPositions & { after?: [string, string] };

export type StateRow = {
  seq: number;
  adapter: string;
  id: string;
  name: string;
  status: string;
  archived: number;
  lastActivityAt: number;
  updatedAt: number;
};
export type MessageRow = {
  seq: number;
  fromSession: string;
  fromName: string | null;
  toSession: string;
  toName: string | null;
  peer: string;
  text: string;
  createdAt: string;
  reportKind: (typeof WORKER_REPORT_KINDS)[number] | null;
};
export type DeliveryRow = {
  seq: number;
  originSessionId: string;
  message: string;
  outcome: string;
  ref: string;
  observedAt: number;
  toName: string | null;
};
export type MarkRow = {
  seq: number;
  kind: (typeof ACTIVITY_MARK_KINDS)[number];
  key: string;
  owner: string | null;
  at: number;
};
export type ActivityRows = {
  baseline?: ActivityPositions;
  sessions: StateRow[];
  messages: MessageRow[];
  deliveries: DeliveryRow[];
  marks?: MarkRow[];
};

const STATE_COLUMNS = `change_seq AS seq, adapter, id, name, status, archived,
  last_activity_at AS lastActivityAt, updated_at AS updatedAt FROM work_sessions`;

export const readWorkActivityRows = defineDbOp({
  name: 'work.activity.rows',
  mode: 'read',
  run: (
    db: Database,
    {
      position,
      limit,
      marks,
    }: { position: ActivityPosition | null; limit: number; marks?: boolean }
  ) => {
    if (!position || position.after) {
      const baseline =
        position ??
        (db
          .prepare(`SELECT
            (SELECT COALESCE(MAX(change_seq), 0) FROM work_delivery_inputs) AS deliveries,
            (SELECT COALESCE(MAX(sequence), 0) FROM neo_session_messages) AS messages,
            (SELECT COALESCE(MAX(change_seq), 0) FROM work_sessions) AS sessions,
            CASE WHEN ? THEN (SELECT COALESCE(MAX(change_seq), 0) FROM activity_marks)
              ELSE 0 END AS marks`)
          .get(marks ? 1 : 0) as ActivityPositions);
      const [adapter, id] = position?.after ?? ['', ''];
      const sessions = db
        .prepare(
          `SELECT ${STATE_COLUMNS} WHERE (adapter, id) > (?, ?) ORDER BY adapter, id LIMIT ?`
        )
        .all(adapter, id, limit + 1) as StateRow[];
      return {
        baseline: {
          deliveries: baseline.deliveries,
          messages: baseline.messages,
          sessions: baseline.sessions,
          marks: baseline.marks,
        },
        sessions,
        messages: [],
        deliveries: [],
        ...(marks ? { marks: [] } : {}),
      } satisfies ActivityRows;
    }
    const fetchLimit = limit + Number(Boolean(marks));
    return {
      sessions: db
        .prepare(`SELECT ${STATE_COLUMNS} WHERE change_seq > ? ORDER BY change_seq LIMIT ?`)
        .all(position.sessions, fetchLimit) as StateRow[],
      messages: db
        .prepare(`SELECT sequence AS seq, from_session AS fromSession, from_name AS fromName,
            to_session AS toSession, to_name AS toName, text, created_at AS createdAt,
            report_kind AS reportKind,
            CASE WHEN from_session IN (SELECT session_id FROM neo_session_bindings WHERE kind = 'neo')
              THEN to_session ELSE from_session END AS peer
          FROM neo_session_messages WHERE sequence > ? AND kind = 'session'
          ORDER BY sequence LIMIT ?`)
        .all(position.messages, fetchLimit) as MessageRow[],
      deliveries: db
        .prepare(`SELECT d.change_seq AS seq, d.origin_session_id AS originSessionId, d.message,
            d.outcome, d.observed_at AS observedAt, w.name AS toName, d.ref
          FROM (SELECT *, COALESCE(json_extract(outcome, '$.ref'), json_extract(target, '$.ref')) AS ref
            FROM work_delivery_inputs) d LEFT JOIN work_sessions w
            ON w.adapter = json_extract(d.ref, '$.adapter') AND w.id = json_extract(d.ref, '$.id')
          WHERE d.change_seq > ? ORDER BY d.change_seq LIMIT ?`)
        .all(position.deliveries, fetchLimit) as DeliveryRow[],
      ...(marks
        ? {
            marks: db
              .prepare(`SELECT change_seq AS seq, kind, key, owner, at FROM activity_marks
              WHERE change_seq > ? ORDER BY change_seq LIMIT ?`)
              .all(position.marks, fetchLimit) as MarkRow[],
          }
        : {}),
    } satisfies ActivityRows;
  },
});
