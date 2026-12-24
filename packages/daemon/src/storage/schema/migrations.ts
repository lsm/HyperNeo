import { runMigration600 } from './m600-relay-device-invitations.ts';
import { runMigration601 } from './m601-pairing-recovery.ts';
import { runMigration602 } from './m602-relay-keep-refused-targets.ts';
import { runMigration603 } from './m603-schedule-missed-slots.ts';
import { runMigration606 } from './m606-drop-session-goals.ts';
import { runMigration607 } from './m607-relay-retire-ended-targets.ts';
import { runMigration605 } from './m605-matter-done-when.ts';
import { runMigration604 } from './m604-relay-pair-secrets.ts';
import { runMigration599 } from './m599-schedule-run-period.ts';
import { runMigration598 } from './m598-retire-transcript-jobs.ts';
import { migrationAppliedAt, NEO_PLAN_SIGNOFF_ROLLOUT } from './migration-marker-time.ts';
import { runMigration584 } from './m584-worker-checkout.ts';
import { runMigration587 } from './m587-job-queue-note-subject-index.ts';
import { runMigration589 } from './m589-neo-todo-release-indexes.ts';
import { runMigration588 } from './m588-neo-todo-live-since.ts';
import { runMigration590 } from './m590-release-kept-index.ts';
import { runMigration592 } from './m592-neo-ask-retry-index.ts';
import { runMigration593 } from './m593-neo-answer-scope.ts';
import { runMigration594 } from './m594-neo-ask-reply-state.ts';
import { runMigration595 } from './m595-neo-recent-answers-cover.ts';
import { runMigration596 } from './m596-relay-qr-joins.ts';
import { runMigration597 } from './m597-relay-grants.ts';
import { runMigration591 } from './m591-ledger-owner-indexes.ts';
import { runMigration585 } from './m585-worker-catch-up-indexes.ts';
import { runMigration586 } from './m586-neo-publication-answer-indexes.ts';
import { runMigration580 } from './m580-neo-matter-proposals.ts';
import { runMigration581 } from './m581-neo-matter-read-indexes.ts';
import { runMigration582 } from './m582-neo-todo-session-worker-index.ts';
import { runMigration583 } from './m583-neo-publication-reply-index.ts';
import { runMigration579 } from './m579-neo-session-message-sender-recipient.ts';
import { runMigration577 } from './m577-work-turn-usage.ts';
import { runMigration578 } from './m578-activity-marks.ts';
import { runMigration569 } from './m569-browser-join-requests.ts';
import { runMigration568 } from './m568-neo-turn-told.ts';
import { runMigration571 } from './m571-neo-question-subject.ts';
import { runMigration570 } from './m570-neo-todo-delivery-scope.ts';
import { runMigration572 } from './m572-neo-matters.ts';
import { runMigration573 } from './m573-neo-session-seen-wait.ts';
import { runMigration574 } from './m574-matter-columns.ts';
import { runMigration575 } from './m575-neo-todo-breakdown.ts';
import { runMigration576 } from './m576-neo-told-episodes.ts';
import { runMigration567 } from './m567-exclusive-worker-workspace.ts';
import { runMigration566 } from './m566-thinking-levels.ts';
import { runMigration565 } from './m565-neo-question-action.ts';
import { runMigration564 } from './m564-standalone-questions.ts';
import { runMigration563 } from './m563-neo-recent-answers.ts';
import { runMigration562 } from './m562-goal-round-wait.ts';
import { runMigration561 } from './m561-goal-round-measure.ts';
import { runMigration560 } from './m560-goal-step-handoff.ts';
import { runMigration559 } from './m559-neo-turn-list.ts';
import { runMigration528 } from './m528-retire-session-strategy.ts';
import { runMigration529 } from './m529-work-start-record.ts';
import { runMigration526 } from './m526-neo-front-failure-reason.ts';
import { runMigration530 } from './m530-work-compacted.ts';
import { runMigration532 } from './m532-neo-question-desktop-app.ts';
import { runMigration533 } from './m533-neo-todo-deployed-coding.ts';
import { runMigration534 } from './m534-retire-desktop-control-cards.ts';
import { runMigration527 } from './m527-neo-question-option-details.ts';
import { runMigration500 } from './m500-paired-device-owner.ts';
import { runMigration509 } from './m509-sdk-message-consumed-index.ts';
import { runMigration510 } from './m510-neo-card-actions-applied.ts';
import { runMigration511 } from './m511-provider-needs-login.ts';
import { runMigration512 } from './m512-neo-todo-produces-follow-up.ts';
import { runMigration513 } from './m513-drop-neo-question-start-todos.ts';
import { runMigration517 } from './m517-work-released.ts';
import { runMigration518 } from './m518-work-cleanup-gone.ts';
import { runMigration519 } from './m519-work-started-role.ts';
import { runMigration520 } from './m520-neo-worker-batch-history-index.ts';
import { runMigration521 } from './m521-session-schedule-runs.ts';
import { runMigration522 } from './m522-goal-daily-run-limit.ts';
import { runMigration523 } from './m523-session-schedule-once.ts';
import { runMigration524 } from './m524-neo-todo-failed-rows.ts';
import { runMigration525 } from './m525-session-reuse.ts';
import { runMigration514 } from './m514-neo-todo-closed-unverified-rows.ts';
import { runMigration515 } from './m515-neo-question-held.ts';
import { runMigration516 } from './m516-drop-stalled-ask-wake.ts';
import { runMigration507 } from './m507-neo-question-option-labels.ts';
import { runMigration501 } from './m501-pairing-first-device.ts';
import { runMigration504 } from './m504-neo-front-input-owner-backfill.ts';
import { runMigration506 } from './m506-neo-todo-stored-prerequisites.ts';
import { runMigration508 } from './m508-neo-removed-prerequisites.ts';
import { runMigration503 } from './m503-neo-front-input-catch-up.ts';
import { runMigration502 } from './m502-neo-question-todos.ts';
import { runMigration505 } from './m505-github-session-scope.ts';
import { runMigration499 } from './m499-pairing-requests.ts';
import { runMigration498 } from './m498-session-external-event-topic-index.ts';
import { runMigration497 } from './m497-neo-front-search.ts';
import { runMigration496 } from './m496-neo-front-inputs.ts';
import { runMigration495 } from './m495-neo-answer-provenance.ts';
import { runMigration493 } from './m493-neo-ask-inputs.ts';
import { runMigration494 } from './m494-tracker-mirrors.ts';
import { runMigration488 } from './m488-pair-voided-at.ts';
import { runMigration489 } from './m489-pair-two-way.ts';
import { runMigration490 } from './m490-pairing-policy.ts';
import { runMigration491 } from './m491-pair-denied-at.ts';
import { runMigration492 } from './m492-drop-neo-todo-repo.ts';
import { runMigration487 } from './m487-pair-requested-by.ts';
import { runMigration486 } from './m486-neo-ask-topic.ts';
import { runMigration485 } from './m485-pair-requested-name.ts';
import { runMigration484 } from './m484-todo-approval-question.ts';
import { runMigration482 } from './m482-todo-bound-at.ts';
import { runMigration531 } from './m531-todo-roles.ts';
import { runMigration535 } from './m535-neo-ask-desktop-apps.ts';
import { runMigration536 } from './m536-remote-daemon-paired-identity.ts';
import { runMigration537 } from './m537-neo-todo-plan.ts';
import { runMigration538 } from './m538-neo-todo-hold.ts';
import { runMigration539 } from './m539-mcp-oauth-auth.ts';
import { runMigration540 } from './m540-repair-todo-plan-mcp-oauth.ts';
import { runMigration541 } from './m541-work-adoptions.ts';
import { runMigration542 } from './m542-neo-memories.ts';
import { runMigration543 } from './m543-neo-memory-vectors.ts';
import { runMigration544 } from './m544-goal-steps.ts';
import { runMigration545 } from './m545-neo-todo-revision.ts';
import { runMigration546 } from './m546-goal-rounds.ts';
import { runMigration547 } from './m547-neo-todo-wait.ts';
import { runMigration548 } from './m548-goal-questions.ts';
import { runMigration549 } from './m549-goal-planner.ts';
import { runMigration551 } from './m551-close-goal-schedules.ts';
import { runMigration552 } from './m552-work-delivery-change-seq.ts';
import { runMigration553 } from './m553-neo-session-message-report-kind.ts';
import { runMigration554 } from './m554-work-session-change-seq.ts';
import { runMigration555 } from './m555-neo-question-archive.ts';
import { runMigration556 } from './m556-neo-todo-remaining.ts';
import { runMigration557 } from './m557-neo-source-plan.ts';
import { runMigration558 } from './m558-usage-ledger.ts';
import { runMigration483 } from './m483-neo-session-seen-question.ts';
import { runMigration481 } from './m481-agent-devices.ts';
import { runMigration476 } from './m476-neo-todo-approved-at.ts';
import { runMigration480 } from './m480-work-turn-urls.ts';
import { runMigration477 } from './m477-work-turns.ts';
import { runMigration478 } from './m478-work-sessions.ts';
import { runMigration479 } from './m479-work-session-activity.ts';
import { runMigration475 } from './m475-work-delivery-optional-todo.ts';
import { runMigration474 } from './m474-trim-sdk-message-indexes.ts';
import { runMigration473 } from './m473-drop-inbox-items.ts';
import { runMigration472 } from './m472-drop-room-era-tables.ts';
import { runMigration471 } from './m471-neo-peer-address.ts';
import { runMigration470 } from './m470-neo-peers.ts';
import { runMigration469 } from './m469-work-delivery-ref-index.ts';
import { runMigration467 } from './m467-google-connections.ts';
import { runMigration466 } from './m466-neo-question-retire-when.ts';
import { runMigration461 } from './m461-neo-card-search-fts.ts';
import { runMigration462 } from './m462-trigram-fts.ts';
import { runMigration463 } from './m463-neo-todo-priority.ts';
import { runMigration464 } from './m464-neo-todo-dependencies.ts';
import { runMigration465 } from './m465-work-unusable.ts';
import { runMigration459 } from './m459-operation-accepted-records.ts';
import { runMigration460 } from './m460-neo-session-message-kind.ts';
import { runMigration458 } from './m458-neo-todo-closed-unverified.ts';
import { runMigration457 } from './m457-neo-question-answers.ts';
import { runMigration456 } from './m456-neo-todo-query-indexes.ts';
import { runMigration455 } from './m455-work-started-sessions.ts';
import { runMigration454 } from './m454-coding-repo-health.ts';
import { runMigration453 } from './m453-neo-ask-focused-session.ts';
import { runMigration452 } from './m452-neo-question-source.ts';
import { runMigration451 } from './m451-stalled-ask-wake.ts';
import { runMigration450 } from './m450-neo-question-artifacts.ts';
import { runMigration449 } from './m449-retire-stale-sdk-indexes.ts';
import { runMigration447 } from './m447-neo-todo-removed-index.ts';
import { runMigration446 } from './m446-neo-question-todo.ts';
import { runMigration445 } from './m445-job-queue-message-lookup-index.ts';
import { runMigration444 } from './m444-neo-goals.ts';
import { runMigration443 } from './m443-session-schedule-wakes.ts';
import { runMigration442 } from './m442-neo-question-reply-to.ts';
import { runMigration441 } from './m441-neo-outbound-history-index.ts';
import { runMigration431 } from './m431-work-delivery-inputs.ts';
import { runMigration438 } from './m438-voice-recordings.ts';
import { runMigration439 } from './m439-would-refuse-requests.ts';
import { runMigration440 } from './m440-human-device-resets.ts';
import { runMigration433 } from './m433-neo-question-document.ts';
import { runMigration434 } from './m434-neo-todo-artifacts.ts';
import { runMigration435 } from './m435-device-pairing.ts';
import { runMigration436 } from './m436-unpaired-connections.ts';
import { runMigration437 } from './m437-remote-daemon-secrets.ts';
import { runMigration432 } from './m432-artifact-files.ts';
import { runMigration430 } from './m430-neo-home-github.ts';
import { runMigration429 } from './m429-neo-rule-proposals.ts';
import { runMigration427 } from './m427-neo-question-confirm.ts';
import { runMigration428 } from './m428-pack-preference-proposals.ts';
import { runMigration415 } from './m415-neo-home-path.ts';
import { runMigration426 } from './m426-neo-pack-preferences.ts';
import { runMigration425 } from './m425-message-send-receipts.ts';
import { runMigration386 } from './m386-neo-work-control-failures.ts';
import { runMigration388 } from './m388-claude-desktop-bridge-events.ts';
import { runMigration387 } from './m387-neo-ask-todo-tables.ts';
import { runMigration389 } from './m389-neo-conversation.ts';
import baselineSchema from './baseline-v041.json' with { type: 'json' };
import { applyExtensionBaselines, extensionMigration, runExtensionRepairs } from './extensions.ts';
import { runMigration370 } from './m370-neo-project-merges.ts';
import { runMigration371 } from './m371-neo-work-admission-claims.ts';
import { runMigration372 } from './m372-neo-ask-item-removed-reason.ts';
import { runMigration373 } from './m373-neo-ask-item-decides.ts';
import { runMigration374 } from './m374-neo-ask-item-because.ts';
import { runMigration375 } from './m375-neo-work-start-intent.ts';
import { runMigration376 } from './m376-neo-ask-item-outcome-kind.ts';
import { runMigration377 } from './m377-neo-input-origin-trigger.ts';
import { runMigration378 } from './m378-neo-ask-item-pr-opened-check.ts';
import { runMigration379 } from './m379-neo-routing-cause.ts';
import { runMigration380 } from './m380-neo-work-follows.ts';
import { runMigration381 } from './m381-neo-ask-refusal.ts';
import { runMigration382 } from './m382-neo-publication-anchors.ts';
import { runMigration383 } from './m383-operation-refusals.ts';
import { runMigration390 } from './m390-claude-inbox-routes.ts';
import { runMigration391 } from './m391-neo-question-retire.ts';
import { runMigration392 } from './m392-neo-todo-pr-refs.ts';
import { runMigration393 } from './m393-neo-root-asks.ts';
import { runMigration394 } from './m394-neo-end-consultations.ts';
import { runMigration395 } from './m395-neo-archive-holders.ts';
import { runMigration396 } from './m396-neo-todo-pr-merged-check.ts';
import { runMigration397 } from './m397-drop-neo-routing-log.ts';
import { runMigration398 } from './m398-neo-todo-blocked.ts';
import { runMigration399 } from './m399-drop-neo-ask-forwards.ts';
import { runMigration400 } from './m400-drop-neo-consultations.ts';
import { runMigration401 } from './m401-drop-neo-card-pr-relays.ts';
import { runMigration402 } from './m402-drop-neo-pr-refs.ts';
import { runMigration403 } from './m403-neo-ask-todo-repo.ts';
import { runMigration404 } from './m404-drop-neo-holder-bindings.ts';
import { runMigration405 } from './m405-neo-ask-parent.ts';
import { runMigration407 } from './m407-drop-legacy-neo-work.ts';
import { runMigration408 } from './m408-search-vector-model-index.ts';
import { runMigration409 } from './m409-sdk-messages-covering-indexes.ts';
import { runMigration410 } from './m410-goal-journal.ts';
import { runMigration411 } from './m411-neo-session-messages.ts';
import { runMigration412 } from './m412-session-schedules.ts';
import { runMigration413 } from './m413-sdk-message-columns.ts';
import { runMigration414 } from './m414-sdk-message-filter-eligibility.ts';
import { runMigration416 } from './m416-sdk-message-filter-indexes.ts';
import { runMigration417 } from './m417-sdk-message-session-window.ts';
import { runMigration418 } from './m418-sdk-message-bodies.ts';
import { runMigration419 } from './m419-task-message-body-triggers.ts';
import { runMigration420 } from './m420-neo-ask-goal.ts';
import { runMigration421 } from './m421-job-queue-status-completed-index.ts';
import { runMigration422 } from './m422-tool-continuation-expiry-indexes.ts';
import { runMigration424 } from './m424-message-delivery-message-index.ts';
import { runMigration384 } from './m384-neo-conversation-cursors.ts';
import { runMigration385 } from './m385-neo-work-kickoff.ts';
import { runMigration366 } from './m366-neo-work-dependencies.ts';
import { runMigration367 } from './m367-neo-pr-claim-provenance.ts';
import { runMigration368 } from './m368-neo-project-tree.ts';
import { runMigration369 } from './m369-neo-input-receipts.ts';
import { runMigration364 } from './m364-neo-outcome-bindings.ts';
import { runMigration365 } from './m365-neo-cross-project-dispatch.ts';
import { runMigration361 } from './m361-neo-project-avatars.ts';
import { runMigration262 } from './m262-mcp-attach-error.ts';
import { runMigration263 } from './m263-message-delivery-uuid-index.ts';
import { runMigration264 } from './m264-agent-child-processes.ts';
import { runMigration266 } from './m266-task-assistant-messages-index.ts';
import { runMigration278 } from './m278-neo-contexts.ts';
import { runMigration279 } from './m279-neo-consultations.ts';
import { runMigration280 } from './m280-neo-context-write-grants.ts';
import { runMigration282 } from './m282-neo-consultation-origins.ts';
import { runMigration283 } from './m283-neo-work-origins.ts';
import { runMigration284 } from './m284-neo-work-targets.ts';
import { runMigration285 } from './m285-neo-consultation-waiters.ts';
import { runMigration286 } from './m286-neo-agent-work-targets.ts';
import { runMigration287 } from './m287-neo-work-resources.ts';
import { runMigration288 } from './m288-neo-publications.ts';
import { runMigration289 } from './m289-neo-conversation-asks.ts';
import { runMigration290 } from './m290-session-incarnations.ts';
import { runMigration360 } from './m360-workspace-projects.ts';
import { runMigration362 } from './m362-neo-driver-configuration.ts';
import { runMigration363 } from './m363-neo-work-refusals.ts';
import { runMigration291 } from './m291-neo-consultation-publications.ts';
import { runMigration292 } from './m292-retire-space-task-agent-sessions.ts';
import { runMigration293 } from './m293-neo-work-driver-targets.ts';
import { runMigration294 } from './m294-neo-work-driver-started-at.ts';
import { runMigration295 } from './m295-neo-work-driver-notified.ts';
import { runMigration296 } from './m296-neo-work-driver-live.ts';
import { runMigration297 } from './m297-message-search-vectors.ts';
import { runMigration298 } from './m298-message-search-session-index.ts';
import { runMigration299 } from './m299-neo-routing-log.ts';
import { runMigration300 } from './m300-neo-routing-digested.ts';
import { runMigration301 } from './m301-neo-routing-turn-notes.ts';
import { runMigration302 } from './m302-work-index-kinds.ts';
import { runMigration304 } from './m304-task-message-rows.ts';
import { runMigration305 } from './m305-task-message-artifact-keys.ts';
import { runMigration306 } from './m306-sandbox-default-off.ts';
import { runMigration307 } from './m307-neo-work-goals.ts';
import { runMigration308 } from './m308-neo-work-continues.ts';
import { runMigration309 } from './m309-neo-work-driver-remote-link.ts';
import { runMigration310 } from './m310-neo-work-driver-sent.ts';
import { runMigration311 } from './m311-neo-work-driver-retries.ts';
import { runMigration313 } from './m313-neo-asks.ts';
import { runMigration314 } from './m314-neo-work-prs.ts';
import { runMigration315 } from './m315-client-registrations.ts';
import { runMigration316 } from './m316-neo-ask-evidence.ts';
import { runMigration317 } from './m317-neo-work-pr-reminders.ts';
import { runMigration318 } from './m318-neo-ask-items.ts';
import { runMigration319 } from './m319-archive-room-sessions.ts';
import { runMigration320 } from './m320-neo-work-checks.ts';
import { runMigration321 } from './m321-neo-work-driver-follow-anchor.ts';
import { runMigration322 } from './m322-neo-ask-reminders.ts';
import { runMigration323 } from './m323-neo-work-check-evidence.ts';
import { runMigration324 } from './m324-neo-ask-pack.ts';
import { runMigration325 } from './m325-neo-ask-checks.ts';
import { runMigration326 } from './m326-neo-ask-approved.ts';
import { runMigration327 } from './m327-neo-ask-approved-continues.ts';
import { runMigration328 } from './m328-neo-ask-item-check-kinds.ts';
import { runMigration329 } from './m329-session-event-subscriptions.ts';
import { runMigration330 } from './m330-neo-ask-waiting-item.ts';
import { runMigration331 } from './m331-session-external-events.ts';
import { runMigration332 } from './m332-neo-work-supersessions.ts';
import { runMigration333 } from './m333-neo-work-pr-claims.ts';
import { runMigration334 } from './m334-neo-driver-start-interrupted.ts';
import { runMigration335 } from './m335-neo-work-prs-drop-delivered.ts';
import { runMigration336 } from './m336-neo-work-pr-claim-scores.ts';
import { runMigration337 } from './m337-neo-ask-item-check-kind-life-admin.ts';
import { runMigration338 } from './m338-neo-driver-checked-at.ts';
import { runMigration339 } from './m339-neo-input-origins.ts';
import { runMigration340 } from './m340-neo-session-seen.ts';
import { runMigration341 } from './m341-neo-ask-item-reported.ts';
import { runMigration342 } from './m342-neo-ask-item-options.ts';
import { runMigration343 } from './m343-neo-ask-item-decision.ts';
import { runMigration344 } from './m344-neo-ask-forwards.ts';
import { runMigration345 } from './m345-neo-work-continue-progress.ts';
import { runMigration346 } from './m346-neo-ask-item-issue-checks.ts';
import { runMigration347 } from './m347-neo-card-pr-relays.ts';
import { runMigration348 } from './m348-neo-ask-item-action.ts';
import { runMigration349 } from './m349-neo-conversation-ask-images.ts';
import { runMigration350 } from './m350-neo-ask-item-kind.ts';
import { runMigration351 } from './m351-neo-ask-item-question.ts';
import { runMigration352 } from './m352-neo-ask-item-watch.ts';
import { runMigration353 } from './m353-neo-work-wakes.ts';
import { runMigration354 } from './m354-neo-ask-needs-you-questions.ts';
import { runMigration355 } from './m355-neo-card-event-subscriptions.ts';
import { runMigration356 } from './m356-neo-notification-triggers.ts';
import { runMigration357 } from './m357-neo-ask-item-deploy-check.ts';
import { runMigration358 } from './m358-neo-ask-revisions.ts';
import { runMigration359 } from './m359-neo-pack-check-registry.ts';

import type { Database as BunDatabase } from '../sqlite-compat.ts';
import { runMigration232 } from './m232-drop-legacy-space-agents.ts';
import { runMigration234 } from './m234-drop-space-agent-inbox-messages.ts';
import { runMigration235 } from './m235-expire-legacy-pending-agent-messages.ts';
import { runMigration236 } from './m236-deferred-message-partial-index.ts';
import { runMigration237 } from './m237-task-reconcile-watermark.ts';
import { runMigration238 } from './m238-space-agent-template-labels.ts';
import {
  findPendingMigrationSpaceReclaims,
  type MigrationSpaceReclaimRequest,
} from './migration-space-reclaim.ts';

export function runMigrations(
  db: BunDatabase,
  createBackup: () => void
): MigrationSpaceReclaimRequest[] {
  ensureMigrationMarkersTable(db);
  seedHistoricalMigrationMarkers(db);
  applyExtensionBaselines(db, {
    baselineDone: hasMigrationMarker(db, migrationMarkerKey(238)),
    applied: (key) => hasMigrationMarker(db, key),
    mark: (key) => markMigration(db, key),
  });

  let backupCreated = false;
  const rewriteMigrationKeys = new Set<string>();
  const ensureBackup = (): void => {
    if (backupCreated) return;
    createBackup();
    backupCreated = true;
  };
  const run = (key: string, migration: () => void): void => {
    runMarkedMigration(db, key, migration, ensureBackup);
  };
  const rewrite = (key: string, migration: () => void): void => {
    rewriteMigrationKeys.add(key);
    runMarkedMigration(db, key, migration, ensureBackup);
  };
  const spaceStep = (key: string, step: typeof run = run): void => {
    const migration = extensionMigration(key);
    if (migration) step(key, () => migration(db));
  };
  const space = (step: typeof run, version: number): void =>
    spaceStep(migrationMarkerKey(version), step);

  reconcileSdkMessageReplacementProjection(db);

  runExtensionRepairs(db);

  run(migrationMarkerKey(238), () => runMigration238(db));

  space(run, 228);

  space(run, 229);

  space(run, 230);

  space(run, 231);

  run(migrationMarkerKey(232), () => runMigration232(db));

  space(run, 233);

  run(migrationMarkerKey(234), () => runMigration234(db));

  run(migrationMarkerKey(235), () => runMigration235(db));

  run(migrationMarkerKey(236), () => runMigration236(db));

  run(migrationMarkerKey(237), () => runMigration237(db));

  space(run, 239);

  space(run, 240);

  space(run, 241);

  space(run, 242);

  space(rewrite, 243);

  space(run, 244);

  space(run, 245);

  space(rewrite, 246);

  space(run, 247);
  space(run, 248);

  space(run, 249);
  space(run, 250);
  space(run, 251);
  space(run, 252);
  space(run, 253);
  space(run, 254);
  space(run, 255);
  space(run, 256);
  space(run, 257);
  space(run, 258);
  space(run, 260);
  space(run, 261);
  run(migrationMarkerKey(262), () => runMigration262(db));
  run(migrationMarkerKey(263), () => runMigration263(db));
  run(migrationMarkerKey(264), () => runMigration264(db));
  space(run, 265);
  run(migrationMarkerKey(266), () => runMigration266(db));
  space(run, 267);
  space(run, 268);
  space(run, 269);
  space(run, 270);
  space(run, 271);
  space(run, 272);
  space(run, 273);
  space(run, 274);
  space(run, 275);
  space(run, 276);
  space(run, 277);
  run(migrationMarkerKey(278), () => runMigration278(db));
  run(migrationMarkerKey(279), () => runMigration279(db));
  run(migrationMarkerKey(280), () => runMigration280(db));
  space(run, 281);
  run(migrationMarkerKey(282), () => runMigration282(db));
  run(migrationMarkerKey(283), () => runMigration283(db));
  run(migrationMarkerKey(284), () => runMigration284(db));
  run(migrationMarkerKey(285), () => runMigration285(db));
  run(migrationMarkerKey(286), () => runMigration286(db));
  run(migrationMarkerKey(287), () => runMigration287(db));
  run(migrationMarkerKey(288), () => runMigration288(db));
  run(migrationMarkerKey(289), () => runMigration289(db));
  run(migrationMarkerKey(290), () => runMigration290(db));
  run(migrationMarkerKey(291), () => runMigration291(db));
  run(migrationMarkerKey(292), () => runMigration292(db));
  run(migrationMarkerKey(293), () => runMigration293(db));
  run(migrationMarkerKey(294), () => runMigration294(db));
  run(migrationMarkerKey(295), () => runMigration295(db));
  run(migrationMarkerKey(296), () => runMigration296(db));
  run(migrationMarkerKey(297), () => runMigration297(db));
  run(migrationMarkerKey(298), () => runMigration298(db));
  run(migrationMarkerKey(299), () => runMigration299(db));
  run(migrationMarkerKey(300), () => runMigration300(db));
  run(migrationMarkerKey(301), () => runMigration301(db));
  run(migrationMarkerKey(302), () => runMigration302(db));
  space(run, 303);
  run(migrationMarkerKey(304), () => runMigration304(db));
  run(migrationMarkerKey(305), () => runMigration305(db));
  run(migrationMarkerKey(306), () => runMigration306(db));
  run(migrationMarkerKey(307), () => runMigration307(db));
  run(migrationMarkerKey(308), () => runMigration308(db));
  run(migrationMarkerKey(309), () => runMigration309(db));
  run(migrationMarkerKey(310), () => runMigration310(db));
  run(migrationMarkerKey(311), () => runMigration311(db));
  space(run, 312);
  run(migrationMarkerKey(313), () => runMigration313(db));
  run(migrationMarkerKey(314), () => runMigration314(db));
  run(migrationMarkerKey(315), () => runMigration315(db));
  run(migrationMarkerKey(316), () => runMigration316(db));
  run(migrationMarkerKey(317), () => runMigration317(db));
  run(migrationMarkerKey(318), () => runMigration318(db));
  run(migrationMarkerKey(319), () => runMigration319(db));
  run(migrationMarkerKey(320), () => runMigration320(db));
  run(migrationMarkerKey(321), () => runMigration321(db));
  run(migrationMarkerKey(322), () => runMigration322(db));
  run(migrationMarkerKey(323), () => runMigration323(db));
  run(migrationMarkerKey(324), () => runMigration324(db));
  run(migrationMarkerKey(325), () => runMigration325(db));
  run(migrationMarkerKey(326), () => runMigration326(db));
  run(migrationMarkerKey(327), () => runMigration327(db));
  run(migrationMarkerKey(328), () => runMigration328(db));
  run(migrationMarkerKey(329), () => runMigration329(db));
  run(migrationMarkerKey(330), () => runMigration330(db));
  run(migrationMarkerKey(331), () => runMigration331(db));
  run(migrationMarkerKey(332), () => runMigration332(db));
  run(migrationMarkerKey(333), () => runMigration333(db));
  run(migrationMarkerKey(334), () => runMigration334(db));
  run(migrationMarkerKey(335), () => runMigration335(db));
  run(migrationMarkerKey(336), () => runMigration336(db));
  run(migrationMarkerKey(337), () => runMigration337(db));
  run(migrationMarkerKey(338), () => runMigration338(db));
  run(migrationMarkerKey(339), () => runMigration339(db));
  run(migrationMarkerKey(340), () => runMigration340(db));
  run(migrationMarkerKey(341), () => runMigration341(db));
  run(migrationMarkerKey(342), () => runMigration342(db));
  run(migrationMarkerKey(343), () => runMigration343(db));
  run(migrationMarkerKey(344), () => runMigration344(db));
  run(migrationMarkerKey(345), () => runMigration345(db));
  run(migrationMarkerKey(346), () => runMigration346(db));
  run(migrationMarkerKey(347), () => runMigration347(db));
  run(migrationMarkerKey(348), () => runMigration348(db));
  run(migrationMarkerKey(349), () => runMigration349(db));
  run(migrationMarkerKey(350), () => runMigration350(db));
  run(migrationMarkerKey(351), () => runMigration351(db));
  run(migrationMarkerKey(352), () => runMigration352(db));
  run(migrationMarkerKey(353), () => runMigration353(db));
  run(migrationMarkerKey(354), () => runMigration354(db));
  run(migrationMarkerKey(355), () => runMigration355(db));
  run(migrationMarkerKey(356), () => runMigration356(db));
  run(migrationMarkerKey(357), () => runMigration357(db));
  run(migrationMarkerKey(358), () => runMigration358(db));
  rewrite(migrationMarkerKey(359), () => runMigration359(db));
  run(migrationMarkerKey(360), () => runMigration360(db));
  run(migrationMarkerKey(361), () => runMigration361(db));
  run(migrationMarkerKey(362), () => runMigration362(db));
  run(migrationMarkerKey(363), () => runMigration363(db));
  run(migrationMarkerKey(364), () => runMigration364(db));
  run(migrationMarkerKey(365), () => runMigration365(db));
  run(migrationMarkerKey(366), () => {
    runMigration365(db);
    runMigration366(db);
  });
  run(migrationMarkerKey(367), () => runMigration367(db));
  run(migrationMarkerKey(368), () => runMigration368(db));
  run(migrationMarkerKey(369), () => runMigration369(db));
  run(migrationMarkerKey(370), () => runMigration370(db));
  run(migrationMarkerKey(371), () => runMigration371(db));
  run(migrationMarkerKey(372), () => runMigration372(db));
  run(migrationMarkerKey(373), () => runMigration373(db));
  run(migrationMarkerKey(374), () => runMigration374(db));
  run(migrationMarkerKey(375), () => runMigration375(db));
  run(migrationMarkerKey(376), () => runMigration376(db));
  run(migrationMarkerKey(377), () => runMigration377(db));
  run(migrationMarkerKey(378), () => runMigration378(db));
  run(migrationMarkerKey(379), () => runMigration379(db));
  run(migrationMarkerKey(380), () => runMigration380(db));
  run(migrationMarkerKey(381), () => runMigration381(db));
  run(migrationMarkerKey(382), () => runMigration382(db));
  run(migrationMarkerKey(383), () => runMigration383(db));
  run(migrationMarkerKey(384), () => runMigration384(db));
  run(migrationMarkerKey(385), () => runMigration385(db));
  run(migrationMarkerKey(386), () => runMigration386(db));
  run(migrationMarkerKey(387), () => runMigration387(db));
  run(migrationMarkerKey(388), () => runMigration388(db));
  run(migrationMarkerKey(389), () => runMigration389(db));
  run(migrationMarkerKey(390), () => runMigration390(db));
  run(migrationMarkerKey(391), () => runMigration391(db));
  run(migrationMarkerKey(392), () => runMigration392(db));
  run(migrationMarkerKey(393), () => runMigration393(db));
  run(migrationMarkerKey(394), () => runMigration394(db));
  run(migrationMarkerKey(395), () => runMigration395(db));
  run(migrationMarkerKey(396), () => runMigration396(db));
  run(migrationMarkerKey(397), () => runMigration397(db));
  run(migrationMarkerKey(398), () => runMigration398(db));
  run(migrationMarkerKey(399), () => runMigration399(db));
  run(migrationMarkerKey(400), () => runMigration400(db));
  run(migrationMarkerKey(401), () => runMigration401(db));
  run(migrationMarkerKey(402), () => runMigration402(db));
  run(migrationMarkerKey(403), () => runMigration403(db));
  run(migrationMarkerKey(404), () => runMigration404(db));
  run(migrationMarkerKey(405), () => runMigration405(db));
  space(run, 406);
  run(migrationMarkerKey(407), () => runMigration407(db));
  run(migrationMarkerKey(408), () => runMigration408(db));
  run(migrationMarkerKey(409), () => runMigration409(db));
  run(migrationMarkerKey(410), () => runMigration410(db));
  run(migrationMarkerKey(411), () => runMigration411(db));
  run(migrationMarkerKey(412), () => runMigration412(db));
  run(migrationMarkerKey(413), () => runMigration413(db));
  run(migrationMarkerKey(414), () => runMigration414(db));
  run(migrationMarkerKey(415), () => runMigration415(db));
  run(migrationMarkerKey(416), () => runMigration416(db));
  run(migrationMarkerKey(417), () => runMigration417(db));
  run(migrationMarkerKey(418), () => runMigration418(db));
  run(migrationMarkerKey(419), () => runMigration419(db));
  run(migrationMarkerKey(420), () => runMigration420(db));
  spaceStep('space_migration_420');
  run(migrationMarkerKey(421), () => runMigration421(db));
  run(migrationMarkerKey(422), () => runMigration422(db));
  run(migrationMarkerKey(424), () => runMigration424(db));
  run(migrationMarkerKey(425), () => runMigration425(db));
  run(migrationMarkerKey(426), () => runMigration426(db));
  run(migrationMarkerKey(427), () => runMigration427(db));
  run(migrationMarkerKey(428), () => runMigration428(db));
  run(migrationMarkerKey(429), () => runMigration429(db));
  run(migrationMarkerKey(430), () => runMigration430(db));
  run(migrationMarkerKey(431), () => runMigration431(db));
  run(migrationMarkerKey(432), () => runMigration432(db));
  run(migrationMarkerKey(433), () => runMigration433(db));
  run(migrationMarkerKey(434), () => runMigration434(db));
  run(migrationMarkerKey(435), () => runMigration435(db));
  run(migrationMarkerKey(436), () => runMigration436(db));
  run(migrationMarkerKey(437), () => runMigration437(db));
  run(migrationMarkerKey(438), () => runMigration438(db));
  run(migrationMarkerKey(439), () => runMigration439(db));
  run(migrationMarkerKey(440), () => runMigration440(db));
  run(migrationMarkerKey(441), () => runMigration441(db));
  run(migrationMarkerKey(442), () => runMigration442(db));
  run(migrationMarkerKey(443), () => runMigration443(db));
  run(migrationMarkerKey(444), () => runMigration444(db));
  spaceStep('space_migration_444');
  run(migrationMarkerKey(445), () => runMigration445(db));
  run(migrationMarkerKey(446), () => runMigration446(db));
  run(migrationMarkerKey(447), () => runMigration447(db));
  run(migrationMarkerKey(448), () => {});
  run(migrationMarkerKey(449), () => runMigration449(db));
  run(migrationMarkerKey(450), () => runMigration450(db));
  run(migrationMarkerKey(451), () => runMigration451(db));
  run(migrationMarkerKey(452), () => runMigration452(db));
  run(migrationMarkerKey(453), () => runMigration453(db));
  run(migrationMarkerKey(454), () => runMigration454(db));
  run(migrationMarkerKey(455), () => runMigration455(db));
  run(migrationMarkerKey(456), () => runMigration456(db));
  run(migrationMarkerKey(457), () => runMigration457(db));
  run(migrationMarkerKey(458), () => runMigration458(db));
  run(migrationMarkerKey(459), () => runMigration459(db));
  run(migrationMarkerKey(460), () => runMigration460(db));
  run(migrationMarkerKey(461), () => runMigration461(db));
  run(migrationMarkerKey(462), () => runMigration462(db));
  run(migrationMarkerKey(463), () => runMigration463(db));
  run(migrationMarkerKey(464), () => runMigration464(db));
  run(migrationMarkerKey(465), () => runMigration465(db));
  run(migrationMarkerKey(466), () => runMigration466(db));
  run(migrationMarkerKey(467), () => runMigration467(db));
  run(migrationMarkerKey(468), () => {
    db.exec('UPDATE work_feed_offsets SET offset = 0, size = -1');
  });
  run(migrationMarkerKey(469), () => runMigration469(db));
  run(migrationMarkerKey(470), () => runMigration470(db));
  run(migrationMarkerKey(471), () => runMigration471(db));
  run(migrationMarkerKey(472), () => runMigration472(db));
  run(migrationMarkerKey(473), () => runMigration473(db));
  run(migrationMarkerKey(474), () => runMigration474(db));
  run(migrationMarkerKey(475), () => runMigration475(db));
  run(migrationMarkerKey(476), () => runMigration476(db));
  run(migrationMarkerKey(477), () => runMigration477(db));
  run(migrationMarkerKey(478), () => runMigration478(db));
  run(migrationMarkerKey(479), () => runMigration479(db));
  run(migrationMarkerKey(480), () => {
    runMigration480(db);
    runMigration479(db);
  });
  run(migrationMarkerKey(481), () => runMigration481(db));
  run(migrationMarkerKey(482), () => runMigration482(db));
  run(migrationMarkerKey(483), () => runMigration483(db));
  run(migrationMarkerKey(484), () => runMigration484(db));
  run(migrationMarkerKey(485), () => runMigration485(db));
  run(migrationMarkerKey(486), () => runMigration486(db));
  run(migrationMarkerKey(487), () => runMigration487(db));
  run(migrationMarkerKey(488), () => runMigration488(db));
  run(migrationMarkerKey(489), () => runMigration489(db));
  run(migrationMarkerKey(490), () => runMigration490(db));
  run(migrationMarkerKey(491), () => runMigration491(db));
  run(migrationMarkerKey(492), () => runMigration492(db));
  run(migrationMarkerKey(493), () => runMigration493(db));
  run(migrationMarkerKey(494), () => runMigration494(db));
  run(migrationMarkerKey(495), () => runMigration495(db));
  run(migrationMarkerKey(496), () => runMigration496(db));
  run(migrationMarkerKey(497), () => runMigration497(db));
  run(migrationMarkerKey(498), () => runMigration498(db));
  run(migrationMarkerKey(499), () => runMigration499(db));
  run(migrationMarkerKey(500), () => runMigration500(db));
  run(migrationMarkerKey(501), () => runMigration501(db));
  run(migrationMarkerKey(502), () => runMigration502(db));
  run(migrationMarkerKey(503), () => runMigration503(db));
  run(migrationMarkerKey(504), () => runMigration504(db));
  run(migrationMarkerKey(505), () => runMigration505(db));
  run(migrationMarkerKey(506), () => runMigration506(db));
  run(migrationMarkerKey(507), () => runMigration507(db));
  run(migrationMarkerKey(508), () => runMigration508(db));
  run(migrationMarkerKey(509), () => runMigration509(db));
  run(migrationMarkerKey(510), () => runMigration510(db));
  run(migrationMarkerKey(511), () => runMigration511(db));
  run(migrationMarkerKey(512), () => runMigration512(db));
  run(migrationMarkerKey(513), () => runMigration513(db));
  run(migrationMarkerKey(514), () => runMigration514(db));
  run(migrationMarkerKey(515), () => runMigration515(db));
  run(migrationMarkerKey(516), () => runMigration516(db));
  run(migrationMarkerKey(517), () => runMigration517(db));
  run(migrationMarkerKey(518), () => runMigration518(db));
  run(migrationMarkerKey(519), () => runMigration519(db));
  run(migrationMarkerKey(520), () => runMigration520(db));
  run(migrationMarkerKey(521), () => runMigration521(db));
  run(migrationMarkerKey(522), () => runMigration522(db));
  run(migrationMarkerKey(523), () => runMigration523(db));
  run(migrationMarkerKey(524), () => runMigration524(db));
  run(migrationMarkerKey(525), () => runMigration525(db));
  run(migrationMarkerKey(526), () => runMigration526(db));
  run(migrationMarkerKey(527), () => runMigration527(db));
  run(migrationMarkerKey(528), () => runMigration528(db));
  run(migrationMarkerKey(529), () => runMigration529(db));
  run(migrationMarkerKey(530), () => runMigration530(db));
  run(migrationMarkerKey(531), () => runMigration531(db));
  run(migrationMarkerKey(532), () => runMigration532(db));
  run(migrationMarkerKey(533), () => runMigration533(db));
  run(migrationMarkerKey(534), () => runMigration534(db));
  run(migrationMarkerKey(535), () => runMigration535(db));
  run(migrationMarkerKey(536), () => runMigration536(db));
  run(migrationMarkerKey(537), () => runMigration537(db));
  run(migrationMarkerKey(538), () => runMigration538(db));
  run(migrationMarkerKey(539), () => runMigration539(db));
  run(migrationMarkerKey(540), () => runMigration540(db));
  run(migrationMarkerKey(541), () => runMigration541(db));
  run(migrationMarkerKey(542), () => runMigration542(db));
  run(migrationMarkerKey(543), () => runMigration543(db));
  run(migrationMarkerKey(544), () => runMigration544(db));
  run(migrationMarkerKey(545), () => runMigration545(db));
  run(migrationMarkerKey(546), () => runMigration546(db));
  run(migrationMarkerKey(547), () => runMigration547(db));
  run(migrationMarkerKey(548), () => runMigration548(db));
  run(migrationMarkerKey(549), () => runMigration549(db));
  run(migrationMarkerKey(551), () => runMigration551(db));
  run(migrationMarkerKey(552), () => runMigration552(db));
  run(migrationMarkerKey(553), () => runMigration553(db));
  run(migrationMarkerKey(554), () => runMigration554(db));
  run(migrationMarkerKey(555), () => runMigration555(db));
  run(migrationMarkerKey(556), () => runMigration556(db));
  run(migrationMarkerKey(557), () => runMigration557(db));
  run(migrationMarkerKey(558), () => runMigration558(db));
  run(migrationMarkerKey(559), () => runMigration559(db));
  run(migrationMarkerKey(560), () => runMigration560(db));
  run(migrationMarkerKey(561), () => runMigration561(db));
  run(migrationMarkerKey(562), () => runMigration562(db));
  run(migrationMarkerKey(563), () => runMigration563(db));
  run(migrationMarkerKey(564), () => runMigration564(db));
  run(migrationMarkerKey(565), () => runMigration565(db));
  run(migrationMarkerKey(566), () => runMigration566(db));
  spaceStep('space_migration_566');
  run(migrationMarkerKey(567), () => runMigration567(db));
  run(migrationMarkerKey(568), () => runMigration568(db));
  run(migrationMarkerKey(569), () => runMigration569(db));
  run(migrationMarkerKey(570), () => runMigration570(db));
  run(migrationMarkerKey(571), () => runMigration571(db));
  run(migrationMarkerKey(572), () => runMigration572(db));
  run(migrationMarkerKey(573), () => runMigration573(db));
  run(migrationMarkerKey(574), () => runMigration574(db));
  run(migrationMarkerKey(575), () => runMigration575(db));
  run(migrationMarkerKey(576), () => runMigration576(db));
  run(migrationMarkerKey(577), () => runMigration577(db));
  run(migrationMarkerKey(578), () => runMigration578(db));
  run(migrationMarkerKey(579), () => runMigration579(db));
  run(migrationMarkerKey(580), () => runMigration580(db));
  run(migrationMarkerKey(581), () => runMigration581(db));
  run(migrationMarkerKey(582), () => runMigration582(db));
  run(migrationMarkerKey(583), () => runMigration583(db));
  run(migrationMarkerKey(584), () => runMigration584(db));
  run(migrationMarkerKey(585), () => runMigration585(db));
  run(migrationMarkerKey(586), () => runMigration586(db));
  run(migrationMarkerKey(587), () => runMigration587(db));
  run(migrationMarkerKey(588), () => runMigration588(db));
  run(migrationMarkerKey(589), () => runMigration589(db));
  run(migrationMarkerKey(590), () => runMigration590(db));
  run(migrationMarkerKey(591), () => runMigration591(db));
  run(migrationMarkerKey(592), () => runMigration592(db));
  run(migrationMarkerKey(593), () => runMigration593(db));
  run(migrationMarkerKey(594), () => runMigration594(db));
  run(migrationMarkerKey(595), () => runMigration595(db));
  run(migrationMarkerKey(596), () => runMigration596(db));
  run(migrationMarkerKey(597), () => runMigration597(db));
  run(migrationMarkerKey(598), () => runMigration598(db));
  run(migrationMarkerKey(599), () => runMigration599(db));
  run(migrationMarkerKey(600), () => runMigration600(db));
  run(migrationMarkerKey(601), () => runMigration601(db));
  run(migrationMarkerKey(602), () => runMigration602(db));
  run(migrationMarkerKey(603), () => runMigration603(db));
  run(migrationMarkerKey(604), () => runMigration604(db));
  run(migrationMarkerKey(605), () => runMigration605(db));
  run(migrationMarkerKey(606), () => runMigration606(db));
  run(migrationMarkerKey(607), () => runMigration607(db));
  run(NEO_PLAN_SIGNOFF_ROLLOUT, () => undefined);

  return findPendingMigrationSpaceReclaims(db, [...rewriteMigrationKeys]);
}

function migrationMarkerKey(version: number): string {
  return `migration_${String(version).padStart(3, '0')}`;
}

function ensureMigrationMarkersTable(db: BunDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS migration_markers (
      key TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )
  `);
}

function hasMigrationMarker(db: BunDatabase, key: string): boolean {
  return migrationAppliedAt(db, key) !== null;
}

function markMigration(db: BunDatabase, key: string): void {
  db.prepare(`INSERT OR IGNORE INTO migration_markers (key, applied_at) VALUES (?, ?)`).run(
    key,
    Date.now()
  );
}

function runMarkedMigration(
  db: BunDatabase,
  key: string,
  migration: () => void,
  ensureBackup: () => void
): void {
  if (hasMigrationMarker(db, key)) return;

  ensureBackup();
  migration();
  markMigration(db, key);
}

function seedHistoricalMigrationMarkers(db: BunDatabase): void {
  if (db.prepare('SELECT 1 FROM migration_markers LIMIT 1').get() || hasExistingDatabaseSchema(db))
    return;
  db.transaction(() => {
    for (const sql of baselineSchema) db.exec(sql);
    for (let version = 1; version <= 238; version++) markMigration(db, migrationMarkerKey(version));
    markMigration(db, 'migration_room_cleanup');
    const now = Date.now();
    db.prepare(
      `INSERT INTO external_event_extension_configs
       (source, globally_enabled, capabilities_json, secrets_ref, settings_json, created_at, updated_at)
       VALUES ('github', 1, '{"webhooks":true,"polling":false,"rpcConfig":true}', NULL, '{}', ?, ?)`
    ).run(now, now);
  })();
}

function hasExistingDatabaseSchema(db: BunDatabase): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND name != 'migration_markers' LIMIT 1`
    )
    .get();
}

function tableExists(db: BunDatabase, tableName: string): boolean {
  const result = db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`)
    .get(tableName);
  return !!result;
}

function tableHasColumn(db: BunDatabase, tableName: string, columnName: string): boolean {
  const result = db
    .prepare(`SELECT name FROM pragma_table_info('${tableName}') WHERE name = ?`)
    .get(columnName);
  return !!result;
}

export function configureMessageSearchFts(
  db: BunDatabase,
  options: { automerge?: 0 | 16 } = {}
): void {
  if (!tableExists(db, 'message_search_fts')) return;
  db.exec(
    `INSERT INTO message_search_fts(message_search_fts, rank) VALUES('automerge', ${options.automerge ?? 0})`
  );
  db.exec(`INSERT INTO message_search_fts(message_search_fts, rank) VALUES('crisismerge', 16)`);
}

export function reconcileSdkMessageReplacementProjection(db: BunDatabase): void {
  if (
    !tableExists(db, 'sdk_messages') ||
    !tableExists(db, 'sdk_message_replacements') ||
    !tableHasColumn(db, 'sdk_messages', 'sdk_uuid') ||
    !tableHasColumn(db, 'sdk_messages', 'replacement_metadata_normalized')
  ) {
    return;
  }

  db.exec(`
    UPDATE sdk_messages
       SET sdk_uuid = CASE
         WHEN json_valid(sdk_message)
          AND json_type(sdk_message, '$.uuid') = 'text'
          AND json_extract(sdk_message, '$.uuid') != ''
         THEN json_extract(sdk_message, '$.uuid')
         ELSE NULL
       END
     WHERE replacement_metadata_normalized = 0
  `);

  db.exec(`
    INSERT OR IGNORE INTO sdk_message_replacements (
      source_message_id, session_id, task_id, target_uuid, kind
    )
    SELECT sm.id, sm.session_id, sm.task_id, superseded.value, 'superseded'
      FROM sdk_messages sm
      JOIN json_each(
        CASE WHEN json_valid(sm.sdk_message) THEN sm.sdk_message ELSE '{}' END,
        '$.supersedes'
     ) superseded
     WHERE sm.replacement_metadata_normalized = 0
       AND json_type(
         CASE WHEN json_valid(sm.sdk_message) THEN sm.sdk_message ELSE '{}' END,
         '$.supersedes'
       ) = 'array'
       AND typeof(superseded.value) = 'text'
       AND superseded.value != ''
  `);
  db.exec(`
    INSERT OR IGNORE INTO sdk_message_replacements (
      source_message_id, session_id, task_id, target_uuid, kind
    )
    SELECT sm.id, sm.session_id, sm.task_id, retracted.value, 'retracted'
      FROM sdk_messages sm
      JOIN json_each(
        CASE WHEN json_valid(sm.sdk_message) THEN sm.sdk_message ELSE '{}' END,
        '$.retracted_message_uuids'
     ) retracted
     WHERE sm.replacement_metadata_normalized = 0
       AND sm.message_subtype = 'model_refusal_fallback'
       AND json_type(
         CASE WHEN json_valid(sm.sdk_message) THEN sm.sdk_message ELSE '{}' END,
         '$.retracted_message_uuids'
       ) = 'array'
       AND typeof(retracted.value) = 'text'
       AND retracted.value != ''
  `);

  db.exec(`
    UPDATE sdk_messages
       SET replacement_metadata_normalized = 1
     WHERE replacement_metadata_normalized = 0
  `);
}
