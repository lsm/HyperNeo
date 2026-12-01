import { workerIdentity } from '@hyperneo/shared/types/worker-identity';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import { defineDbOp } from '../../storage/db-gateway/db-op.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import { sessionWorkerRef } from '../neo/worker-identity.ts';
import { defineOperation } from '../operations/registry.ts';
import { WorkerIdentitySchema } from './worker-identity-schema.ts';
import { WorkRefSchema, type WorkRef } from './types.ts';
import { WORKER_REPORT_KINDS } from '@hyperneo/shared/types/worker-report';

export const ACTIVITY_TEXT_CHARS = 280;
const SOURCES = ['deliveries', 'messages', 'sessions'] as const;
type Source = (typeof SOURCES)[number];
type Positions = Record<Source, number>;
type Position = Positions & { after?: [string, string] };

const PositionSchema = z.object({
  deliveries: z.number().int().nonnegative(),
  messages: z.number().int().nonnegative(),
  sessions: z.number().int().nonnegative(),
  after: z.tuple([z.string(), z.string()]).optional(),
});

export function encodeActivityCursor(position: Position): string {
  return Buffer.from(JSON.stringify(position)).toString('base64url');
}

export function decodeActivityCursor(cursor: string): Position | null {
  try {
    const parsed = PositionSchema.safeParse(
      JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const ActivityInputSchema = z.object({
  cursor: z
    .string()
    .refine((cursor) => decodeActivityCursor(cursor) !== null, 'Unknown work activity cursor.')
    .optional()
    .describe('The cursor or next of a previous reply. Omit it to read a snapshot.'),
  limit: z.number().int().min(1).max(500).default(100),
});

const WorkStateEventSchema = z.object({
  kind: z.literal('work.state'),
  at: z.number(),
  ref: WorkRefSchema,
  status: z.string(),
  archived: z.boolean(),
  title: z.string(),
  lastActivityAt: z.number(),
  worker: WorkerIdentitySchema.optional(),
});

const WorkMessageEventSchema = z.object({
  kind: z.literal('work.message'),
  at: z.number(),
  ref: WorkRefSchema,
  from: z.union([z.string(), WorkRefSchema]),
  to: z.union([z.string(), WorkRefSchema]),
  fromName: z.string().nullable(),
  toName: z.string().nullable(),
  reportKind: z.enum(WORKER_REPORT_KINDS).optional(),
  queued: z.literal(true).optional(),
  text: z.string(),
});

const ActivityResultSchema = z.object({
  events: z.array(z.union([WorkStateEventSchema, WorkMessageEventSchema])),
  cursor: z.string(),
  snapshot: z.literal(true).optional(),
  next: z.string().optional(),
});

type ActivityInput = z.infer<typeof ActivityInputSchema>;
type ActivityResult = z.infer<typeof ActivityResultSchema>;
type ActivityEvent = ActivityResult['events'][number];
type StateRow = {
  seq: number;
  adapter: string;
  id: string;
  name: string;
  status: string;
  archived: number;
  lastActivityAt: number;
  updatedAt: number;
};
type MessageRow = {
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
type DeliveryRow = {
  seq: number;
  originSessionId: string;
  message: string;
  outcome: string;
  observedAt: number;
  toName: string | null;
};
type ActivityRows = {
  baseline?: Positions;
  sessions: StateRow[];
  messages: MessageRow[];
  deliveries: DeliveryRow[];
};

const STATE_COLUMNS = `change_seq AS seq, adapter, id, name, status, archived,
  last_activity_at AS lastActivityAt, updated_at AS updatedAt FROM work_sessions`;

export const readWorkActivityRows = defineDbOp({
  name: 'work.activity.rows',
  mode: 'read',
  run: (db: Database, { position, limit }: { position: Position | null; limit: number }) => {
    if (!position || position.after) {
      const baseline =
        position ??
        (db
          .prepare(`SELECT
            (SELECT COALESCE(MAX(change_seq), 0) FROM work_delivery_inputs) AS deliveries,
            (SELECT COALESCE(MAX(sequence), 0) FROM neo_session_messages) AS messages,
            (SELECT COALESCE(MAX(change_seq), 0) FROM work_sessions) AS sessions`)
          .get() as Positions);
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
        },
        sessions,
        messages: [],
        deliveries: [],
      } satisfies ActivityRows;
    }
    return {
      sessions: db
        .prepare(`SELECT ${STATE_COLUMNS} WHERE change_seq > ? ORDER BY change_seq LIMIT ?`)
        .all(position.sessions, limit) as StateRow[],
      messages: db
        .prepare(`SELECT sequence AS seq, from_session AS fromSession, from_name AS fromName,
            to_session AS toSession, to_name AS toName, text, created_at AS createdAt,
            report_kind AS reportKind,
            CASE WHEN from_session IN (SELECT session_id FROM neo_session_bindings WHERE kind = 'neo')
              THEN to_session ELSE from_session END AS peer
          FROM neo_session_messages WHERE sequence > ? AND kind = 'session'
          ORDER BY sequence LIMIT ?`)
        .all(position.messages, limit) as MessageRow[],
      deliveries: db
        .prepare(`SELECT d.change_seq AS seq, d.origin_session_id AS originSessionId, d.message,
            d.outcome, d.observed_at AS observedAt, w.name AS toName
          FROM work_delivery_inputs d LEFT JOIN work_sessions w
            ON w.adapter = json_extract(d.outcome, '$.ref.adapter')
            AND w.id = json_extract(d.outcome, '$.ref.id')
          WHERE d.change_seq > ? ORDER BY d.change_seq LIMIT ?`)
        .all(position.deliveries, limit) as DeliveryRow[],
    } satisfies ActivityRows;
  },
});

export function cutActivityText(text: string): string {
  const chars = [...text];
  return chars.length > ACTIVITY_TEXT_CHARS ? chars.slice(0, ACTIVITY_TEXT_CHARS).join('') : text;
}

function stateEvent(row: StateRow): ActivityEvent {
  const ref = { adapter: row.adapter, id: row.id };
  return {
    kind: 'work.state',
    at: row.updatedAt,
    ref,
    status: row.status,
    archived: row.archived === 1,
    title: row.name,
    lastActivityAt: row.lastActivityAt,
    worker: workerIdentity(ref, row.name),
  };
}

function messageEvent(row: MessageRow): ActivityEvent {
  return {
    kind: 'work.message',
    at: Date.parse(row.createdAt),
    ref: sessionWorkerRef(row.peer, false),
    from: row.fromSession,
    to: row.toSession,
    fromName: row.fromName,
    toName: row.toName,
    ...(row.reportKind ? { reportKind: row.reportKind } : {}),
    text: cutActivityText(row.text),
  };
}

function deliveryEvent(row: DeliveryRow): ActivityEvent {
  const outcome = JSON.parse(row.outcome) as { ref: WorkRef; queued?: true };
  return {
    kind: 'work.message',
    at: row.observedAt,
    ref: outcome.ref,
    from: row.originSessionId,
    to: outcome.ref,
    fromName: null,
    toName: row.toName,
    ...(outcome.queued ? { queued: true as const } : {}),
    text: cutActivityText(row.message),
  };
}

export function mergeActivity(
  position: Positions,
  rows: Pick<ActivityRows, Source>,
  limit: number
): { events: ActivityEvent[]; position: Positions } {
  const heads: Record<Source, ActivityEvent[]> = {
    deliveries: rows.deliveries.map(deliveryEvent),
    messages: rows.messages.map(messageEvent),
    sessions: rows.sessions.map(stateEvent),
  };
  const taken: Record<Source, number> = { deliveries: 0, messages: 0, sessions: 0 };
  const next = { ...position };
  const events: ActivityEvent[] = [];
  while (events.length < limit) {
    const source = SOURCES.filter((name) => taken[name] < heads[name].length).reduce<Source | null>(
      (best, name) =>
        best === null || heads[name][taken[name]].at < heads[best][taken[best]].at ? name : best,
      null
    );
    if (source === null) break;
    events.push(heads[source][taken[source]]);
    next[source] = rows[source][taken[source]].seq;
    taken[source] += 1;
  }
  return { events, position: next };
}

export function buildActivityPage(
  position: Position | null,
  rows: ActivityRows,
  limit: number
): ActivityResult {
  if (rows.baseline) {
    const page = rows.sessions.slice(0, limit);
    const last = page.at(-1);
    return {
      events: page.map(stateEvent),
      cursor: encodeActivityCursor(rows.baseline),
      snapshot: true,
      ...(rows.sessions.length > limit && last
        ? { next: encodeActivityCursor({ ...rows.baseline, after: [last.adapter, last.id] }) }
        : {}),
    };
  }
  const from = position as Positions;
  const merged = mergeActivity(from, rows, limit);
  return {
    events: merged.events,
    cursor: encodeActivityCursor({
      deliveries: merged.position.deliveries,
      messages: merged.position.messages,
      sessions: merged.position.sessions,
    }),
  };
}

const runWorkActivityRead = (superpipe({})('work.activity.read') as PipelineAPI)
  .input(['input', 'db'])
  .pipe(
    (input: ActivityInput) => (input.cursor ? decodeActivityCursor(input.cursor) : null),
    'input',
    'position'
  )
  .pipe(
    (position: Position | null, input: ActivityInput, db: Database) =>
      gatewayFor(db).run(readWorkActivityRows, { position, limit: input.limit }),
    ['position', 'input', 'db'],
    'rows'
  )
  .pipe(
    (position: Position | null, rows: ActivityRows, input: ActivityInput) =>
      buildActivityPage(position, rows, input.limit),
    ['position', 'rows', 'input'],
    'result'
  )
  .endAsync('result') as (input: ActivityInput, db: Database) => Promise<ActivityResult>;

export function createWorkActivityReadOperation(db: () => Database) {
  return defineOperation({
    name: 'work.activity.read',
    description:
      'Read work state changes and Neo-worker messages in order. Omit cursor to read a snapshot of every work item: follow next until it is absent, then resume from cursor. Pass the returned cursor to read what happened since.',
    inputSchema: ActivityInputSchema,
    resultSchema: ActivityResultSchema,
    policy: { safetyClass: 'read' },
    execute: (input) => runWorkActivityRead(input, db()),
  });
}
