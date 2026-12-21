import type { MessageHub } from '@hyperneo/shared';
import type { WorkerIdentity } from '@hyperneo/shared/types/worker-identity';
import { signal } from '@preact/signals';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { MessageKey } from './i18n/index.ts';
import { invokeOperation } from './operations.ts';

const CHANNEL = 'work.activity';
const LIMIT = 100;
const labels = new Map<string, MessageKey>([
  ['archived', 'worker.activity.archived'],
  ['done', 'worker.activity.idle'],
  ['failed', 'session.toolStatus.failed'],
  ['needs_you', 'goals.group.needs'],
  ['queued', 'worker.activity.queued'],
  ['running', 'session.toolStatus.running'],
  ['stopped', 'goals.status.stopped'],
]);

type LocalRef = Pick<WorkerIdentity, 'adapter' | 'id' | 'daemon'>;
type ActivityEvent =
  | { kind: 'work.state'; ref: LocalRef; status: string; archived: boolean }
  | { kind: 'work.message' };
export type ActivityMarkKind = 'desktop' | 'goal' | 'schedule';
export type ActivityMark = { at: number } & (
  | { kind: 'desktop.changed'; worker: string }
  | { kind: 'goal.changed'; goalId: string }
  | { kind: 'schedule.changed'; scheduleId: string; target: LocalRef; ownerSessionId?: string }
);
type ActivityPage = {
  cursor: string;
  events: ActivityEvent[];
  snapshot?: true;
  next?: string;
  marks?: ActivityMark[];
  markKinds?: ActivityMarkKind[];
  more?: boolean;
};
type PublishedActivity = ActivityPage & { from: string };
export type WorkerActivity = ReadonlyMap<string, MessageKey>;

type ActivityNotice =
  | { kind: 'marks'; marks: readonly ActivityMark[] }
  | { kind: 'snapshot' | 'reconnect' | 'neo.changed' };

const listeners = new Set<(notice: ActivityNotice) => void>();
const markKinds = signal<readonly ActivityMarkKind[]>([]);
const workerActivity = signal<WorkerActivity>();
let stopFollowing: (() => void) | undefined;

export const activityStore = {
  markKinds,
  workerActivity,
  subscribe(listener: (notice: ActivityNotice) => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

function notify(notice: ActivityNotice) {
  for (const listener of listeners) listener(notice);
}

const readActivityPage = (superpipe({})('web.work.activity.read') as PipelineAPI)
  .input(['hub', 'cursor'])
  .pipe(
    (hub: MessageHub, cursor: string | undefined) =>
      invokeOperation<ActivityPage>(hub, 'work.activity.read', {
        cursor,
        limit: LIMIT,
        marks: true,
      }),
    ['hub', 'cursor'],
    'page'
  )
  .pipe(
    (page: ActivityPage) => ({
      page,
      continuation: page.next ?? page.cursor,
      more: page.more ?? page.events.length === LIMIT,
    }),
    'page',
    'result'
  )
  .endAsync('result') as (
  hub: MessageHub,
  cursor: string | undefined
) => Promise<{ page: ActivityPage; continuation: string; more: boolean }>;

const key = (ref: LocalRef) => JSON.stringify([ref.adapter, ref.id]);

export function workerActivityLabel(activity: WorkerActivity | undefined, worker: WorkerIdentity) {
  return worker.daemon ? undefined : activity?.get(key(worker));
}

function applyEvents(activity: WorkerActivity, events: ActivityEvent[]) {
  let next: Map<string, MessageKey> | undefined;
  for (const event of events) {
    if (event.kind !== 'work.state' || event.ref.daemon) continue;
    const id = key(event.ref);
    const label = labels.get(event.archived ? 'archived' : event.status);
    if ((next ?? activity).get(id) === label) continue;
    next ??= new Map(activity);
    if (label) next.set(id, label);
    else next.delete(id);
  }
  return next ?? activity;
}

export function followActivity(hub: MessageHub) {
  let connectedBefore = stopFollowing !== undefined;
  stopFollowing?.();
  workerActivity.value = undefined;
  let cursor: string | undefined;
  let connection: { reading: boolean; changed: boolean; capabilitiesKnown: boolean } | undefined;

  const apply = (page: ActivityPage) => {
    cursor = page.cursor;
    const current = workerActivity.peek() ?? new Map<string, MessageKey>();
    const activity = applyEvents(current, page.events);
    if (activity !== current) workerActivity.value = activity;
    if (page.marks?.length) notify({ kind: 'marks', marks: page.marks });
  };

  const catchUp = async (current: NonNullable<typeof connection>) => {
    current.reading = true;
    let snapshot: WorkerActivity = new Map();
    let next = cursor;
    try {
      for (;;) {
        current.changed = false;
        const { page, continuation, more } = await readActivityPage(hub, next);
        if (connection !== current) return;
        if (!current.capabilitiesKnown) {
          markKinds.value = page.markKinds ?? [];
          current.capabilitiesKnown = true;
        }
        next = continuation;
        if (page.snapshot) {
          snapshot = applyEvents(snapshot, page.events);
          if (!page.next) {
            cursor = page.cursor;
            workerActivity.value = snapshot;
            notify({ kind: 'snapshot' });
          }
          continue;
        }
        apply(page);
        if (!more && !current.changed) return;
      }
    } catch {
    } finally {
      current.reading = false;
    }
  };

  const offEvent = hub.onEvent<PublishedActivity>(CHANNEL, (page) => {
    if (!connection) return;
    if (connection.reading) connection.changed = true;
    else if (page.from === cursor) apply(page);
    else if (page.cursor !== cursor) void catchUp(connection);
  });
  const offNeo = hub.onEvent('neo.changed', () => notify({ kind: 'neo.changed' }));
  const offConnection = hub.onConnection((state) => {
    if (state !== 'connected') {
      connection = undefined;
      markKinds.value = [];
      return;
    }
    if (connection) return;
    const current = { reading: true, changed: false, capabilitiesKnown: false };
    connection = current;
    if (connectedBefore) notify({ kind: 'reconnect' });
    connectedBefore = true;
    void hub.joinChannel(CHANNEL).then(() => {
      if (connection === current) void catchUp(current);
    });
  });
  stopFollowing = () => {
    connection = undefined;
    offEvent();
    offNeo();
    offConnection();
    markKinds.value = [];
    void hub.leaveChannel(CHANNEL);
  };
}
