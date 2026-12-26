import { withWorkerStart } from '../work-cleanup/output-lease.ts';
import { neoToolDescription } from '@hyperneo/prompts';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoRepository } from '../../storage/repositories/neo-repository.ts';
import {
  WorkUnarchivedSchema,
  type WorkUnarchived,
  workResultSchema,
  type Result,
  type WorkAdapter,
  type WorkRef,
} from '../drivers/types.ts';
import {
  forwardWork,
  remoteSessionLifecycleTimeout,
  pickRoute,
  syncLocalSessions,
  reject,
  WorkRefInputSchema,
  type WorkVerbDeps,
} from '../drivers/work-operations.ts';
import { isLocalUser } from '../operations/caller.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { isNeoConversationSession } from './publication-read-operation.ts';

export const UnarchiveResultSchema = workResultSchema(WorkUnarchivedSchema);
type Unarchived = Result<WorkUnarchived>;
type Deps = WorkVerbDeps & {
  invalidateArchiveProof(ref: WorkRef): Promise<void>;
  readBinding: NeoRepository['getBindingBySession'];
};
type UnarchiveRoute = { daemon: string } | { local: NonNullable<WorkAdapter['unarchive']> };

function admitUnarchive(ref: WorkRef, caller: OperationCaller, deps: Deps) {
  const binding = caller.sessionId ? deps.readBinding(caller.sessionId) : null;
  return isLocalUser(caller) || isNeoConversationSession(caller, binding)
    ? { value: ref }
    : { reason: reject('human_only', 'This action needs the user or a bound Neo session.') };
}

async function unarchiveSession(
  route: UnarchiveRoute,
  ref: WorkRef,
  deps: Deps
): Promise<Unarchived> {
  if ('daemon' in route)
    return forwardWork(
      route.daemon,
      'neo.session.unarchive',
      { ref: { adapter: ref.adapter, id: ref.id } },
      UnarchiveResultSchema,
      deps.remote,
      remoteSessionLifecycleTimeout(ref.adapter)
    );
  try {
    return await withWorkerStart(async () => {
      await deps.invalidateArchiveProof(ref);
      return route.local(ref);
    });
  } catch (error) {
    return reject('unreachable', error instanceof Error ? error.message : String(error));
  }
}

const runUnarchive = (superpipe({})('neo.session.unarchive') as PipelineAPI)
  .input(['ref', 'caller', 'deps'])
  .pipe(admitUnarchive, ['ref', 'caller', 'deps'], 'result:outcome')
  .pipe(
    (ref: WorkRef, deps: Deps) => pickRoute('unarchive', ref, deps.adapters()),
    ['outcome', 'deps'],
    'result:outcome'
  )
  .pipe(unarchiveSession, ['outcome', 'ref', 'deps'], 'outcome')
  .pipe(syncLocalSessions, ['outcome', 'ref', 'deps'], 'outcome')
  .endAsync('outcome') as (
  ref: WorkRef,
  caller: OperationCaller,
  deps: Deps
) => Promise<Unarchived>;

export function createNeoSessionUnarchiveOperation(deps: Deps) {
  return defineOperation({
    name: 'neo.session.unarchive',
    description: neoToolDescription('neo.session.unarchive'),
    inputSchema: WorkRefInputSchema,
    resultSchema: UnarchiveResultSchema,
    policy: { safetyClass: 'mutate', roles: ['neo'] },
    execute: (input, caller) => runUnarchive(input.ref, caller, deps),
  });
}
