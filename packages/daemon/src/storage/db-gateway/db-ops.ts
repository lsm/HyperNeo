import type { DbOp } from './db-op.ts';

export const DB_OPS: ReadonlyMap<string, () => Promise<DbOp<never, unknown>>> = new Map([
  [
    'sdk.message.snapshot.read',
    () =>
      import('../repositories/sdk-history-snapshot-read.ts').then((m) => m.historySnapshotReads),
  ],
  [
    'voice.recording.read',
    () =>
      import('../repositories/voice-recording-repository.ts').then((m) => m.voiceRecordingReads),
  ],
  [
    'voice.recording.write',
    () =>
      import('../repositories/voice-recording-repository.ts').then((m) => m.voiceRecordingWrites),
  ],
  [
    'turn-vector.mayHavePending',
    () => import('../turn-vector-maintenance-worker.ts').then((m) => m.mayHavePendingTurnVectors),
  ],
  ['turn-vector.save', () => import('../turn-vectors.ts').then((m) => m.turnVectorWrites)],
  [
    'neo.publications.read',
    () =>
      import('../repositories/neo-publication-repository.ts').then((m) => m.neoPublicationReads),
  ],
  [
    'neo.publications.write',
    () =>
      import('../repositories/neo-publication-repository.ts').then((m) => m.neoPublicationWrites),
  ],
  [
    'neo.nightly.file',
    () => import('../repositories/neo-nightly-review-worker.ts').then((m) => m.fileNightlyReview),
  ],
  [
    'neo.nightly.evidence',
    () => import('../repositories/neo-nightly-review-worker.ts').then((m) => m.readNightlyEvidence),
  ],
  [
    'neo.front.inputs',
    () => import('../repositories/neo-front-input-worker.ts').then((m) => m.neoFrontInputWrites),
  ],
  [
    'neo.front.delivery',
    () => import('../repositories/neo-front-input-worker.ts').then((m) => m.neoFrontDeliveryWrites),
  ],
  [
    'neo.front.outcomes',
    () => import('../repositories/neo-front-input-worker.ts').then((m) => m.neoFrontInputReads),
  ],
  [
    'neo.front.read',
    () => import('../repositories/neo-front-read-worker.ts').then((m) => m.neoFrontReads),
  ],
  [
    'oxap.session.models.read',
    () =>
      import('../repositories/oxap-session-models-read.ts').then((m) => m.oxapSessionModelReads),
  ],
  [
    'neo.workerOwnershipFacts',
    () =>
      import('../repositories/worker-ownership-read-worker.ts').then((m) => m.workerOwnershipFacts),
  ],
  [
    'neo.workerOwnershipWrites',
    () =>
      import('../repositories/worker-ownership-write-worker.ts').then(
        (m) => m.workerOwnershipWrites
      ),
  ],
  [
    'neo.matterSettlementReads',
    () =>
      import('../repositories/neo-matter-settlement.ts').then((m) => m.neoMatterSettlementReads),
  ],
  [
    'neo.matterSettlementWrites',
    () =>
      import('../repositories/neo-matter-settlement.ts').then((m) => m.neoMatterSettlementWrites),
  ],
  [
    'neo.turnedMatterSettleReads',
    () =>
      import('../repositories/neo-matter-settlement.ts').then((m) => m.neoMatterTurnedSettleReads),
  ],
  [
    'neo.turnedMatterSettles',
    () =>
      import('../repositories/neo-matter-settlement.ts').then((m) => m.neoMatterTurnedSettleWrites),
  ],
  [
    'desktop.todosRead',
    () => import('../../lib/desktop/opt-in.ts').then((m) => m.desktopTodosRead),
  ],
  [
    'desktop.workerPaysRead',
    () => import('../../lib/desktop/opt-in.ts').then((m) => m.workerPaysRead),
  ],
  [
    'desktop.contextHandoff.reads',
    () =>
      import('../repositories/desktop-context-handoff-worker.ts').then(
        (m) => m.desktopContextHandoffReads
      ),
  ],
  [
    'desktop.contextHandoff.writes',
    () =>
      import('../repositories/desktop-context-handoff-worker.ts').then(
        (m) => m.desktopContextHandoffWrites
      ),
  ],
  [
    'desktop.auditWrite',
    () => import('../../lib/desktop/call-audit.ts').then((m) => m.desktopCallAuditWrite),
  ],
  [
    'neo.todoMutationReads',
    () =>
      import('../repositories/neo-todo-mutation-planning.ts').then((m) => m.neoTodoMutationReads),
  ],
  [
    'neo.todoMutations',
    () => import('../repositories/neo-todo-mutation-commit.ts').then((m) => m.neoTodoMutations),
  ],
  [
    'neo.todoRunnerWrites',
    () => import('../repositories/neo-todo-runner-state.ts').then((m) => m.neoTodoRunnerWrites),
  ],
  [
    'neo.todoMoveReads',
    () => import('../repositories/neo-todo-move-worker.ts').then((m) => m.neoTodoMoveReads),
  ],
  [
    'neo.todoMoveWrites',
    () => import('../repositories/neo-todo-move-worker.ts').then((m) => m.neoTodoMoveWrites),
  ],
  [
    'neo.workerStatusWrites',
    () => import('../repositories/neo-worker-status-write.ts').then((m) => m.neoWorkerStatusWrites),
  ],
  [
    'neo.sessionTrackWrites',
    () => import('../repositories/neo-session-track-write.ts').then((m) => m.neoSessionTrackWrites),
  ],
  [
    'neo.sessionTrackRootRead',
    () =>
      import('../repositories/neo-session-track-write.ts').then((m) => m.neoSessionTrackRootRead),
  ],
  [
    'neo.todoAddWrites',
    () => import('../repositories/neo-todo-add-write.ts').then((m) => m.neoTodoAddWrites),
  ],
  [
    'coding.pollPage.snapshot',
    () => import('../../lib/neo/packs/coding/poll-http-db.ts').then((m) => m.codingPollPageReads),
  ],
  [
    'coding.pollPage.observe',
    () => import('../../lib/neo/packs/coding/poll-http-db.ts').then((m) => m.codingPollPageWrites),
  ],
  [
    'coding.connector.identity',
    () =>
      import('../../lib/neo/packs/coding/connector-identity-db.ts').then(
        (m) => m.codingConnectorIdentityReads
      ),
  ],
  ['workInput.read', () => import('../work-input.ts').then((m) => m.readWorkInput)],
  [
    'coding.project.backfill',
    () =>
      import('../../lib/neo/packs/coding/project-cleanup.ts').then((m) => m.codingProjectBackfill),
  ],
  [
    'coding.merge.snapshot',
    () => import('../../lib/neo/packs/coding/merge-facts-db.ts').then((m) => m.codingMergeReads),
  ],
  [
    'coding.merge.observe',
    () => import('../../lib/neo/packs/coding/merge-facts-db.ts').then((m) => m.codingMergeWrites),
  ],
  [
    'coding.ancestry.snapshot',
    () =>
      import('../../lib/neo/packs/coding/ancestry-facts-db.ts').then((m) => m.codingAncestryReads),
  ],
  [
    'coding.ancestry.observe',
    () =>
      import('../../lib/neo/packs/coding/ancestry-facts-db.ts').then((m) => m.codingAncestryWrites),
  ],
  [
    'coding.query.snapshot',
    () => import('../../lib/neo/packs/coding/query-facts-db.ts').then((m) => m.codingQueryReads),
  ],
  [
    'coding.query.observe',
    () => import('../../lib/neo/packs/coding/query-facts-db.ts').then((m) => m.codingQueryWrites),
  ],
  [
    'coding.work.snapshot',
    () => import('../../lib/neo/packs/coding/work-facts-db.ts').then((m) => m.codingWorkReads),
  ],
  [
    'coding.work.observe',
    () => import('../../lib/neo/packs/coding/work-facts-db.ts').then((m) => m.codingWorkWrites),
  ],
  [
    'coding.ref.snapshot',
    () => import('../../lib/neo/packs/coding/ref-facts-db.ts').then((m) => m.codingRefReads),
  ],
  [
    'coding.ref.observe',
    () => import('../../lib/neo/packs/coding/ref-facts-db.ts').then((m) => m.codingRefWrites),
  ],
  [
    'coding.branch.snapshot',
    () => import('../../lib/neo/packs/coding/branch-facts-db.ts').then((m) => m.codingBranchReads),
  ],
  [
    'coding.branch.observe',
    () => import('../../lib/neo/packs/coding/branch-facts-db.ts').then((m) => m.codingBranchWrites),
  ],
  [
    'neo.project.forget',
    () =>
      import('../repositories/neo-project-forget-writes.ts').then((m) => m.neoProjectForgetWrites),
  ],
  [
    'neo.project.session-paths',
    () =>
      import('../repositories/neo-project-forget-writes.ts').then(
        (m) => m.projectSessionPathsReads
      ),
  ],
  [
    'neo.project.cleanup',
    () =>
      import('../repositories/neo-project-cleanup-writes.ts').then(
        (m) => m.neoProjectCleanupWrites
      ),
  ],
  [
    'neo.todoSessionReads',
    () =>
      import('../repositories/neo-todo-session-repository.ts').then((m) => m.neoTodoSessionReads),
  ],
  [
    'neo.turnList.told',
    () => import('../repositories/neo-turn-list-worker.ts').then((m) => m.neoTurnTold),
  ],
  [
    'neo.attention.told',
    () => import('../repositories/neo-attention-round-write.ts').then((m) => m.neoAttentionTold),
  ],
  [
    'neo.attention.legacySessions',
    () =>
      import('../repositories/neo-attention-round-write.ts').then(
        (m) => m.neoAttentionLegacySessions
      ),
  ],
  [
    'neo.turnList.unresolvedHumanInputs',
    () => import('../repositories/neo-turn-list-worker.ts').then((m) => m.neoUnresolvedHumanInputs),
  ],
  [
    'work.cleanup.reads',
    () => import('../repositories/work-cleanup-worker.ts').then((m) => m.workCleanupReads),
  ],
  [
    'work.cleanup.writes',
    () => import('../repositories/work-cleanup-worker.ts').then((m) => m.workCleanupWrites),
  ],
  [
    'neo.todoSessionWrites',
    () =>
      import('../repositories/neo-todo-session-repository.ts').then((m) => m.neoTodoSessionWrites),
  ],
  [
    'neo.cardActionWrites',
    () => import('../repositories/neo-card-action-worker.ts').then((m) => m.neoCardActionWrites),
  ],
  [
    'desktop.control.set',
    () =>
      import('../repositories/neo-todo-desktop-control-write.ts').then(
        (m) => m.neoTodoDesktopControlWrite
      ),
  ],
  [
    'coding.mergeSignoffWrites',
    () =>
      import('../../lib/neo/packs/coding/merge-signoff-write.ts').then(
        (m) => m.codingMergeSignoffWrites
      ),
  ],
  [
    'coding.todoPrReads',
    () => import('../../lib/neo/packs/coding/todo-prs.ts').then((m) => m.codingTodoPrReads),
  ],
  [
    'modelRouting.cooldownReads',
    () =>
      import('../../lib/neo/packs/model-routing/cooldowns.ts').then(
        (m) => m.modelRoutingCooldownReads
      ),
  ],
  [
    'modelRouting.heldLineWrites',
    () =>
      import('../../lib/neo/packs/model-routing/cooldowns.ts').then(
        (m) => m.modelRoutingHeldLineWrites
      ),
  ],
  [
    'modelRouting.preferenceReads',
    () =>
      import('../../lib/neo/packs/model-routing/cooldowns.ts').then(
        (m) => m.modelRoutingPreferenceReads
      ),
  ],
  [
    'coding.reminder.states',
    () =>
      import('../../lib/neo/packs/coding/pr-reminder-worker.ts').then(
        (m) => m.codingReminderStates
      ),
  ],
  [
    'coding.pr.markAdrift',
    () =>
      import('../../lib/neo/packs/coding/pr-reminder-worker.ts').then((m) => m.codingMarkAdrift),
  ],
  [
    'coding.humanMergeNotice',
    () =>
      import('../../lib/neo/packs/coding/human-merge-notice.ts').then(
        (m) => m.codingHumanMergeNotice
      ),
  ],
  [
    'coding.adriftCardWrites',
    () =>
      import('../../lib/neo/packs/coding/pr-adrift-write.ts').then((m) => m.codingAdriftCardWrites),
  ],
  [
    'coding.issue.watch.read',
    () =>
      import('../../lib/neo/packs/coding/unclaimed-issues-db.ts').then(
        (m) => m.codingIssueWatchReads
      ),
  ],
  [
    'coding.issue.watch.write',
    () =>
      import('../../lib/neo/packs/coding/unclaimed-issues-db.ts').then(
        (m) => m.codingIssueWatchWrites
      ),
  ],
  [
    'neo.todo.sweepPresence',
    () => import('../repositories/neo-todo-sweep-presence.ts').then((m) => m.neoTodoSweepPresence),
  ],
  [
    'neo.matterInputs.read',
    () => import('../repositories/neo-matter-input-worker.ts').then((m) => m.neoMatterInputReads),
  ],
  [
    'neo.matterProposalReads',
    () =>
      import('../repositories/neo-matter-proposal-worker.ts').then((m) => m.neoMatterProposalReads),
  ],
  [
    'neo.matterProposalWrites',
    () =>
      import('../repositories/neo-matter-proposal-worker.ts').then(
        (m) => m.neoMatterProposalWrites
      ),
  ],
  [
    'neo.matterInputs.write',
    () => import('../repositories/neo-matter-input-worker.ts').then((m) => m.neoMatterInputWrites),
  ],
  [
    'neo.todoReads',
    () => import('../repositories/neo-ask-todo-repository.ts').then((m) => m.neoTodoReads),
  ],
  [
    'neo.tracker.read',
    () => import('../repositories/neo-tracker-mirror.ts').then((m) => m.neoTrackerReads),
  ],
  [
    'neo.tracker.write',
    () => import('../repositories/neo-tracker-mirror.ts').then((m) => m.neoTrackerWrites),
  ],
  [
    'neo.todoWrites',
    () => import('../repositories/neo-ask-todo-repository.ts').then((m) => m.neoTodoWrites),
  ],
  [
    'sdk_messages.write',
    () => import('../repositories/sdk-message-writes.ts').then((m) => m.sdkMessageWrites),
  ],
  [
    'neo.attention.heldNotes',
    () => import('../repositories/neo-attention-round-read.ts').then((m) => m.heldNeoNotes),
  ],
  [
    'neo.attention.helperSaid',
    () => import('../repositories/neo-attention-round-read.ts').then((m) => m.neoHelperSaid),
  ],
  [
    'neo.wake-queue.write',
    () => import('../repositories/neo-wake-queue-repository.ts').then((m) => m.neoWakeQueueWrite),
  ],
  [
    'neo.attention.commitRound',
    () =>
      import('../repositories/neo-attention-round-write.ts').then((m) => m.neoAttentionCommitRound),
  ],
  [
    'neo.attention.recordHelperReport',
    () =>
      import('../repositories/neo-attention-round-write.ts').then(
        (m) => m.neoAttentionRecordHelperReport
      ),
  ],
  [
    'sdk_messages.pendingRemoval',
    () => import('../repositories/sdk-message-transactions.ts').then((m) => m.sdkPendingRemoval),
  ],
  [
    'sdk_messages.yieldDelivery',
    () => import('../repositories/sdk-yield-delivery-worker.ts').then((m) => m.sdkYieldDelivery),
  ],
  [
    'sdk_messages.ensurePrompt',
    () => import('../repositories/sdk-message-transactions.ts').then((m) => m.sdkPromptEnsure),
  ],
  [
    'sdk_messages.activatePrompts',
    () => import('../repositories/sdk-message-transactions.ts').then((m) => m.sdkPromptActivate),
  ],
  [
    'sdk_messages.retryPrompt',
    () => import('../repositories/sdk-message-transactions.ts').then((m) => m.sdkPromptRetry),
  ],
  [
    'sdk_messages.neoIntake',
    () => import('../repositories/sdk-message-transactions.ts').then((m) => m.sdkNeoIntake),
  ],
  [
    'sdk_messages.neoWakeQueue',
    () => import('../repositories/sdk-message-transactions.ts').then((m) => m.sdkNeoWakeQueue),
  ],
  [
    'sdk_messages.teardown',
    () => import('../repositories/sdk-message-transactions.ts').then((m) => m.sdkDeliveryTeardown),
  ],
  [
    'sdk_messages.mailboxFailure',
    () => import('../repositories/sdk-message-transactions.ts').then((m) => m.sdkMailboxFailure),
  ],
  [
    'sdk_messages.backfillColumns',
    () =>
      import('../repositories/sdk-message-transactions.ts').then((m) => m.sdkColumnBackfillChunk),
  ],
  [
    'sdk_messages.finishBackfill',
    () =>
      import('../repositories/sdk-message-transactions.ts').then(
        (m) => m.sdkColumnBackfillComplete
      ),
  ],
  [
    'sdk_messages.deliveryFencedStatus',
    () =>
      import('../repositories/sdk-message-transactions.ts').then((m) => m.sdkDeliveryFencedStatus),
  ],
  [
    'pairing.recordWouldRefuse',
    () => import('../repositories/device-pairing-repository.ts').then((m) => m.recordWouldRefuse),
  ],
  [
    'pairing.enrollLocalDevice',
    () => import('../repositories/device-pairing-repository.ts').then((m) => m.enrollLocalDevice),
  ],
  [
    'pairing.deviceKindByCredential',
    () =>
      import('../repositories/device-pairing-repository.ts').then((m) => m.deviceKindByCredential),
  ],
  [
    'pairing.touchDevice',
    () => import('../repositories/device-pairing-repository.ts').then((m) => m.touchDevice),
  ],
  [
    'pairing.revokeExpiredGrants',
    () =>
      import('../repositories/pairing-revoke-write.ts').then((m) => m.revokeExpiredPairingGrants),
  ],
  [
    'pairing.recordUnpaired',
    () => import('../repositories/device-pairing-repository.ts').then((m) => m.recordUnpaired),
  ],
  [
    'jobs.write',
    () => import('../repositories/job-queue-repository.ts').then((m) => m.jobQueueWrites),
  ],
  [
    'mailbox.submitSessionEvent',
    () => import('../repositories/session-event-submission.ts').then((m) => m.submitSessionEvent),
  ],
  [
    'jobs.read',
    () => import('../repositories/job-queue-repository.ts').then((m) => m.jobQueueReads),
  ],
  [
    'jobs.parkDelivery',
    () => import('../repositories/job-delivery-parking.ts').then((m) => m.parkDeliveryJob),
  ],
  [
    'workSessions.write',
    () => import('../repositories/work-session-repository.ts').then((m) => m.workSessionWrites),
  ],
  [
    'jobs.dueQueues',
    () => import('../repositories/idle-work-reads-worker.ts').then((m) => m.dueJobQueues),
  ],
  [
    'neo.hasOpenActionCards',
    () => import('../repositories/idle-work-reads-worker.ts').then((m) => m.hasOpenActionCards),
  ],
  [
    'search.pendingIndex',
    () =>
      import('../repositories/idle-work-reads-worker.ts').then(
        (m) => m.hasPendingMessageSearchIndex
      ),
  ],
  [
    'search.indexWrites',
    () =>
      import('../repositories/sdk-message-repository.ts').then((m) => m.messageSearchIndexWrites),
  ],
  [
    'search.vectorReads',
    () =>
      import('../repositories/sdk-message-repository.ts').then((m) => m.messageSearchVectorReads),
  ],
  [
    'session.restartRecovery',
    () => import('../repositories/sdk-message-repository.ts').then((m) => m.restartRecoveryReads),
  ],
  [
    'jobs.cleanup',
    () => import('../repositories/job-queue-repository.ts').then((m) => m.cleanupJobs),
  ],
  [
    'session.events.deliveries',
    () =>
      import('../../lib/external-events/session-event-reads.ts').then((m) => m.sessionDeliveryList),
  ],
  [
    'session.events.detail',
    () =>
      import('../../lib/external-events/session-event-reads.ts').then((m) => m.sessionEventDetail),
  ],
  [
    'externalEvents.ingestSession',
    () =>
      import('../../lib/external-events/session-external-event-store.ts').then(
        (m) => m.ingestSessionEvent
      ),
  ],
  [
    'externalEvents.latestSessionPrState',
    () =>
      import('../../lib/external-events/session-external-event-store.ts').then(
        (m) => m.readLatestSessionPrState
      ),
  ],
  [
    'neo.workerReport.record',
    () => import('../repositories/neo-worker-report-write.ts').then((m) => m.recordNeoWorkerReport),
  ],
  [
    'workFeed.readOffsets',
    () => import('../work-feed-worker.ts').then((m) => m.readWorkFeedOffsetsOp),
  ],
  ['workFeed.writeChunk', () => import('../work-feed-worker.ts').then((m) => m.writeWorkFeedChunk)],
  [
    'workFeed.deleteBatch',
    () => import('../work-feed-worker.ts').then((m) => m.deleteWorkFeedBatch),
  ],
  [
    'sessions.write',
    () => import('../repositories/session-repository.ts').then((m) => m.sessionWrites),
  ],
  [
    'session_tool_preferences.read',
    () =>
      import('../repositories/session-tool-preference-read.ts').then(
        (m) => m.sessionToolPreferenceReads
      ),
  ],
  [
    'session.mcp.list',
    () => import('../repositories/session-mcp-list.ts').then((m) => m.sessionMcpListRead),
  ],
  [
    'mcp.registry.list',
    () => import('../repositories/app-mcp-server-repository.ts').then((m) => m.appMcpRegistryRead),
  ],
  [
    'tool_defaults.transition',
    () =>
      import('../repositories/tool-default-transition.ts').then((m) => m.toolDefaultTransitions),
  ],
  [
    'coding.ledger.read',
    () => import('../../lib/neo/packs/coding/pr-ledger.ts').then((m) => m.codingLedgerReads),
  ],
  [
    'coding.ledgerWrites',
    () => import('../../lib/neo/packs/coding/pr-ledger.ts').then((m) => m.codingLedgerWrites),
  ],
  [
    'coding.prMeasurementReads',
    () =>
      import('../../lib/neo/packs/coding/work-account-worker.ts').then(
        (m) => m.codingPrMeasurementReads
      ),
  ],
  [
    'coding.prMeasurementWrites',
    () =>
      import('../../lib/neo/packs/coding/work-account-worker.ts').then(
        (m) => m.codingPrMeasurementWrites
      ),
  ],
  [
    'coding.assignmentReads',
    () =>
      import('../../lib/neo/packs/coding/review-merge-hold-worker.ts').then(
        (m) => m.codingAssignmentReads
      ),
  ],
  [
    'coding.reviewHandoffWrites',
    () =>
      import('../../lib/neo/packs/coding/review-merge-hold-worker.ts').then(
        (m) => m.codingHandoffWrites
      ),
  ],
  [
    'coding.assignmentWrites',
    () => import('../../lib/neo/packs/coding/assignments.ts').then((m) => m.codingAssignmentWrites),
  ],
  [
    'coding.todoPrWrites',
    () => import('../../lib/neo/packs/coding/todo-prs.ts').then((m) => m.codingTodoPrWrites),
  ],
  [
    'coding.sessionAssignmentReads',
    () =>
      import('../../lib/neo/packs/coding/session-assignments-worker.ts').then(
        (m) => m.codingSessionAssignmentReads
      ),
  ],
  [
    'mailbox.deliveryReads',
    () =>
      import('../repositories/mailbox-delivery-read-worker.ts').then((m) => m.mailboxDeliveryReads),
  ],
  [
    'work.startedSessionReads',
    () =>
      import('../repositories/work-started-sessions-worker.ts').then(
        (m) => m.workStartedSessionReads
      ),
  ],
  [
    'work.startedSessionWrites',
    () =>
      import('../repositories/work-started-sessions-worker.ts').then(
        (m) => m.workStartedSessionWrites
      ),
  ],
  [
    'coding.todoStorageWrites',
    () =>
      import('../../lib/neo/packs/coding/todo-storage.ts').then((m) => m.codingTodoStorageWrites),
  ],
  [
    'coding.deliveryWrites',
    () =>
      import('../../lib/neo/packs/coding/delivery-facts.ts').then((m) => m.codingDeliveryWrites),
  ],
  [
    'coding.sweep.read',
    () => import('../../lib/neo/packs/coding/pr-sweep.ts').then((m) => m.codingSweepReads),
  ],
  [
    'coding.turnPrReads',
    () => import('../../lib/neo/packs/coding/turn-prs.ts').then((m) => m.codingTurnPrReads),
  ],
  [
    'coding.sweepWrites',
    () => import('../../lib/neo/packs/coding/pr-sweep.ts').then((m) => m.codingSweepWrites),
  ],
  [
    'coding.reviewAfter.reads',
    () =>
      import('../../lib/neo/packs/coding/review-after-worker.ts').then(
        (m) => m.codingReviewAfterReads
      ),
  ],
  [
    'coding.reviewAfter.writes',
    () =>
      import('../../lib/neo/packs/coding/review-after-worker.ts').then(
        (m) => m.codingReviewAfterWrites
      ),
  ],
  [
    'message.statusEvidence',
    () => import('../repositories/message-status-read.ts').then((m) => m.messageStatusRead),
  ],
  [
    'operationRefusal.record',
    () =>
      import('../repositories/operation-refusal-repository.ts').then(
        (m) => m.recordOperationRefusal
      ),
  ],
  [
    'claudeInbox.route.record',
    () =>
      import('../repositories/claude-inbox-route-repository.ts').then(
        (m) => m.recordClaudeInboxRoute
      ),
  ],
  [
    'claudeDesktop.outbox.retire',
    () =>
      import('../repositories/claude-desktop-outbox-retirement.ts').then(
        (m) => m.retireClaudeDesktopOutbox
      ),
  ],
  [
    'neo.sessionSeen.update',
    () =>
      import('../repositories/neo-session-seen-repository.ts').then((m) => m.updateNeoSessionSeen),
  ],
  [
    'remoteDaemon.secret.save',
    () =>
      import('../repositories/remote-daemon-secret-worker.ts').then(
        (m) => m.saveRemoteDaemonSecret
      ),
  ],
  [
    'remoteDaemon.secret.remove',
    () =>
      import('../repositories/remote-daemon-secret-worker.ts').then(
        (m) => m.removeRemoteDaemonSecret
      ),
  ],
  [
    'remoteDaemon.endpoint.edit',
    () =>
      import('../repositories/remote-daemon-secret-worker.ts').then(
        (m) => m.editRemoteDaemonEndpoint
      ),
  ],
  [
    'client.registration.register',
    () => import('../repositories/client-registration-repository.ts').then((m) => m.registerClient),
  ],
  [
    'client.registration.unregister',
    () =>
      import('../repositories/client-registration-repository.ts').then((m) => m.unregisterClient),
  ],
  [
    'agentChild.record',
    () =>
      import('../repositories/agent-child-process-repository.ts').then((m) => m.recordAgentChild),
  ],
  [
    'agentChild.forget',
    () =>
      import('../repositories/agent-child-process-repository.ts').then(
        (m) => m.forgetAgentChildren
      ),
  ],
  [
    'neo.sessionMessage.record',
    () =>
      import('../repositories/neo-session-message-repository.ts').then(
        (m) => m.recordNeoSessionMessage
      ),
  ],
  [
    'neo.turnReport.observe',
    () =>
      import('../repositories/neo-session-message-repository.ts').then(
        (m) => m.recordTurnObservation
      ),
  ],
  [
    'neo.turnReport.sentDuringTurn',
    () => import('../repositories/neo-session-message-repository.ts').then((m) => m.sentDuringTurn),
  ],
  [
    'work.workerInput.read',
    () => import('../repositories/worker-input-worker.ts').then((m) => m.workerInputReads),
  ],
  [
    'work.workerInput.write',
    () => import('../repositories/worker-input-worker.ts').then((m) => m.workerInputWrites),
  ],
  [
    'work.deliveryInput.accept',
    () =>
      import('../repositories/work-delivery-input-repository.ts').then(
        (m) => m.acceptWorkDeliveryInput
      ),
  ],
  [
    'work.deliveryInput.find',
    () =>
      import('../repositories/work-delivery-input-repository.ts').then(
        (m) => m.findWorkDeliveryInput
      ),
  ],
  [
    'work.activity.rows',
    () => import('../repositories/work-activity-read.ts').then((m) => m.readWorkActivityRows),
  ],
  [
    'work.activity.markDesktop',
    () => import('../repositories/activity-marks-worker.ts').then((m) => m.markDesktopWorkers),
  ],
  [
    'neo.planCheckReads',
    () => import('../repositories/neo-plan-check-worker.ts').then((m) => m.neoPlanCheckReads),
  ],
  [
    'neo_memories.read',
    () => import('../repositories/neo-memory-worker.ts').then((m) => m.neoMemoryReads),
  ],
  [
    'neo_memories.write',
    () => import('../repositories/neo-memory-worker.ts').then((m) => m.neoMemoryWrites),
  ],
  [
    'neo.planCheckWrites',
    () => import('../repositories/neo-plan-check-worker.ts').then((m) => m.neoPlanCheckWrites),
  ],
  [
    'work.deliveryInput.recordOutcome',
    () =>
      import('../repositories/work-delivery-input-repository.ts').then(
        (m) => m.recordWorkDeliveryOutcome
      ),
  ],
  [
    'work.deliveryInput.retarget',
    () =>
      import('../repositories/work-turn-todo-worker.ts').then((m) => m.retargetWorkDeliveryInput),
  ],
  [
    'work.deliveryInput.queued',
    () => import('../repositories/work-turn-todo-worker.ts').then((m) => m.readQueuedDeliveries),
  ],
  [
    'work.turn.record',
    () => import('../repositories/work-turn-repository.ts').then((m) => m.recordWorkTurns),
  ],
  [
    'work.turn.cursor',
    () => import('../repositories/work-turn-repository.ts').then((m) => m.readWorkTurnCursor),
  ],
  [
    'work.deliveryInput.catchUpWorkers',
    () =>
      import('../repositories/work-delivery-input-repository.ts').then((m) => m.readCatchUpWorkers),
  ],
  [
    'hyperneo.adapterReads',
    () => import('../repositories/hyperneo-adapter-reads.ts').then((m) => m.hyperneoAdapterReads),
  ],
  [
    'hyperneo.workDetail',
    () =>
      import('../repositories/hyperneo-work-detail-read.ts').then((m) => m.hyperneoWorkDetailRead),
  ],
  [
    'neo.answerDeliveryReads',
    () => import('../repositories/neo-refresh-reads.ts').then((m) => m.neoAnswerDeliveryReads),
  ],
  [
    'neo.projectAliasReads',
    () => import('../repositories/neo-refresh-reads.ts').then((m) => m.neoProjectAliasReads),
  ],
  [
    'neo.projectBindingRead',
    () => import('../repositories/neo-refresh-reads.ts').then((m) => m.neoProjectBindingRead),
  ],
  [
    'neo.projectCleanupReads',
    () => import('../repositories/neo-refresh-reads.ts').then((m) => m.neoProjectCleanupReads),
  ],
  [
    'neo.projectIdentityFolders',
    () => import('../repositories/neo-refresh-reads.ts').then((m) => m.neoProjectIdentityFolders),
  ],
  [
    'neo.rootFolder.read',
    () => import('../repositories/neo-root-folder-worker.ts').then((m) => m.neoRootFolderRead),
  ],
  [
    'neo.wakeReads',
    () => import('../repositories/neo-refresh-reads.ts').then((m) => m.neoWakeReads),
  ],
  [
    'neo.workingReads',
    () => import('../repositories/neo-refresh-reads.ts').then((m) => m.neoWorkingReads),
  ],
  [
    'neo.todo.accountFacts',
    () => import('../repositories/neo-todo-account-worker.ts').then((m) => m.todoAccountReads),
  ],
  [
    'jobs.enqueue',
    () => import('../repositories/job-enqueue-writes.ts').then((m) => m.jobEnqueueWrites),
  ],
  [
    'mailbox.enqueue',
    () =>
      import('../repositories/mailbox-admission-write.ts').then((m) => m.enqueueMailboxAdmission),
  ],
  [
    'jobs.cancelRateLimitDelivery',
    () =>
      import('../repositories/rate-limit-cancel-write.ts').then((m) => m.cancelRateLimitDelivery),
  ],
  [
    'mailbox.claimOwnedWithdrawal',
    () =>
      import('../repositories/owned-input-withdrawal-write.ts').then(
        (m) => m.claimOwnedInputWithdrawal
      ),
  ],
  [
    'settings.global.write',
    () => import('../repositories/global-settings-writes.ts').then((m) => m.globalSettingsWrites),
  ],
  [
    'settings.voice.providerPreset',
    () =>
      import('../repositories/global-settings-writes.ts').then((m) => m.voiceProviderPresetWrites),
  ],
  [
    'jobs.releaseRateLimitDeliveries',
    () =>
      import('../repositories/rate-limit-retry-write.ts').then((m) => m.releaseRateLimitDeliveries),
  ],
  [
    'jobs.readDeliveryReconcile',
    () => import('../repositories/delivery-reconcile-read.ts').then((m) => m.readDeliveryReconcile),
  ],
  [
    'providers.rpc.read',
    () => import('../repositories/provider-rpc-writes.ts').then((m) => m.providerRpcReads),
  ],
  [
    'providers.rpc.write',
    () => import('../repositories/provider-rpc-writes.ts').then((m) => m.providerRpcWrites),
  ],
  [
    'credentials.write',
    () => import('../repositories/credential-store-writes.ts').then((m) => m.credentialStoreWrites),
  ],
  [
    'neo.peer.read',
    () => import('../repositories/neo-peer-repository.ts').then((m) => m.peerReads),
  ],
  [
    'neo.peer.write',
    () => import('../repositories/neo-peer-repository.ts').then((m) => m.peerWrites),
  ],
  [
    'pairing.request.read',
    () =>
      import('../repositories/pairing-request-repository.ts').then((m) => m.pairingRequestReads),
  ],
  [
    'pairing.request.write',
    () =>
      import('../repositories/pairing-request-repository.ts').then((m) => m.pairingRequestWrites),
  ],
  [
    'relay.revoke.acknowledge',
    () =>
      import('../repositories/relay-qr-repository.ts').then((m) => m.acknowledgeRelayRevocation),
  ],
  [
    'relay.pair.retire-ended',
    () => import('../repositories/relay-qr-repository.ts').then((m) => m.retireEndedRelayPairs),
  ],
  [
    'relay.qr.pin',
    () => import('../repositories/relay-qr-repository.ts').then((m) => m.commitRelayQrPin),
  ],
  [
    'relay.pair.drop',
    () => import('../repositories/relay-qr-repository.ts').then((m) => m.dropRelayPair),
  ],
  [
    'relay.pair.link',
    () => import('../repositories/relay-qr-repository.ts').then((m) => m.linkRelayPair),
  ],
  [
    'relay.qr.read',
    () => import('../repositories/relay-qr-repository.ts').then((m) => m.readLiveRelayQr),
  ],
  [
    'relay.notification.recipients',
    () => import('../repositories/relay-qr-repository.ts').then((m) => m.readRelayNoticeRecipients),
  ],
  [
    'relay.pin.read',
    () => import('../repositories/relay-qr-repository.ts').then((m) => m.readRelayPin),
  ],
  [
    'relay.revoke.read',
    () => import('../repositories/relay-qr-repository.ts').then((m) => m.readRelayRevocations),
  ],
  [
    'relay.qr.record',
    () => import('../repositories/relay-qr-repository.ts').then((m) => m.recordRelayQr),
  ],
  [
    'relay.pair.certificate',
    () => import('../repositories/relay-qr-repository.ts').then((m) => m.saveRelayPeerCertificate),
  ],
  [
    'device.rename',
    () => import('../repositories/pairing-request-repository.ts').then((m) => m.renameDeviceWrite),
  ],
  [
    'connections.read',
    () =>
      import('../repositories/google-connections-worker.ts').then((m) => m.googleConnectionReads),
  ],
  [
    'connections.write',
    () =>
      import('../repositories/google-connections-worker.ts').then((m) => m.googleConnectionWrites),
  ],
  [
    'jobs.enqueueSessionDelivery',
    () =>
      import('../repositories/session-delivery-enqueue-write.ts').then(
        (m) => m.enqueueSessionDelivery
      ),
  ],
  [
    'jobs.reclaimStale',
    () => import('../repositories/job-stale-reclaim-write.ts').then((m) => m.jobStaleReclaimWrites),
  ],
  [
    'mailbox.expiry.read',
    () => import('../repositories/mailbox-expiry-commands.ts').then((m) => m.mailboxExpiryReads),
  ],
  [
    'mailbox.expiry.write',
    () => import('../repositories/mailbox-expiry-commands.ts').then((m) => m.mailboxExpiryWrites),
  ],
  [
    'jobs.nativeFeedEnqueue',
    () =>
      import('../repositories/native-feed-enqueue-write.ts').then((m) => m.nativeFeedEnqueueWrites),
  ],
  [
    'jobs.enqueueSessionTitle',
    () =>
      import('../repositories/session-title-enqueue-write.ts').then(
        (m) => m.sessionTitleEnqueueWrites
      ),
  ],
  [
    'jobs.enqueueSkillValidation',
    () =>
      import('../repositories/skill-validation-enqueue-write.ts').then(
        (m) => m.skillValidationEnqueueWrites
      ),
  ],
  [
    'sessions.list.read',
    () => import('../repositories/session-list-read.ts').then((m) => m.sessionListReads),
  ],
  [
    'sessions.list.live.read',
    () => import('../repositories/session-list-live-read.ts').then((m) => m.readLiveSessionList),
  ],
  [
    'sessions.healthCount.read',
    () =>
      import('../repositories/health-session-count-read.ts').then((m) => m.healthSessionCountReads),
  ],
  [
    'sessions.projection.read',
    () =>
      import('../repositories/session-projection-read.ts').then((m) => m.sessionProjectionReads),
  ],
  [
    'sdk.message.single.read',
    () => import('../repositories/sdk-single-message-read.ts').then((m) => m.singleMessageReads),
  ],
  [
    'sdk.message.count.read',
    () => import('../repositories/sdk-message-count-read.ts').then((m) => m.messageCountReads),
  ],
  [
    'sdk.message.persistedAck.read',
    () => import('../repositories/persisted-ack-read.ts').then((m) => m.persistedAckReads),
  ],
  [
    'session.export.read',
    () => import('../repositories/session-export-read.ts').then((m) => m.sessionExportReads),
  ],
  [
    'neo.project.move',
    () => import('../repositories/neo-project-move-writes.ts').then((m) => m.neoProjectMoveWrites),
  ],
  [
    'coding.prEvent.reads',
    () =>
      import('../../lib/neo/packs/coding/pr-event-routing-db.ts').then((m) => m.codingPrEventReads),
  ],
  [
    'coding.mergeReceipt.commit',
    () =>
      import('../../lib/neo/packs/coding/merge-receipt-db.ts').then(
        (m) => m.codingMergeReceiptWrites
      ),
  ],
  [
    'coding.smoke.reads',
    () =>
      import('../../lib/neo/packs/coding/smoke-admission-db.ts').then((m) => m.codingSmokeReads),
  ],
  [
    'coding.smoke.commands',
    () =>
      import('../../lib/neo/packs/coding/smoke-admission-db.ts').then((m) => m.codingSmokeWrites),
  ],
  [
    'session.schedule.create.write',
    () =>
      import('../repositories/session-schedule-create-write.ts').then(
        (m) => m.sessionScheduleCreateWrites
      ),
  ],
  [
    'sessionSchedule.progressReads',
    () =>
      import('../repositories/session-schedule-progress-worker.ts').then(
        (m) => m.sessionScheduleProgressReads
      ),
  ],
  [
    'session.schedule.run.write',
    () =>
      import('../repositories/session-schedule-run-write.ts').then(
        (m) => m.sessionScheduleRunWrites
      ),
  ],
  [
    'neo.humanInput',
    () => import('../repositories/neo-human-input-worker.ts').then((m) => m.neoHumanInputReads),
  ],
  [
    'neo.namedFolder',
    () => import('../repositories/neo-named-folder-worker.ts').then((m) => m.neoNamedFolderReads),
  ],
  [
    'coding.stageTarget.reads',
    () =>
      import('../../lib/neo/packs/coding/stage-target-db.ts').then((m) => m.codingStageTargetReads),
  ],
  [
    'coding.ledger.pollReads',
    () =>
      import('../../lib/neo/packs/coding/ledger-poll-db.ts').then((m) => m.codingLedgerPollReads),
  ],
  [
    'neo.conversation.ask.page',
    () =>
      import('../repositories/neo-conversation-ask-page-db.ts').then(
        (m) => m.neoConversationAskPageReads
      ),
  ],
  [
    'neo.conversation.ask',
    () =>
      import('../repositories/neo-conversation-ask-repository.ts').then(
        (m) => m.neoConversationAskReads
      ),
  ],
  [
    'artifact.publicFileSource',
    () => import('../repositories/public-file-source.ts').then((m) => m.publicFileSourceRead),
  ],
  [
    'artifact.referenceSource',
    () =>
      import('../repositories/artifact-reference-source.ts').then(
        (m) => m.artifactReferenceSourceRead
      ),
  ],
  [
    'artifact.capture.binding',
    () =>
      import('../repositories/artifact-capture-read.ts').then((m) => m.artifactCaptureBindingRead),
  ],
  [
    'artifact.capture.receipt',
    () =>
      import('../repositories/artifact-capture-read.ts').then((m) => m.artifactCaptureReceiptRead),
  ],
  [
    'sessions.nativeIds',
    () =>
      import('../repositories/session-native-ids-worker.ts').then((m) => m.sessionNativeIdReads),
  ],
  [
    'neo.conversation.page',
    () =>
      import('../repositories/neo-conversation-page-worker.ts').then(
        (m) => m.neoConversationPageReads
      ),
  ],
  [
    'neo.conversation.timeline.page',
    () => import('../repositories/neo-timeline-page.ts').then((m) => m.neoTimelinePageReads),
  ],
  [
    'github.watch.sources',
    () => import('../../lib/neo/packs/coding/github-watch-db.ts').then((m) => m.githubWatchReads),
  ],
  [
    'coding.pr.rows',
    () => import('../../lib/neo/packs/coding/pr-rows-worker.ts').then((m) => m.codingPrRowReads),
  ],
  [
    'neo.publication.page',
    () =>
      import('../repositories/neo-publication-page-db.ts').then((m) => m.neoPublicationPageWrites),
  ],
  [
    'pairing.approveCode.write',
    () => import('../repositories/pairing-approve-write.ts').then((m) => m.pairingApproveWrite),
  ],
  [
    'pairing.denyCode.write',
    () => import('../repositories/pairing-approve-write.ts').then((m) => m.pairingDenyWrite),
  ],
  [
    'pairing.terminalApproval.write',
    () =>
      import('../repositories/pairing-approve-write.ts').then(
        (m) => m.pairingTerminalApprovalWrites
      ),
  ],
  [
    'pairing.redeemCode.write',
    () => import('../repositories/pairing-redeem-write.ts').then((m) => m.pairingRedeemWrite),
  ],
  [
    'pairing.createCode.write',
    () =>
      import('../repositories/pairing-code-create-write.ts').then((m) => m.pairingCodeCreateWrites),
  ],
  [
    'pairing.revokeDevice.write',
    () => import('../repositories/pairing-revoke-write.ts').then((m) => m.pairingRevokeWrites),
  ],
  [
    'pairing.join.write',
    () => import('../repositories/browser-join-write.ts').then((m) => m.browserJoinWrites),
  ],
  [
    'pairing.connectedDevices.read',
    () => import('../repositories/connected-device-read.ts').then((m) => m.connectedDeviceReads),
  ],
  [
    'pairing.state.read',
    () => import('../repositories/pairing-state-read.ts').then((m) => m.pairingStateReads),
  ],
  [
    'neo.frontTargetsRead',
    () => import('../repositories/neo-front-targets-read.ts').then((m) => m.neoFrontTargetsReads),
  ],
  [
    'neo.heldCardsRead',
    () => import('../repositories/neo-held-cards-read.ts').then((m) => m.neoHeldCardsReads),
  ],
  [
    'neo.intake.lookup',
    () => import('../repositories/neo-intake-lookup-worker.ts').then((m) => m.neoIntakeLookupReads),
  ],
  [
    'pairing.humanReset.write',
    () =>
      import('../repositories/human-device-reset-write.ts').then((m) => m.humanDeviceResetWrites),
  ],
  [
    'pairing.humanReset.read',
    () => import('../repositories/human-device-reset-read.ts').then((m) => m.humanDeviceResetReads),
  ],
  [
    'workspace.history.remove.write',
    () =>
      import('../repositories/workspace-history-remove-write.ts').then(
        (m) => m.workspaceHistoryRemoveWrites
      ),
  ],
  [
    'workspace.history.upsert.write',
    () =>
      import('../repositories/workspace-history-upsert-write.ts').then(
        (m) => m.workspaceHistoryUpsertWrites
      ),
  ],
  [
    'artifact.identity.ensure.write',
    () =>
      import('../repositories/artifact-file-identity-write.ts').then(
        (m) => m.artifactIdentityWrites
      ),
  ],
  [
    'artifact.file.row.write',
    () => import('../repositories/artifact-file-row-write.ts').then((m) => m.artifactFileRowWrites),
  ],
  [
    'extension.global.config.write',
    () =>
      import('../repositories/global-extension-config-write.ts').then(
        (m) => m.globalExtensionConfigWrites
      ),
  ],
  [
    'extension.global.config.read',
    () =>
      import('../repositories/global-extension-config-read.ts').then(
        (m) => m.globalExtensionConfigReads
      ),
  ],
  [
    'github.space.enabled.write',
    () =>
      import('../repositories/github-space-enabled-write.ts').then(
        (m) => m.gitHubSpaceEnabledWrites
      ),
  ],
  [
    'github.space.filter.write',
    () => import('../repositories/github-filter-write.ts').then((m) => m.gitHubFilterWrites),
  ],
  [
    'github.space.polling.write',
    () =>
      import('../repositories/github-polling-enabled-write.ts').then((m) => m.gitHubPollingWrites),
  ],
  [
    'github.polling.capability.read',
    () =>
      import('../repositories/github-polling-usage-read.ts').then(
        (m) => m.gitHubPollingCapabilityReads
      ),
  ],
  [
    'github.polling.timer.read',
    () =>
      import('../repositories/github-polling-usage-read.ts').then((m) => m.gitHubPollingTimerReads),
  ],
  [
    'github.watched.hook-count.read',
    () => import('../repositories/github-watched-repo-read.ts').then((m) => m.gitHubHookCountRead),
  ],
  [
    'github.watched.lookup.read',
    () =>
      import('../repositories/github-watched-repo-read.ts').then((m) => m.gitHubWatchedRepoRead),
  ],
  [
    'github.watched.config.write',
    () =>
      import('../repositories/github-watched-config-write.ts').then(
        (m) => m.gitHubWatchedConfigWrite
      ),
  ],
  [
    'github.watched.polling.write',
    () =>
      import('../repositories/github-watch-polling-write.ts').then(
        (m) => m.gitHubWatchPollingWrite
      ),
  ],
  [
    'usage.cursors.read',
    () => import('../repositories/usage-ledger-worker.ts').then((m) => m.readUsageCursors),
  ],
  [
    'usage.ledgerReads',
    () => import('../repositories/usage-ledger-worker.ts').then((m) => m.usageLedgerReads),
  ],
  [
    'usage.chunk.write',
    () => import('../repositories/usage-ledger-worker.ts').then((m) => m.writeUsageChunk),
  ],
]);
