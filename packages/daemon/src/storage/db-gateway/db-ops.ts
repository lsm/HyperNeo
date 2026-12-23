import { sdkYieldDelivery } from '../repositories/sdk-yield-delivery-worker.ts';
import { hyperneoAdapterReads } from '../repositories/hyperneo-adapter-reads.ts';
import { hyperneoWorkDetailRead } from '../repositories/hyperneo-work-detail-read.ts';
import { neoTurnTold, neoUnresolvedHumanInputs } from '../repositories/neo-turn-list-worker.ts';
import { neoPlanCheckReads, neoPlanCheckWrites } from '../repositories/neo-plan-check-worker.ts';
import { agentMemoryPageRead } from '../repositories/agent-memory-page-worker.ts';
import { neoMemoryReads, neoMemoryWrites } from '../repositories/neo-memory-worker.ts';
import { goalRoundReads, goalRoundWrites } from '../repositories/goal-round-worker.ts';
import { goalStepReads, goalStepWrites } from '../repositories/goal-step-worker.ts';
import { workerOwnershipWrites } from '../repositories/worker-ownership-write-worker.ts';
import { workerOwnershipFacts } from '../repositories/worker-ownership-read-worker.ts';
import { workerInputReads, workerInputWrites } from '../repositories/worker-input-worker.ts';
import { neoFrontReads } from '../repositories/neo-front-read-worker.ts';
import { oxapSessionModelReads } from '../repositories/oxap-session-models-read.ts';
import {
  neoFrontDeliveryWrites,
  neoFrontInputWrites,
  neoFrontInputReads,
} from '../repositories/neo-front-input-worker.ts';
import {
  neoMatterInputReads,
  neoMatterInputWrites,
} from '../repositories/neo-matter-input-worker.ts';
import {
  neoMatterProposalReads,
  neoMatterProposalWrites,
} from '../repositories/neo-matter-proposal-worker.ts';
import { neoTrackerReads, neoTrackerWrites } from '../repositories/neo-tracker-mirror.ts';
import { gitHubWatchPollingWrite } from '../repositories/github-watch-polling-write.ts';
import { gitHubWatchedConfigWrite } from '../repositories/github-watched-config-write.ts';
import {
  gitHubHookCountRead,
  gitHubWatchedRepoRead,
} from '../repositories/github-watched-repo-read.ts';
import { peerReads, peerWrites } from '../repositories/neo-peer-repository.ts';
import {
  acknowledgeRelayRevocation,
  commitRelayQrPin,
  dropRelayPair,
  linkRelayPair,
  readLiveRelayQr,
  readRelayNoticeRecipients,
  readRelayPin,
  readRelayRevocations,
  recordRelayQr,
  saveRelayPeerCertificate,
} from '../repositories/relay-qr-repository.ts';
import {
  pairingRequestReads,
  pairingRequestWrites,
  renameDeviceWrite,
} from '../repositories/pairing-request-repository.ts';
import { neoCardActionWrites } from '../repositories/neo-card-action-worker.ts';
import { neoTodoDesktopControlWrite } from '../repositories/neo-todo-desktop-control-write.ts';
import { historySnapshotReads } from '../repositories/sdk-history-snapshot-read.ts';
import { toolRecoveryWrites } from '../repositories/tool-continuation-recovery-repository.ts';
import {
  voiceRecordingReads,
  voiceRecordingWrites,
} from '../repositories/voice-recording-repository.ts';
import { turnVectorWrites } from '../turn-vectors.ts';
import { taskSchedulePauseWrites } from '../repositories/task-schedule-pause-write.ts';
import { taskScheduleDeleteWrites } from '../repositories/task-schedule-delete-write.ts';
import {
  fileNightlyReview,
  readNightlyEvidence,
} from '../repositories/neo-nightly-review-worker.ts';
import {
  neoPublicationReads,
  neoPublicationWrites,
} from '../repositories/neo-publication-repository.ts';
import {
  neoMatterSettlementReads,
  neoMatterSettlementWrites,
  neoMatterTurnedSettleReads,
  neoMatterTurnedSettleWrites,
} from '../repositories/neo-matter-settlement.ts';
import { neoTodoMutationReads } from '../repositories/neo-todo-mutation-planning.ts';
import { neoTodoMutations } from '../repositories/neo-todo-mutation-commit.ts';
import { neoTodoRunnerWrites } from '../repositories/neo-todo-runner-state.ts';
import { neoTodoMoveReads, neoTodoMoveWrites } from '../repositories/neo-todo-move-worker.ts';
import { neoWorkerStatusWrites } from '../repositories/neo-worker-status-write.ts';
import {
  neoSessionTrackWrites,
  neoSessionTrackRootRead,
} from '../repositories/neo-session-track-write.ts';
import { neoTodoAddWrites } from '../repositories/neo-todo-add-write.ts';
import {
  globalSettingsWrites,
  voiceProviderPresetWrites,
} from '../repositories/global-settings-writes.ts';
import {
  codingPollPageReads,
  codingPollPageWrites,
} from '../../lib/neo/packs/coding/poll-http-db.ts';
import { codingConnectorIdentityReads } from '../../lib/neo/packs/coding/connector-identity-db.ts';
import {
  desktopContextHandoffReads,
  desktopContextHandoffWrites,
} from '../repositories/desktop-context-handoff-worker.ts';
import { desktopTodosRead } from '../../lib/desktop/opt-in.ts';
import { auditPageRead } from '../../lib/audit/list-audit-entries.ts';
import { desktopCallAuditWrite } from '../../lib/desktop/call-audit.ts';
import {
  desktopClipboardReads,
  desktopClipboardWrites,
} from '../repositories/desktop-clipboard-worker.ts';
import { readWorkInput } from '../work-input.ts';
import { codingProjectBackfill } from '../../lib/neo/packs/coding/project-cleanup.ts';
import { codingMergeReads, codingMergeWrites } from '../../lib/neo/packs/coding/merge-facts-db.ts';
import {
  codingAncestryReads,
  codingAncestryWrites,
} from '../../lib/neo/packs/coding/ancestry-facts-db.ts';
import { codingQueryReads, codingQueryWrites } from '../../lib/neo/packs/coding/query-facts-db.ts';
import { codingWorkReads, codingWorkWrites } from '../../lib/neo/packs/coding/work-facts-db.ts';
import { codingRefReads, codingRefWrites } from '../../lib/neo/packs/coding/ref-facts-db.ts';
import {
  codingBranchReads,
  codingBranchWrites,
} from '../../lib/neo/packs/coding/branch-facts-db.ts';
import {
  neoProjectForgetWrites,
  projectSessionPathsReads,
} from '../repositories/neo-project-forget-writes.ts';
import { jobEnqueueWrites } from '../repositories/job-enqueue-writes.ts';
import { neoProjectCleanupWrites } from '../repositories/neo-project-cleanup-writes.ts';
import { sessionMcpListRead } from '../repositories/session-mcp-list.ts';
import { appMcpRegistryRead } from '../repositories/app-mcp-server-repository.ts';
import { toolDefaultTransitions } from '../repositories/tool-default-transition.ts';
import { reserveNeoHomeProjects } from '../repositories/neo-home-reservation.ts';
import {
  neoTodoSessionReads,
  neoTodoSessionWrites,
} from '../repositories/neo-todo-session-repository.ts';
import {
  modelRoutingCooldownReads,
  modelRoutingHeldLineWrites,
  modelRoutingPreferenceReads,
} from '../../lib/neo/packs/model-routing/cooldowns.ts';
import { codingHumanMergeNotice } from '../../lib/neo/packs/coding/human-merge-notice.ts';
import { codingAdriftCardWrites } from '../../lib/neo/packs/coding/pr-adrift-write.ts';
import { codingMergeSignoffWrites } from '../../lib/neo/packs/coding/merge-signoff-write.ts';
import { codingTodoPrReads } from '../../lib/neo/packs/coding/todo-prs.ts';
import {
  codingMarkAdrift,
  codingReminderStates,
} from '../../lib/neo/packs/coding/pr-reminder-worker.ts';
import {
  codingIssueWatchReads,
  codingIssueWatchWrites,
} from '../../lib/neo/packs/coding/unclaimed-issues-db.ts';
import { neoTodoReads, neoTodoWrites } from '../repositories/neo-ask-todo-repository.ts';
import {
  neoAnswerDeliveryReads,
  neoProjectAliasReads,
  neoProjectBindingRead,
  neoProjectCleanupReads,
  neoProjectIdentityFolders,
  neoWakeReads,
  neoWorkingReads,
} from '../repositories/neo-refresh-reads.ts';
import { neoRootFolderRead } from '../repositories/neo-root-folder-worker.ts';
import {
  sdkPendingRemoval,
  sdkPromptEnsure,
  sdkPromptActivate,
  sdkPromptRetry,
  sdkNeoIntake,
  sdkNeoWakeQueue,
  sdkDeliveryTeardown,
  sdkMailboxFailure,
  sdkColumnBackfillChunk,
  sdkColumnBackfillComplete,
  sdkDeliveryFencedStatus,
} from '../repositories/sdk-message-transactions.ts';
import {
  neoAttentionCommitRound,
  neoAttentionRecordHelperReport,
  neoAttentionTold,
  neoAttentionLegacySessions,
} from '../repositories/neo-attention-round-write.ts';
import { heldNeoNotes } from '../repositories/neo-attention-round-read.ts';
import { neoWakeQueueWrite } from '../repositories/neo-wake-queue-repository.ts';
import { externalEventSweeps } from '../repositories/space-external-event-sweep-repository.ts';
import {
  sessionDeliveryList,
  sessionEventDetail,
} from '../../lib/external-events/session-event-reads.ts';
import {
  ingestSessionEvent,
  readLatestSessionPrState,
} from '../../lib/external-events/session-external-event-store.ts';
import { sdkMessageWrites } from '../repositories/sdk-message-writes.ts';
import { workSessionWrites } from '../repositories/work-session-repository.ts';
import { readWorkActivityRows } from '../repositories/work-activity-read.ts';
import { markDesktopWorkers } from '../repositories/activity-marks-worker.ts';
import { claudeDesktopOutboxWrites } from '../repositories/claude-desktop-outbox-repository.ts';
import { codingLedgerReads, codingLedgerWrites } from '../../lib/neo/packs/coding/pr-ledger.ts';
import {
  codingPrMeasurementReads,
  codingPrMeasurementWrites,
} from '../../lib/neo/packs/coding/work-account-worker.ts';
import { codingAssignmentWrites } from '../../lib/neo/packs/coding/assignments.ts';
import {
  codingAssignmentReads,
  codingHandoffWrites,
} from '../../lib/neo/packs/coding/review-merge-hold-worker.ts';
import { codingSweepReads, codingSweepWrites } from '../../lib/neo/packs/coding/pr-sweep.ts';
import {
  codingReviewAfterReads,
  codingReviewAfterWrites,
} from '../../lib/neo/packs/coding/review-after-worker.ts';
import { codingTurnPrReads } from '../../lib/neo/packs/coding/turn-prs.ts';
import { codingTodoPrWrites } from '../../lib/neo/packs/coding/todo-prs.ts';
import { codingSessionAssignmentReads } from '../../lib/neo/packs/coding/session-assignments-worker.ts';
import { mailboxDeliveryReads } from '../repositories/mailbox-delivery-read-worker.ts';
import {
  workStartedSessionReads,
  workStartedSessionWrites,
} from '../repositories/work-started-sessions-worker.ts';
import { codingTodoStorageWrites } from '../../lib/neo/packs/coding/todo-storage.ts';
import { codingDeliveryWrites } from '../../lib/neo/packs/coding/delivery-facts.ts';
import {
  enrollLocalDevice,
  deviceKindByCredential,
  recordUnpaired,
  recordWouldRefuse,
  touchDevice,
} from '../repositories/device-pairing-repository.ts';
import {
  cleanupJobs,
  jobQueueReads,
  jobQueueWrites,
} from '../repositories/job-queue-repository.ts';
import { submitSessionEvent } from '../repositories/session-event-submission.ts';
import { parkDeliveryJob } from '../repositories/job-delivery-parking.ts';
import { recordClaudeInboxRoute } from '../repositories/claude-inbox-route-repository.ts';
import { updateNeoSessionSeen } from '../repositories/neo-session-seen-repository.ts';
import {
  editRemoteDaemonEndpoint,
  removeRemoteDaemonSecret,
  saveRemoteDaemonSecret,
} from '../repositories/remote-daemon-secret-worker.ts';
import {
  registerClient,
  unregisterClient,
} from '../repositories/client-registration-repository.ts';
import {
  forgetAgentChildren,
  recordAgentChild,
} from '../repositories/agent-child-process-repository.ts';
import {
  recordNeoSessionMessage,
  recordTurnObservation,
  sentDuringTurn,
} from '../repositories/neo-session-message-repository.ts';
import { todoAccountReads } from '../repositories/neo-todo-account-worker.ts';
import { readWorkTurnCursor, recordWorkTurns } from '../repositories/work-turn-repository.ts';
import {
  acceptWorkDeliveryInput,
  findWorkDeliveryInput,
  readCatchUpWorkers,
  recordWorkDeliveryOutcome,
} from '../repositories/work-delivery-input-repository.ts';
import {
  readQueuedDeliveries,
  retargetWorkDeliveryInput,
} from '../repositories/work-turn-todo-worker.ts';
import { messageStatusRead } from '../repositories/message-status-read.ts';
import { recordOperationRefusal } from '../repositories/operation-refusal-repository.ts';
import {
  messageSearchIndexWrites,
  messageSearchVectorReads,
  restartRecoveryReads,
} from '../repositories/sdk-message-repository.ts';
import { sessionWrites } from '../repositories/session-repository.ts';
import { sessionToolPreferenceReads } from '../repositories/session-tool-preference-read.ts';
import { evolutionLogWrites } from '../repositories/evolution-repository.ts';
import { spaceTaskViews } from '../repositories/space-task-view.ts';
import { spaceTaskWrites } from '../repositories/space-task-repository.ts';
import { createStandaloneTask } from '../tasks/create-task.ts';
import { editStandaloneTaskWithDependencies } from '../tasks/set-task-dependencies.ts';
import { transitionStandaloneTask } from '../tasks/transition-task.ts';
import {
  deleteWorkFeedBatch,
  readWorkFeedOffsetsOp,
  writeWorkFeedChunk,
} from '../work-feed-worker.ts';
import { enqueueMailboxAdmission } from '../repositories/mailbox-admission-write.ts';
import { cancelRateLimitDelivery } from '../repositories/rate-limit-cancel-write.ts';
import { claimOwnedInputWithdrawal } from '../repositories/owned-input-withdrawal-write.ts';
import type { DbOp } from './db-op.ts';
import { credentialStoreWrites } from '../repositories/credential-store-writes.ts';
import {
  googleConnectionReads,
  googleConnectionWrites,
} from '../repositories/google-connections-worker.ts';
import { enqueueSessionDelivery } from '../repositories/session-delivery-enqueue-write.ts';
import { releaseRateLimitDeliveries } from '../repositories/rate-limit-retry-write.ts';
import { readDeliveryReconcile } from '../repositories/delivery-reconcile-read.ts';
import { providerRpcReads, providerRpcWrites } from '../repositories/provider-rpc-writes.ts';
import { jobStaleReclaimWrites } from '../repositories/job-stale-reclaim-write.ts';
import {
  mailboxExpiryReads,
  mailboxExpiryWrites,
} from '../repositories/mailbox-expiry-commands.ts';
import { nativeFeedEnqueueWrites } from '../repositories/native-feed-enqueue-write.ts';
import { sessionTitleEnqueueWrites } from '../repositories/session-title-enqueue-write.ts';
import { skillValidationEnqueueWrites } from '../repositories/skill-validation-enqueue-write.ts';
import { sessionListReads } from '../repositories/session-list-read.ts';
import { readLiveSessionList } from '../repositories/session-list-live-read.ts';
import { healthSessionCountReads } from '../repositories/health-session-count-read.ts';
import { sessionProjectionReads } from '../repositories/session-projection-read.ts';
import { singleMessageReads } from '../repositories/sdk-single-message-read.ts';
import { messageCountReads } from '../repositories/sdk-message-count-read.ts';
import { persistedAckReads } from '../repositories/persisted-ack-read.ts';
import { sessionExportReads } from '../repositories/session-export-read.ts';
import { neoProjectMoveWrites } from '../repositories/neo-project-move-writes.ts';
import { codingPrEventReads } from '../../lib/neo/packs/coding/pr-event-routing-db.ts';
import { codingMergeReceiptWrites } from '../../lib/neo/packs/coding/merge-receipt-db.ts';
import {
  codingSmokeReads,
  codingSmokeWrites,
} from '../../lib/neo/packs/coding/smoke-admission-db.ts';
import { sessionScheduleCreateWrites } from '../repositories/session-schedule-create-write.ts';
import { sessionScheduleProgressReads } from '../repositories/session-schedule-progress-worker.ts';
import { sessionScheduleRunWrites } from '../repositories/session-schedule-run-write.ts';
import { neoHumanInputReads } from '../repositories/neo-human-input-worker.ts';
import { workflowRunPinWrites } from '../repositories/workflow-run-pin-write.ts';
import { agentReminderDeleteWrites } from '../repositories/agent-reminder-delete-write.ts';
import { neoNamedFolderReads } from '../repositories/neo-named-folder-worker.ts';
import { workflowDeleteWrites } from '../repositories/workflow-delete-write.ts';
import { codingStageTargetReads } from '../../lib/neo/packs/coding/stage-target-db.ts';
import { codingLedgerPollReads } from '../../lib/neo/packs/coding/ledger-poll-db.ts';
import { recordNeoWorkerReport } from '../repositories/neo-worker-report-write.ts';
import { neoConversationAskPageReads } from '../repositories/neo-conversation-ask-page-db.ts';
import { artifactReferenceSourceRead } from '../repositories/artifact-reference-source.ts';
import {
  artifactCaptureBindingRead,
  artifactCaptureReceiptRead,
} from '../repositories/artifact-capture-read.ts';
import { publicFileSourceRead } from '../repositories/public-file-source.ts';
import { neoConversationAskReads } from '../repositories/neo-conversation-ask-repository.ts';
import { sessionNativeIdReads } from '../repositories/session-native-ids-worker.ts';
import { neoConversationPageReads } from '../repositories/neo-conversation-page-worker.ts';
import { neoTimelinePageReads } from '../repositories/neo-timeline-page.ts';
import { githubWatchReads } from '../../lib/neo/packs/coding/github-watch-db.ts';
import { homeGithubProposalRead } from '../../lib/neo/packs/coding/home/github-proposal.ts';
import { codingPrRowReads } from '../../lib/neo/packs/coding/pr-rows-worker.ts';
import { neoPublicationPageWrites } from '../repositories/neo-publication-page-db.ts';
import {
  pairingApproveWrite,
  pairingDenyWrite,
  pairingTerminalApprovalWrites,
} from '../repositories/pairing-approve-write.ts';
import { pairingRedeemWrite } from '../repositories/pairing-redeem-write.ts';
import { pairingCodeCreateWrites } from '../repositories/pairing-code-create-write.ts';
import {
  pairingRevokeWrites,
  revokeExpiredPairingGrants,
} from '../repositories/pairing-revoke-write.ts';
import { browserJoinWrites } from '../repositories/browser-join-write.ts';
import { connectedDeviceReads } from '../repositories/connected-device-read.ts';
import { pairingStateReads } from '../repositories/pairing-state-read.ts';
import {
  agentMemoryConsolidationWrites,
  agentMemoryDuplicatePlans,
} from '../repositories/agent-memory-repository.ts';
import { spaceListReads } from '../repositories/space-repository.ts';
import { neoFrontTargetsReads } from '../repositories/neo-front-targets-read.ts';
import { neoHeldCardsReads } from '../repositories/neo-held-cards-read.ts';
import { spaceAgentReminderReads } from '../repositories/space-agent-reminder-repository.ts';
import { humanDeviceResetWrites } from '../repositories/human-device-reset-write.ts';
import { humanDeviceResetReads } from '../repositories/human-device-reset-read.ts';
import { workspaceHistoryRemoveWrites } from '../repositories/workspace-history-remove-write.ts';
import { workspaceHistoryUpsertWrites } from '../repositories/workspace-history-upsert-write.ts';
import { artifactIdentityWrites } from '../repositories/artifact-file-identity-write.ts';
import { artifactFileRowWrites } from '../repositories/artifact-file-row-write.ts';
import { globalExtensionConfigWrites } from '../repositories/global-extension-config-write.ts';
import { globalExtensionConfigReads } from '../repositories/global-extension-config-read.ts';
import {
  spaceExtensionConfigReads,
  enabledSpaceExtensionConfigReads,
} from '../repositories/space-extension-config-read.ts';
import { spaceExtensionConfigWrites } from '../repositories/space-extension-config-write.ts';
import { gitHubSpaceEnabledWrites } from '../repositories/github-space-enabled-write.ts';
import { gitHubFilterWrites } from '../repositories/github-filter-write.ts';
import { gitHubPollingWrites } from '../repositories/github-polling-enabled-write.ts';

import {
  gitHubPollingCapabilityReads,
  gitHubPollingTimerReads,
} from '../repositories/github-polling-usage-read.ts';

export const DB_OPS: ReadonlyMap<string, DbOp<never, unknown>> = new Map(
  [
    historySnapshotReads,
    toolRecoveryWrites,
    voiceRecordingReads,
    voiceRecordingWrites,
    turnVectorWrites,
    neoPublicationReads,
    neoPublicationWrites,
    fileNightlyReview,
    readNightlyEvidence,
    neoFrontInputWrites,
    neoFrontDeliveryWrites,
    neoFrontInputReads,
    neoFrontReads,
    oxapSessionModelReads,
    workerOwnershipFacts,
    workerOwnershipWrites,
    neoMatterSettlementReads,
    neoMatterSettlementWrites,
    neoMatterTurnedSettleReads,
    neoMatterTurnedSettleWrites,
    desktopTodosRead,
    desktopContextHandoffReads,
    desktopContextHandoffWrites,
    auditPageRead,
    desktopCallAuditWrite,
    desktopClipboardReads,
    desktopClipboardWrites,
    neoTodoMutationReads,
    neoTodoMutations,
    neoTodoRunnerWrites,
    neoTodoMoveReads,
    neoTodoMoveWrites,
    neoWorkerStatusWrites,
    neoSessionTrackWrites,
    neoSessionTrackRootRead,
    neoTodoAddWrites,
    codingPollPageReads,
    codingPollPageWrites,
    codingConnectorIdentityReads,
    readWorkInput,
    codingProjectBackfill,
    codingMergeReads,
    codingMergeWrites,
    codingAncestryReads,
    codingAncestryWrites,
    codingQueryReads,
    codingQueryWrites,
    codingWorkReads,
    codingWorkWrites,
    codingRefReads,
    codingRefWrites,
    codingBranchReads,
    codingBranchWrites,
    neoProjectForgetWrites,
    projectSessionPathsReads,
    neoProjectCleanupWrites,
    reserveNeoHomeProjects,
    neoTodoSessionReads,
    neoTurnTold,
    neoAttentionTold,
    neoAttentionLegacySessions,
    neoUnresolvedHumanInputs,
    workCleanupReads,
    workCleanupWrites,
    neoTodoSessionWrites,
    neoCardActionWrites,
    neoTodoDesktopControlWrite,
    codingMergeSignoffWrites,
    codingTodoPrReads,
    modelRoutingCooldownReads,
    modelRoutingHeldLineWrites,
    modelRoutingPreferenceReads,
    codingReminderStates,
    codingMarkAdrift,
    codingHumanMergeNotice,
    codingAdriftCardWrites,
    codingIssueWatchReads,
    codingIssueWatchWrites,
    neoMatterInputReads,
    neoMatterProposalReads,
    neoMatterProposalWrites,
    neoMatterInputWrites,
    neoTodoReads,
    neoTrackerReads,
    neoTrackerWrites,
    neoTodoWrites,
    sdkMessageWrites,
    heldNeoNotes,
    neoWakeQueueWrite,
    neoAttentionCommitRound,
    neoAttentionRecordHelperReport,
    sdkPendingRemoval,
    sdkYieldDelivery,
    sdkPromptEnsure,
    sdkPromptActivate,
    sdkPromptRetry,
    sdkNeoIntake,
    sdkNeoWakeQueue,
    sdkDeliveryTeardown,
    sdkMailboxFailure,
    sdkColumnBackfillChunk,
    sdkColumnBackfillComplete,
    sdkDeliveryFencedStatus,
    recordWouldRefuse,
    enrollLocalDevice,
    deviceKindByCredential,
    touchDevice,
    revokeExpiredPairingGrants,
    recordUnpaired,
    jobQueueWrites,
    submitSessionEvent,
    jobQueueReads,
    parkDeliveryJob,
    externalEventSweeps,
    workSessionWrites,
    messageSearchIndexWrites,
    messageSearchVectorReads,
    restartRecoveryReads,
    cleanupJobs,
    sessionDeliveryList,
    sessionEventDetail,
    ingestSessionEvent,
    readLatestSessionPrState,
    recordNeoWorkerReport,
    readWorkFeedOffsetsOp,
    writeWorkFeedChunk,
    deleteWorkFeedBatch,
    sessionWrites,
    sessionToolPreferenceReads,
    sessionMcpListRead,
    appMcpRegistryRead,
    toolDefaultTransitions,
    spaceTaskViews,
    spaceTaskWrites,
    evolutionLogWrites,
    createStandaloneTask,
    transitionStandaloneTask,
    editStandaloneTaskWithDependencies,
    codingLedgerReads,
    codingLedgerWrites,
    codingPrMeasurementReads,
    codingPrMeasurementWrites,
    codingAssignmentReads,
    codingHandoffWrites,
    codingAssignmentWrites,
    codingTodoPrWrites,
    codingSessionAssignmentReads,
    mailboxDeliveryReads,
    workStartedSessionReads,
    workStartedSessionWrites,
    codingTodoStorageWrites,
    codingDeliveryWrites,
    codingSweepReads,
    codingTurnPrReads,
    codingSweepWrites,
    codingReviewAfterReads,
    codingReviewAfterWrites,
    claudeDesktopOutboxWrites,
    messageStatusRead,
    recordOperationRefusal,
    recordClaudeInboxRoute,
    updateNeoSessionSeen,
    saveRemoteDaemonSecret,
    removeRemoteDaemonSecret,
    editRemoteDaemonEndpoint,
    registerClient,
    unregisterClient,
    recordAgentChild,
    forgetAgentChildren,
    recordNeoSessionMessage,
    recordTurnObservation,
    sentDuringTurn,
    workerInputReads,
    workerInputWrites,
    acceptWorkDeliveryInput,
    findWorkDeliveryInput,
    readWorkActivityRows,
    markDesktopWorkers,
    neoPlanCheckReads,
    agentMemoryPageRead,
    neoMemoryReads,
    neoMemoryWrites,
    goalRoundReads,
    goalRoundWrites,
    goalStepReads,
    goalStepWrites,
    neoPlanCheckWrites,
    recordWorkDeliveryOutcome,
    retargetWorkDeliveryInput,
    readQueuedDeliveries,
    recordWorkTurns,
    readWorkTurnCursor,
    readCatchUpWorkers,
    hyperneoAdapterReads,
    hyperneoWorkDetailRead,
    neoAnswerDeliveryReads,
    neoProjectAliasReads,
    neoProjectBindingRead,
    neoProjectCleanupReads,
    neoProjectIdentityFolders,
    neoRootFolderRead,
    neoWakeReads,
    neoWorkingReads,
    todoAccountReads,
    jobEnqueueWrites,
    enqueueMailboxAdmission,
    cancelRateLimitDelivery,
    claimOwnedInputWithdrawal,
    globalSettingsWrites,
    voiceProviderPresetWrites,
    releaseRateLimitDeliveries,
    readDeliveryReconcile,
    providerRpcReads,
    providerRpcWrites,
    credentialStoreWrites,
    peerReads,
    peerWrites,
    pairingRequestReads,
    pairingRequestWrites,
    acknowledgeRelayRevocation,
    commitRelayQrPin,
    dropRelayPair,
    linkRelayPair,
    readLiveRelayQr,
    readRelayNoticeRecipients,
    readRelayPin,
    readRelayRevocations,
    recordRelayQr,
    saveRelayPeerCertificate,
    renameDeviceWrite,
    googleConnectionReads,
    googleConnectionWrites,
    enqueueSessionDelivery,
    jobStaleReclaimWrites,
    mailboxExpiryReads,
    mailboxExpiryWrites,
    nativeFeedEnqueueWrites,
    sessionTitleEnqueueWrites,
    skillValidationEnqueueWrites,
    sessionListReads,
    readLiveSessionList,
    healthSessionCountReads,
    sessionProjectionReads,
    singleMessageReads,
    messageCountReads,
    persistedAckReads,
    sessionExportReads,
    neoProjectMoveWrites,
    codingPrEventReads,
    codingMergeReceiptWrites,
    codingSmokeReads,
    codingSmokeWrites,
    sessionScheduleCreateWrites,
    sessionScheduleProgressReads,
    sessionScheduleRunWrites,
    workflowRunPinWrites,
    neoHumanInputReads,
    agentReminderDeleteWrites,
    workflowDeleteWrites,
    taskSchedulePauseWrites,
    neoNamedFolderReads,
    taskScheduleDeleteWrites,
    codingStageTargetReads,
    codingLedgerPollReads,
    neoConversationAskPageReads,
    neoConversationAskReads,
    publicFileSourceRead,
    artifactReferenceSourceRead,
    artifactCaptureBindingRead,
    artifactCaptureReceiptRead,
    sessionNativeIdReads,
    neoConversationPageReads,
    neoTimelinePageReads,
    githubWatchReads,
    homeGithubProposalRead,
    codingPrRowReads,
    neoPublicationPageWrites,
    pairingApproveWrite,
    pairingDenyWrite,
    pairingTerminalApprovalWrites,
    pairingRedeemWrite,
    pairingCodeCreateWrites,
    pairingRevokeWrites,
    browserJoinWrites,
    connectedDeviceReads,
    pairingStateReads,
    agentMemoryConsolidationWrites,
    agentMemoryDuplicatePlans,
    spaceListReads,
    neoFrontTargetsReads,
    neoHeldCardsReads,
    spaceAgentReminderReads,
    neoIntakeLookupReads,
    humanDeviceResetWrites,
    humanDeviceResetReads,
    workspaceHistoryRemoveWrites,
    workspaceHistoryUpsertWrites,
    artifactIdentityWrites,
    artifactFileRowWrites,
    globalExtensionConfigWrites,
    globalExtensionConfigReads,
    spaceExtensionConfigReads,
    enabledSpaceExtensionConfigReads,
    spaceExtensionConfigWrites,
    gitHubSpaceEnabledWrites,
    gitHubFilterWrites,
    gitHubPollingWrites,
    gitHubPollingCapabilityReads,
    gitHubPollingTimerReads,
    gitHubHookCountRead,
    gitHubWatchedRepoRead,
    gitHubWatchedConfigWrite,
    gitHubWatchPollingWrite,
    readUsageCursors,
    usageLedgerReads,
    writeUsageChunk,
  ].map((op) => [op.name, op])
);
import { neoIntakeLookupReads } from '../repositories/neo-intake-lookup-worker.ts';
import { workCleanupReads, workCleanupWrites } from '../repositories/work-cleanup-worker.ts';
import {
  readUsageCursors,
  usageLedgerReads,
  writeUsageChunk,
} from '../repositories/usage-ledger-worker.ts';
