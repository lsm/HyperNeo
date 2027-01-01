import { hasOpenActionCards } from '../../storage/repositories/idle-work-reads-worker.ts';
import { neoTodoWorkRefusal, readNeoImplementations } from './todo-work.ts';
import { neoHumanInputReads } from '../../storage/repositories/neo-human-input-worker.ts';
import { neoUnresolvedHumanInputs } from '../../storage/repositories/neo-turn-list-worker.ts';
import type { RemoteControlState } from '@hyperneo/shared/types/remote-control';
import { hasClaudeDesktopLinkHold } from '../drivers/claude-desktop-link-hold.ts';
import { neoHumanMessageRef, neoInputWords, type NeoInputReads } from './input-matter.ts';
import { decideCardsAfterHumanMessage } from './stale-card-decision.ts';
import type { NeoTurnEntry } from './attention/turn-list.ts';
import { registerNeoTurnContext } from './turn-context.ts';
import { planBreakdownLine, rankAvailableLines } from './plan-check.ts';
import { getAvailableModels } from '../model-service.ts';
import {
  neoPlanCheckReads,
  neoPlanCheckWrites,
} from '../../storage/repositories/neo-plan-check-worker.ts';
import { workerInputWrites } from '../../storage/repositories/worker-input-worker.ts';
import { selectSendOrigin } from '../messaging/message-send.ts';
import { frontSessionId, isPublicationSpeaker, frontModeNote } from './front-mode.ts';
import { frontSession } from './front-session.ts';
import { createWorkerNameSource } from '../drivers/worker-names.ts';
import { saveLocalSessions } from '../drivers/work-session-sync.ts';
import type { NeoWorkerNameSource } from './worker-name.ts';
import { sweepNeoTrackerMirrors } from './tracker-mirror.ts';
import { createQuestionRetirement } from './question-retirement.ts';
import { neoCardActionWrites } from '../../storage/repositories/neo-card-action-worker.ts';
import { relayEnrollmentFor } from '../relay/relay-enrollment.ts';
import { NeoSpeech } from './speech.ts';
import { ensurePrompt } from '../agent/message-delivery-outbox.ts';
import { startEffort } from '../agent/session-engine.ts';
import type { RunDbOp } from '../../storage/db-gateway/db-op.ts';
import { neoFrontTargetsReads } from '../../storage/repositories/neo-front-targets-read.ts';
import { neoSessionTrackWrites } from '../../storage/repositories/neo-session-track-write.ts';
import {
  neoMatterSettlementWrites,
  neoMatterTurnedSettleReads,
  neoMatterTurnedSettleWrites,
} from '../../storage/repositories/neo-matter-settlement.ts';
import { createNeoQuestionAnswerDelivery } from './question-answer-delivery.ts';
import {
  neoAnswerDeliveryReads,
  neoProjectBindingRead,
  neoWorkingReads,
} from '../../storage/repositories/neo-refresh-reads.ts';
import { applyWorkerCardAction } from './worker-card-action.ts';
import { wakeFailedHyperneoSession } from './query-failure.ts';
import type { UUID } from 'node:crypto';
import type { SDKMessage, SDKUserMessage } from '@hyperneo/shared/sdk';
import {
  NeoSessionMessageRepository,
  WORKER_BATCH_SENDER,
} from '../../storage/repositories/neo-session-message-repository.ts';
import { heldNeoNotes } from '../../storage/repositories/neo-attention-round-read.ts';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import type { Database as SqliteDatabase } from '../../storage/sqlite-compat.ts';
import { globalSettingsWrites } from '../../storage/repositories/global-settings-writes.ts';
import {
  NeoWakeQueueRepository,
  neoWakeQueueWrite,
} from '../../storage/repositories/neo-wake-queue-repository.ts';
import { createMailboxEntry } from '../mailbox/entry.ts';
import { sessionEventSubmission } from '../external-events/session-event-delivery.ts';
import { neoFrontDeliveryWrites } from '../../storage/repositories/neo-front-input-worker.ts';
import { checkActionCard } from './action-card-check.ts';
import { requireHumanCard } from './human-card.ts';
import {
  createNeoWorkerQuestionWriter,
  expectedReportLanguage,
  NO_STAGED_WORKER_QUESTION,
  stageNeoWorkerQuestion,
} from './question-operations.ts';
import {
  type StagedWorkerQuestion,
  type TurnQuestionStage,
  turnQuestionStage,
} from '../work-queue/follow-through.ts';
import {
  sessionSender,
  type SessionReportHandler,
  type SendMessageResultSchema,
} from '../messaging/message-send.ts';
import { publishDroppedWork } from './dropped-work.ts';
import { wakeStalledAsks } from './stalled-asks.ts';
import { sweepNeoWork, watchNeoAsks } from './work-sweep.ts';
import { neoDerivedId } from './derived-id.ts';
import { NEO_REQUEST_REPLY, type NeoRequestReply } from './request-todo.ts';
import { decideRequestReplyOutcome } from './request-reply-outcome.ts';
import { planRequestReplyRoute } from './request-reply-route.ts';
import type { Job } from '../../storage/repositories/job-queue-repository.ts';
import {
  workCleanupReads,
  workCleanupWrites,
} from '../../storage/repositories/work-cleanup-worker.ts';
import { statfs } from 'node:fs/promises';
import { getDataDir } from '../data-dir.ts';
import { closeEndedDesktopTabs, type DesktopSweepReply } from '../desktop/close-ended.ts';
import { desktopTodoEnds, endDesktopTodos, noteDesktopTodoSent } from '../desktop/end-todos.ts';
import { desktopCallAuditWrite } from '../desktop/call-audit.ts';
import { desktopTodosRead, liveDesktopTodos } from '../desktop/opt-in.ts';
import {
  prepareWorkerAction,
  readWorkerActionSnapshot,
  type WorkerActionScope,
} from '../desktop/worker-action.ts';
import { guardDisk, requestWorkCleanupSweep } from '../work-cleanup/disk-guard.ts';
import { parseProcessingState } from '../session/session-reads.ts';
import { workerIdentity } from '@hyperneo/shared/types/worker-identity';
import { z } from 'zod';
import type { TimelineLookups } from './conversation-timeline-read-operation.ts';
import { readNeoSessionSource } from './session-open-source.ts';
import { SessionLinkRetry } from './session-link-retry.ts';
import { presentNeoPublications } from './publication-presentation.ts';
import type { NeoPublication } from '@hyperneo/shared/types/neo-publication';
import { fillPrompt, NEO_PREFERENCE_CHANGED, NEO_SESSION_TRACK } from '@hyperneo/prompts';
import { listDeclaredPackPreferences, type PackPreferenceChange } from './preference-operations.ts';
import type {
  GlobalSettings,
  MessageHub,
  Provider,
  Session,
  SessionConfig,
} from '@hyperneo/shared';
import type { NeoQuestion, NeoQuestionSource, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { NeoPublicationInput } from '@hyperneo/shared/types/neo-publication';
import type { NeoWorkingEvent } from '@hyperneo/shared/types/neo-snapshot';
import {
  type NeoModelPreference,
  neoStandingRules,
  neoTodoLimits,
} from '@hyperneo/shared/types/settings';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../../storage/database.ts';
import {
  ACTION_CARD_LIFETIME_MS,
  NeoMatterRepository,
} from '../../storage/repositories/neo-matter-repository.ts';
import { NeoMemoryRepository } from '../../storage/repositories/neo-memory-repository.ts';
import { recallWorkerBriefMemories } from './worker-brief-memories.ts';
import { NeoConversationAskRepository } from '../../storage/repositories/neo-conversation-ask-repository.ts';
import {
  NeoPublicationRepository,
  neoPublicationWrites,
} from '../../storage/repositories/neo-publication-repository.ts';
import { NeoRepository } from '../../storage/repositories/neo-repository.ts';
import { NeoSessionSeenRepository } from '../../storage/repositories/neo-session-seen-repository.ts';
import {
  NeoTodoSessionRepository,
  neoTodoSessionReads,
  neoWorkerKey,
} from '../../storage/repositories/neo-todo-session-repository.ts';
import { createArtifactRefReader } from '../artifacts/read-operations.ts';
import { sessionWorkerRef } from './worker-identity.ts';
import type { WorkAdapter, WorkRef, WorkTurnFact } from '../drivers/types.ts';
import {
  readWorkTurnCursor,
  recordWorkTurns,
} from '../../storage/repositories/work-turn-repository.ts';
import { runLagPhase } from '../event-loop-activity.ts';
import type { DaemonInternalEventMap, InternalEventBus } from '../internal-event-bus.ts';
import { Logger } from '../logger.ts';
import { parseRemoteAddress, renderAddress } from '../mailbox/address.ts';
import type { MailboxMessageContent } from '../mailbox/entry.ts';
import { handoffPromptToMailbox } from '../mailbox/handoff.ts';
import { createOperationInvoker, invokeOperation } from '../operations/invoke.ts';
import type { OperationCaller } from '../operations/registry.ts';
import { onHumanDevicesReset } from '../pairing/human-device-reset.ts';
import { remoteDaemons } from '../remote-daemons/registry.ts';
import { workStartedSessionReads } from '../../storage/repositories/work-started-sessions-worker.ts';
import type { SessionManager } from '../session/session-manager.ts';
import { driverWorkCaller, readDriverLive, readDriverOutcome } from './driver-work.ts';
import { readCatchUpWorkers } from '../../storage/repositories/work-delivery-input-repository.ts';
import { catchUpTodoTurns, recordWorkerTurns } from './turn-recording.ts';
import { neoFolder, neoUserFolder } from './folder.ts';
import { isNeoButtonOnlyCard } from './button-only-card.ts';
import { openNeoDefaultSession } from './inbox.ts';
import {
  effectiveNeoPreference,
  isNeoPreferenceLimited,
  type NeoLiveSwitch,
  planNeoAlignment,
  planPreferredReturn,
  preferenceFromSession,
  requireNeoPreferenceModel,
} from './model-preference.ts';
import { neoEnabledPacks, neoPackBriefs, neoPacks } from './pack-selection.ts';
import {
  type NeoPack,
  type NeoPackBrief,
  type NeoPackRuntime,
  type NeoTodoCheckPeer,
  readNeoTodoStatusLines,
} from './pack-contract.ts';
import { NEO_ATTENTION_KINDS } from './attention/decide.ts';
import { createNeoAttentionSweep, neoStepOwners, readNeoSteps } from './attention/sweep.ts';
import { neoTurnEffects } from './attention/turn-beat.ts';
import { neoWorkerAwaitsHuman } from './worker-blocker.ts';
import { createNeoAttentionClone } from './attention/clone.ts';
import { createNeoGoalRounds } from './attention/goal-round.ts';
import type { CreateSessionParams } from '../session/session-lifecycle.ts';
import { archiveEndedNeoChild } from './child-session.ts';
import { createNeoMatterGuard } from './matter-guard.ts';
import { createNeoMatterHolds } from './matter-holds.ts';
import { createNeoAttentionRound } from './attention/round.ts';
import { neoHumanQueue } from './human-queue.ts';
import { driverHealthEvents } from '../drivers/driver-health.ts';
import { holdNeoWorkerReport } from './attention/hold-report.ts';
import { createNeoAttention, neoAttentionDelivery } from './attention/tell.ts';
import { recordNeoWorkerReport } from '../../storage/repositories/neo-worker-report-write.ts';
import { decidePlanCheck, type PlanCheckRefusal, type PlanCheckScope } from './todo-follow-up.ts';
import { planNeoRemainingRecord, type NeoRemainingReport } from './todo-remaining.ts';
import { neoPromptTools, planNeoSessionConfig } from './session-config.ts';
import { changeSessionToolChoice } from '../tools/change-session-tool-choice.ts';
import { createNeoPublicationOperation } from './publication-operation.ts';
import {
  neoSessionQuestionAttention,
  keepNeoSessionNotices,
  type NeoSessionNotice,
  type NeoSessionNoticeGroup,
} from './session-watch.ts';
import { NeoSessionWatcher } from './session-watcher.ts';
import { findNeoSessionNotice } from './session-track.ts';
import { createNeoTodoRunner, type NeoTodoRunner } from './todo-runner.ts';
import { breakdownPolicy, planBreakdownSteps } from './plan-breakdown.ts';
import { neoEvidencePathRefusal } from './core-todo-checks.ts';
import { neoTodoPlaceRefusal, planNeoTodoDraft } from './todo-operations.ts';
import { neoModelCompaction } from './session-policy.ts';
import { neoWorkingKey } from './working.ts';
import { ProviderCredentialManager } from '../credentials/provider-credential-manager.ts';
import { resolveSpeechPart, savedVoiceKeys } from '../voice/voice-parts.ts';

type SessionReport = Parameters<SessionReportHandler>[0];

function messageText({ message }: SessionReport): string {
  const { content } = message.message;
  return typeof content === 'string'
    ? content
    : content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
}

const reportText = (input: SessionReport) => input.handoff?.text ?? messageText(input);

type RemainingFacts = {
  todo: Parameters<typeof planNeoRemainingRecord>[0];
  sender: Parameters<typeof planNeoRemainingRecord>[1];
  report: Parameters<typeof planNeoRemainingRecord>[2];
};

type WorkerQuestionRelay = { todoId: string; title: string; options: string[] };
type WorkerQuestionRelayFacts = {
  staged: StagedWorkerQuestion;
  ref: WorkRef;
  sessionId: string;
  turnId: string | undefined;
  stage: TurnQuestionStage | null;
};

const MAX_TIMELINE_FINDS = 12;

export class NeoService {
  readonly repo: NeoRepository;
  readonly speech: NeoSpeech;
  readonly publications: NeoPublicationRepository;
  readonly asks: NeoConversationAskRepository;
  readonly publish: ReturnType<typeof createNeoPublicationOperation>['publish'];
  readonly publicationOperation: ReturnType<typeof createNeoPublicationOperation>['operation'];
  readonly todos: NeoMatterRepository;
  readonly todoSessions: NeoTodoSessionRepository;
  readonly todoRunner: NeoTodoRunner;
  readonly attention: ReturnType<typeof createNeoAttention>;
  readonly attentionClone: ReturnType<typeof createNeoAttentionClone>;
  readonly goalRounds: ReturnType<typeof createNeoGoalRounds>;
  readonly matterHolds = createNeoMatterHolds();
  private neoTurnRunning = false;
  private readonly attentionRound: ReturnType<typeof createNeoAttentionRound>;
  private readonly sweepAttention: (now: number) => Promise<void>;
  readonly runDbOp: RunDbOp;
  get sessionNotices(): NeoSessionNotice[] {
    return keepNeoSessionNotices(
      this.sessionWatcher.sessionNotices,
      this.sessionWatcher.modelHoldNotices
    );
  }

  get sessionNoticeGroups(): NeoSessionNoticeGroup[] {
    return this.sessionWatcher.sessionNoticeGroups;
  }

  get trackableNotices(): NeoSessionNotice[] {
    return [
      ...this.sessionWatcher.sessionNoticeGroups.flatMap((group) => group.notices),
      ...this.sessionWatcher.sessionNotices,
    ];
  }

  workerNames?: NeoWorkerNameSource;
  workAdapters?: () => readonly WorkAdapter[];

  readonly sessionWatcher: NeoSessionWatcher;
  private sweeping = false;
  private watching: Promise<unknown> | null = null;
  private closingTabs: Promise<DesktopSweepReply> | null = null;
  private endingTodos: Promise<unknown> | null = null;
  private endTodosAgain = false;
  private disposed = false;
  private diskHold: string | null = null;
  private catchingUpTurns = false;
  private readonly liveSince = Date.now();
  private readonly turnsSeen = new Map<string, number>();
  filePacks: readonly NeoPack[] = [];
  readonly builtinPacks: NeoPack[];
  private readonly defaultPacks: readonly string[];
  readonly packOperations: NeoPackRuntime['operations'];
  readonly notifyChanged: () => void;
  private readonly noteWorking: () => Promise<void>;
  private workingKey = '';
  readonly notifyPublicationsChanged: (conversationId: string) => void;
  readonly notifySessionLinkChanged: (ref: WorkRef, state?: RemoteControlState) => void;
  private readonly sessionLinkRetry = new SessionLinkRetry(
    (ref) => this.hasLinkedClaudeSession(ref),
    async (ref) => {
      const followed = await this.resolveSessionSource(
        ref,
        true,
        this.defaultSessionId() ?? undefined
      );
      if ('retryRef' in followed && followed.retryRef) return 'connecting';
      if (followed.status === 'unavailable' && followed.detail) {
        this.notifySessionLinkChanged(ref);
        return 'refused';
      }
      const { source } = followed;
      return typeof source?.remoteControl === 'string' ? source.remoteControl : undefined;
    },
    (error) => this.log.warn('Could not retry a linked Desktop session', error)
  );
  private triggerTimer?: ReturnType<typeof setTimeout>;
  private readonly triggerDeliveryRetryAt = new Map<string, number>();
  private opening: Promise<string> | null = null;
  private readonly deliveries = new Map<string, Promise<void>>();
  private actionWatch?: ReturnType<typeof setInterval>;
  private readonly checkingCards = new Set<string>();
  private cardActionRecovery?: Promise<void>;
  private readonly log = new Logger('Neo');
  private readonly unsubscribe: () => void;

  constructor(
    composePacks: (service: NeoService) => NeoPackRuntime,
    readonly db: Database,
    readonly sessions: SessionManager,
    hub: MessageHub,
    readonly events: InternalEventBus<DaemonInternalEventMap>,
    readonly publishSettings?: (settings: GlobalSettings) => void,
    readonly userFolder = neoUserFolder()
  ) {
    this.runDbOp = gatewayFor(db.getDatabase()).run.bind(gatewayFor(db.getDatabase()));
    this.notifyChanged = () => {
      hub.event('neo.changed', {});
      void events.publish('neo.changed', {});
      this.endDesktopTodos();
    };
    this.notifyPublicationsChanged = (conversationId) => {
      hub.event('neo.publications.changed', { conversationId });
    };
    this.notifySessionLinkChanged = (ref, state) => {
      if (state) this.sessionLinkRetry.observe(ref, state);
      hub.event('neo.session.link.changed', ref);
    };
    this.sessionWatcher = new NeoSessionWatcher({
      db,
      defaultSessionId: () => this.defaultSessionId(),
      working: async () =>
        (await this.runDbOp(neoWorkingReads, { includeFrontActivity: true })).working,
      announceSessionNoticeGroup: (group) => hub.event('neo.session.notices', { group }),
      seen: new NeoSessionSeenRepository(db.getDatabase()),
      announceSessionNotice: (notice) => hub.event('neo.session.notice', notice),
      tellSessionQuestion: async (root, notice) => {
        const outcome = await this.attention(neoSessionQuestionAttention(root, notice), notice.at);
        if ('dropped' in outcome && outcome.dropped === 'no_session')
          throw new Error('Neo session is not available for the session question notice');
      },
      log: this.log,
      registry: () => this.sessions.getOperationRegistry(),
      followedCardRefs: (now) => this.followedCardRefs(now),
      recordTurns: (ref) => recordWorkerTurns(ref, this.turnRecording()),
      mutedSessions: () => this.db.getGlobalSettings?.().neo?.mutedSessions,
      notifyChanged: () => this.notifyChanged(),
    });
    this.repo = new NeoRepository(db.getDatabase(), this.notifyChanged);
    const voiceCredentialManager = () => ProviderCredentialManager.create(db.getDatabase());
    this.speech = new NeoSpeech(
      hub,
      this.runDbOp,
      (id) => this.repo.getBindingBySession(id)?.kind === 'neo',
      undefined,
      undefined,
      async (target, listening) => {
        const conversation = this.repo.readConversationId();
        const ids =
          conversation && target === this.defaultSessionId()
            ? [
                target,
                ...(this.db.getGlobalSettings().neo?.front?.enabled === true
                  ? [frontSessionId(conversation)]
                  : []),
              ]
            : [target];
        for (const id of ids)
          if (this.sessions.getCachedSession(id)?.getProcessingState().status === 'processing')
            await ensurePrompt({
              db: this.db.getDatabase(),
              sdkMessageRepo: this.db.getSDKMessageRepo(),
              jobQueue: this.db.getJobQueueRepo(),
              sessionId: id,
              message: {
                type: 'user',
                uuid: crypto.randomUUID() as UUID,
                session_id: id,
                parent_tool_use_id: null,
                inputKind: 'system',
                isSynthetic: true,
                message: {
                  role: 'user',
                  content: [
                    {
                      type: 'text',
                      text:
                        conversation && id === frontSessionId(conversation)
                          ? listening
                            ? '[listening: yes] The human is now listening. If your current reply has not been spoken, give its short spoken version once using speech_say.'
                            : '[listening: no] The human stopped listening.'
                          : listening
                            ? 'The human is now listening.'
                            : 'The human stopped listening.',
                    },
                  ],
                },
              } as SDKUserMessage,
              origin: 'system',
              delivery: { origin: 'space_inject', injectedMidTurn: true },
            });
      },
      (id) => !!this.db.getSession(id),
      (id) => {
        const conversation = this.repo.readConversationId();
        const listening = this.speech.isListening(this.defaultSessionId() ?? id);
        const dual = this.db.getGlobalSettings().neo?.front?.enabled === true;
        return conversation &&
          (id === this.defaultSessionId() || (dual && id === frontSessionId(conversation)))
          ? `${id === frontSessionId(conversation) ? `${frontModeNote(listening)}\n` : ''}[listening: ${listening ? 'yes' : 'no'}]`
          : undefined;
      },
      (id) => {
        const conversation = this.repo.readConversationId();
        return (
          !!conversation &&
          isPublicationSpeaker(
            conversation,
            id,
            this.db.getGlobalSettings().neo?.front?.enabled === true
          )
        );
      },
      (id) => {
        const conversation = this.repo.readConversationId();
        return conversation && id === frontSessionId(conversation) ? `neo:${conversation}` : id;
      },
      () => this.db.getGlobalSettings().neo?.front?.enabled === true,
      () => resolveSpeechPart(this.db.getGlobalSettings().voice, voiceCredentialManager()),
      () => savedVoiceKeys(this.db.getGlobalSettings().voice, voiceCredentialManager())
    );
    this.publications = new NeoPublicationRepository(db.getDatabase());
    this.asks = new NeoConversationAskRepository(db.getDatabase());
    this.todos = new NeoMatterRepository(db.getDatabase(), this.notifyChanged, (setting) => {
      if (setting === 'preferences') {
        void this.refreshPackPreferences();
        return;
      }
      this.publishSettings?.(db.getGlobalSettings());
      void this.rulesChanged();
    });
    this.todoSessions = new NeoTodoSessionRepository(db.getDatabase());
    const fallbackWorkerNames = createWorkerNameSource(() => [], {
      machine: '',
      folder: this.userFolder,
      name: this.userFolder,
    });
    const memory = new NeoMemoryRepository(db.gateway, () => db.getEmbedder());
    this.todoRunner = createNeoTodoRunner({
      write: gatewayFor(db.getDatabase()).run.bind(gatewayFor(db.getDatabase())),
      memories: (query) =>
        recallWorkerBriefMemories(query, (text, limit) => memory.searchForInjection(text, limit)),
      store: this.todos,
      sessions: this.todoSessions,
      queueFollowUp: (todoId, message, origin, ref, continuation = true) =>
        gatewayFor(db.getDatabase()).call(
          workerInputWrites,
          'accept',
          { todoId, message, ref, continuation },
          selectSendOrigin({}, { source: 'internal', role: 'neo', sessionId: origin }),
          { source: 'internal', role: 'neo', sessionId: origin }
        ),
      workerTemplate: (ref) =>
        ref.adapter === 'hyperneo' && !ref.daemon
          ? this.sessions.getSessionFromDB(ref.id)?.metadata.workerTemplate
          : undefined,
      fitStart: (target) =>
        target.adapter === 'hyperneo' && !target.place?.daemon && target.provider && target.effort
          ? {
              ...target,
              effort: startEffort(target.provider, target.effort, () =>
                db.providers.getProviderByProviderId(target.provider!)
              ),
            }
          : target,
      workerNames: () => this.workerNames ?? fallbackWorkerNames,
      recordTurns: (ref) =>
        recordWorkerTurns(ref, this.turnRecording()).catch((error) =>
          this.log.warn('Worker turns pending', error)
        ),
      workerCompact: (id) => this.workAdapters?.().find((adapter) => adapter.id === id),
      invoke: createOperationInvoker(() => this.sessions.getOperationRegistry()),
      packs: () => this.installedPacks(),
      enabledPacks: () => this.packs(),
      tell: async (ask, todo, text, messageUuid, kind, since) => {
        const outcome = await this.attention(
          {
            kind,
            subject: { type: 'todo', id: todo.id },
            since,
            legacyDelivery: { sessionId: ask.sessionId, messageUuid },
            facts: { text },
          },
          Date.now()
        );
        if ('dropped' in outcome && outcome.dropped === 'no_session')
          throw new Error('Neo session is not available for the runner note');
      },
      attend: (event) => this.attention(event, Date.now()),
      changed: this.notifyChanged,
      limits: () => ({
        ...neoTodoLimits(this.db.getGlobalSettings?.().neo),
        hold: this.diskHold,
      }),
    });
    const attentionDb = db.getDatabase();
    const attentionReads = {
      sessions: this.todoSessions,
      packs: () => this.installedPacks(),
      limits: () => ({
        ...neoTodoLimits(this.db.getGlobalSettings?.().neo),
        hold: this.diskHold,
      }),
    };
    const attentionKinds = () => [
      ...NEO_ATTENTION_KINDS,
      ...this.installedPacks().flatMap((pack) => pack.attention?.kinds ?? []),
    ];
    const busy = (id: string) =>
      parseProcessingState(this.db.getSession(id)?.processingState).status !== 'idle';
    const childSessions = {
      neo: () => {
        const id = this.defaultSessionId();
        return id ? this.db.getSession(id) : null;
      },
      create: (params: CreateSessionParams) => this.sessions.createSession(params),
      sessions: () => this.sessions.listSessions(),
      close: async (id: string) => {
        await this.db.updateSession(id, { status: 'ended' });
        void this.sessions
          .interruptInMemorySession(id)
          .catch((error) => this.log.warn(`Neo clone ${id} cleanup failed`, error));
      },
      archive: (id: string) => archiveEndedNeoChild(this.sessions, id),
      failed: (error: unknown) => this.log.warn('Neo clone failed', error),
      released: () => {
        if (!this.disposed) void this.attentionRound.trigger('p1');
      },
    };
    this.goalRounds = createNeoGoalRounds({
      ...childSessions,
      steps: async (matterId) => (await this.todos.read('doneTodoFacts', matterId)).todos,
    });
    this.attentionClone = createNeoAttentionClone({
      ...childSessions,
      jobQueue: () => this.db.getJobQueueRepo(),
      succeeded: (id) => {
        const last = this.db.getSDKMessageRepo().getLastSDKMessage(id);
        return last?.type === 'result' && last.subtype === 'success' && !last.is_error;
      },
      stop: async (id) => {
        this.log.warn(`Stopping Neo clone ${id}; its unreported items go back in the queue`);
        await (await this.sessions.getSessionForControl(id))?.handleInterrupt();
      },
      holds: this.matterHolds,
    });
    this.attentionRound = createNeoAttentionRound({
      ...attentionReads,
      clone: this.attentionClone,
      goalRounds: this.goalRounds,
      turns: neoTurnEffects(
        this.todos,
        this.runDbOp,
        {
          posted: (id) => {
            const conversation = this.repo.readConversationId();
            return !!conversation && !!this.publications.get(conversation, id);
          },
          post: async (publicationId, cardQuestionId, { status, statusCodes }) => {
            const conversationId = this.repo.conversationId();
            if (!conversationId) return false;
            const receipt = await this.writePublication(
              {
                conversationId,
                publicationId,
                shortText: status,
                textCodes: statusCodes,
                fullText: status,
                links: [],
              },
              undefined,
              cardQuestionId
            );
            if (!receipt.accepted) {
              this.log.warn('Stuck step card not raised', {
                cardQuestionId,
                reason: receipt.reason,
              });
              return false;
            }
            if (receipt.created) this.notifyPublicationsChanged(conversationId);
            return true;
          },
        },
        this.todoSessions,
        (todoId) => this.waitingSource(todoId)
      ),
      messages: (now) => this.waitingMessages(now),
      session: () => this.defaultSessionIdAsync(),
      busy,
      held: async (sessionId, legacyOnly) =>
        (await this.runDbOp(heldNeoNotes, { sessionId, legacyOnly })).map((row) => ({
          ...row,
          chore: attentionKinds().find(({ id }) => id === row.kind)?.chore,
        })),
      named: this.matterHolds.name,
      runDbOp: this.runDbOp,
      now: () => Date.now(),
      failed: (error) => this.log.warn('Attention round pending', error),
    });
    this.sweepAttention = createNeoAttentionSweep({
      ...attentionReads,
      round: (snapshot) =>
        this.disposed ? undefined : this.attentionRound.trigger('sweep', snapshot),
      scan: async (now, waiting) => [
        ...driverHealthEvents(this.db.getGlobalSettings?.().driverHealth ?? {}),
        ...(
          await Promise.all(
            this.packs().map((pack) =>
              (pack.attention?.scan?.(now, waiting) ?? Promise.resolve([])).catch((error) => {
                this.log.warn(`Attention scan ${pack.id} failed`, error);
                return [];
              })
            )
          )
        ).flat(),
      ],
      tell: (this.attention = createNeoAttention({
        kinds: attentionKinds,
        read: async ({ subject, facts }) => ({
          covered:
            subject.type === 'todo' && (await this.todos.read('hasOpenQuestion', subject.id)),
          latestReportAt: typeof facts.latestAt === 'number' ? facts.latestAt : null,
        }),
        ...neoAttentionDelivery(
          attentionDb,
          async () => (await this.defaultSessionIdAsync()) ?? null,
          (kind) => (this.disposed ? undefined : this.attentionRound.trigger(kind))
        ),
        dropped: (event, reason) =>
          this.log.info(`Attention ${event.kind} ${event.subject.id} dropped: ${reason}`),
      })),
      failed: (event, error) =>
        this.log.warn(`Attention ${event.kind} ${event.subject.id} pending`, error),
    });
    const runtime = composePacks(this);
    this.builtinPacks = runtime.packs;
    this.defaultPacks = runtime.defaults;
    this.packOperations = runtime.operations;
    const notifyPublication: Parameters<typeof createNeoPublicationOperation>[0]['notify'] = (
      publication
    ) => {
      try {
        void hub.event('neo.changed', {});
      } catch {}
      if (publication?.replyTo?.length) {
        void relayEnrollmentFor(this.db)?.sendReply(publication);
      }
    };
    this.noteWorking = async () => {
      try {
        const working = await this.runDbOp(neoWorkingReads, {});
        const key = neoWorkingKey(working);
        if (key === this.workingKey) return;
        this.workingKey = key;
        void hub.event('neo.working', working satisfies NeoWorkingEvent);
      } catch (error) {
        this.log.warn('Neo working list not sent', error);
      }
    };
    const publicationRuntime: Parameters<typeof createNeoPublicationOperation>[0] = {
      receivedHumanInputs: (sessionId, ids) =>
        this.db.gateway.call(neoHumanInputReads, 'repliable', sessionId, ids),
      sourceSession: (sessionId) => {
        const conversation = this.repo.conversationId();
        if (!conversation) return undefined;
        const messages = new NeoSessionMessageRepository(this.db.getDatabase());
        const sources = this.currentInputIds(sessionId).map((id) => {
          const message = messages.get(conversation, id);
          return message?.toSession === sessionId &&
            message.fromSession !== sessionId &&
            message.fromSession !== WORKER_BATCH_SENDER
            ? message.fromSession
            : undefined;
        });
        return sources.length && sources.every((source) => source === sources[0])
          ? sources[0]
          : undefined;
      },
      getBinding: (id) => this.repo.getPublicationBinding(id),
      getRootBinding: () => this.repo.defaultBinding(),
      isPublicationSpeaker: (id) => {
        const conversation = this.repo.readConversationId();
        return conversation
          ? isPublicationSpeaker(
              conversation,
              id,
              this.db.getGlobalSettings().neo?.front?.enabled === true
            )
          : id === this.defaultSessionId();
      },
      hasProject: (id) => !!this.repo.getProject(id),
      publication: (conversation, id) => this.publications.read(conversation, id),
      lookupSession: async (id) => (await this.resolveSessionSource(id)).status,
      append: (input, speaker, cardQuestionId) =>
        this.writePublication(input, speaker, cardQuestionId),
      speech: (sessionId, version, text) => this.speech.publish(sessionId, version, text),
      notify: notifyPublication,
      artifact: createArtifactRefReader(() => this.db.getDatabase()),
    };
    const publication = createNeoPublicationOperation(publicationRuntime, (items) =>
      this.presentPublications(items)
    );
    this.publish = publication.publish;
    this.publicationOperation = publication.operation;
    const offSpeech = events.subscribe(
      'sdk.message',
      ({ sessionId, message }) =>
        sessionId
          ? this.speech
              .complete(sessionId, message as SDKMessage)
              .catch((error) => this.log.warn('Session speech delivery failed', error))
          : undefined,
      { subscriberName: 'session-spoken-replies' }
    );
    const offRefusal = events.subscribe(
      'sdk.message',
      ({ sessionId, message }) => {
        const result = message as SDKMessage;
        if (
          result.type === 'result' &&
          result.subtype === 'success' &&
          result.is_error &&
          result.api_error_status === 400 &&
          sessionId &&
          this.repo.getBindingBySession(sessionId)?.kind === 'neo'
        )
          this.notifyChanged();
      },
      { subscriberName: 'neo-refused-input' }
    );
    const offUpdated = events.subscribe(
      'session.updated',
      async ({ sessionId, processingState, session }) => {
        const status = processingState?.status;
        this.attentionClone.observe(sessionId, status);
        this.goalRounds.observe(sessionId, status);
        const bound = status || session?.status ? this.repo.getBindingBySession(sessionId) : null;
        if (bound?.kind === 'neo') {
          const publication = this.noteWorking();
          if (status) this.notifyChanged();
          if (sessionId === this.defaultSessionId()) this.observeNeoTurn(status);
          if (status === 'idle' && sessionId === this.defaultSessionId())
            await this.attentionRound.trigger('settled');
          return publication;
        }
        const conversation = status || session?.status ? this.repo.readConversationId() : null;
        if (conversation && sessionId === frontSessionId(conversation)) return this.noteWorking();
      },
      { subscriberName: 'neo-work-return' }
    );
    const offStatus = events.subscribe(
      'messages.statusChanged',
      ({ sessionId }) => {
        if (sessionId && this.repo.getBindingBySession(sessionId)) this.notifyChanged();
      },
      { subscriberName: 'neo-ask-delivery' }
    );
    const offDeleted = events.subscribe('session.deleted', this.noteWorking, {
      subscriberName: 'neo-session-forget',
    });
    const offQueryFailure = events.subscribe(
      'session.error',
      async (event) => {
        if (await wakeFailedHyperneoSession(db.getDatabase(), this.wakeNeo.bind(this), event))
          this.notifyChanged();
      },
      { subscriberName: 'neo-query-failure' }
    );
    const offHumanReset = onHumanDevicesReset(this.notifyPublicationsChanged);
    this.unsubscribe = () => {
      offSpeech();
      offRefusal();
      offHumanReset();
      offQueryFailure();
      offUpdated();
      offStatus();
      offDeleted();
    };
  }

  receivedHumanInputs(sessionId: string, messageIds: readonly string[]) {
    return this.db.gateway.call(neoHumanInputReads, 'received', sessionId, messageIds);
  }

  private currentInputIds(sessionId: string): string[] {
    const state = parseProcessingState(this.db.getSession(sessionId)?.processingState);
    if (state.status !== 'processing') return [];
    if (Array.isArray(state.messageIds))
      return state.messageIds.filter((id): id is string => typeof id === 'string');
    return typeof state.messageId === 'string' ? [state.messageId] : [];
  }

  private async writePublication(
    input: NeoPublicationInput,
    speaker: Parameters<NeoPublicationRepository['append']>[1],
    cardQuestionId?: string
  ) {
    return this.db.gateway.call(neoPublicationWrites, 'append', input, speaker, {
      cardQuestionId,
    });
  }

  private appendPublication(input: NeoPublicationInput) {
    return this.publications.append(input);
  }

  modelPreference(): (NeoModelPreference & { saved: boolean }) | null {
    const fallback = this.defaultSessionId();
    const settings = this.db.getGlobalSettings?.();
    return effectiveNeoPreference(
      settings?.neo?.preferences,
      fallback ? (this.db.getSession(fallback)?.config ?? null) : null,
      settings?.thinkingLevel
    );
  }

  async saveModelPreference(
    preferences: NeoModelPreference
  ): Promise<{ preferences: NeoModelPreference; liveSwitch: NeoLiveSwitch }> {
    const before = this.db.getGlobalSettings().neo?.preferences;
    const updated = await gatewayFor(this.db.getDatabase()).call(
      globalSettingsWrites,
      'neoPreferences',
      preferences
    );
    const saved = updated.neo!.preferences!;
    this.publishSettings?.(updated);
    this.notifyChanged();
    const root = this.repo.defaultBinding();
    if (!root) return { preferences: saved, liveSwitch: 'not-running' };
    const session = this.db.getSession(root.sessionId);
    if (
      session &&
      before?.thinkingLevel !== saved.thinkingLevel &&
      isNeoPreferenceLimited(saved, session.metadata.modelLimits, Date.now())
    )
      await this.sessions.updateSession(root.sessionId, {
        config: { ...session.config, thinkingLevel: saved.thinkingLevel },
      });
    const liveSwitch = await this.alignModelPreference(root.sessionId).catch((error) => {
      this.log.warn('Neo model preference not applied', error);
      return 'failed' as const;
    });
    const active = this.db.getSession(root.sessionId)?.config;
    if (
      session &&
      active?.model === session.config.model &&
      active.provider === session.config.provider &&
      neoModelCompaction(before, active)?.hardLimitTokens !==
        neoModelCompaction(saved, active)?.hardLimitTokens
    )
      await this.sessions
        .getSessionForControl(root.sessionId)
        .then((live) => live?.restartQuery())
        .catch((error) => this.log.warn('Neo compaction limit not applied', error));
    return { preferences: saved, liveSwitch };
  }

  readonly adoptSessionPick = (superpipe({})('neo.preferences.adoptSessionPick') as PipelineAPI)
    .input(['sessionId', 'pick'])
    .pipe(
      (sessionId: string, pick: Parameters<typeof preferenceFromSession>[2]) => {
        const session =
          this.repo.defaultBinding()?.sessionId === sessionId && this.db.getSession(sessionId);
        if (!session) return { reason: 'not_root_session' };
        const preference = preferenceFromSession(
          session,
          this.db.getGlobalSettings().neo?.preferences,
          pick
        );
        return preference ? { value: preference } : { reason: 'no_model_preference' };
      },
      ['sessionId', 'pick'],
      'result:admission'
    )
    .pipe(() => ({ models: getAvailableModels('global') }), 'admission', 'catalog')
    .pipe(requireNeoPreferenceModel, ['admission', 'catalog'], 'result:admission')
    .pipe(
      async (preference: NeoModelPreference) => {
        await this.saveModelPreference(preference);
      },
      'admission',
      'done'
    )
    .endAsync('done') as (
    sessionId: string,
    pick?: { model: string; provider: string }
  ) => Promise<void>;

  private async alignModelPreference(
    sessionId: string,
    preference: NeoModelPreference | null = this.modelPreference(),
    stillWanted?: () => boolean
  ): Promise<NeoLiveSwitch> {
    const stored = this.db.getSession(sessionId);
    if (!stored) return 'not-running';
    const plan = preference ? planNeoAlignment(stored.config, preference) : null;
    if (!preference || !plan) return 'now';
    if (plan.model && isNeoPreferenceLimited(preference, stored.metadata.modelLimits, Date.now()))
      return 'deferred';
    const live = await this.sessions.getSessionForControl(sessionId);
    if (!live) return 'not-running';
    if (live.isLimitRecoveryPending?.() || live.getRateLimitWatchdogState?.().lastUserMessage)
      return 'deferred';
    if (stillWanted && !stillWanted()) return 'failed';
    if (!plan.model) {
      await this.sessions.updateSession(sessionId, {
        config: { ...live.getSessionData().config, thinkingLevel: preference.thinkingLevel },
      });
      return 'now';
    }
    const switched = await live.requestModelSwitch(
      preference.model,
      preference.provider,
      stillWanted,
      preference.thinkingLevel
    );
    if (switched.success) return switched.pending ? 'next-turn' : 'now';
    this.log.warn(`Neo session ${sessionId} keeps its model: ${switched.error ?? ''}`);
    return 'failed';
  }

  async returnToPreferredModels(now = Date.now()): Promise<void> {
    const settings = this.db.getGlobalSettings();
    const { conversation, defaultSessionId } = await this.db.gateway.call(
      neoFrontTargetsReads,
      'targets'
    );
    const targets: [string | undefined, NeoModelPreference | undefined][] = [
      [defaultSessionId, settings.neo?.preferences],
      [conversation ? frontSessionId(conversation) : undefined, settings.neo?.front?.model],
    ];
    for (const [sessionId, preference] of targets) {
      const stored = sessionId && preference ? this.db.getSession(sessionId) : null;
      if (!sessionId || !preference || !stored) continue;
      const plan = (session: Session) =>
        planPreferredReturn(
          session.config,
          preference,
          session.metadata.modelLimits ?? {},
          now,
          Boolean(session.metadata.pendingModelSwitch)
        );
      if (!plan(stored)) continue;
      const live = await this.sessions.getSessionForControl(sessionId);
      if (!live) continue;
      const due = () => plan(live.getSessionData()) === 'return';
      const outcome = due() && (await this.alignModelPreference(sessionId, preference, due));
      if (outcome === 'deferred' || outcome === 'not-running') continue;
      await live.forgetModelLimits?.();
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    clearInterval(this.actionWatch);
    this.sessionLinkRetry.dispose();
    this.unsubscribe();
    if (this.triggerTimer) clearTimeout(this.triggerTimer);
    this.triggerTimer = undefined;
    this.triggerDeliveryRetryAt.clear();
    if (this.watching) await this.watching;
    await this.attentionRound.dispose();
    await this.attentionClone.dispose();
    await this.goalRounds.dispose();
    await this.sessionWatcher.flushSessionNoticeGroup();
    await this.speech.dispose();
  }

  async readWorker(ref: WorkRef) {
    if (ref.adapter === 'hyperneo' && !ref.daemon)
      return workerIdentity(ref, this.db.getSession(ref.id)?.title ?? null);
    return workerIdentity(ref, await this.db.gateway.call(neoTodoSessionReads, 'workerName', ref));
  }

  private activeTimelineFinds = 0;
  private readonly waitingTimelineFinds: Array<() => void> = [];

  private async timelineFind<T>(find: () => Promise<T>) {
    if (this.activeTimelineFinds < MAX_TIMELINE_FINDS) this.activeTimelineFinds++;
    else await new Promise<void>((resolve) => this.waitingTimelineFinds.push(resolve));
    try {
      return await find();
    } finally {
      const next = this.waitingTimelineFinds.shift();
      if (next) next();
      else this.activeTimelineFinds--;
    }
  }

  async resolveSessionSource(
    session: string | WorkRef,
    follow = false,
    sessionId?: string,
    openedBy?: OperationCaller,
    lookups?: TimelineLookups
  ) {
    const result = await readNeoSessionSource(
      session,
      (id) => this.db.getSession(id),
      (name, input) => {
        const started = lookups ? performance.now() : 0;
        const invoke = () =>
          invokeOperation(this.sessions.getOperationRegistry(), name, input, {
            ...(name === 'neo.session.unarchive' && openedBy
              ? openedBy
              : { source: 'internal', sessionId }),
          });
        if (!lookups) return invoke();
        const result = name === 'work.find' ? this.timelineFind(invoke) : invoke();
        const adapter = 'ref' in input ? input.ref.adapter : input.adapters?.[0];
        return result.finally(() => lookups.record(name, adapter, started));
      },
      follow,
      undefined,
      true,
      !!openedBy
    );
    const source = result.source;
    if (follow && !this.disposed && 'retryRef' in result && result.retryRef)
      this.notifySessionLinkChanged(result.retryRef, 'connecting');
    if (
      follow &&
      !this.disposed &&
      source?.adapter === 'claude-desktop' &&
      typeof source.remoteControl === 'string'
    ) {
      const { adapter, id, daemon } = source;
      const ref = { adapter, id, ...(daemon ? { daemon } : {}) };
      this.notifySessionLinkChanged(ref, source.remoteControl);
    }
    return result;
  }

  private async hasLinkedClaudeSession(ref: WorkRef) {
    const { gateway } = this.db;
    if (await gateway.call(workStartedSessionReads, 'openClaudeCard', ref)) return true;
    const now = Date.now();
    if (!ref.daemon)
      return (
        hasClaudeDesktopLinkHold(gateway, ref.id, now) ||
        gateway.call(workStartedSessionReads, 'linkedClaudeSession', ref.id, now)
      );
    const links = await gateway.call(workStartedSessionReads, 'attachedClaudeLinks', now);
    return links.some(
      (row) =>
        neoWorkerKey(row.ref ?? sessionWorkerRef(row.publication, false)) === neoWorkerKey(ref)
    );
  }

  async readQuestionSource(ref: WorkRef): Promise<NeoQuestionSource | null> {
    return (await this.resolveSessionSource(ref)).source;
  }

  waitingSource(todoId: string): Promise<NeoQuestionSource | null> | null {
    const report = this.todos.getTodo(todoId)?.report;
    const live = this.todoSessions.checkedWorkerStatus(todoId);
    const ref = neoWorkerAwaitsHuman(report, live) ? this.todoSessions.readRef(todoId) : null;
    return ref && this.readQuestionSource(ref);
  }

  presentPublications(items: NeoPublication[], lookups?: TimelineLookups) {
    return presentNeoPublications(
      items,
      async (id) =>
        (await this.resolveSessionSource(id, false, undefined, undefined, lookups)).source
    );
  }

  storeWorkerQuestion(
    ref: WorkRef,
    report: unknown,
    stored?: (question: NeoQuestion) => void,
    cause?: string,
    answerInApp = false,
    turnStage?: TurnQuestionStage,
    snapshot?: NonNullable<NeoQuestion['action']>['snapshot']
  ) {
    return createNeoWorkerQuestionWriter(
      this.todos,
      this.todoSessions,
      () => this.db.getGlobalSettings().language,
      (source) => this.readQuestionSource(source),
      stored,
      cause,
      answerInApp,
      turnStage,
      snapshot,
      this.installedPacks()
    )(ref, report);
  }

  readonly relayWorkerQuestion = (superpipe({})('neo.question.relayWorker') as PipelineAPI)
    .input(['input', 'sessionId', 'cause'])
    .pipe(
      ({ todoId }: WorkerQuestionRelay, sessionId: string | undefined) => {
        const todo = this.todos.getTodo(todoId);
        const incident = this.todoSessions.readNudge(todoId);
        const staged = incident?.workerQuestion;
        const ref = this.todoSessions.readRef(todoId);
        return todo &&
          todo.state !== 'todo' &&
          staged &&
          ref &&
          sessionId &&
          this.todos.getMatter(todo.askId)?.sessionId === sessionId
          ? {
              value: {
                staged,
                ref,
                sessionId,
                turnId: incident.turnQuestion,
                stage: staged.fromTurn ? turnQuestionStage(incident) : null,
              },
            }
          : { reason: { ok: false, reason: NO_STAGED_WORKER_QUESTION } };
      },
      ['input', 'sessionId'],
      'result:outcome'
    )
    .pipe((facts: WorkerQuestionRelayFacts) => facts, 'outcome', 'facts')
    .pipe(
      async (
        { stage, ref, sessionId }: WorkerQuestionRelayFacts,
        { todoId }: WorkerQuestionRelay
      ) => {
        if (!stage) return { value: null };
        const outcome = await invokeOperation(
          this.sessions.getOperationRegistry(),
          'work.status',
          { ref },
          driverWorkCaller({ originSessionId: sessionId })
        );
        const live = readDriverLive(outcome);
        if (!live)
          return {
            reason: {
              ok: false,
              reason: 'worker_status_unavailable: retry when the worker status can be confirmed.',
            },
          };
        if (live.status !== 'needs_you' || live.turnQuestion?.id !== stage.id) {
          const ended = await this.todoSessions.write(
            'endTurnQuestion',
            todoId,
            ref,
            stage,
            Date.now()
          );
          if (ended === 'retired') this.notifyChanged();
          return { reason: { ok: false, reason: NO_STAGED_WORKER_QUESTION } };
        }
        if (
          neoWorkerKey(this.todoSessions.readRef(todoId)) !== neoWorkerKey(ref) ||
          !this.todoSessions.matchesTurnQuestionStage(todoId, stage)
        )
          return { reason: { ok: false, reason: NO_STAGED_WORKER_QUESTION } };
        const recorded = this.todoSessions.readNudge(todoId)?.turnQuestionCard;
        const card =
          recorded?.questionId === stage.id ? this.todos.getQuestion(recorded.cardId) : null;
        return {
          value:
            card?.state === 'open' &&
            card.todoId === todoId &&
            neoWorkerKey(card.sourceSession) === neoWorkerKey(ref)
              ? card
              : null,
        };
      },
      ['facts', 'input'],
      'result:outcome'
    )
    .pipe(
      (
        existing: NeoQuestion | null,
        { staged, ref, turnId, stage }: WorkerQuestionRelayFacts,
        input: WorkerQuestionRelay,
        cause?: string
      ) => {
        if (existing) return { ok: true as const, question: existing };
        const setting = this.db.getGlobalSettings().language;
        if (!staged.action && !staged.site) {
          const card = requireHumanCard({ text: input.title, kind: 'choice' }, setting);
          if ('reason' in card) return card.reason;
        }
        const language = expectedReportLanguage(setting);
        const { fromTurn, answerInApp, snapshot, ...report } = staged;
        return this.storeWorkerQuestion(
          ref,
          {
            ...report,
            ...(report.action || report.site ? { todoId: input.todoId } : input),
            language,
          },
          (question) => {
            const current = this.todoSessions.readNudge(input.todoId);
            if (
              current &&
              current.turnQuestion === turnId &&
              JSON.stringify(current.workerQuestion) === JSON.stringify(staged)
            )
              this.todoSessions.recordNudge(input.todoId, {
                ...current,
                workerQuestion: undefined,
                ...(fromTurn &&
                  turnId && { turnQuestionCard: { questionId: turnId, cardId: question.id } }),
              });
          },
          cause,
          answerInApp,
          stage ?? undefined,
          snapshot
        );
      },
      ['outcome', 'facts', 'input', 'cause'],
      'outcome'
    )
    .endAsync('outcome') as (
    input: WorkerQuestionRelay,
    sessionId: string | undefined,
    cause?: string
  ) => Promise<{ ok: true; question: NeoQuestion } | { ok: false; reason: string }>;

  readonly relaySessionQuestion = (superpipe({})('neo.question.relaySession') as PipelineAPI)
    .input(['input', 'sessionId', 'now'])
    .pipe(
      (input: { session?: string }) =>
        findNeoSessionNotice(this.trackableNotices, input.session ?? ''),
      'input',
      'result:relayed'
    )
    .pipe(
      (notice: NeoSessionNotice, input: { title: string }, sessionId: string | undefined) => {
        const card = requireHumanCard(
          { text: input.title, kind: 'choice' },
          this.db.getGlobalSettings().language
        );
        if ('reason' in card) return card;
        return notice.question && sessionId === this.defaultSessionId()
          ? { value: notice }
          : {
              reason: {
                ok: false,
                reason: 'no_worker_question: this session has no question to relay.',
              },
            };
      },
      ['relayed', 'input', 'sessionId'],
      'result:relayed'
    )
    .pipe((notice: NeoSessionNotice) => notice, 'relayed', 'notice')
    .pipe(
      async (notice: NeoSessionNotice, now: number) => {
        const tracked = await this.runDbOp(neoSessionTrackWrites, {
          askId: crypto.randomUUID(),
          todoId: crypto.randomUUID(),
          notice,
          relayedQuestion: true,
          now,
        });
        return tracked.ok ? { value: tracked } : { reason: tracked };
      },
      ['relayed', 'now'],
      'result:relayed'
    )
    .pipe(
      async (
        tracked: { ask: { id: string }; todo: NeoTodo; root: string },
        notice: NeoSessionNotice,
        input: { title: string; options: string[] },
        now: number
      ) => {
        let relayed: { ok: boolean } | undefined;
        try {
          await this.todoSessions.write(
            'stageTurnQuestion',
            tracked.todo.id,
            notice.question!,
            now
          );
          this.notifyChanged();
          relayed = await this.relayWorkerQuestion(
            { todoId: tracked.todo.id, title: input.title, options: input.options },
            tracked.root,
            'relay-session-proposal'
          );
          return relayed;
        } finally {
          if (!relayed?.ok) {
            await gatewayFor(this.db.getDatabase()).call(
              neoMatterSettlementWrites,
              'settle',
              {
                matterId: tracked.ask.id,
                status: 'dropped',
                outcome: 'The question could not open.',
              },
              now
            );
            this.notifyChanged();
          }
        }
      },
      ['relayed', 'notice', 'input', 'now'],
      'relayed'
    )
    .endAsync('relayed') as (
    input: { session?: string; title: string; options: string[] },
    sessionId: string | undefined,
    now: number
  ) => Promise<unknown>;

  private senderRef(sender: string): WorkRef {
    const remote = parseRemoteAddress(sender);
    const local = sessionWorkerRef(remote?.sessionId ?? sender, !!this.db.getSession(sender));
    return remote ? { ...local, daemon: remote.daemonId } : local;
  }

  private readonly recordPlanCheck = (superpipe({})('neo.planCheck.record') as PipelineAPI)
    .input(['sessionId', 'sender', 'check', 'text'])
    .pipe(
      async (
        sessionId: string,
        sender: string,
        check: NonNullable<Parameters<SessionReportHandler>[0]['check']>
      ) => {
        const ref = this.senderRef(sender);
        const model =
          check.attempt && !ref.daemon ? this.db.getSession(ref.id)?.config.model : undefined;
        const scope = await this.db.gateway.call(
          neoPlanCheckReads,
          'checkScope',
          ref,
          sessionId,
          check.attempt,
          model
        );
        return check.attempt &&
          (!scope.delivery ||
            sender === sessionId ||
            this.repo.getBindingBySession(sender)?.kind === 'neo')
          ? { reason: { kind: 'rejected', reason: 'plan_check_attempt_closed' } }
          : { value: { ...scope, ref } };
      },
      ['sessionId', 'sender', 'check'],
      'result:receipt'
    )
    .pipe(
      async (
        scope: PlanCheckScope & { ref: WorkRef },
        sender: string,
        check: NonNullable<Parameters<SessionReportHandler>[0]['check']>
      ) => {
        const { todo, delivery, doer } = scope;
        const ranking =
          todo && delivery?.model && (!doer || doer.model)
            ? await rankAvailableLines(
                'plan-check',
                getAvailableModels(),
                this.packs(),
                doer?.model,
                todo.projectId
              )
            : null;
        return { ...scope, sender, ...check, anotherModelUsable: !!ranking?.ranked.length };
      },
      ['receipt', 'sender', 'check'],
      'facts'
    )
    .pipe(decidePlanCheck, 'facts', 'result:receipt')
    .pipe(
      async (
        { todoId, check }: Extract<ReturnType<typeof decidePlanCheck>, { value: object }>['value'],
        input: NonNullable<Parameters<SessionReportHandler>[0]['check']>,
        text: string | undefined
      ) => {
        const report = input.attempt
          ? {
              attempt: input.attempt,
              notes: check.verdict === 'fail' ? (text ?? null) : null,
              at: Date.now(),
            }
          : undefined;
        const reason = await this.db.gateway.call(
          neoPlanCheckWrites,
          'record',
          todoId,
          check,
          report
        );
        if (reason) return { reason: { kind: 'rejected' as const, reason } };
        this.notifyChanged();
        return report ? { reason: { kind: 'recorded', todoId } } : { value: null };
      },
      ['receipt', 'check', 'text'],
      'result:receipt'
    )
    .endAsync('receipt') as (
    sessionId: string,
    sender: string,
    check: NonNullable<Parameters<SessionReportHandler>[0]['check']>,
    text: string | undefined
  ) => Promise<PlanCheckRefusal | { kind: 'recorded'; todoId: string } | null>;

  readonly handleWorkerQuestion = (superpipe({})('neo.workerQuestionReport') as PipelineAPI)
    .input(['input', 'origin', 'retry'])
    .pipe(
      async (input: Parameters<SessionReportHandler>[0], origin: string) => {
        if (!input.steps) return { value: null };
        const reject = (reason: string) => ({ reason: { kind: 'rejected', reason } });
        const sender = sessionSender(origin);
        if (!sender || this.repo.getBindingBySession(input.sessionId)?.kind !== 'neo')
          return reject('breakdown_worker_required');
        const ref = this.senderRef(sender);
        const bound = await this.todoSessions.read('doingTodoOn', ref, null, ['doing', 'blocked']);
        const job = bound && this.todos.getCheckable(bound.id);
        const ask = job && this.todos.getMatter(job.askId);
        if (!job?.breakdown || ask?.sessionId !== input.sessionId)
          return reject('no_live_breakdown');
        const plan = this.todos.getCheckable(job.breakdown.planId);
        const packs = this.packs();
        const policy = breakdownPolicy(plan, packs);
        const ready = plan && policy && (await policy.ready(plan));
        if (!plan || !ready || !('ready' in ready) || ready.revision !== job.breakdown.revision)
          return reject('breakdown_revision_changed');
        const steps = planBreakdownSteps(job.id, plan.id, input.steps);
        if (!steps.value) return reject(steps.reason);
        const peers: NeoTodoCheckPeer[] = await this.todos.read('listFamilyTodos', plan.askId);
        const drafts = [];
        for (const step of steps.value) {
          const refused =
            neoTodoWorkRefusal(step, packs) ??
            neoTodoPlaceRefusal(step, packs, { ask }) ??
            neoEvidencePathRefusal(step.check, null, getDataDir());
          if (refused) return reject(refused);
          const admitted = planNeoTodoDraft(step, packs, peers);
          if ('reason' in admitted) return reject(admitted.reason.reason);
          drafts.push(admitted.value);
          peers.push({ ...admitted.value, state: 'todo' });
        }
        const line = await planBreakdownLine(packs, ask.projectId);
        if (!line) return reject('breakdown_model_unavailable');
        const folder = await this.todoRunner.readFolder(job);
        const stored = await this.todos.write(
          'recordBreakdown',
          job.id,
          plan.updatedAt,
          ref,
          drafts,
          line,
          Date.now(),
          folder
        );
        if (!stored) return reject('breakdown_changed_or_steps_exist');
        this.notifyChanged();
        if (stored.todo && stored.leftovers)
          await this.todoRunner.tellLeftovers(stored.todo, stored.leftovers);
        return { reason: { kind: 'recorded', todoId: job.id } };
      },
      ['input', 'origin'],
      'result:receipt'
    )
    .pipe(
      async (input: Parameters<SessionReportHandler>[0], origin: string) => {
        if (!input.check) return { value: null };
        const sender = sessionSender(origin);
        if (!sender || this.repo.getBindingBySession(input.sessionId)?.kind !== 'neo')
          return input.check.attempt
            ? { reason: { kind: 'rejected', reason: 'plan_check_attempt_closed' } }
            : { value: null };
        const outcome = await this.recordPlanCheck(
          input.sessionId,
          sender,
          input.check,
          messageText(input)
        );
        return outcome ? { reason: outcome } : { value: null };
      },
      ['input', 'origin'],
      'result:receipt'
    )
    .pipe(
      async (input: Parameters<SessionReportHandler>[0], origin: string) => {
        const sender = sessionSender(origin);
        if (
          !input.remaining ||
          !sender ||
          this.repo.getBindingBySession(input.sessionId)?.kind !== 'neo'
        )
          return { facts: null };
        const todo = await this.db.gateway.call(
          neoPlanCheckReads,
          'remaining',
          input.remaining.todoId
        );
        return {
          facts: todo && {
            todo,
            sender: { session: sender, ref: this.senderRef(sender) },
            report: { items: input.remaining.items, text: reportText(input) },
          },
        };
      },
      ['input', 'origin'],
      'remainingFacts'
    )
    .pipe(
      ({ facts }: { facts: RemainingFacts | null }) => ({
        report: facts && planNeoRemainingRecord(facts.todo, facts.sender, facts.report, Date.now()),
      }),
      ['remainingFacts'],
      'remainingRecord'
    )
    .pipe(
      async (
        { report }: { report: NeoRemainingReport | null },
        input: Parameters<SessionReportHandler>[0]
      ) => {
        if (
          report &&
          input.remaining &&
          (await this.db.gateway.call(
            neoPlanCheckWrites,
            'recordRemaining',
            { todoId: input.remaining.todoId },
            { report }
          ))
        )
          this.notifyChanged();
        return true;
      },
      ['remainingRecord', 'input'],
      'remainingRecorded'
    )
    .pipe(
      async (input: Parameters<SessionReportHandler>[0], origin: string) => {
        const sender = sessionSender(origin);
        if (
          sender &&
          input.kind === 'done' &&
          !input.remaining &&
          this.repo.getBindingBySession(input.sessionId)?.kind === 'neo' &&
          (await this.db.gateway.call(
            neoPlanCheckWrites,
            'recordRemaining',
            { doer: neoWorkerKey(this.senderRef(sender))! },
            { bare: Date.now() }
          ))
        )
          this.notifyChanged();
        return true;
      },
      ['input', 'origin'],
      'bareDoneRecorded'
    )
    .pipe(
      (input: Parameters<SessionReportHandler>[0], origin: string) => {
        const sender = sessionSender(origin);
        if (
          !sender ||
          !input.kind ||
          this.repo.getBindingBySession(input.sessionId)?.kind !== 'neo'
        )
          return { reason: null };
        return { value: sender };
      },
      ['input', 'origin'],
      'result:receipt'
    )
    .pipe(
      async (
        sender: string,
        input: Parameters<SessionReportHandler>[0],
        origin: string,
        retry: Parameters<SessionReportHandler>[2]
      ) => {
        const content = input.message.message.content;
        const media = typeof content === 'string' ? [] : content.filter((b) => b.type === 'image');
        const text = reportText(input);
        const files = input.handoff?.files ?? [];
        const jobs = this.db.getJobQueueRepo();
        const now = Date.now();
        const prepared =
          input.handoff && typeof content !== 'string'
            ? (content.find((block) => block.type === 'text')?.text ?? text)
            : text;
        let receipt: z.infer<typeof SendMessageResultSchema> | null = null;
        let urgent = false;
        const hold = (incident: string, subject: { type: string; id: string }, note: string) => {
          const submit = () => {
            const held = holdNeoWorkerReport(
              jobs,
              {
                kind: 'worker.report',
                subject,
                since: now,
                facts: { kind: input.kind, text: note },
              },
              {
                sessionId: input.sessionId,
                origin,
                sender,
                incident,
                keepConsumed: true,
                media,
                files,
              }
            );
            urgent = held.urgent;
            return held.receipt;
          };
          receipt = retry
            ? jobs.commitSubmissionReceipt(retry.key, retry.fingerprint, submit)
            : submit();
        };
        const finish = async () => {
          if (this.disposed) return receipt;
          if (urgent) await this.attentionRound.trigger('p1');
          else void this.attentionRound.trigger('chore');
          return receipt;
        };
        if (!input.question) {
          const requestKind = input.kind === 'question' || input.kind === 'blocked';
          const incident = neoDerivedId(
            JSON.stringify([
              origin,
              input.sessionId,
              text,
              media,
              files.map((file) => file.sha256),
              ...(!requestKind
                ? [
                    input.kind,
                    input.remaining ?? input.harder ?? null,
                    input.idempotencyKey ?? null,
                  ]
                : []),
            ])
          );
          const assigned = await this.todoSessions.read(
            'doingTodoOn',
            sessionWorkerRef(sender, !!this.db.getSession(sender)),
            null,
            ['todo', 'doing', 'blocked']
          );
          const recorded = await this.db.gateway.run(recordNeoWorkerReport, {
            sessionId: input.sessionId,
            origin,
            sender,
            incident,
            media,
            files,
            kind: input.kind!,
            text,
            note: input.harder
              ? `Needs a stronger line. The next automatic start asks the model judge again.\n${prepared}`
              : prepared,
            todoId: input.harder ?? assigned?.id ?? null,
            ...(input.harder ? { harder: this.senderRef(sender) } : {}),
            request: requestKind && !assigned,
            retry,
            now,
          });
          if ('closed' in recorded)
            return {
              kind: 'rejected',
              reason: `request_closed: Neo already closed this request (todo ${recorded.closed}). Send a new request if something changed.`,
            };
          if (recorded.opened) this.notifyChanged();
          ({ receipt, urgent } = recorded);
          return finish();
        }
        const todo = this.todos.getTodo(input.question.todoId);
        if (!todo || this.todos.getMatter(todo.askId)?.sessionId !== input.sessionId)
          return {
            kind: 'rejected',
            reason: 'report_assignment: choose a todo owned by the receiving Neo.',
          };
        const result = await stageNeoWorkerQuestion(
          this.todos,
          this.todoSessions,
          sessionWorkerRef(sender, !!this.db.getSession(sender)),
          { ...input.question, kind: input.kind, report: text },
          this.db.getGlobalSettings().language,
          async (todoId, action) =>
            readWorkerActionSnapshot(action, await this.workerActionScope(todoId, sender)),
          (staged, question, reportId) => {
            const guidance = question.action
              ? `Desktop action request on todo ${staged.id}: ${question.action.summary}\nUse neo.question.ask with kind relay. The card shows the action for the human to approve.`
              : question.site
                ? `Desktop site request on todo ${staged.id}: add ${question.site.site} to ${question.site.app}.\nUse neo.question.ask with kind relay and say that yes covers every address on that domain. Only the human's button on the card adds the site; do not answer the worker yourself.`
                : `Worker question on todo ${staged.id}: ${question.title}\nOptions: ${question.options.join(' | ')}\nAnswer the worker and continue if you can. If only the human can decide, call neo.question.ask with kind relay in your own plain words.`;
            hold(reportId, { type: 'todo', id: staged.id }, [guidance, prepared].join('\n\n'));
          }
        );
        return result.ok ? finish() : { kind: 'rejected', reason: result.reason };
      },
      ['receipt', 'input', 'origin', 'retry'],
      'receipt'
    )
    .endAsync('receipt') as SessionReportHandler;

  readSessionWorker(id: string) {
    return this.readWorker(sessionWorkerRef(id, !!this.db.getSession(id)));
  }

  async todoWorkers<T extends NeoTodo>(todos: readonly T[]): Promise<T[]> {
    const links = await this.todos.read(
      'todoLinks',
      todos.filter((todo) => todo.worker === undefined).map((todo) => todo.id)
    );
    const reads = new Map<string, ReturnType<typeof this.readWorker>>();
    return Promise.all(
      todos.map(async (todo) => {
        const ref = todo.worker === undefined ? links.get(todo.id)?.worker : todo.worker;
        const key = JSON.stringify(ref);
        if (ref && !reads.has(key)) reads.set(key, this.readWorker(ref));
        return { ...todo, worker: ref ? await reads.get(key)! : null };
      })
    );
  }

  async messageNames<T extends { fromSession: string; toSession: string }>(message: T) {
    if (message.fromSession === WORKER_BATCH_SENDER)
      return {
        ...message,
        fromName: 'System-forwarded worker messages',
        toName: (await this.readSessionWorker(message.toSession)).label,
      };
    const [from, to] = await Promise.all([
      this.readSessionWorker(message.fromSession),
      this.readSessionWorker(message.toSession),
    ]);
    return { ...message, fromName: from.label, toName: to.label };
  }

  async restart(): Promise<{ ok: true; sessionId: string }> {
    const sessionId = await this.open();
    const live = await this.sessions.getSessionForControl(sessionId);
    if (!live) throw new Error(`Neo session ${sessionId} is not available.`);
    await live.startFreshContext();
    return { ok: true, sessionId };
  }

  open(): Promise<string> {
    this.opening ??= this.ensureCoordinator().finally(() => {
      this.opening = null;
    });
    return this.opening;
  }

  private async ensureCoordinator(): Promise<string> {
    let binding = this.repo.defaultBinding();
    if (!binding) {
      this.repo.reserveBinding({
        sessionId: `neo:${crypto.randomUUID()}`,
        projectId: null,
        kind: 'neo',
      });
      binding = this.repo.defaultBinding();
    }
    if (!binding) throw new Error('Could not reserve Neo context.');
    if (!this.db.getSession(binding.sessionId)) {
      const preference = this.modelPreference();
      await this.sessions.createSession({
        sessionId: binding.sessionId,
        title: 'Neo',
        workspacePath: await neoFolder(),
        detectGit: false,
        config: {
          ...neoPromptTools(this.packBriefs(), this.standingRules(), this.packPreferences()),
          ...(preference
            ? {
                model: preference.model,
                provider: preference.provider as Provider,
                thinkingLevel: preference.thinkingLevel,
              }
            : {}),
        },
      });
    } else {
      await this.alignCoordinatorConfig(binding.sessionId);
    }
    await this.alignNeoSkills(binding.sessionId);

    return binding.sessionId;
  }

  private async alignNeoSkills(sessionId: string): Promise<void> {
    const wanted = new Set(this.packBriefs().flatMap((pack) => (pack.skill ? [pack.skill] : [])));
    const skills = this.db.skills.findAll();
    if (!skills.length) return;
    const current = this.db.getSession(sessionId)?.config.toolSelection;
    const changes = skills
      .filter((skill) => skill.sourceType !== 'mcp_server')
      .map((skill) => ({
        key: `skill:${skill.id}` as const,
        selected:
          skill.builtIn && skill.config.type === 'builtin' && wanted.has(skill.config.commandName),
      }))
      .filter((edit) => (current?.choices[edit.key]?.selected ?? false) !== edit.selected);
    if (!changes.length) return;
    const result = await changeSessionToolChoice(
      { sessionId, changes },
      {
        capture: (id) => this.db.captureSessionRuntimeSettings(id),
        commit: (snapshot, patch) => this.db.casSessionRuntimeSettings(snapshot, patch),
        catalog: () => ({
          skills,
          registry: this.db.appMcpServers.list(),
          overrides: this.db.mcpEnablement.listAll(),
        }),
        pinnedSlotVetoes: () => [],
      }
    );
    if (!result.ok) {
      this.log.warn(`Neo pack skills not selected: ${result.reason}`);
      return;
    }
    const live = this.sessions.getCachedSession(sessionId)?.getSessionData();
    if (live) live.config = { ...live.config, toolSelection: result.selection };
    await this.events.publish('session.updated', {
      sessionId,
      source: 'tool-preferences',
      session: { config: this.db.getSession(sessionId)?.config },
    });
  }

  private readonly alignCoordinatorConfig = (superpipe({})('neo-session-config') as PipelineAPI)
    .input(['sessionId'])
    .pipe((sessionId: string) => this.db.getSession(sessionId), 'sessionId', 'session')
    .pipe(
      (session: Session | null) =>
        planNeoSessionConfig(
          session,
          this.packBriefs(),
          this.standingRules(),
          this.packPreferences()
        ),
      'session',
      'config'
    )
    .pipe(
      async (session: Session | null, config: SessionConfig | null) => {
        if (session && config) await this.sessions.updateSession(session.id, { config });
      },
      ['session', 'config'],
      'updated'
    )
    .endAsync('updated') as (sessionId: string) => Promise<void>;

  defaultSessionIdAsync(): Promise<string | undefined> {
    return this.db.gateway.call(neoFrontTargetsReads, 'defaultSession');
  }

  defaultSessionId(): string | undefined {
    return this.repo.defaultBinding()?.sessionId;
  }

  standingRules(): string[] {
    return neoStandingRules(this.db.getGlobalSettings().neo);
  }

  async rulesChanged(): Promise<void> {
    const root = this.defaultSessionId();
    if (!root) return;
    await this.alignCoordinatorConfig(root).catch((error) =>
      this.log.warn('Neo prompt refresh after a standing rule change failed', error)
    );
  }

  packPreferences() {
    return listDeclaredPackPreferences(this.db.getDatabase(), this.installedPacks());
  }

  async refreshPackPreferences(): Promise<void> {
    const root = this.defaultSessionId();
    if (!root) return;
    await this.alignCoordinatorConfig(root).catch((error) =>
      this.log.warn('Neo prompt refresh after pack setting change failed', error)
    );
  }

  holdPreferenceNotice(
    db: SqliteDatabase,
    { pack, scope, key, value, before, at }: PackPreferenceChange
  ): void {
    const root = this.defaultSessionId();
    if (!root || !this.db.getSession(root)) return;
    const text = fillPrompt(NEO_PREFERENCE_CHANGED, {
      pack,
      key,
      scope: scope.kind === 'global' ? 'global' : `${scope.kind} ${scope.key}`,
      value: JSON.stringify(value),
      before: before === undefined ? 'unset (default)' : JSON.stringify(before),
    });
    const kind = 'preference.changed';
    const subject = { type: 'preference', id: JSON.stringify([pack, scope.kind, scope.key, key]) };
    const submission = sessionEventSubmission({
      sessionId: root,
      messageUuid: `neo-preference:${crypto.randomUUID()}`,
      text,
      mode: 'immediate',
    });
    new NeoWakeQueueRepository(db).holdOnce(
      createMailboxEntry({ ...submission.entryArgs, origin: 'neo.attention' }),
      `${kind}:${subject.id}`,
      { kind, subject, since: at, level: 4, latestOnly: false },
      { key: submission.key, fingerprint: submission.fingerprint },
      root
    );
  }

  async openDefault(): Promise<string> {
    return openNeoDefaultSession(this.repo, () => this.open());
  }

  async prepareFront(
    enabled = this.db.getGlobalSettings().neo?.front?.enabled === true
  ): Promise<void> {
    const conversationId = this.repo.readConversationId();
    const root = this.defaultSessionId();
    const front = this.db.getGlobalSettings().neo?.front;
    if (conversationId && root && enabled && front?.model)
      await frontSession(
        this,
        { conversationId, askOrigin: { sessionId: root, messageId: root } },
        front.model
      );
  }

  async frontModeChanged(): Promise<void> {
    await this.prepareFront();
  }

  async recover(): Promise<void> {
    this.actionWatch ??= setInterval(() => {
      void this.checkActionCards().catch((error) =>
        this.log.warn('Desktop approval check failed', error)
      );
    }, 3000).unref();
    this.cardActionRecovery ??= this.db.gateway
      .call(neoCardActionWrites, 'recoverCardActions')
      .catch((error) =>
        this.log.warn('Interrupted desktop approvals could not be recovered', error)
      );
    await this.cardActionRecovery;
    await this.prepareFront().catch((error) =>
      this.log.warn('Front session not prepared during recovery', error)
    );
    this.sessionWatcher.loadSessionNoticeGroups();
    const id = this.defaultSessionId();
    if (id) await this.alignCoordinatorConfig(id);
    if (id && this.db.getSession(id)) await this.alignNeoSkills(id);
  }

  private turnRecording() {
    return {
      liveSince: this.liveSince,
      warn: (error: unknown) => this.log.warn('Worker compaction failed', error),
      worker: async (ref: WorkRef) =>
        (await this.todoSessions.read('doingTodoOn', ref, null, ['doing', 'blocked']))
          ? this.workAdapters?.().find((adapter) => adapter.id === ref.adapter)
          : undefined,
      turns: {
        cursor: (ref: WorkRef) => this.db.gateway.run(readWorkTurnCursor, ref),
        record: (ref: WorkRef, found: WorkTurnFact[]) =>
          this.db.gateway.run(recordWorkTurns, { ref, turns: found }),
      },
      read: (work: WorkRef, cursor: string | null, limit?: number) =>
        invokeOperation(
          this.sessions.getOperationRegistry(),
          'work.turns',
          { ref: work, ...(cursor ? { cursor } : {}), ...(limit ? { limit } : {}) },
          { source: 'internal', role: 'neo' }
        ),
    };
  }

  private async sweepWorkerTurns(): Promise<void> {
    if (this.catchingUpTurns) return;
    this.catchingUpTurns = true;
    try {
      await catchUpTodoTurns(Date.now(), {
        ...this.turnRecording(),
        workers: (since) => this.db.gateway.run(readCatchUpWorkers, since),
        seen: this.turnsSeen,
        warn: (error) => this.log.warn('Worker turns pending', error),
      });
    } finally {
      this.catchingUpTurns = false;
    }
  }

  async deliverRequestReply(job: Job): Promise<Record<string, unknown>> {
    const reply = job.payload as NeoRequestReply;
    const route = planRequestReplyRoute(reply, !!this.db.getSession(reply.to));
    const sent = await invokeOperation(
      this.sessions.getOperationRegistry(),
      route.verb,
      route.input,
      { source: 'internal', sessionId: reply.from ?? undefined, role: 'neo' }
    ).catch((error: unknown) => ({ kind: 'failed' as const, message: String(error) }));
    const work =
      sent.kind === 'completed' && route.verb === 'work.send'
        ? readDriverOutcome({ verb: 'send', ref: route.ref }, sent)
        : undefined;
    const outcome = decideRequestReplyOutcome({
      sent,
      viaWork: route.verb === 'work.send',
      workFailure: work && 'failure' in work ? work.failure : undefined,
      retryCount: job.retryCount,
      maxRetries: job.maxRetries,
      deferred: reply.deferred ?? 0,
    });
    if (outcome.action === 'retry') throw new Error(outcome.error);
    if (outcome.action === 'defer') {
      this.db.getJobQueueRepo().enqueue({
        queue: NEO_REQUEST_REPLY,
        payload: { ...reply, deferred: outcome.deferred } satisfies NeoRequestReply,
        runAt: Date.now() + 10 * 60_000,
        maxRetries: job.maxRetries,
      });
      return { kind: 'deferred' };
    }
    if (outcome.attentionReason !== undefined)
      await this.attention(
        {
          kind: 'request.reply_failed',
          subject: { type: 'request_reply', id: reply.todoId },
          since: job.createdAt,
          facts: {
            text: `Your answer to request todo ${reply.todoId} did not reach session ${reply.to}: ${outcome.attentionReason}. Tell it yourself with ${route.verb === 'work.send' ? 'work.send with notice: true' : 'message.send'}.`,
          },
        },
        Date.now()
      );
    return { kind: outcome.kind };
  }

  async sweepPacks(): Promise<void> {
    await guardDisk(
      {
        free: async () => {
          const volume = await statfs(getDataDir());
          return volume.bavail * volume.bsize;
        },
        gone: () => this.db.gateway.call(workCleanupReads, 'gone'),
        mark: (key, at) => this.db.gateway.call(workCleanupWrites, 'markGone', key, at),
        forget: (keys) => this.db.gateway.call(workCleanupWrites, 'forgetGone', keys),
        attend: (event) => this.attention(event, Date.now()),
        backstop: async () => requestWorkCleanupSweep(this.db.getJobQueueRepo()),
      },
      Date.now()
    ).then(
      ({ hold }) => {
        this.diskHold = hold;
      },
      (error) => this.log.warn('Disk guard pending', error)
    );
    await this.todoRunner
      .recoverMoves()
      .catch((error) => this.log.warn('Todo move recovery pending', error));
    await sweepNeoTrackerMirrors(
      this.db.getDatabase(),
      this.packs().flatMap((pack) => pack.tracker ?? [])
    ).catch((error) => this.log.warn('Tracker mirror pending', error));
    await this.sweepWorkerTurns().catch((error) => this.log.warn('Worker turns pending', error));
    for (const pack of this.packs())
      await pack
        .sweep?.(Date.now())
        .catch((error) => this.log.warn(`Neo ${pack.id} sweep failed`, error));
    await this.returnToPreferredModels().catch((error) =>
      this.log.warn('Preferred model return pending', error)
    );
    await this.sweepAttention(Date.now()).catch(async (error) => {
      this.log.warn('Attention sweep pending', error);
      if (!this.disposed) await this.attentionRound.trigger('sweep');
    });
    const retire = createQuestionRetirement(this.todos, () => this.installedPacks());
    for (const { question, todo } of await this.todos.read('openQuestionChecks'))
      await retire(question, todo, Date.now()).catch((error) =>
        this.log.warn('Question check pending', error)
      );
    await publishDroppedWork(this, Date.now(), this.appendPublication.bind(this));
    this.notifyChanged();
  }

  readonly desktopQueued = (todoId: string, occupied: number) =>
    this.publishDesktopWait(todoId, occupied).catch((error) => {
      this.log.warn('Desktop queue notice could not be published', error);
    });

  private async publishDesktopWait(todoId: string, occupied: number) {
    const todo = await this.todos.read('getTodo', todoId);
    if (!todo || todo.state === 'done' || todo.state === 'removed') return;
    const matter = await this.todos.read('getMatter', todo.askId);
    if (!matter || matter.status !== 'open' || !matter.sessionId.startsWith('neo:')) return;
    const conversationId = matter.sessionId.slice(4);
    const subject = ['One worker is', 'Two workers are', 'Three workers are', 'Four workers are'][
      occupied - 1
    ];
    const text = `${subject} already using the desktop. Yours will wait a little.`;
    const receipt = await this.writePublication(
      {
        conversationId,
        publicationId: neoDerivedId(`desktop-queued:${todoId}`),
        askOrigin: matter.originMessageId
          ? { sessionId: matter.sessionId, messageId: matter.originMessageId }
          : undefined,
        shortText: text,
        fullText: text,
        links: [],
      },
      undefined
    );
    if (receipt.accepted && receipt.created) this.notifyPublicationsChanged(conversationId);
  }

  private async checkActionCards() {
    if (!(await this.runDbOp(hasOpenActionCards, null).catch(() => true))) return;
    const cards = await this.todos.read('openActionCards');
    for (const card of cards) {
      if (this.disposed) return;
      if (this.checkingCards.has(card.id)) continue;
      this.checkingCards.add(card.id);
      void checkActionCard(card, Date.now(), this.todos, ({ todoId, sourceSession }) =>
        this.workerActionScope(todoId, sourceSession?.daemon ? undefined : sourceSession?.id)
      )
        .catch((error) => this.log.warn('Desktop approval read failed', error))
        .finally(() => this.checkingCards.delete(card.id));
    }
  }

  private async workerActionScope(
    todoId: string | null | undefined,
    workerId: string | undefined
  ): Promise<WorkerActionScope> {
    if (todoId) noteDesktopTodoSent(todoId);
    const rows = await this.runDbOp(desktopTodosRead, {});
    const worker = workerId ? this.db.getSession(workerId) : null;
    return {
      todo: rows.find((row) => row.id === todoId && row.worker === workerId),
      workDir: worker?.worktree?.worktreePath ?? worker?.workspacePath ?? null,
      onQueued: this.desktopQueued,
      liveTodos: liveDesktopTodos(rows, (id) => this.db.getSession(id)),
      dataDir: getDataDir(),
      humanPays: !this.packPreferences().some(
        ({ pack, key, value }) =>
          pack === 'delegation' && key === 'payment' && value === 'confirmed'
      ),
      recordAudit: (entry) =>
        this.runDbOp(desktopCallAuditWrite, { ...entry, spaceId: worker?.context?.spaceId }),
    };
  }

  matterGuard() {
    return createNeoMatterGuard(this.matterHolds, {
      todo: async (id) => (await this.todos.read('getTodo', id))?.askId,
      question: async (id) => (await this.todos.read('getQuestion', id))?.askId,
      input: (sessionId, messageId) => this.todos.findInputMatter(sessionId, messageId),
      worker: (ref) => this.todoSessions.read('workerMatter', ref),
    });
  }

  private observeNeoTurn(status: string | undefined): void {
    if (status === 'processing') this.neoTurnRunning = true;
    else if (this.neoTurnRunning && (status === 'idle' || status === 'interrupted')) {
      this.neoTurnRunning = false;
      this.matterHolds.endNeoTurn();
    }
  }

  async deliverQuestionAnswers(questionId?: string): Promise<void> {
    const warn = (error: unknown) => this.log.warn('Worker answer delivery pending', error);
    await this.cardActionRecovery;
    await createNeoQuestionAnswerDelivery(
      this.todos,
      this.todoSessions,
      (caller, name, input) =>
        invokeOperation(this.sessions.getOperationRegistry(), name, input, caller),
      this.deliverForward.bind(this),
      warn,
      (card) =>
        applyWorkerCardAction(
          card,
          this.db.gateway,
          ({ action, id, todoId, sourceSession, createdAt }) =>
            prepareWorkerAction(action, id, createdAt + ACTION_CARD_LIFETIME_MS, () =>
              this.workerActionScope(todoId, sourceSession?.daemon ? undefined : sourceSession?.id)
            )
        ),
      (id) => this.runDbOp(neoAnswerDeliveryReads, { questionId: id })
    )(questionId).catch(warn);
    if (questionId) await this.todoRunner.advance().catch(warn);
    if (questionId)
      await this.todoRunner.checkNow({ questionId }, (message, error) =>
        this.log.warn(message, error)
      );
  }

  sweepDesktopTabs = (): Promise<DesktopSweepReply> =>
    (this.closingTabs ??= closeEndedDesktopTabs(
      () => this.runDbOp(desktopTodosRead, {}),
      (id) => this.db.getSession(id),
      getDataDir()
    )
      .catch((error): DesktopSweepReply => {
        this.log.warn('Desktop tab cleanup pending', error);
        return { ok: false, error: 'desktop_sweep_failed' };
      })
      .finally(() => {
        this.closingTabs = null;
      }));

  endDesktopTodos(): void {
    if (this.endingTodos) {
      this.endTodosAgain = true;
      return;
    }
    this.endingTodos = endDesktopTodos(
      desktopTodoEnds,
      () => this.runDbOp(desktopTodosRead, {}),
      (id) => this.db.getSession(id),
      getDataDir()
    )
      .catch((error) => this.log.warn('Desktop todo end pending', error))
      .finally(() => {
        this.endingTodos = null;
        if (!this.endTodosAgain) return;
        this.endTodosAgain = false;
        this.endDesktopTodos();
      });
  }

  async syncWorkSessions(): Promise<number> {
    return saveLocalSessions(this.db.gateway, () => this.workAdapters?.() ?? []);
  }

  async refreshDriverWork(): Promise<boolean> {
    if (this.sweeping) return false;
    this.sweeping = true;
    try {
      await this.sweepWork();
      return true;
    } finally {
      this.sweeping = false;
    }
  }

  private async sweepWork(): Promise<void> {
    await sweepNeoWork({
      isAttached: (daemon) => remoteDaemons.has(daemon),
      readAttachedLinks: async () =>
        remoteDaemons.list().length
          ? this.db.gateway
              .call(workStartedSessionReads, 'attachedClaudeLinks', Date.now())
              .catch((error) => {
                this.log.warn('Could not read attached Desktop links', error);
                return [];
              })
          : [],
      renewLinkHolds: async (holds) => {
        await Promise.all(
          holds.map(({ daemon, id, until }) =>
            remoteDaemons
              .invoke(
                daemon,
                'work.remoteControl.hold',
                { ref: { adapter: 'claude-desktop', id }, until },
                { timeoutMs: 4_000 }
              )
              .catch((error) =>
                this.log.warn('Could not renew an attached Desktop link hold', error)
              )
          )
        );
      },
      deliverAnswers: () => this.deliverQuestionAnswers(),
      refreshTodos: () =>
        runLagPhase('neo:driver:todo_refresh', () =>
          this.todoRunner.refresh((message, error) => this.log.warn(message, error))
        ),
      closeDesktopWork: () => {
        void this.sweepDesktopTabs();
        this.endDesktopTodos();
      },
      watchAsks: () => this.watchAsks(),
    });
  }

  private async watchAsks(): Promise<void> {
    if (this.watching || this.disposed) return;
    this.watching = runLagPhase('neo:driver:session_watch', async () => {
      await watchNeoAsks({
        readTurnedAsks: async () => {
          const ids = await this.runDbOp(neoMatterTurnedSettleReads, {}).catch((error) => {
            this.log.warn('Ask auto-settle pending', error);
            return [];
          });
          const asks = [];
          for (const id of ids ?? [])
            asks.push({ id, family: await this.todos.read('listFamilyTodos', id) });
          return asks;
        },
        implementationKinds: (asks) =>
          readNeoImplementations(
            this.installedPacks(),
            asks.flatMap(({ family }) => family)
          ),
        settleAsks: async (versions) => {
          const ids = Object.keys(versions);
          if (ids.length)
            await this.runDbOp(neoMatterTurnedSettleWrites, {
              now: Date.now(),
              ids,
              versions,
            }).catch((error) => this.log.warn('Ask auto-settle pending', error));
        },
        wakeStalledAsks: () =>
          wakeStalledAsks(this.todos, this.attention, Date.now()).catch((error) =>
            this.log.warn('Stalled ask wake pending', error)
          ),
        watchSessions: () => this.sessionWatcher.watchSessions(Date.now()),
      });
    })
      .catch((error) => this.log.warn('Neo refresh pending', error))
      .finally(() => {
        this.watching = null;
      });
    await this.watching;
  }

  async trackSession(
    _root: string,
    notice: NeoSessionNotice,
    now: number
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const receipt = await this.runDbOp(neoSessionTrackWrites, {
      askId: crypto.randomUUID(),
      todoId: crypto.randomUUID(),
      notice,
      now,
    });
    if (!receipt.ok) return receipt;
    this.notifyChanged();
    const content = fillPrompt(NEO_SESSION_TRACK, {
      title: JSON.stringify(receipt.ask.title),
      ref: JSON.stringify(receipt.ref),
      askId: JSON.stringify(receipt.ask.id),
      todoId: JSON.stringify(receipt.todo.id),
    });
    await this.deliver(receipt.root, receipt.messageId, content, receipt.root);
    return { ok: true };
  }

  followedCardRefs(_now: number): Promise<WorkRef[]> {
    return this.todos.read('followedRefs');
  }

  readonly enabledOperationPackIds = () => this.packs().map((pack) => pack.id);
  readonly buttonOnlyCard = (question: NeoQuestion) =>
    isNeoButtonOnlyCard(question, this.todos, this.installedPacks());

  packs(): NeoPack[] {
    return neoPacks({
      builtins: this.builtinPacks,
      filePacks: this.filePacks,
      enabled: neoEnabledPacks(
        runLagPhase('neo:packs:eligibility_read', () => this.db.getGlobalSettings?.().neo),
        this.defaultPacks
      ),
    });
  }

  private unresolvedMessages(now: number, acknowledged: boolean) {
    const conversationId = this.repo.conversationId();
    const sessionId = this.defaultSessionId();
    return conversationId && sessionId
      ? this.runDbOp(neoUnresolvedHumanInputs, { conversationId, sessionId, now, acknowledged })
      : Promise.resolve([]);
  }

  private async waitingMessages(now: number): Promise<NeoTurnEntry[]> {
    const sessionId = this.defaultSessionId();
    if (!sessionId) return [];
    return (await this.unresolvedMessages(now, true)).map(({ id, createdAt, payload }) => ({
      id,
      sessionId,
      title:
        neoInputWords(JSON.parse(payload).content).replace(/\s+/g, ' ').trim().slice(0, 100) ||
        'Human message',
      since: Date.parse(createdAt),
      reason: 'message_unanswered',
    }));
  }

  registerTurnContext() {
    registerNeoTurnContext(this.db, {
      now: Date.now,
      missedReplies: async (now) =>
        (await this.unresolvedMessages(now, false)).slice(-20).map(({ id }) => id),
      cardsAfterMessages: async (sessionId, ids) => {
        const reads: NeoInputReads = {
          input: async () => null,
          publication: (id) => {
            const conversationId = this.repo.conversationId();
            return conversationId ? this.publications.read(conversationId, id) : null;
          },
        };
        const humans = (await this.receivedHumanInputs(sessionId, ids)).filter(
          (human) => human !== null
        );
        const refs = await Promise.all(
          humans.map((human) => neoHumanMessageRef(this.todos, reads, human))
        );
        return decideCardsAfterHumanMessage(this.todos.openSessionQuestions(sessionId), refs);
      },
    });
  }

  async humanQueue(standaloneQuestions: readonly NeoQuestion[] = []) {
    const facts = await this.todoSessions.read('neoStepFacts', { inbox: true });
    const steps = await readNeoSteps(
      facts,
      {
        packs: () => this.installedPacks(),
        limits: () => ({
          ...neoTodoLimits(this.db.getGlobalSettings?.().neo),
          hold: this.diskHold,
        }),
      },
      Date.now()
    ).catch((error) => {
      this.log.warn('Human queue pack waits failed', error);
      return null;
    });
    if (!steps) return null;
    const statusLines = await readNeoTodoStatusLines(
      steps.map((row) => row.todo),
      this.installedPacks()
    );
    return neoHumanQueue({
      questions: [...facts.cards, ...standaloneQuestions],
      todos: steps.map((row) => row.todo),
      owners: neoStepOwners(steps, facts.cards),
      packStatus: (todoId) => statusLines.get(todoId)?.status ?? null,
    });
  }

  installedPacks(): NeoPack[] {
    const seen = new Set<string>();
    return [...this.builtinPacks, ...this.filePacks].filter((pack) => {
      if (seen.has(pack.id)) return false;
      seen.add(pack.id);
      return true;
    });
  }

  pack(id: string): NeoPack | null {
    return this.installedPacks().find((pack) => pack.id === id) ?? null;
  }

  packBriefs(): NeoPackBrief[] {
    return neoPackBriefs(
      neoEnabledPacks(this.db.getGlobalSettings?.().neo, this.defaultPacks),
      this.installedPacks()
    );
  }

  async sendToRef(
    ref: WorkRef,
    key: string,
    text: string,
    todoId?: string
  ): Promise<boolean | 'gone'> {
    const root = this.defaultSessionId();
    if (!root) return false;
    const sent = await invokeOperation(
      this.sessions.getOperationRegistry(),
      'work.send',
      { ref, message: text, idempotencyKey: key, ...(todoId ? { todoId } : { notice: true }) },
      {
        ...driverWorkCaller({ originSessionId: root }),
        ...(todoId ? {} : { quietRefusal: true as const }),
      }
    );
    if (sent.kind !== 'completed') return false;
    const value = sent.value as { ok?: unknown; reason?: unknown } | null;
    if (value?.ok === false && value.reason === 'not_found') return 'gone';
    return value?.ok === true;
  }

  attend(event: Parameters<typeof this.attention>[0]) {
    return this.attention(event, Date.now());
  }

  async wakeNeo(key: string, text: string): Promise<boolean> {
    const root = (await this.runDbOp(neoProjectBindingRead, null))?.sessionId;
    if (!root) return false;
    await this.deliver(root, key, text, root);
    return true;
  }

  hasDelivery(sessionId: string, messageId: string): boolean {
    return (
      this.deliveries.has(`${sessionId}:${messageId}`) ||
      !!this.db.getSDKMessageRepo().findMessageIdByUuid(sessionId, messageId) ||
      this.db
        .getJobQueueRepo()
        .listActiveByPayload('mailbox', { 'to.sessionId': sessionId, messageUuid: messageId })
        .length > 0
    );
  }

  advanceGoals(): Promise<void> {
    return this.attentionRound.trigger('sweep');
  }

  deliverForward(
    sessionId: string,
    messageId: string,
    content: MailboxMessageContent,
    fromSessionId: string,
    kind?: 'focused_status' | 'quiet_heartbeat' | 'event'
  ): Promise<void> {
    return this.deliver(
      sessionId,
      messageId,
      content,
      fromSessionId,
      kind !== 'event' && this.repo.getBindingBySession(sessionId)?.kind === 'neo'
    );
  }

  deliverFront(
    sessionId: string,
    messageId: string,
    content: MailboxMessageContent,
    fromSessionId: string,
    conversationId: string
  ): Promise<void> {
    return this.deliver(sessionId, messageId, content, fromSessionId, false, conversationId);
  }

  logReorganize(line: string): void {
    this.log.info(line);
  }

  private deliver(
    sessionId: string,
    messageId: string,
    content: MailboxMessageContent,
    originSessionId: string,
    recordOnly = false,
    catchUp?: string
  ): Promise<void> {
    const key = `${sessionId}:${messageId}`;
    const existing = this.deliveries.get(key);
    if (existing) return existing;
    const delivery = Promise.resolve()
      .then(() =>
        this.enqueueDelivery(sessionId, messageId, content, originSessionId, recordOnly, catchUp)
      )
      .finally(() => this.deliveries.delete(key));
    this.deliveries.set(key, delivery);
    return delivery;
  }

  private async enqueueDelivery(
    sessionId: string,
    messageId: string,
    content: MailboxMessageContent,
    originSessionId: string,
    recordOnly: boolean,
    catchUp?: string
  ): Promise<void> {
    const queue = this.db.getJobQueueRepo();
    if (this.db.getSDKMessageRepo().findMessageIdByUuid(sessionId, messageId)) return;
    if (
      queue.listActiveByPayload('mailbox', { 'to.sessionId': sessionId, messageUuid: messageId })
        .length
    )
      return;
    if (recordOnly) {
      await gatewayFor(this.db.getDatabase()).call(
        neoWakeQueueWrite,
        'hold',
        createMailboxEntry({
          to: { kind: 'session', sessionId },
          origin: renderAddress({ kind: 'session', sessionId: originSessionId }),
          messageUuid: messageId,
          message: {
            type: 'user',
            parent_tool_use_id: null,
            message: { content },
            inputKind: 'system',
          },
        })
      );
      const message = {
        type: 'user' as const,
        uuid: messageId as UUID,
        session_id: sessionId,
        parent_tool_use_id: null,
        message: { role: 'user' as const, content },
        inputKind: 'system' as const,
        isSynthetic: true,
      };
      await this.db.saveUserMessage(sessionId, message, 'consumed');
      return;
    }
    if (catchUp) {
      await gatewayFor(this.db.getDatabase()).call(
        neoFrontDeliveryWrites,
        'enqueueWithCatchUp',
        catchUp,
        createMailboxEntry({
          to: { kind: 'session', sessionId },
          origin: renderAddress({ kind: 'session', sessionId: originSessionId }),
          messageUuid: messageId,
          message: {
            type: 'user',
            message: { role: 'user', content },
            parent_tool_use_id: null,
            inputKind: 'system',
            neoWakeEvent: true,
          },
          deliveryMode: 'immediate',
        })
      );
      return;
    }
    const outcome = await handoffPromptToMailbox({
      to: renderAddress({ kind: 'session', sessionId }),
      origin: renderAddress({ kind: 'session', sessionId: originSessionId }),
      messageUuid: messageId,
      message: {
        type: 'user',
        message: { role: 'user', content },
        parent_tool_use_id: null,
        inputKind: 'system',
        neoWakeEvent: true,
      },
      deliveryMode: 'immediate',
      jobQueue: queue,
    });
    if (outcome.kind === 'rejected') throw new Error(outcome.reason);
  }
}
