import { Logger } from '../logger.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../../storage/sqlite-compat.ts';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import {
  neoTrackerReads,
  neoTrackerWrites,
} from '../../storage/repositories/neo-tracker-mirror.ts';
import type { NeoTrackerAdapter, NeoTrackerHomes, NeoTrackerOwner } from './pack-contract.ts';
import {
  NEO_TRACKER_FAILURE_LIMIT,
  planNeoTrackerMirror,
  planNeoTrackerOwners,
  planNeoTrackerRecovery,
  type NeoTrackerPlan,
} from './tracker-mirror-plan.ts';

type Facts = ReturnType<
  import('../../storage/repositories/neo-tracker-mirror.ts').NeoTrackerMirrorRepository['facts']
>;
type TrackerHomes = { adapter: NeoTrackerAdapter; homes: NeoTrackerHomes };

const log = new Logger('tracker-mirror');
const activeSweeps = new WeakMap<Database, Promise<void>>();

async function trackerCall<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Tracker call timed out after 30 seconds')), 30_000);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function sweepNeoTrackerMirrors(
  db: Database,
  adapters: readonly NeoTrackerAdapter[]
): Promise<void> {
  if (!adapters.length) return;
  const active = activeSweeps.get(db);
  if (active) return active;
  const gateway = gatewayFor(db);
  const sweep = (superpipe({})('neo.tracker.mirror') as PipelineAPI)
    .input(['adapters'])
    .pipe(() => gateway.call(neoTrackerReads, 'facts'), undefined, 'facts')
    .pipe((facts: Facts) => planNeoTrackerOwners(facts.asks, facts.todos), 'facts', 'owners')
    .pipe(
      (adapters: readonly NeoTrackerAdapter[], owners: NeoTrackerOwner[]) =>
        Promise.all(
          adapters.map(async (adapter) => ({ adapter, homes: await adapter.homes(owners) }))
        ),
      ['adapters', 'owners'],
      'trackers'
    )
    .pipe(
      (facts: Facts, owners: NeoTrackerOwner[], trackers: TrackerHomes[]) =>
        planNeoTrackerMirror(owners, facts.todos, facts.mirrors, trackers),
      ['facts', 'owners', 'trackers'],
      'plans'
    )
    .pipe(
      async (plans: NeoTrackerPlan[]) => {
        for (const { row, adapter, item, action, parent, outcome } of plans) {
          const write = (change: Partial<typeof row>) =>
            gateway.call(neoTrackerWrites, 'put', { ...row, updatedAt: Date.now(), ...change });
          if (action === 'retire') {
            await write({ state: 'closed', failures: 0 });
            continue;
          }
          await write({});
          let ref = row.ref;
          try {
            if (action === 'create') {
              if (!row.home) throw new Error('Tracker home is unavailable');
              const result =
                planNeoTrackerRecovery(
                  row,
                  await trackerCall(adapter.find(item.marker, row.home))
                ) ?? (await trackerCall(adapter.create(item)));
              if ('reason' in result) throw new Error(result.reason);
              ref = result.ref;
            } else {
              const result =
                action === 'link'
                  ? await trackerCall(adapter.link(parent!, ref!))
                  : await trackerCall(adapter.close(ref!, outcome!));
              if (result !== true) throw new Error(result.reason);
            }
          } catch (error) {
            const failures = row.failures + 1;
            await write({ failures });
            if (failures === NEO_TRACKER_FAILURE_LIMIT)
              log.warn(
                'Tracker retry limit reached',
                { ownerKind: row.ownerKind, ownerId: row.ownerId, tracker: row.tracker, action },
                error
              );
            continue;
          }
          await write({
            ref,
            parentRef: action === 'link' ? parent! : row.parentRef,
            state: action === 'close' ? 'closed' : 'bound',
            failures: 0,
          });
        }
      },
      'plans',
      'done'
    )
    .endAsync('done') as (adapters: readonly NeoTrackerAdapter[]) => Promise<void>;
  const pending = sweep(adapters).finally(() => activeSweeps.delete(db));
  activeSweeps.set(db, pending);
  return pending;
}
