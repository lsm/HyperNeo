import { codingLedgerPollReads } from './coding/ledger-poll-db.ts';
import { publishCodingHumanMerge } from './coding/human-merge-notice.ts';
import { NEO_DEFAULT_PACKS } from './index.ts';
import { createNeoProjectTreeOperations } from './coding/project-tree-operations.ts';
import { NeoService } from '../service.ts';
import { CodingTodoPrRepository } from './coding/todo-prs.ts';
import { hostname } from 'node:os';
import type { Database } from '../../../storage/sqlite-compat.ts';
import { BUILD_METADATA } from '../../build-metadata.ts';
import { getDataDir } from '../../data-dir.ts';
import { readDesktopAppBuild } from '../../desktop/app-build.ts';
import { remoteDaemons } from '../../remote-daemons/registry.ts';
import { readNeoDaemonCommits } from '../daemon-commits.ts';
import { createCodingBranchPrReader } from './coding/branch-reader.ts';
import { createCodingMergeReader } from './coding/merge-reader.ts';
import { createCodingAncestryReader } from './coding/ancestry-reader.ts';
import { type NeoDeployReader, readGithubDeploys } from './coding/deploy-checks.ts';
import { createCodingPack } from './coding/pack.ts';
import type { CodingLines } from './coding/stage-lines.ts';
import { chooseLine } from '../pack-selection.ts';
import { getAvailableModels } from '../../model-service.ts';
import { CodingAssignmentsRepository } from './coding/assignments.ts';
import { createCodingMergeOperation } from './coding/merge-operation.ts';
import { createCodingSmokeOperation } from './coding/smoke-operation.ts';
import type { NeoWorkPrReader } from './coding/work-prs.ts';
import { createCodingResultOperation } from './coding/result-operation.ts';
import { codingGithubApi, createCodingReviewComments } from './coding/review-comment.ts';
import { createCodingAssignmentOperation } from './coding/assign-operation.ts';
import { invokeOperation } from '../../operations/invoke.ts';
import { CodingPrEventRepository } from './coding/pr-events.ts';
import { CodingPrLedgerRepository } from './coding/pr-ledger.ts';
import { CodingPrSweepRepository } from './coding/pr-sweep.ts';
import { createCodingRefReader } from './coding/ref-reader.ts';
import { createCodingWorkPrReader } from './coding/work-reader.ts';
import { createCodingReviewThreadReader } from './coding/connector-review-thread-reader.ts';
import { createCodingConnectorPrReader } from './coding/connector-pr-reader.ts';
import { createCodingPrStateReader } from './coding/pr-state-reader.ts';
import { createLifeAdminPack } from './life-admin/pack.ts';
import { createDelegationPack } from './delegation/pack.ts';
import { createVoicePack } from './voice/pack.ts';
import { createComputerUsePack, windowOrdering } from './computer-use/pack.ts';
import { createModelRoutingPack } from './model-routing/pack.ts';
import { judgeStart } from './model-routing/judge.ts';
import type { OperationCaller } from '../../operations/registry.ts';
import { getProviderRegistry } from '../../providers/registry.ts';
import { createCoreTodoPack, neoLinkExists } from '../core-todo-checks.ts';
import type { NeoPack } from '../pack-contract.ts';
import type { DaemonExtension } from '../../extensions/contract.ts';

export function createNeoCodingReaders(db: () => Database) {
  const readMerge = createCodingMergeReader(db);
  const readAncestry = createCodingAncestryReader(db);
  const readPrs = createCodingWorkPrReader(db);
  const readDeploys = (urls: readonly string[], heads?: NeoWorkPrReader) =>
    readGithubDeploys(
      urls,
      async () =>
        readNeoDaemonCommits(
          {
            name: hostname(),
            commit: BUILD_METADATA.commit,
            desktopApp: (await readDesktopAppBuild(getDataDir()))?.commit,
          },
          remoteDaemons
        ),
      undefined,
      readMerge,
      readAncestry,
      heads
    );
  return {
    readPrState: createCodingPrStateReader(db),
    readConnectorPr: createCodingConnectorPrReader(db),
    readReviewThreads: createCodingReviewThreadReader(db),
    readPrs,
    readBranchPrs: createCodingBranchPrReader(db),
    readRefStates: createCodingRefReader(() => new CodingPrLedgerRepository(db()).refFacts),
    readDeploys,
    readDeliveryDeploys: ((urls) => readDeploys(urls, readPrs)) as NeoDeployReader,
  };
}

export function createNeoBuiltinPacks(
  db: Database,
  deps: Omit<
    Parameters<typeof createCodingPack>[0],
    'prLedger' | 'prSweep' | 'prEvents' | 'database'
  >
) {
  return {
    coding: createCodingPack({
      ...deps,
      database: () => db,
      prLedger: new CodingPrLedgerRepository(db),
      prSweep: new CodingPrSweepRepository(db),
      prEvents: new CodingPrEventRepository(db),
    }),
    lifeAdmin: createLifeAdminPack(),
    delegation: createDelegationPack(() => db),
  };
}

type NeoServiceArgs =
  ConstructorParameters<typeof NeoService> extends [unknown, ...infer Args] ? Args : never;

export function createNeoService(...args: NeoServiceArgs) {
  const [db] = args;
  const ordering = windowOrdering();
  const database = () => db.getDatabase();
  const readers = createNeoCodingReaders(database);
  const todoPrs = new CodingTodoPrRepository(db.getDatabase());
  const service = new NeoService(
    (core) => {
      const configured = Object.assign(core, readers, { todoPrs });
      const lines: CodingLines = {
        active: () => configured.packs().some((pack) => pack.rankLines),
        rank: (kind, candidates, scope) => chooseLine(configured.packs(), kind, candidates, scope),
        resolve: async (target) =>
          (await configured
            .workAdapters?.()
            .find((adapter) => adapter.id === target.adapter)
            ?.resolveStartConfiguration?.({
              place: { machine: '', name: '' },
              title: '',
              message: '',
              ...(target.provider ? { provider: target.provider } : {}),
              ...(target.model ? { model: target.model } : {}),
              ...(target.effort ? { effort: target.effort } : {}),
            })) ?? null,
        models: () => getAvailableModels('global'),
      };
      function projectRepos(projectId: string): string[];
      function projectRepos(): Promise<string[]>;
      function projectRepos(projectId?: string) {
        return projectId === undefined
          ? db.gateway.call(codingLedgerPollReads, 'projectRepos')
          : configured.repo.allRepositories(projectId);
      }
      const { coding, lifeAdmin, delegation } = createNeoBuiltinPacks(db.getDatabase(), {
        readPrs: (...args) => configured.readPrs(...args),
        readRefStates: (refs) => configured.readRefStates(refs),
        todoPrs,
        lines,
        postReviewComments: createCodingReviewComments(codingGithubApi),
        prSweepDeps: {
          human: (key, text) =>
            publishCodingHumanMerge(
              {
                gateway: configured.db.gateway,
                notify: configured.notifyPublicationsChanged,
              },
              key,
              text
            ),
          tell: (ref, key, text, todoId) => configured.sendToRef(ref, key, text, todoId),
          wake: (key, text) => configured.wakeNeo(key, text),
          neoSessionId: async () => (await configured.defaultSessionIdAsync()) ?? null,
        },
        attend: async (event) =>
          !!(await configured.defaultSessionIdAsync()) &&
          'told' in (await configured.attend(event)),
        projectRepos,
      });
      const invoke = (...[name, input, caller]: [string, unknown, OperationCaller]) =>
        invokeOperation(core.sessions.getOperationRegistry(), name, input, caller);
      coding.operations = [
        ...(coding.operations ?? []),
        createCodingMergeOperation({
          db: db.getDatabase(),
          todos: todoPrs,
          review: coding.review,
          prepareMerge: coding.prepareMerge,
        }),
        createCodingAssignmentOperation({
          db: db.getDatabase(),
          ledger: new CodingPrLedgerRepository(db.getDatabase()),
          review: coding.review,
          invoke,
          lines,
        }),
        createCodingSmokeOperation(
          todoPrs.deliveryFacts,
          new CodingAssignmentsRepository(db.getDatabase()),
          (urls) => configured.readDeliveryDeploys(urls)
        ),
        createCodingResultOperation(new CodingAssignmentsRepository(db.getDatabase())),
      ];
      const packs: NeoPack[] = [
        coding,
        lifeAdmin,
        delegation,
        createVoicePack(),
        createModelRoutingPack({
          models: lines.models,
          daemons: () => remoteDaemons.list().map(({ daemonId }) => daemonId),
          startModels: (id) =>
            configured
              .workAdapters?.()
              .find((entry) => entry.id === id)
              ?.startModels?.(),
          check: async ({ harness, model, effort }) =>
            (await lines.resolve({ adapter: harness ?? 'hyperneo', model, effort }))?.ok === true,
          database: () => db.getDatabase(),
          provider: (id) => getProviderRegistry().get(id),
          judge: async (input) => {
            const neo = db.getSession((await configured.defaultSessionIdAsync()) ?? '')?.config;
            return judgeStart(input, db.getGlobalSettings(), {
              provider: neo?.provider ?? '',
              model: neo?.model ?? '',
            });
          },
          workAdapters: async (daemon, startFor) => {
            const outcome = await invoke(
              'work.adapters',
              { usage: true, ...(daemon ? { daemon } : {}), ...(startFor ? { startFor } : {}) },
              { source: 'internal', role: 'neo' }
            );
            return outcome.kind === 'completed' ? outcome.value : null;
          },
        }),
        createComputerUsePack(
          () => db.getGlobalSettings().desktopControlModels ?? [],
          ordering.enabled
        ),
      ];
      packs.push(
        createCoreTodoPack(
          db.getDatabase(),
          neoLinkExists(() => packs)
        )
      );
      return {
        packs,
        defaults: NEO_DEFAULT_PACKS,
        operations: createNeoProjectTreeOperations(core.repo, (refs) =>
          configured.readRefStates(refs)
        ).map((operation) => ({
          ...operation,
          pack: { id: coding.id, enabledIds: core.enabledOperationPackIds },
        })),
      };
    },
    ...args
  );
  return Object.assign(service, readers, { todoPrs, ordering });
}

export function neoPacksExtension(service: ReturnType<typeof createNeoService>): DaemonExtension {
  return {
    id: 'neo-packs',
    start: service.ordering.start,
    stop: service.ordering.stop,
    schema: (db) => {
      for (const pack of service.builtinPacks) pack.todos?.schema(db);
    },
    operations: () => service.packOperations,
  };
}
