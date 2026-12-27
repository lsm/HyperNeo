import type { JobHandler } from '../../storage/job-queue-processor.ts';
import { projectNeoCardActions } from './card-policy.ts';
import { presentNeoQuestionMedia } from './card-media.ts';
import { matterSchema, toMatter } from './matter-operation.ts';
import { ThinkingLevelSchema } from '../operations/thinking-level-schema.ts';
import { NeoAnsweredCardsSchema } from './answered-cards.ts';
import { Logger } from '../logger.ts';
import { WorkRefSchema } from '../drivers/types.ts';
import type { StagedImages } from '../rpc-handlers/attachment-upload-route.ts';
import {
  NEO_ANSWER_NOTE,
  type NeoMatterRepository,
} from '../../storage/repositories/neo-matter-repository.ts';
import { neoToolDescription } from '@hyperneo/prompts';
import { createPeerOperations } from './peer-operations.ts';
import { neoSessionTrackRootRead } from '../../storage/repositories/neo-session-track-write.ts';
import { createNeoCardSearchOperation } from './card-search-operation.ts';
import { readNeoReply } from './reply-facts.ts';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import { globalSettingsWrites } from '../../storage/repositories/global-settings-writes.ts';
import { readNeoMessageStatuses, type NeoMessageStatusPresenter } from './message-status.ts';
import { WorkerIdentitySchema, WorkerOpenSourceSchema } from '../drivers/worker-identity-schema.ts';
import { createNeoRuleQuestions } from './rule-questions.ts';
import { NEO_SETTING_PROPOSAL } from './preference-proposal.ts';
import { createPackPreferenceQuestions } from './preference-questions.ts';
import { NeoConversationWakeSchema } from '../../storage/repositories/neo-conversation-wake-repository.ts';
import {
  neoProjectAliasReads,
  neoProjectBindingRead,
  neoProjectCleanupReads,
  neoProjectIdentityFolders,
  neoWakeReads,
  neoWorkingReads,
} from '../../storage/repositories/neo-refresh-reads.ts';
import { neoHelperSaid } from '../../storage/repositories/neo-attention-round-read.ts';
import { NeoWorkingSessionSchema } from './working.ts';
import { hostname } from 'node:os';
import { isNeoPlumbingFolder } from './project-mirror.ts';
import { neoFolderPath } from './folder.ts';
import { neoRootFolderRead } from '../../storage/repositories/neo-root-folder-worker.ts';
import { isTempCwd } from '../drivers/claude-feed.ts';
import { createNeoProjectForgetOperation } from './project-forget-operation.ts';
import type { NeoProjectIdentityPolicy } from './project-mirror.ts';
import { createNeoProjectCleanupApply } from './project-cleanup-apply.ts';
import type { PlaceGroup } from '../drivers/types.ts';
import { existsSync } from 'node:fs';
import { NEO_SNAPSHOT_UNCHANGED_GUIDANCE } from './snapshot-read.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { type GlobalSettings } from '@hyperneo/shared';
import { z } from 'zod';
import { isLocalUser } from '../operations/caller.ts';
import type { OperationCaller } from '../operations/registry.ts';
import { viewerSharesMachine } from '../pairing/viewer-machine.ts';
import { remoteDaemons } from '../remote-daemons/registry.ts';
import { defineOperation } from '../operations/registry.ts';
import { hashString32 } from '../runtime-hash.ts';
import type { NeoService } from './service.ts';
import type { NeoProject } from '@hyperneo/shared/types/neo-context';
import { type NeoSnapshot } from '@hyperneo/shared/types/neo-snapshot';
import { NEO_STANDING_RULE_MAX_CHARS, neoStandingRules } from '@hyperneo/shared/types/settings';
import { createNeoIntakeOperation } from './intake.ts';
import { createNeoTodoAccountsOperation } from './todo-accounts-operation.ts';
import { createNeoRetryOperation } from './retry-operation.ts';
import { createNeoReorganizeOperation, type NeoReorganizeRuntime } from './reorganize-operation.ts';
import { createNeoProjectListOperation } from './project-list-operation.ts';
import { readNeoProjectIdentities } from './project-merge.ts';
import { createNeoProjectSavePipeline } from './project-save.ts';
import { readWorkspaceIdentity } from '../drivers/code-identity.ts';
import { createNeoConversationReadOperation } from './conversation-read-operation.ts';
import { createNeoTimelineReadOperation } from './conversation-timeline-read-operation.ts';
import { createMemoryOperations } from './memory-operations.ts';
import { NeoMemoryRepository } from '../../storage/repositories/neo-memory-repository.ts';
import { NeoConversationReader } from '../../storage/repositories/neo-conversation-reader.ts';
import { createNeoPublicationReadOperation } from './publication-read-operation.ts';
import {
  createNeoConversationAskReadOperation,
  createNeoConversationImageReadOperation,
} from './conversation-ask-read-operation.ts';
import { createNeoDraftRecoveryOperation } from './draft-recovery-operation.ts';
import { invokeOperation } from '../operations/invoke.ts';
import { WorkAdaptersResultSchema } from '../drivers/work-operations.ts';
import {
  NEO_SESSION_MUTES_MAX,
  NeoSessionNoticeGroupSchema,
  NeoSessionNoticeSchema,
  latestNeoSessionNoticeGroups,
  neoSessionNoticeLine,
  type NeoSessionNotice,
} from './session-watch.ts';
import { findNeoSessionNotice } from './session-track.ts';
import { neoSystemCardCodes } from './system-cards.ts';
import { createNeoQuestionOperations, StandaloneQuestionSchema } from './question-operations.ts';
import type { NeoInputReads } from './input-matter.ts';
import {
  createNeoTodoOperations,
  TodoResult,
  type NeoTodoControls,
  type NeoTodoWorkerRead,
} from './todo-operations.ts';
import { canonicalNeoTarget, NeoMoveTarget, neoTargetIdentityRefusal } from './driver-work.ts';
import { resolveNeoTodoTarget } from './todo-target.ts';
import { wireNeoTodoMutations } from './todo-mutation-operation.ts';
import { createArtifactRefReader } from '../artifacts/read-operations.ts';
import { createNeoMatterRecordOperations } from './matter-record-operations.ts';
import { NeoTopicLabelSchema } from './matter-topic.ts';
import {
  createNeoDoneTodosOperations,
  createNeoMatterReadOperations,
  createNeoTodoReadOperation,
  NeoMatterEntrySchema,
  neoSnapshotMatterEntries,
  neoWorkCounts,
  projectNeoMatterEntries,
  summarizeNeoMatterEntry,
} from './matter-entries.ts';
import { createNeoHelperReportOperation } from './helper-report-operation.ts';
import { helperHolder } from './matter-guard.ts';
import { readNeoTodoStatusLines } from './pack-contract.ts';
import { createPackPreferenceOperations, PackSettingSchema } from './preference-operations.ts';
import { createNeoPreferenceOperation, NeoCompactionSchema } from './model-preference.ts';
import { createNeoFrontModelOperation } from './front-model-preference.ts';

import { createRestartReservationOperation } from '../system/restart-reservation.ts';
import { voiceStreamsBusy } from '../rpc-handlers/voice-handlers.ts';
import { guardLegacyPackOperation, guardRetainedPackPipeline } from './pack-pipeline.ts';
import { validatePackRunner } from './pack-runner.ts';
import { admitNeoCaller, type Rejection } from './admission.ts';

type ZodShape<T> = { [K in keyof Required<T>]: z.ZodType<T[K]> };

const Project = z.object({
  id: z.string(),
  title: z.string(),
  summary: z.string(),
  context: z.string(),
  parentId: z.string().nullable().optional(),
  epicUrl: z.string().nullable().optional(),
  homePath: z.string().nullable().optional(),
  workspaceAliases: z.array(z.string()).optional(),
  repository: z.string().optional(),
  folders: z
    .array(z.object({ machine: z.string(), folder: z.string() }))
    .optional()
    .describe(
      "The project's own folders: start and propose its work in one of these, not in a place found by text search."
    ),
  revision: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
} satisfies ZodShape<NeoProject>);
const NEO_SESSION_MESSAGES_SHOWN = 30;
const Failure = z.object({ ok: z.literal(false), reason: z.string() });
const HistoryCursor = z.object({ updatedAt: z.number().finite(), id: z.string().min(1) });
const NeoHumanQueueState = z.enum(['you', 'working', 'waiting', 'held']);
const SnapshotOk = z.object({
  ok: z.literal(true),
  sessionId: z.string().nullable(),
  session: WorkerIdentitySchema.nullable().optional(),
  projects: z.array(Project),
  conversationId: z.string().nullable().optional(),
  projectRedirects: z.array(z.object({ sourceId: z.string(), targetId: z.string() })).optional(),
  standingRules: z.array(z.string()).optional(),
  standingRuleSources: z
    .record(
      z.string(),
      z.union([
        z.object({ sessionId: z.string(), messageId: z.string() }),
        z.object({ questionId: z.string() }),
      ])
    )
    .optional(),
  sessionNotices: z.array(NeoSessionNoticeSchema).max(20).optional(),
  sessionNoticeGroups: z.array(NeoSessionNoticeGroupSchema).max(10).optional(),
  mutedSessions: z.array(z.string()).max(NEO_SESSION_MUTES_MAX).optional(),
  wakes: z.array(NeoConversationWakeSchema).optional(),
  todoAsks: z.array(NeoMatterEntrySchema.extend({ inConversation: z.boolean() })).optional(),
  answeredCards: NeoAnsweredCardsSchema.optional(),
  standaloneQuestions: z.array(StandaloneQuestionSchema).optional(),
  humanQueue: z
    .object({
      items: z.array(
        z.union([
          z.object({
            step: z.enum(['you', 'held']),
            askId: z.string().optional(),
            questionId: z.string(),
            text: z.string(),
            todos: z.array(
              z.object({
                id: z.string(),
                title: z.string(),
                owner: z.literal('worker').optional(),
                step: z.literal('working').optional(),
              })
            ),
          }),
          z.object({
            askId: z.string(),
            todoId: z.string(),
            title: z.string(),
            owner: z
              .enum(['human', 'nobody', 'prerequisite', 'daemon', 'worker', 'pack', 'neo'])
              .nullable(),
            step: NeoHumanQueueState.optional(),
            waitingOn: z.enum(['neo', 'earlier_step', 'daemon', 'pack', 'condition']).optional(),
            reason: z.string().optional(),
          }),
        ])
      ),
      counts: z.record(z.string(), z.record(NeoHumanQueueState, z.number().int().nonnegative())),
      topics: z.record(z.string(), NeoTopicLabelSchema).optional(),
    })
    .optional()
    .describe(
      'Everything that waits on the human across every open ask, like needsYou: projectId and paging do not narrow it.'
    ),
  needsYou: z.number().int().nonnegative().optional(),
  neoUnhandled: z.number().int().nonnegative().optional(),
  historyCursor: HistoryCursor.nullable().optional(),
  packRows: z
    .array(
      z.object({
        pack: z.string(),
        rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))),
      })
    )
    .optional(),
  omitted: z.object({ asks: z.number().int().optional() }).optional(),
  providerNotice: z.string().optional(),
  working: z.array(NeoWorkingSessionSchema).max(100).optional(),
  packPreferences: z.array(PackSettingSchema).optional(),
  preferences: z
    .object({
      model: z.string(),
      provider: z.string(),
      thinkingLevel: ThinkingLevelSchema,
      fallbacks: z
        .array(
          z.object({
            model: z.string(),
            provider: z.string(),
            thinkingLevel: ThinkingLevelSchema,
            compaction: NeoCompactionSchema.optional(),
          })
        )
        .optional(),
      compaction: NeoCompactionSchema.optional(),
      saved: z.boolean(),
    })
    .nullable()
    .optional(),
  more: z
    .object({
      asks: z.object({ count: z.number().int().nonnegative(), cursor: HistoryCursor }).optional(),
      working: z.object({ count: z.number().int().nonnegative() }).optional(),
    })
    .optional(),
  rev: z.string().optional(),
} satisfies ZodShape<NeoSnapshot>);
const SnapshotUnchanged = z.object({
  ok: z.literal(true),
  unchanged: z.literal(true),
  rev: z.string(),
  note: z.string(),
});
const Snapshot = z.union([Failure, SnapshotUnchanged, SnapshotOk]);
const Scope = z
  .object({
    projectId: z.string().min(1).optional(),
    sinceRev: z.string().min(1).max(40).optional(),
    answers: z.boolean().optional(),
  })
  .default({});
const SnapshotInput = Scope.removeDefault()
  .extend({
    cursor: HistoryCursor.optional(),
  })
  .default({});
const Save = z.object({
  id: z.string().min(1).max(100).optional(),
  title: z.string().trim().min(1).max(160),
  summary: z.string().max(1000),
  context: z.string().max(16000),
  expectedRevision: z.number().int().min(0),
});
export { requireNeoProjectSaveId } from './project-save.ts';
const SessionMute = z.object({ key: z.string().trim().min(1).max(400), muted: z.boolean() });
const SessionMuteResult = z.union([
  Failure,
  z.object({ ok: z.literal(true), mutedSessions: z.array(z.string()) }),
]);
const SessionTrack = z.object({ key: z.string().trim().min(1).max(400) });
const SessionTrackResult = z.union([Failure, z.object({ ok: z.literal(true) })]);
const StandingRule = z.string().trim().min(1).max(NEO_STANDING_RULE_MAX_CHARS);
const SaveRules = z.object({
  add: z.array(StandingRule).optional(),
  remove: z.array(StandingRule).optional(),
});
const RulesResult = z.union([
  Failure,
  z.object({ ok: z.literal(true), standingRules: z.array(z.string()) }),
]);
const PackRead = z.object({ id: z.string().trim().min(1).max(80) });
const PackReadResult = z.union([
  Failure,
  z.object({
    ok: z.literal(true),
    pack: z.object({ id: z.string(), describe: z.string() }),
    instructions: z.string(),
  }),
]);

export function neoSnapshotRevision<T extends { ok: boolean }>(
  snapshot: T,
  sinceRev: string | undefined
): T | (T & { rev: string }) | { ok: true; unchanged: true; rev: string; note: string } {
  if (!snapshot.ok) return snapshot;
  const rev = hashString32(
    JSON.stringify(snapshot, (key, value) => (key === 'checkedAt' ? undefined : value))
  ).toString(36);
  return sinceRev === rev
    ? {
        ok: true,
        unchanged: true,
        rev,
        note: `unchanged since rev ${rev}: nothing changed since your last read. ${NEO_SNAPSHOT_UNCHANGED_GUIDANCE}`,
      }
    : { ...snapshot, rev };
}

export function neoReorganizeRuntime(
  service: NeoService,
  identity: NeoProjectIdentityPolicy
): NeoReorganizeRuntime {
  return {
    getBinding: (sessionId) => service.runDbOp(neoProjectBindingRead, sessionId),
    recordIdentities: async () => {
      if (await service.runDbOp(identity.backfill, null)) service.notifyChanged();
      const folders = await service.runDbOp(neoProjectIdentityFolders, hostname());
      await service.repo.recordIdentities(
        await readNeoProjectIdentities(folders, readWorkspaceIdentity)
      );
    },
    projectFacts: async () => identity.facts(await service.runDbOp(neoProjectCleanupReads, null)),
    machine: () => hostname(),
    cleanup: createNeoProjectCleanupApply(service),
    mirroredAliases: async (folders) => {
      const caller = {
        source: 'internal' as const,
        sessionId: (await service.runDbOp(neoProjectBindingRead, null))?.sessionId,
        role: 'neo' as const,
      };
      const places: PlaceGroup[] = [];
      for (const folder of folders) {
        const outcome = await invokeOperation(
          service.sessions.getOperationRegistry(),
          'work.find',
          { folder, includeClosed: true, localOnly: true, limit: 50 },
          caller
        );
        const value =
          outcome.kind === 'completed'
            ? (outcome.value as {
                places?: PlaceGroup[];
                unreachable?: unknown[];
                more?: boolean;
              } | null)
            : null;
        if (!value?.places || value.unreachable?.length || value.more) return null;
        places.push(...value.places);
      }
      const local = {
        machine: hostname(),
        neoFolder: (await service.runDbOp(neoRootFolderRead, null)) ?? neoFolderPath(),
        isTemp: isTempCwd,
        exists: existsSync,
      };
      return identity.mirroredAliases(places, (place) => isNeoPlumbingFolder(place, local));
    },
    log: (line) => service.logReorganize(line),
  };
}

function createNeoProjectSaveOperation(service: NeoService) {
  const execute = createNeoProjectSavePipeline(service.repo, service.notifyChanged);
  return defineOperation({
    name: 'neo.project.save',
    description: neoToolDescription('neo.project.save'),
    inputSchema: Save,
    resultSchema: z.union([Failure, z.object({ ok: z.literal(true), project: Project })]),
    policy: { safetyClass: 'mutate', roles: ['neo'] },
    execute,
  });
}

type NeoRunner<Input, Outcome, Extra extends unknown[] = []> = (
  input: Input,
  caller: OperationCaller,
  service: NeoService,
  ...extra: Extra
) => Promise<Outcome | Rejection>;

const admit = (name: string) => (service: NeoService, caller: OperationCaller) =>
  admitNeoCaller(service, caller, name);

type SnapshotArgs = z.infer<typeof SnapshotInput>;
type SnapshotResult = z.infer<typeof Snapshot>;
type OpenInput = z.infer<typeof Scope>;
type PackInput = z.infer<typeof PackRead>;
const SessionLinkInput = z.object({
  session: z.union([z.string().min(1).max(500), WorkRefSchema]),
});
type LinkInput = z.infer<typeof SessionLinkInput>;
type FrontInput = { enabled: boolean };
const RetargetInput = z.object({
  todoId: z.string().min(1),
  fromRef: WorkRefSchema,
  target: NeoMoveTarget.optional(),
});
type RetargetInput = z.infer<typeof RetargetInput>;
type MoveIdentity = NonNullable<NeoTodoControls['identity']>;

type ReadSnapshot = (
  caller: OperationCaller,
  requested?: string,
  cursor?: z.infer<typeof HistoryCursor>,
  answers?: boolean
) => Promise<SnapshotResult>;

type SessionSource = Awaited<ReturnType<NeoService['resolveSessionSource']>>['source'];
type HistoryInput = { projectId?: string; before: z.infer<typeof HistoryCursor> };
type MatterPage = ReturnType<NeoMatterRepository['snapshot']>;
type MatterHistoryResult = {
  ok: true;
  entries: ReturnType<typeof summarizeNeoMatterEntry>[];
  nextCursor: z.infer<typeof HistoryCursor> | null;
};

export function admitNeoOpenProject(available: boolean) {
  return available
    ? { value: true }
    : { reason: { ok: false as const, reason: 'Project not found.' } };
}

export function admitNeoFrontModel({ enabled }: FrontInput, hasModel: boolean) {
  return enabled && !hasModel
    ? { reason: { ok: false as const, reason: 'front_model_required' } }
    : { value: enabled };
}

async function markSameMachine(source: SessionSource, caller: OperationCaller) {
  const daemonUrl = remoteDaemons.list().find(({ daemonId }) => daemonId === source?.daemon)?.url;
  if (!source || (source.daemon && !daemonUrl)) return source;
  const same = await viewerSharesMachine(caller.device?.address, daemonUrl);
  return same ? { ...source, sameMachine: true as const } : source;
}

export function neoSessionLinkResult(source: SessionSource) {
  return source ?? { ok: false as const, reason: 'session_unavailable' };
}

export function neoPackReadResult(
  { id }: PackInput,
  pack: { id: string; describe: string; instructions: string | null } | null
): z.infer<typeof PackReadResult> {
  if (!pack) return { ok: false, reason: `pack_not_found: no pack "${id}" is installed.` };
  const { id: packId, describe, instructions } = pack;
  return instructions === null
    ? { ok: false, reason: `pack_without_instructions: "${id}" carries no instructions to read.` }
    : { ok: true, pack: { id: packId, describe }, instructions };
}

export function neoMatterHistoryPage({ matters }: Pick<MatterPage, 'matters'>) {
  const entries = matters.slice(0, 20);
  const last = entries.at(-1);
  return {
    entries,
    nextCursor: matters.length > 20 && last ? { updatedAt: last.updatedAt, id: last.id } : null,
  };
}

export const readNeoSnapshot = (superpipe({})('neo.snapshot') as PipelineAPI)
  .input(['input', 'caller', 'service', 'snapshot'])
  .pipe(admit('neo.snapshot'), ['service', 'caller'], 'result:admission')
  .pipe(
    (snapshot: ReadSnapshot, caller: OperationCaller, input: SnapshotArgs) =>
      snapshot(caller, input.projectId, input.cursor, input.answers),
    ['snapshot', 'admission', 'input'],
    'view'
  )
  .pipe(
    (view: SnapshotResult, input: SnapshotArgs) => neoSnapshotRevision(view, input.sinceRev),
    ['view', 'input'],
    'admission'
  )
  .endAsync('admission') as NeoRunner<SnapshotArgs, SnapshotResult, [ReadSnapshot]>;

export const restartNeo = (superpipe({})('neo.restart') as PipelineAPI)
  .input(['input', 'caller', 'service'])
  .pipe(admit('neo.restart'), ['service', 'caller'], 'result:admission')
  .pipe((service: NeoService) => service.restart(), 'service', 'admission')
  .endAsync('admission') as NeoRunner<object, Awaited<ReturnType<NeoService['restart']>>>;

export const openNeo = (superpipe({})('neo.open') as PipelineAPI)
  .input(['input', 'caller', 'service', 'snapshot'])
  .pipe(admit('neo.open'), ['service', 'caller'], 'result:admission')
  .pipe(
    (service: NeoService, { projectId }: OpenInput) =>
      !projectId ||
      Boolean(service.repo.getProject(service.repo.projectMerges.resolve(projectId) ?? projectId)),
    ['service', 'input'],
    'projectAvailable'
  )
  .pipe(admitNeoOpenProject, 'projectAvailable', 'result:admission')
  .pipe((service: NeoService) => service.open(), 'service', 'sessionId')
  .pipe(
    async (
      snapshot: ReadSnapshot,
      service: NeoService,
      caller: OperationCaller,
      { answers }: OpenInput
    ) => {
      const view = await snapshot(caller, undefined, undefined, answers);
      setTimeout(
        () =>
          void invokeOperation(
            service.sessions.getOperationRegistry(),
            'work.find',
            { limit: 50 },
            caller
          ).catch(() => null),
        0
      );
      return view;
    },
    ['snapshot', 'service', 'caller', 'input'],
    'view'
  )
  .pipe(
    (view: SnapshotResult, sessionId: string) => ({ ...view, sessionId }),
    ['view', 'sessionId'],
    'admission'
  )
  .endAsync('admission') as NeoRunner<OpenInput, SnapshotResult, [ReadSnapshot]>;

export const readNeoPack = (superpipe({})('neo.pack.read') as PipelineAPI)
  .input(['input', 'caller', 'service'])
  .pipe(admit('neo.pack.read'), ['service', 'caller'], 'result:admission')
  .pipe(
    (service: NeoService, { id }: PackInput) => {
      const pack = service.pack(id);
      if (!pack) return null;
      const instructions = pack.instructions();
      return { id: pack.id, describe: pack.describe, instructions };
    },
    ['service', 'input'],
    'pack'
  )
  .pipe(neoPackReadResult, ['input', 'pack'], 'admission')
  .endAsync('admission') as NeoRunner<PackInput, z.infer<typeof PackReadResult>>;

export const linkNeoSession = (superpipe({})('neo.session.link') as PipelineAPI)
  .input(['input', 'caller', 'service'])
  .pipe(admit('neo.session.link'), ['service', 'caller'], 'result:admission')
  .pipe(
    async (service: NeoService, { session }: LinkInput) =>
      (await service.resolveSessionSource(session)).source,
    ['service', 'input'],
    'source'
  )
  .pipe(markSameMachine, ['source', 'caller'], 'source')
  .pipe(neoSessionLinkResult, 'source', 'admission')
  .endAsync('admission') as NeoRunner<LinkInput, SessionSource>;

export const setNeoFront = (superpipe({})('neo.front.set') as PipelineAPI)
  .input(['input', 'caller', 'service', 'gateway'])
  .pipe(admit('neo.front.set'), ['service', 'caller'], 'result:admission')
  .pipe(
    (service: NeoService, { enabled }: FrontInput) =>
      enabled && Boolean(service.db.getGlobalSettings().neo?.front?.model),
    ['service', 'input'],
    'hasModel'
  )
  .pipe(admitNeoFrontModel, ['input', 'hasModel'], 'result:admission')
  .pipe(
    async (service: NeoService, gateway: ReturnType<typeof gatewayFor>, enabled: boolean) => {
      if (enabled) await service.prepareFront(true);
      const settings = await gateway.call(globalSettingsWrites, 'neoFront', enabled);
      await service.frontModeChanged();
      service.publishSettings?.(settings);
      service.notifyChanged();
      return { ok: true as const };
    },
    ['service', 'gateway', 'admission'],
    'admission'
  )
  .endAsync('admission') as NeoRunner<FrontInput, { ok: true }, [ReturnType<typeof gatewayFor>]>;

export const readNeoMatterHistory = (superpipe({})('neo.matter.history') as PipelineAPI)
  .input(['input', 'caller', 'service'])
  .pipe(admit('neo.matter.history'), ['service', 'caller'], 'result:admission')
  .pipe(
    (service: NeoService, { projectId, before }: HistoryInput) => {
      const scope = projectId
        ? (service.repo.projectMerges.resolve(projectId) ?? projectId)
        : undefined;
      return service.todos.read('snapshot', scope, 21, true, before);
    },
    ['service', 'input'],
    'page'
  )
  .pipe(neoMatterHistoryPage, 'page', 'selected')
  .pipe((service: NeoService) => service.installedPacks(), 'service', 'packs')
  .pipe(
    (page: MatterPage, packs: ReturnType<NeoService['installedPacks']>) =>
      readNeoTodoStatusLines(page.facts.todos, packs),
    ['page', 'packs'],
    'statusLines'
  )
  .pipe(
    (
      page: MatterPage,
      { entries, nextCursor }: ReturnType<typeof neoMatterHistoryPage>,
      packs: ReturnType<NeoService['installedPacks']>,
      statusLines: Awaited<ReturnType<typeof readNeoTodoStatusLines>>
    ) => ({
      ok: true as const,
      entries: neoSnapshotMatterEntries(
        projectNeoMatterEntries(entries, page.facts, packs, statusLines),
        20
      ).todoAsks.map(summarizeNeoMatterEntry),
      nextCursor,
    }),
    ['page', 'selected', 'packs', 'statusLines'],
    'admission'
  )
  .endAsync('admission') as NeoRunner<HistoryInput, MatterHistoryResult>;

export const retargetNeoTodo = (superpipe({})('neo.todo.retarget') as PipelineAPI)
  .input(['input', 'caller', 'service', 'identity'])
  .pipe(admit('neo.todo.retarget'), ['service', 'caller'], 'result:admission')
  .pipe(
    async (input: RetargetInput, identity: MoveIdentity) => {
      if (!input.target) return { value: input };
      const start = canonicalNeoTarget({ verb: 'start' as const, ...input.target });
      if ('reason' in start) return { reason: { ok: false, reason: start.reason } };
      const refused = await neoTargetIdentityRefusal(start.value, (adapter) =>
        identity(adapter, input.fromRef.daemon)
      );
      return refused ? { reason: { ok: false, reason: refused } } : { value: input };
    },
    ['input', 'identity'],
    'result:admission'
  )
  .pipe(
    (service: NeoService, { todoId, fromRef, target }: RetargetInput) =>
      service.todoRunner.retarget(todoId, fromRef, target),
    ['service', 'admission'],
    'admission'
  )
  .endAsync('admission') as NeoRunner<RetargetInput, z.infer<typeof TodoResult>, [MoveIdentity]>;

const RecheckPlan = z.object({
  todoId: z.string().trim().min(1),
  reason: z.string().trim().min(1),
});
const recheckPlan = (superpipe({})('neo.plan.recheck') as PipelineAPI)
  .input(['input', 'caller', 'service'])
  .pipe(
    (input: z.infer<typeof RecheckPlan>, caller: OperationCaller, service: NeoService) =>
      service.todoRunner.recheckPlan(
        input.todoId,
        Date.now(),
        input.reason,
        caller.role === 'neo' ? (caller.sessionId ?? '') : ''
      ),
    ['input', 'caller', 'service'],
    'outcome'
  )
  .endAsync('outcome') as NeoRunner<
  z.infer<typeof RecheckPlan>,
  Awaited<ReturnType<NeoService['todoRunner']['recheckPlan']>>
>;

export function createNeoOperations(
  service: NeoService,
  identity: NeoProjectIdentityPolicy,
  readWorker: NeoTodoWorkerRead,
  stagedImages?: StagedImages,
  stagedDirectory?: string,
  registerAnswer?: (handler: JobHandler) => void
) {
  const database = service.db.getDatabase();
  const mutationGateway = gatewayFor(database);
  const helperRead = (matterId: string, caller: OperationCaller) =>
    helperHolder(service.matterHolds, matterId, caller, () =>
      service.runDbOp(neoHelperSaid, matterId)
    );
  const messageStatuses: NeoMessageStatusPresenter = (items) =>
    readNeoMessageStatuses((refs) => service.db.getNeoMessageStatusFactsAsync(refs), items);
  const conversationReader = new NeoConversationReader(database, messageStatuses);
  const snapshots = new Map<string, ReturnType<typeof buildSnapshot>>();
  async function snapshot(
    caller: OperationCaller,
    requested?: string,
    cursor?: z.infer<typeof HistoryCursor>,
    answers?: boolean
  ) {
    if (caller.source !== 'rpc') {
      return buildSnapshot(caller, requested, cursor);
    }
    const key = `${answers === false ? 'bare' : 'full'}:${requested ?? ''}`;
    let pending = snapshots.get(key);
    if (!pending) {
      pending = new Promise<void>((done) => setTimeout(done, 0)).then(async () => {
        try {
          return await buildSnapshot(caller, requested, undefined, answers);
        } finally {
          snapshots.delete(key);
        }
      });
      snapshots.set(key, pending);
    }
    const view = await pending;
    if (
      caller.device?.kind === 'human' ||
      (!caller.device && caller.clientId === undefined && isLocalUser(caller))
    ) {
      return view;
    }
    const { answeredCards: _answeredCards, ...otherFields } = view;
    return otherFields;
  }
  async function buildSnapshot(
    caller: OperationCaller,
    requested: string | undefined,
    cursor?: z.infer<typeof HistoryCursor>,
    answers?: boolean
  ): Promise<z.infer<typeof SnapshotOk>> {
    const detailed = caller.source === 'rpc';
    const pageOnly = !detailed && !!cursor;
    const { scope, projects, projectRedirects, scopedRepos } =
      pageOnly && !requested
        ? { scope: undefined, projects: [], projectRedirects: [], scopedRepos: null }
        : await service.runDbOp(neoProjectAliasReads, { requested, detailed, pageOnly });
    const standaloneQuestions = (await service.todos.read('standaloneQuestions')).map(
      (question) => ({
        ...presentNeoQuestionMedia(projectNeoCardActions(question)),
        ...neoSystemCardCodes(question, [], service.installedPacks()),
      })
    );
    const humanQueue = detailed ? await service.humanQueue(standaloneQuestions) : null;
    const conversationId = detailed
      ? service.repo.conversationId()
      : service.repo.readConversationId();
    const legacyRoot =
      !detailed && conversationId === null ? service.defaultSessionId() : undefined;
    const membershipId =
      conversationId ?? (legacyRoot?.startsWith('neo:') ? legacyRoot.slice(4) : null);
    const {
      matters,
      unlisted,
      openWork,
      facts,
      historyCursor,
      queueTopics,
      inConversation,
      answeredCards,
    } = await service.todos.read(
      'snapshot',
      scope,
      10,
      true,
      undefined,
      [...new Set(humanQueue?.items.flatMap(({ askId }) => (askId === undefined ? [] : [askId])))],
      { id: membershipId, readAnswers: detailed && answers !== false }
    );
    const packs = service.installedPacks();
    const statusLines = await readNeoTodoStatusLines(facts.todos, packs);
    const { todoAsks, pinned } = neoSnapshotMatterEntries(
      projectNeoMatterEntries(matters, facts, packs, statusLines),
      detailed ? 20 : undefined
    );
    const open = todoAsks.filter(
      (entry) =>
        entry.ask.status === 'open' &&
        (!cursor ||
          entry.ask.updatedAt < cursor.updatedAt ||
          (entry.ask.updatedAt === cursor.updatedAt && entry.ask.id < cursor.id))
    );
    const page = open.slice(0, 30);
    const last = page.at(-1)?.ask;
    const shown = detailed
      ? todoAsks
      : [
          ...page,
          ...(cursor === undefined ? todoAsks.filter((entry) => entry.ask.status !== 'open') : []),
        ];
    const { working, providerNotice } = await service.runDbOp(neoWorkingReads, {});
    const remaining = Math.max(0, open.length - page.length);
    const more = {
      ...(remaining > 0 && last
        ? { asks: { count: remaining, cursor: { updatedAt: last.updatedAt, id: last.id } } }
        : {}),
      ...(working.length > 100 ? { working: { count: working.length - 100 } } : {}),
    };
    const identities = new Map<string, ReturnType<typeof service.readWorker>>();
    const worker = (ref: Parameters<typeof service.readWorker>[0]) => {
      const key = JSON.stringify(ref);
      if (!identities.has(key)) identities.set(key, service.readWorker(ref));
      return identities.get(key)!;
    };
    const notices = async (items: readonly NeoSessionNotice[]) =>
      Promise.all(
        items.map(async (notice) => {
          const current = await worker(notice.ref);
          return { ...notice, worker: current, title: current.name ?? current.id };
        })
      );
    const entries = await Promise.all(
      shown.map(async (entry) => {
        const todos = await Promise.all(
          entry.todos.map(async (todo) => ({
            ...todo,
            worker: todo.worker ? await worker(todo.worker) : null,
          }))
        );
        return {
          ...summarizeNeoMatterEntry({ ...entry, todos }),
          inConversation: inConversation?.has(entry.ask.id) ?? false,
        };
      })
    );
    const sessionId = service.defaultSessionId() ?? null;
    const counts = neoWorkCounts(openWork.todos, openWork.questions, openWork.awaitingNeo);
    counts.needsYou += standaloneQuestions.filter((question) => !question.heldAt).length;
    if (!detailed && cursor) {
      return {
        ok: true as const,
        sessionId,
        projects: [],
        todoAsks: entries,
        ...counts,
        ...(unlisted > 0 ? { omitted: { asks: unlisted } } : {}),
        ...(Object.keys(more).length ? { more } : {}),
      };
    }
    const groups = await Promise.all(
      latestNeoSessionNoticeGroups(service.sessionNoticeGroups).map(async (group) => {
        const current = await notices(group.notices);
        return { ...group, ...neoSessionNoticeLine(current), notices: current };
      })
    );
    const packRows = await Promise.all(
      service.packs().map(async (pack) => ({
        pack: pack.id,
        rows: (await pack.snapshotRows?.(scopedRepos, Date.now(), pinned)) ?? [],
      }))
    );
    return {
      ok: true as const,
      sessionId,
      session: sessionId ? await worker({ adapter: 'hyperneo', id: sessionId }) : null,
      ...(detailed
        ? {
            standingRules: neoStandingRules(service.db.getGlobalSettings?.().neo),
            standingRuleSources: service.db.getGlobalSettings?.().neo?.standingRuleSources,
          }
        : {}),
      ...(caller.source === 'rpc'
        ? {
            conversationId,
            projectRedirects,
          }
        : {}),
      projects,
      ...(caller.source === 'rpc' ? { sessionNotices: await notices(service.sessionNotices) } : {}),
      sessionNoticeGroups: groups,
      ...(caller.source === 'rpc'
        ? {
            wakes: await service.runDbOp(neoWakeReads, {
              conversationId: conversationId ?? '',
              limit: NEO_SESSION_MESSAGES_SHOWN,
            }),
          }
        : {}),
      mutedSessions: service.db.getGlobalSettings?.().neo?.mutedSessions ?? [],
      preferences: service.modelPreference(),
      ...(detailed ? { packPreferences: service.packPreferences() } : {}),
      todoAsks: entries,
      ...(answeredCards ? { answeredCards } : {}),
      ...(standaloneQuestions.length ? { standaloneQuestions } : {}),
      ...(humanQueue ? { humanQueue: { ...humanQueue, topics: queueTopics } } : {}),
      ...counts,
      historyCursor,
      ...(!detailed && Object.keys(more).length ? { more } : {}),
      ...(unlisted > 0 ? { omitted: { asks: unlisted } } : {}),
      packRows: packRows.filter(({ rows }) => rows.length > 0),
      ...(providerNotice ? { providerNotice } : {}),
      working: working.slice(0, 100),
    };
  }
  const muteSession = (superpipe({})('neo.session.mute') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (caller: OperationCaller) => admitNeoCaller(service, caller, 'neo.session.mute'),
      'caller',
      'result:admission'
    )
    .pipe(
      (input: z.infer<typeof SessionMute>) =>
        gatewayFor(service.db.getDatabase()).call(
          globalSettingsWrites,
          'neoMute',
          input.key,
          input.muted
        ),
      'input',
      'updated'
    )
    .pipe(
      (updated: GlobalSettings) => {
        service.publishSettings?.(updated);
        service.notifyChanged();
        return { ok: true as const, mutedSessions: updated.neo!.mutedSessions! };
      },
      'updated',
      'admission'
    )
    .endAsync('admission') as (
    input: z.infer<typeof SessionMute>,
    caller: OperationCaller
  ) => Promise<z.infer<typeof SessionMuteResult>>;
  const followSession = (superpipe({})('neo.session.follow') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (caller: OperationCaller) => admitNeoCaller(service, caller, 'neo.session.follow'),
      'caller',
      'result:admission'
    )
    .pipe(
      async (input: LinkInput, caller: OperationCaller) => {
        const found = await service.resolveSessionSource(
          input.session,
          true,
          caller.sessionId,
          caller
        );
        return (
          found.source ?? {
            ok: false as const,
            reason: 'session_unavailable',
            ...('detail' in found && found.detail ? { detail: found.detail } : {}),
          }
        );
      },
      ['input', 'caller'],
      'admission'
    )
    .endAsync('admission') as (input: LinkInput, caller: OperationCaller) => Promise<unknown>;
  const trackSession = (superpipe({})('neo.session.track') as PipelineAPI)
    .input(['input', 'caller', 'now'])
    .pipe(
      (caller: OperationCaller) => admitNeoCaller(service, caller, 'neo.session.track'),
      'caller',
      'result:track'
    )
    .pipe(() => service.runDbOp(neoSessionTrackRootRead, null), 'caller', 'result:track')
    .pipe((root: string) => root, 'track', 'root')
    .pipe(
      (input: z.infer<typeof SessionTrack>) =>
        findNeoSessionNotice(service.trackableNotices, input.key),
      'input',
      'result:track'
    )
    .pipe(
      (root: string, notice: NeoSessionNotice, now: number) =>
        service.trackSession(root, notice, now),
      ['root', 'track', 'now'],
      'track'
    )
    .endAsync('track') as (
    input: z.infer<typeof SessionTrack>,
    caller: OperationCaller,
    now: number
  ) => Promise<z.infer<typeof SessionTrackResult>>;
  const saveRules = (superpipe({})('neo.rule.save') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (_input: z.infer<typeof SaveRules>, caller: OperationCaller) =>
        admitNeoCaller(service, caller, 'neo.rule.save'),
      ['input', 'caller'],
      'result:save'
    )
    .pipe(
      (input: z.infer<typeof SaveRules>) =>
        gatewayFor(service.db.getDatabase()).call(globalSettingsWrites, 'neoRules', input),
      'input',
      'result:save'
    )
    .pipe(
      (updated: GlobalSettings) => {
        service.publishSettings?.(updated);
        void service.rulesChanged();
        return { ok: true as const, standingRules: updated.neo!.standingRules! };
      },
      'save',
      'save'
    )
    .endAsync('save') as (
    input: z.infer<typeof SaveRules>,
    caller: OperationCaller
  ) => Promise<z.infer<typeof RulesResult>>;
  const isNeoSession = (sessionId: string) =>
    service.repo.getBindingBySession(sessionId)?.kind === 'neo';
  const inputReads: NeoInputReads = {
    input: async (caller, id) =>
      caller.sessionId ? (await service.receivedHumanInputs(caller.sessionId, [id]))[0] : null,
    publication: (id) => {
      const conversationId = service.repo.conversationId();
      return conversationId ? service.publications.read(conversationId, id) : null;
    },
  };
  const todoControls: NeoTodoControls = {
    enabledPacks: () => service.packs(),
    userFolder: service.userFolder,
    desktopModels: () => service.db.getGlobalSettings().desktopControlModels ?? [],
    resolveTarget: (ref) =>
      readWorker(ref, (target) =>
        resolveNeoTodoTarget(target, (name, input) =>
          invokeOperation(service.sessions.getOperationRegistry(), name, input, {
            source: 'internal',
            role: 'neo',
          })
        )
      ),
    recompute: (todo, patch) => service.todoRunner.recompute(todo, patch),
    advance: () => service.todoRunner.advance(),
    refreshIdentity: (todoId) => service.todoRunner.refreshIdentity(todoId),
    identity: async (adapter, daemon) => {
      if (!daemon)
        return service.workAdapters?.().find((candidate) => candidate.id === adapter)?.identity;
      const outcome = await invokeOperation(
        service.sessions.getOperationRegistry(),
        'work.adapters',
        { daemon },
        { source: 'internal', role: 'neo' }
      );
      const catalog =
        outcome.kind === 'completed' && WorkAdaptersResultSchema.safeParse(outcome.value);
      return catalog && catalog.success && catalog.data.ok
        ? catalog.data.value.find((candidate) => candidate.id === adapter)?.identity
        : undefined;
    },
    proceed: (todoId, message) => service.todoRunner.proceed(todoId, message),
    retry: (todoId, message, noSession) => service.todoRunner.retry(todoId, message, noSession),
    stop: (todo) => service.todoRunner.stop(todo),
    readWorkerStatus: (todoId) => service.todoRunner.readWorkerStatus(todoId),
  };
  return [
    createRestartReservationOperation(() => {
      const id = service.repo.defaultBinding()?.sessionId;
      return {
        neo: id
          ? (service.sessions.getCachedSession(id)?.getProcessingState().status ?? 'unavailable')
          : 'unavailable',
        streams: voiceStreamsBusy(),
        speech: service.speech.restartBusy(),
      };
    }),
    ...createPeerOperations(service),
    ...service.speech.operations,
    createNeoProjectForgetOperation(service.repo, async (repos) => {
      for (const pack of service.installedPacks()) pack.forgetRepositories?.(repos);
      await service.refreshPackPreferences();
    }),
    createNeoRetryOperation(service),
    createNeoIntakeOperation(
      service.db,
      service.repo,
      () => service.notifyChanged(),
      stagedImages,
      stagedDirectory,
      (sessionId, now) => service.speech.spokenReplies(sessionId, now)
    ),
    createNeoReorganizeOperation(neoReorganizeRuntime(service, identity)),
    createNeoProjectListOperation(service.repo, hostname),
    service.publicationOperation,
    createNeoPublicationReadOperation(service.publications, (items) =>
      service.presentPublications(items)
    ),
    ...createMemoryOperations(
      new NeoMemoryRepository(service.db.gateway, () => service.db.getEmbedder()),
      isNeoSession
    ),
    createNeoConversationReadOperation(
      service.repo,
      conversationReader,
      (message) => service.messageNames(message),
      service.db.getDatabase(),
      (items) => service.presentPublications(items)
    ),
    createNeoTimelineReadOperation(conversationReader, (items, lookups) =>
      service.presentPublications(items, lookups)
    ),
    createNeoConversationAskReadOperation(
      service.repo,
      service.asks,
      messageStatuses,
      service.db.getDatabase()
    ),
    createNeoConversationImageReadOperation(service.repo, service.asks),
    createNeoDraftRecoveryOperation(service),
    defineOperation({
      name: 'neo.plan.recheck',
      description:
        'Start another check attempt for the current merged plan after its previous attempt ends. Give the reason for retrying.',
      inputSchema: RecheckPlan,
      resultSchema: z.discriminatedUnion('accepted', [
        z.object({ accepted: z.literal(true) }),
        z.object({ accepted: z.literal(false), reason: z.string() }),
      ]),
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: (input, caller) => recheckPlan(input, caller, service),
    }),
    ...createNeoRuleQuestions(service),
    ...createPackPreferenceQuestions(
      service.db.getDatabase(),
      service.todos,
      () => service.installedPacks(),
      () => service.db.getGlobalSettings().language,
      () => service.refreshPackPreferences(),
      () => service.repo.defaultBinding()?.sessionId
    ),
    createNeoPreferenceOperation(service),
    createNeoFrontModelOperation(service),
    ...createPackPreferenceOperations(service.db.getDatabase(), () => service.installedPacks(), {
      holdNotice: (db, change) => service.holdPreferenceNotice(db, change),
      refresh: () => service.refreshPackPreferences(),
    }),
    ...wireNeoTodoMutations(
      (writePause) =>
        createNeoTodoOperations(
          service.todos,
          service.todoSessions,
          todoControls,
          () => service.installedPacks(),
          createArtifactRefReader(() => service.db.getDatabase()),
          (todos) => service.todoWorkers(todos),
          inputReads,
          writePause
        ),
      {
        gateway: mutationGateway,
        write: mutationGateway.run.bind(mutationGateway),
        userFolder: service.userFolder,
        packs: () => service.installedPacks(),
        enabledPacks: todoControls.enabledPacks,
        artifact: createArtifactRefReader(() => service.db.getDatabase()),
        stop: (todo) => service.todoRunner.stop(todo),
        resolveTarget: todoControls.resolveTarget,
        identity: todoControls.identity,
        desktopModels: todoControls.desktopModels,
        readFolder: (todo) => service.todoRunner.readFolder(todo),
        tellLeftovers: (todo, message) => service.todoRunner.tellLeftovers(todo, message),
        advance: () => service.todoRunner.advance(),
        askDoer: (todoId) =>
          service.todoRunner.checkNow([todoId], (message, error) =>
            new Logger('Neo').warn(message, error)
          ),
        changed: () => service.notifyChanged(),
        project: (todos) => service.todoWorkers(todos),
      }
    ),
    createNeoCardSearchOperation(
      (query, cursor, limit) => service.db.searchNeoCardsAsync(query, cursor, limit),
      (caller) => admitNeoCaller(service, caller, 'neo.matter.search')
    ),
    ...createNeoMatterReadOperations(
      service.todos,
      () => service.installedPacks(),
      (caller) => admitNeoCaller(service, caller, 'neo.matter.read'),
      (todos) => service.todoWorkers(todos),
      helperRead
    ),
    createNeoHelperReportOperation({
      admit: (caller) => admitNeoCaller(service, caller, 'neo.helper.report'),
      given: (sessionId) => service.attentionClone.given(sessionId),
      todo: (id) => service.todos.getTodo(id),
      runDbOp: service.runDbOp,
      holds: service.matterHolds,
    }),
    createNeoTodoAccountsOperation(service, mutationGateway),
    createNeoTodoReadOperation(
      service.todos,
      service.todoSessions,
      (caller) => admitNeoCaller(service, caller, 'neo.todo.read'),
      (todos) => service.todoWorkers(todos),
      helperRead
    ),
    ...createNeoDoneTodosOperations(
      service.todos,
      service.todoSessions,
      () => service.installedPacks(),
      (caller) => admitNeoCaller(service, caller, 'neo.matter.doneTodos'),
      (todos) => service.todoWorkers(todos)
    ),
    ...createNeoMatterRecordOperations(
      service.todos,
      service.todoSessions,
      todoControls,
      (projectId) => service.repo.resolveProjectRef(projectId),
      isNeoSession,
      () => service.repo.listProjects(),
      () => service.installedPacks(),
      (todos) => service.todoWorkers(todos),
      {
        gateway: mutationGateway,
        changed: () => service.notifyChanged(),
        language: () => service.db.getGlobalSettings().language,
      }
    ),
    ...createNeoQuestionOperations(
      service.todos,
      (run) =>
        registerAnswer?.((job) =>
          run(job, async (owner, question, note) => {
            if (
              question.cause === NEO_SETTING_PROPOSAL &&
              question.todoId &&
              question.subject &&
              'options' in question.subject &&
              question.subject.attempt &&
              [question.answer].flat()[0] !== question.options?.at(-1)
            ) {
              await service.todoRunner.recheckPlan(
                question.todoId,
                Date.now(),
                undefined,
                owner,
                question.subject.attempt
              );
              return;
            }
            if (service.todos.getMatter(question.askId)?.doneWhen) return service.advanceGoals();
            return service.deliverForward(
              owner,
              `${NEO_ANSWER_NOTE.button}${question.id}`,
              note,
              owner,
              'event'
            );
          })
        ),
      async (caller, ids) => {
        if (!caller.sessionId) return [];
        const received = await service.receivedHumanInputs(caller.sessionId, ids);
        return ids.filter((_id, index) => received[index]);
      },
      createArtifactRefReader(() => service.db.getDatabase()),
      (ref) => service.readQuestionSource(ref),
      async (caller, ids, askId) => {
        const consumed = caller.consumedInputIds?.length
          ? caller.consumedInputIds.slice(-100)
          : caller.consumedInputId
            ? [caller.consumedInputId]
            : [];
        const source = ids ?? consumed;
        const inputs = caller.sessionId
          ? await service.receivedHumanInputs(caller.sessionId, source)
          : [];
        const conversationId = service.repo.conversationId();
        const relatedInputs = inputs.filter(
          (input): input is NonNullable<typeof input> =>
            !!input &&
            (!input.replyTo ||
              input.replyTo.kind === 'message' ||
              readNeoReply(input.replyTo, service.todos)?.ask?.id === askId)
        );
        const complete = ids
          ? inputs.length && relatedInputs.length === inputs.length
          : relatedInputs.length;
        return conversationId && complete
          ? {
              conversationId,
              sourceMessageIds: ids ? source : relatedInputs.map((input) => input.requestId),
              language: service.db.getGlobalSettings().language,
            }
          : null;
      },
      (id) => service.notifyPublicationsChanged(id),
      (questionId) => service.deliverQuestionAnswers(questionId),
      inputReads,
      () => service.installedPacks(),
      (input, caller) =>
        input.todoId
          ? service.relayWorkerQuestion({ ...input, todoId: input.todoId }, caller.sessionId)
          : service.relaySessionQuestion(input, caller.sessionId, Date.now()),
      () => service.db.getGlobalSettings().language,
      service.buttonOnlyCard,
      (messageId) => {
        const conversationId = service.repo.conversationId();
        return conversationId ? service.asks.read('find', conversationId, messageId) : null;
      },
      (todoId) => service.waitingSource(todoId)
    ),
    defineOperation({
      name: 'neo.open',
      description: neoToolDescription('neo.open'),
      inputSchema: Scope,
      resultSchema: Snapshot,
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: (input, caller) => openNeo(input, caller, service, snapshot),
    }),
    defineOperation({
      name: 'neo.restart',
      description: neoToolDescription('neo.restart'),
      inputSchema: z.object({}).strict(),
      resultSchema: z.union([Failure, z.object({ ok: z.literal(true), sessionId: z.string() })]),
      policy: { safetyClass: 'human_only' },
      execute: (input, caller) => restartNeo(input, caller, service),
    }),
    defineOperation({
      name: 'neo.rule.save',
      description: neoToolDescription('neo.rule.save'),
      inputSchema: SaveRules,
      resultSchema: RulesResult,
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: async (input, caller) => saveRules(input, caller),
    }),
    defineOperation({
      name: 'neo.session.link',
      description: neoToolDescription('neo.session.link'),
      inputSchema: SessionLinkInput,
      resultSchema: z.union([Failure, WorkerOpenSourceSchema.nullable()]),
      policy: { safetyClass: 'read' },
      execute: (input, caller) => linkNeoSession(input, caller, service),
    }),
    defineOperation({
      name: 'neo.session.follow',
      description: neoToolDescription('neo.session.follow'),
      inputSchema: SessionLinkInput,
      resultSchema: z.union([
        Failure.extend({ detail: z.string().optional() }),
        WorkerOpenSourceSchema,
      ]),
      policy: { safetyClass: 'mutate' },
      execute: async (input, caller) => followSession(input, caller),
    }),
    defineOperation({
      name: 'neo.front.set',
      description: 'Set fast replies for text and voice.',
      inputSchema: z.object({ enabled: z.boolean() }).strict(),
      resultSchema: z.union([Failure, z.object({ ok: z.literal(true) })]),
      policy: { safetyClass: 'human_only' },
      execute: (input, caller) => setNeoFront(input, caller, service, mutationGateway),
    }),
    defineOperation({
      name: 'neo.session.mute',
      description: neoToolDescription('neo.session.mute'),
      inputSchema: SessionMute,
      resultSchema: SessionMuteResult,
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: async (input, caller) => muteSession(input, caller),
    }),
    defineOperation({
      name: 'neo.session.track',
      description: neoToolDescription('neo.session.track'),
      inputSchema: SessionTrack,
      resultSchema: SessionTrackResult,
      policy: { safetyClass: 'human_only' },
      execute: (input, caller) => trackSession(input, caller, Date.now()),
    }),
    ...service.installedPacks().flatMap((pack) =>
      (pack.operations ?? []).map((operation) => {
        validatePackRunner(operation);
        return {
          ...operation,
          pack: { id: pack.id, enabledIds: service.enabledOperationPackIds },
          execute:
            guardRetainedPackPipeline(operation, (caller, name) =>
              admitNeoCaller(service, caller, name)
            ) ??
            guardLegacyPackOperation(operation.name, operation.execute, (caller, name) =>
              admitNeoCaller(service, caller, name)
            ),
        };
      })
    ),
    defineOperation({
      name: 'neo.pack.read',
      description: neoToolDescription('neo.pack.read'),
      inputSchema: PackRead,
      resultSchema: PackReadResult,
      policy: { safetyClass: 'read', roles: ['neo'] },
      execute: (input, caller) => readNeoPack(input, caller, service),
    }),
    defineOperation({
      name: 'neo.matter.history',
      description: neoToolDescription('neo.matter.history'),
      inputSchema: z.object({ projectId: z.string().optional(), before: HistoryCursor }),
      resultSchema: matterSchema(
        z.union([
          Failure,
          z.object({
            ok: z.literal(true),
            entries: z.array(NeoMatterEntrySchema),
            nextCursor: HistoryCursor.nullable(),
          }),
        ])
      ),
      policy: { safetyClass: 'read', roles: ['neo'] },
      execute: async (input, caller) =>
        toMatter(await readNeoMatterHistory(input, caller, service)),
    }),
    defineOperation({
      name: 'neo.snapshot',
      description: neoToolDescription('neo.snapshot'),
      inputSchema: SnapshotInput,
      resultSchema: Snapshot,
      policy: { safetyClass: 'read', roles: ['neo'] },
      execute: (input, caller) => readNeoSnapshot(input, caller, service, snapshot),
    }),
    defineOperation({
      name: 'neo.todo.retarget',
      description: neoToolDescription('neo.todo.retarget'),
      inputSchema: RetargetInput,
      resultSchema: TodoResult,
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: (input, caller) => retargetNeoTodo(input, caller, service, todoControls.identity!),
    }),
    createNeoProjectSaveOperation(service),
  ];
}
