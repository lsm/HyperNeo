import { workerIdentity } from '@hyperneo/shared/types/worker-identity';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import { ACTIVITY_MARK_KINDS } from '../../storage/repositories/activity-marks-worker.ts';
import type { ReactiveDatabase, TableChangeEvent } from '../../storage/reactive-database.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import { Logger } from '../logger.ts';
import { sessionWorkerRef } from '../neo/worker-identity.ts';
import { defineOperation } from '../operations/registry.ts';
import { WorkerIdentitySchema } from './worker-identity-schema.ts';
import { WorkRefSchema, type WorkRef } from './types.ts';
import { WORKER_REPORT_KINDS } from '@hyperneo/shared/types/worker-report';
import {
  readWorkActivityRows,
  type ActivityPosition as Position,
  type ActivityPositions as Positions,
  type ActivityRows,
  type ActivitySource as Source,
  type DeliveryRow,
  type MarkRow,
  type MessageRow,
  type StateRow,
} from '../../storage/repositories/work-activity-read.ts';

const logger = new Logger('work-activity');
export const ACTIVITY_TEXT_CHARS = 280;
export const WORK_ACTIVITY_CHANNEL = 'work.activity';
const PUBLISH_LIMIT = 100;
const ACTIVITY_TABLES = [
  'work_sessions',
  'neo_session_messages',
  'work_delivery_inputs',
  'activity_marks',
];
const SOURCES: readonly Source[] = ['deliveries', 'marks', 'messages', 'sessions'];

const PositionSchema = z.object({
  deliveries: z.number().int().nonnegative(),
  messages: z.number().int().nonnegative(),
  sessions: z.number().int().nonnegative(),
  marks: z.number().int().nonnegative().default(0),
  after: z.tuple([z.string(), z.string()]).optional(),
});

export function encodeActivityCursor({ marks, ...position }: Position): string {
  return Buffer.from(JSON.stringify(marks ? { ...position, marks } : position)).toString(
    'base64url'
  );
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
  marks: z.boolean().optional().describe('Include desktop, goal and schedule change marks.'),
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
  undelivered: z
    .literal(true)
    .optional()
    .describe(
      'An earlier event reported this message as queued. It has left the queue without a confirmed delivery.'
    ),
  text: z.string(),
});

const MarkEventSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('desktop.changed'), at: z.number(), worker: z.string() }),
  z.object({ kind: z.literal('goal.changed'), at: z.number(), goalId: z.string() }),
  z.object({
    kind: z.literal('schedule.changed'),
    at: z.number(),
    scheduleId: z.string(),
    ownerSessionId: z.string().optional(),
    target: WorkRefSchema,
  }),
]);

const ActivityResultSchema = z.object({
  events: z.array(z.union([WorkStateEventSchema, WorkMessageEventSchema])),
  cursor: z.string(),
  snapshot: z.literal(true).optional(),
  next: z.string().optional(),
  marks: z.array(MarkEventSchema).optional(),
  markKinds: z.array(z.enum(ACTIVITY_MARK_KINDS)).optional(),
  more: z.boolean().optional(),
});

export const WorkActivityEventSchema = z.object({
  events: ActivityResultSchema.shape.events,
  cursor: z.string(),
  from: z.string(),
  marks: ActivityResultSchema.shape.marks,
  more: ActivityResultSchema.shape.more,
});

type WorkActivityEvent = z.infer<typeof WorkActivityEventSchema>;
type ActivityInput = z.infer<typeof ActivityInputSchema>;
type ActivityResult = z.infer<typeof ActivityResultSchema>;
type ActivityEvent = ActivityResult['events'][number];
type MarkEvent = z.infer<typeof MarkEventSchema>;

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
  const outcome = JSON.parse(row.outcome) as { failure?: string; queued?: true };
  const ref = JSON.parse(row.ref) as WorkRef;
  return {
    kind: 'work.message',
    at: row.observedAt,
    ref,
    from: row.originSessionId,
    to: ref,
    fromName: null,
    toName: row.toName,
    ...(outcome.queued ? { queued: true as const } : {}),
    ...(outcome.failure ? { undelivered: true as const } : {}),
    text: cutActivityText(row.message),
  };
}

const ScheduleMarkOwner = WorkRefSchema.extend({ ownerSessionId: z.string().optional() });

function markEvent({ kind, key, owner, at }: MarkRow): MarkEvent {
  switch (kind) {
    case 'desktop':
      return { kind: 'desktop.changed', at, worker: key };
    case 'goal':
      return { kind: 'goal.changed', at, goalId: key };
    case 'schedule': {
      const { ownerSessionId, ...target } = ScheduleMarkOwner.parse(JSON.parse(owner as string));
      return {
        kind: 'schedule.changed',
        at,
        scheduleId: key,
        target,
        ...(ownerSessionId && { ownerSessionId }),
      };
    }
  }
}

export function mergeActivity(
  position: Positions,
  rows: Pick<ActivityRows, Source>,
  limit: number
) {
  const sourceRows = { ...rows, marks: rows.marks ?? [] };
  const heads: Record<Source, (ActivityEvent | MarkEvent)[]> = {
    deliveries: rows.deliveries.map(deliveryEvent),
    messages: rows.messages.map(messageEvent),
    sessions: rows.sessions.map(stateEvent),
    marks: sourceRows.marks.map(markEvent),
  };
  const taken: Record<Source, number> = { deliveries: 0, messages: 0, sessions: 0, marks: 0 };
  const next = { ...position };
  const events: ActivityEvent[] = [];
  const marks: MarkEvent[] = [];
  const hasMore = (name: Source) => taken[name] < heads[name].length;
  while (events.length + marks.length < limit) {
    const source = SOURCES.filter(hasMore).reduce<Source | null>(
      (best, name) =>
        best === null || heads[name][taken[name]].at < heads[best][taken[best]].at ? name : best,
      null
    );
    if (source === null) break;
    const event = heads[source][taken[source]];
    if (event.kind === 'work.state' || event.kind === 'work.message') events.push(event);
    else marks.push(event);
    next[source] = sourceRows[source][taken[source]].seq;
    taken[source] += 1;
  }
  return { events, marks, position: next, more: SOURCES.some(hasMore) };
}

const SUPPORTED_MARK_KINDS = [
  'desktop',
  'goal',
  'schedule',
] as const satisfies readonly (typeof ACTIVITY_MARK_KINDS)[number][];

export function buildActivityPage(
  position: Position | null,
  rows: ActivityRows,
  limit: number
): ActivityResult {
  if (rows.baseline) {
    const page = rows.sessions.slice(0, limit);
    const last = page.at(-1);
    const more = rows.sessions.length > limit;
    return {
      events: page.map(stateEvent),
      cursor: encodeActivityCursor(rows.baseline),
      snapshot: true,
      ...(rows.marks ? { marks: [], markKinds: [...SUPPORTED_MARK_KINDS], more } : {}),
      ...(more && last
        ? { next: encodeActivityCursor({ ...rows.baseline, after: [last.adapter, last.id] }) }
        : {}),
    };
  }
  const { after: _after, ...from } = position as Position;
  const merged = mergeActivity(from, rows, limit);
  return {
    events: merged.events,
    cursor: encodeActivityCursor(merged.position),
    ...(rows.marks
      ? { marks: merged.marks, markKinds: [...SUPPORTED_MARK_KINDS], more: merged.more }
      : {}),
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
      gatewayFor(db).run(readWorkActivityRows, {
        position,
        limit: input.limit,
        marks: input.marks,
      }),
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

const runWorkActivityPublish = (superpipe({})('work.activity.publish') as PipelineAPI)
  .input(['from', 'db', 'emit'])
  .pipe((from: string) => decodeActivityCursor(from), 'from', 'position')
  .pipe(
    (position: Position, db: Database) =>
      gatewayFor(db).run(readWorkActivityRows, { position, limit: PUBLISH_LIMIT, marks: true }),
    ['position', 'db'],
    'rows'
  )
  .pipe(
    (position: Position, rows: ActivityRows) => buildActivityPage(position, rows, PUBLISH_LIMIT),
    ['position', 'rows'],
    'page'
  )
  .pipe(
    (page: ActivityResult, from: string, emit: (event: WorkActivityEvent) => void) => {
      const { events, marks, cursor, more } = page;
      if (events.length || marks?.length) emit({ events, marks, cursor, from, more });
      return page;
    },
    ['page', 'from', 'emit'],
    'published'
  )
  .endAsync('published') as (
  from: string,
  db: Database,
  emit: (event: WorkActivityEvent) => void
) => Promise<ActivityResult>;

export function startWorkActivityPublish(
  changes: Pick<ReactiveDatabase, 'on' | 'off'>,
  db: () => Database,
  emit: (event: WorkActivityEvent) => void
): () => Promise<void> {
  let cursor = runWorkActivityRead({ limit: 1, marks: true }, db()).then((page) => page.cursor);
  let running: Promise<void> | undefined;
  let pending = false;
  let closed = false;
  const publish = () => {
    pending = true;
    if (running || closed) return;
    running = (async () => {
      while (pending && !closed) {
        pending = false;
        const page = await runWorkActivityPublish(await cursor, db(), emit);
        cursor = Promise.resolve(page.cursor);
        if (page.more) pending = true;
      }
    })()
      .catch((error) => logger.warn('Work activity publish failed', error))
      .finally(() => {
        running = undefined;
        if (pending && !closed) publish();
      });
  };
  const onChange = (...args: unknown[]) => {
    if ((args[0] as TableChangeEvent).tables.some((table) => ACTIVITY_TABLES.includes(table)))
      publish();
  };
  changes.on('change', onChange);
  return async () => {
    closed = true;
    changes.off('change', onChange);
    await running;
  };
}
