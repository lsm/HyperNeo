import type { MessageHub } from '@hyperneo/shared';
import type { WorkerIdentity } from '@hyperneo/shared/types/worker-identity';
import { useEffect, useState } from 'preact/hooks';
import superpipe, { type PipelineAPI } from 'superpipe';
import { connectionManager } from '../lib/connection-manager.ts';
import type { MessageKey } from '../lib/i18n/index.ts';
import { invokeOperation } from '../lib/operations.ts';
import { connectionState } from '../lib/state.ts';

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
type ActivityPage = { cursor: string; events: ActivityEvent[]; snapshot?: true; next?: string };
type PublishedActivity = ActivityPage & { from: string };
export type WorkerActivity = ReadonlyMap<string, MessageKey>;

const readWorkerActivityPage = (superpipe({})('neo.worker.activity.read') as PipelineAPI)
  .input(['hub', 'cursor'])
  .pipe(
    (hub: MessageHub, cursor: string | undefined) =>
      invokeOperation<ActivityPage>(hub, 'work.activity.read', { cursor, limit: LIMIT }),
    ['hub', 'cursor'],
    'page'
  )
  .pipe(
    (page: ActivityPage) => ({
      page,
      continuation: page.next ?? page.cursor,
      full: page.events.length === LIMIT,
    }),
    'page',
    'result'
  )
  .endAsync('result') as (
  hub: MessageHub,
  cursor: string | undefined
) => Promise<{ page: ActivityPage; continuation: string; full: boolean }>;

const key = (ref: LocalRef) => JSON.stringify([ref.adapter, ref.id]);

export function workerActivityLabel(activity: WorkerActivity | undefined, worker: WorkerIdentity) {
  return worker.daemon ? undefined : activity?.get(key(worker));
}

function applyEvents(activity: Map<string, MessageKey>, events: ActivityEvent[]) {
  let changed = false;
  for (const event of events) {
    if (event.kind !== 'work.state' || event.ref.daemon) continue;
    const id = key(event.ref);
    const label = labels.get(event.archived ? 'archived' : event.status);
    if (activity.get(id) === label) continue;
    changed = true;
    if (label) activity.set(id, label);
    else activity.delete(id);
  }
  return changed;
}

function subscribeWorkerActivity(hub: MessageHub, publish: (state: WorkerActivity) => void) {
  let activity = new Map<string, MessageKey>();
  let cursor: string | undefined;
  let connection: { reading: boolean; changed: boolean } | undefined;

  const apply = (page: ActivityPage) => {
    cursor = page.cursor;
    if (applyEvents(activity, page.events)) publish(new Map(activity));
  };

  const catchUp = async (current: NonNullable<typeof connection>) => {
    current.reading = true;
    const snapshot = new Map<string, MessageKey>();
    let next = cursor;
    try {
      for (;;) {
        current.changed = false;
        const { page, continuation, full } = await readWorkerActivityPage(hub, next);
        if (connection !== current) return;
        next = continuation;
        if (page.snapshot) {
          applyEvents(snapshot, page.events);
          if (!page.next) {
            cursor = page.cursor;
            activity = snapshot;
            publish(new Map(activity));
          }
          continue;
        }
        apply(page);
        if (!full && !current.changed) return;
      }
    } catch {
    } finally {
      current.reading = false;
    }
  };

  const offEvent = hub.onEvent<PublishedActivity>(CHANNEL, (page) => {
    if (!connection) return;
    if (connection.reading) {
      connection.changed = true;
    } else if (page.from === cursor) {
      apply(page);
    } else if (page.cursor !== cursor) {
      void catchUp(connection);
    }
  });
  const join = async () => {
    if (connection) return;
    const current = { reading: true, changed: false };
    connection = current;
    await hub.joinChannel(CHANNEL);
    if (connection === current) void catchUp(current);
  };
  const offConnection = hub.onConnection((state) => {
    if (state === 'connected') void join();
    else connection = undefined;
  });
  void join();
  return () => {
    connection = undefined;
    offEvent();
    offConnection();
    void hub.leaveChannel(CHANNEL);
  };
}

export function useWorkerActivity(enabled: boolean) {
  const [activity, setActivity] = useState<WorkerActivity>();
  useEffect(() => {
    if (!enabled) return;
    let unsubscribe: (() => void) | undefined;
    const stop = connectionState.subscribe((state) => {
      if (state !== 'connected' || unsubscribe) return;
      const hub = connectionManager.getHubIfConnected();
      if (hub) unsubscribe = subscribeWorkerActivity(hub, setActivity);
    });
    return () => {
      stop();
      unsubscribe?.();
    };
  }, [enabled]);
  return activity;
}
