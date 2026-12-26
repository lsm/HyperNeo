import {
  NEO_FRONT_ACK_CHAR_LIMIT,
  NEO_FRONT_REPLY_CHAR_LIMIT,
  NEO_REPLY_CHAR_LIMIT,
  NEO_REPLY_WORD_LIMIT,
} from './neo-publication.ts';

const REPLY_LIMIT = `${NEO_REPLY_CHAR_LIMIT} characters`;
const WRITING_RULE = `Write at most ${NEO_REPLY_WORD_LIMIT} words:`;

export const NEO_REFUSALS: Readonly<Record<string, string>> = {
  not_failed: 'Only a failed message can be retried.',
  already_retried: 'This message has already been retried.',
  helper_only: 'Only the running helper reports the items it was given.',
  not_given: 'You were not given an item about this todo.',
  already_reported: 'Neo already has your sentence about this todo.',
  reply_needs_details: `The reply text is over the server ceiling of ${REPLY_LIMIT}. ${WRITING_RULE} keep the title, the conclusion and any decision the human must make in text, and move supporting material to details.`,
  reply_summary_too_long: `The reply text is over the server ceiling of ${REPLY_LIMIT}. ${WRITING_RULE} shorten text to the title, the conclusion and any decision, and keep supporting material in details.`,
  deliverable_with_details:
    'A deliverable carries no details. Resend it with deliverable: true, the whole copyable content in text, and no details.',
  deliverable_card_reply: `A card reply answers the question itself, within ${REPLY_LIMIT}, so it cannot carry a deliverable. Answer here, then send the copyable text as its own publication with deliverable: true and no details.`,
  front_ack_too_long: `With work_on: true the reply only says what you will do: at most ${NEO_FRONT_ACK_CHAR_LIMIT} characters, with no answer or explanation. Send it again shorter.`,
  front_reply_too_long: `Shorten the reply to one or two short sentences: at most ${NEO_FRONT_REPLY_CHAR_LIMIT} characters.`,
  spoken_required: 'The human is listening. Retry this reply with a brief spoken field.',
  unknown_reply_target: 'Use the original human message IDs recorded in this conversation.',
  work_on_needs_reply_to: 'work_on: true needs replyTo with the human message IDs you will act on.',
  front_not_speaking: 'reply is available only while fast replies are on for this conversation.',
  front_model_required: 'Choose a fast reply model before turning on fast replies.',

  updating:
    'A daemon restart is reserved. Retry speech after the brief update finishes; keep the reply on screen meanwhile.',
  speech_backend_not_configured:
    'The daemon has no speech backend configured. Ask the operator to set the spoken replies address in the voice settings; reply on screen in the meantime.',
  speech_backend_unavailable:
    'The speech backend could not be reached or returned an unsuccessful response. Reply on screen and ask the operator to check the service before retrying.',
  invalid_speech_backend:
    'The daemon speech backend URL is invalid or unsupported. Ask the operator to configure a valid HTTPS base URL; loopback HTTP is supported for local services.',
  neo_speech_not_available:
    'Listening and playback receipts require a readable session and its connected human client. Only a bound Neo session may call neo.speech.say.',
  speech_receipt_mismatch:
    'The speech receipt belongs to a different request or client. Reuse a requestId only for identical speech and acknowledge only speech delivered to this client.',
  voice_replies_off:
    'No connected human client is listening to this session. Reply on screen instead.',
  speech_queue_full:
    'The connected client already has four utterances awaiting playback. Keep the remaining answer on screen instead of retrying in a loop.',
  speech_client_disconnected:
    'The spoken reply could not be delivered to its client. Reply on screen and wait for the human to reconnect.',
  invalid_speech:
    'Pass a nonempty natural spoken utterance of at most 500 characters with a stable requestId.',
  merge_receipt_changed:
    'The durable merge receipt does not match these assignments. Re-read the todo and its current-head assignments before preparing a merge.',
  head_changed_before_manual_merge:
    'The head changed during merge preparation. Repeat review, QA and CI gates for the new head.',
  merge_evidence_required:
    'Record the acceptance contract, actor identities and durable review, QA and CI evidence before preparing a merge.',
  independent_matching_head_qa_required:
    'Obtain passing QA evidence from the assigned independent session for this PR, head and acceptance contract.',
  matching_head_review_required:
    'Obtain passing review on the exact current head; a configured bot rejection has no session fallback.',
  cross_model_review_required:
    'This repository requires a passing Review on this head by a different model than its Agent line. Assign one with neo.coding.assign before preparing a merge.',
  merge_requirements_not_satisfied:
    'Keep the pull request open until required CI is green, findings are resolved and repository sign-off is satisfied.',
  matching_merge_gate_required:
    'Record a passing merge gate for this todo, pull request and exact head before recording smoke.',
  independent_qa_required:
    'Only the assigned QA session, distinct from the author and reviewer by full work reference, can record smoke.',
  matching_merge_commit_required:
    'Read the merged pull request again; its head and merge commit must match the authorized gate and smoke.',
  inapplicability_reason_required:
    'Explain why this change has no deployable behavior before recording smoke as inapplicable.',
  running_build_must_contain_merge:
    'Observe the named running build and confirm it contains the merge commit before recording smoke.',
  desktop_app_must_contain_merge:
    'The HyperNeo desktop app beside that daemon runs a build without the merge commit. Tell the human the app needs the new build; record smoke after it runs one containing the merge.',
  already_claimed:
    'Another start already claimed this card. Read the card with neo.snapshot and wait for that start to finish instead of starting it again.',
  already_started:
    'This card already has a working session. Use neo.work.continue to send it more instructions instead of starting it again.',
  breakdown_worker_required:
    'Send draft steps from the assigned breakdown worker to the Neo session that owns the matter.',
  no_live_breakdown:
    'This worker has no active breakdown job for this matter. Use the worker assigned to the current design.',
  breakdown_revision_changed:
    'The design is no longer ready at the revision this worker was assigned. Wait for the breakdown job for the current ready design.',
  breakdown_changed_or_steps_exist:
    'The job or plan changed while the draft was being recorded, or the plan already has steps. Read the current matter before submitting again.',
  breakdown_model_unavailable:
    'No usable model is available to start the drafted steps. Submit the steps again once a model is available.',
  breakdown_design_not_ready:
    'This breakdown can start once the design is ready at the job’s recorded revision. Wait for the scheduler to recheck it.',
  design_pr_unobserved:
    'Wait for the coding pack to observe the design pull request and its current readiness.',
  plan_signoff_is_daemon_owned:
    'Wait for the daemon to post the sign-off card for the current design and steps.',
  plan_check_unavailable:
    'Only the Neo that owns an active implementation plan with current steps and a ready design can retry its check.',
  plan_check_not_retryable:
    'Retry only after the current attempt ends. Let an open attempt finish or time out.',
  plan_question_changed:
    'Read the current plan question. Replace only the open question about this check and leave held or protected cards for the human.',
  plan_check_changed:
    'The plan or its attempt changed before the retry was saved. Read the current matter before retrying.',
  plan_check_model_unavailable:
    'No usable model is available for the checker. Restore model availability before retrying the check.',
  plan_check_start_refused:
    'The checker could not start. Read the recorded start refusal and correct its cause before retrying.',
  plan_check_start_unconfirmed:
    'The daemon could not confirm the checker started. The attempt stays open until its verdict or timeout.',
  plan_check_attempt_closed:
    'This report does not identify an open check attempt for the current plan. Ask the Neo that owns the plan for the current checker assignment.',
  invalid_plan_step_dependencies:
    'Use distinct zero-based indexes for dependencies within the submitted step list.',
  ambiguous_target_agent:
    'More than one agent owns that session, so the target is ambiguous. Propose the work against one specific agent session.',
  approval_expired:
    'The human’s approval of this ask has run out. Ask the human to approve it again before starting work.',
  approval_stale:
    'The ask changed after the human approved it, so that approval no longer covers it. Ask the human to approve the current revision.',
  ask_not_live:
    'The ask behind this card is already achieved or abandoned, so its cards cannot start or bind. Open a new ask for new work.',
  binding_already_dispatched:
    'That item is bound to a card that already started, so its binding is fixed. Bind it again only after that card fails or is cancelled.',
  binding_card_not_owned:
    'The card named in deliveredBy does not belong to this ask. Bind items only to this ask’s own cards.',
  card_not_active:
    'The card is no longer proposed or queued, so it cannot start. Read its status with neo.snapshot; propose a new card if work is still needed.',
  conversation_not_found:
    'No Neo conversation has that conversationId. Pass the id of an existing Neo conversation.',
  dependency_already_dispatched:
    'The card has already started, so its dependencies can no longer change in a way that voids approval. Change dependencies only on a proposed card that has not started.',
  dependency_ask_not_live:
    'The card’s ask is achieved or abandoned, so its dependencies cannot change. Edit dependencies only on cards of a live ask.',
  dependency_cycle:
    'These dependencies would make the card wait on itself through a cycle. Remove the edge that closes the cycle.',
  dependency_not_visible:
    'A card in this dependency edit does not exist or is not visible to this ask. Use card ids from this ask’s neo.snapshot.',
  dependency_outcomes_missing:
    'Every card in a dependency must have outcome items. Bind the prerequisite cards’ items with delivers first.',
  dependency_rejected:
    'The dependency change was not accepted. Read the card’s dependencies with neo.snapshot and send a valid edit.',
  dependent_cancelled:
    'The card is cancelled, so it cannot gain dependencies. Propose a new card instead.',
  duplicate_dependency:
    'The same prerequisite card is listed more than once. Name each prerequisite once.',
  duplicate_setting:
    'The proposal lists the same pack, scope and key more than once. Include each setting once.',
  duplicate_alternative:
    'Two alternatives are the same or would show the same option. Give each alternative different values.',
  head_changed_or_failed_stage:
    'The PR head changed or this stage already failed. Read the current assignment and findings; validate the current head rather than replacing a failure with a pass.',
  epic_unavailable:
    'The GitHub epic could not be read or has no title. Check the URL and access, then try again.',
  handoff_uncertain:
    'An earlier start of this card was interrupted, so it is unknown whether a working session exists. Check with neo.snapshot before starting it again.',
  human_ask_required:
    'This needs the human’s own message behind it, and none was found for this turn. Use it while answering the human’s chat message.',
  memory_not_authorized:
    'Only Neo saves and deletes memories, and only Neo or the local user reads them; workers report learnings to Neo instead.',
  no_pending_review: 'There is no pending nightly memory review to complete.',
  reader_not_authorized:
    'Conversation history is available to the human or a bound Neo coordinator during its live turn.',
  human_only: 'Only the human can do this, from the app. Ask the human instead.',
  identity_conflict:
    'The two projects belong to different repositories, so they cannot merge. Merge only projects with the same repository identity.',
  image_not_found:
    'No image with that imageId is in this conversation. Use an imageId from the conversation’s messages.',
  invalid_agent_reference:
    'The agent reference does not match the target session. Pass the agent and session ids exactly as work.find returned them.',
  invalid_compaction_limits:
    'Compaction limits must be positive whole token counts, with the turn-end threshold below the hard limit. Fix the pair and try again.',
  invalid_epic_url:
    'The epic must be a GitHub issue URL such as https://github.com/owner/repo/issues/123. Pass the issue’s URL.',
  invalid_input: 'The input does not match this operation’s schema. Fix the fields and try again.',
  invalid_outcome_binding:
    'An outcome binding names an item that is missing, removed, or listed twice. Use each open item id from this ask once.',
  invalid_preparation_directory:
    'The preparation directory and destination must be different absolute paths. Pass two distinct absolute paths.',
  invalid_preparation_target:
    'The target is not a valid git branch name. Pass a branch name without empty, dotted or .lock parts.',
  invalid_prepared_commit:
    'Preparing the workspace did not produce a valid commit id. Check the repository and try again.',
  invalid_prerequisite_commits:
    'Prerequisite commits must be full 40- or 64-character commit ids. Pass full commit ids.',
  invalid_publication:
    'The reply does not match the publication schema. Fix the fields and publish again.',
  invalid_recipient_binding:
    'This session is not the one bound to the card, so it cannot report on it. Report from the card’s working session.',
  invalid_reply_to:
    'A replyTo id is not a consumed human message in this Neo conversation. Cite received human message ids from this conversation, or omit replyTo to leave attribution unspecified.',
  invalid_report:
    'A report needs status reported or failed and at most 12000 characters of text. Fix the report and send it again.',
  no_check_delivery:
    'This session has no recorded plan-check assignment from the receiving Neo. Ask Neo for a new checker assignment.',
  todo_gone: 'The plan todo is no longer open. Ask Neo whether a new check is needed.',
  checker_model_unknown:
    'The checker delivery has no recorded model. Ask Neo to start a checker with a recorded model.',
  doer_model_unknown:
    'The plan author has no recorded model. Ask Neo to verify the author’s model before requesting another check.',
  checker_is_doer: 'The checker is the plan author. Ask Neo to assign a separate checker.',
  same_model_as_doer:
    'The checker used the plan author’s model and a different model is available. Ask Neo to assign a checker with a different model.',
  steps_changed:
    'The plan steps changed after the brief. Ask Neo for the current steps and check them again.',
  invalid_target_binding:
    'The target session is bound to a different card. Pick a session that is free, or no target.',
  invalid_target_reference:
    'targetSessionId must be a non-empty session id or null. Pass a real session id, or null for a new session.',
  invalid_work_id: 'The card id is empty. Pass a card id from neo.snapshot.',
  avatar_required:
    'Only Neo’s own session for this conversation can publish. Use that session’s publication tool.',
  local_session_required:
    'Changing the project tree needs a daemon session or the local CLI. Run it from a session or as the local user.',
  main_neo_only:
    'Only main Neo or the human can do this. Ask main Neo to do it, or do it from main.',
  needs_human:
    'Merging a project without a repository identity needs the human’s approval. Ask the human, then retry with humanApproved.',
  needs_second_confirmation:
    'The card is still open. The human must confirm both the deletion and the follow-up click in the app.',
  no_driver_target:
    'The card has no place to run its work. Propose it with a work target, such as a repository or a session.',
  no_rule_changes: 'All proposed rules are already saved. No approval is needed.',
  not_approved:
    'The human has not approved this ask yet. Ask the human to approve it before starting work.',
  open_ask_required:
    'Settings questions need an open ask. Use the id of an open ask from neo.snapshot.',
  opened_check_unbound:
    'A PR-opened check is met when the PR opens; no card delivers it. Leave it out of delivers.',
  prerequisite_ref_missing:
    'A prerequisite has no PR to watch yet. Wait until the prerequisite card opens its PR.',
  prerequisite_ref_unreadable: 'A prerequisite PR could not be read right now. Try again shortly.',
  prerequisites_unmet:
    'The card’s prerequisites are not done yet. It starts by itself once they are met.',
  project_in_use:
    'The project still has sections, cards, open asks, merges or a bound worker, so it cannot be forgotten. Settle its open asks and move its cards and sections first.',
  project_missing: 'No project has that id. Read the project ids from neo.snapshot.',
  project_protected: 'The Inbox is a system project and cannot be forgotten. Pick another project.',
  proposal_is_immutable:
    'This requestId already binds a different proposal. Keep its stored values, or ask a new question with a new requestId.',
  publication_conflict:
    'This publication id already holds different content. Keep its stored fields, or use a different publicationId.',
  publication_superseded:
    "This input's session or conversation changed. Publish from the current live turn.",
  question_closed:
    'This question is already answered or retired. Read it with neo.question.get; use a new requestId if the human needs a new question.',
  recipient_is_coordinator:
    'Neo sessions do not report on cards; working sessions do. Report from the card’s working session.',
  recipient_mismatch:
    'This session is not the card’s working session. Report only on cards this session is working on.',
  recipient_required:
    'A report must come from an agent session. Send it from the card’s working session.',
  remote_default_unavailable:
    'The remote’s default branch could not be read. Pass an explicit target branch, or check the remote.',
  report_conflict:
    'This card already has a different report. Read it with neo.snapshot; a card is reported once.',
  root_or_human_only:
    'Only main Neo or the human can change the project tree. Ask main Neo to do it.',
  self_dependency: 'A card cannot depend on itself. Remove its own id from dependsOn.',
  session_not_found: 'No Neo session has that sessionId. Pass the id of an existing Neo session.',
  session_unavailable:
    'No safe Open link could be read for this exact session. Retry the same session id when its daemon or adapter is available; do not substitute another session.',
  stage_assignment_mismatch:
    'The result does not match the assigned coding actor, worker ref, PR head or acceptance contract. Submit evidence for the exact persisted assignment.',
  stale_ask_revision:
    'The ask changed since you read it. Read it again with neo.snapshot and pass its current revision.',
  submitted: 'That draft was already sent as a message, so there is nothing to recover.',
  superseded:
    'Something newer replaced what this acted on. Read the current state and act on that.',
  target_agent_not_active: 'The target agent is not active. Pick an active agent, or no target.',
  target_agent_unavailable:
    'The target agent is not available in that space. Pick an agent from work.find.',
  target_is_coordinator:
    'The target is a Neo session, which cannot take work. Pick a working session, or no target.',
  target_owned_context:
    'The target session is already bound to Neo, as a Neo session or another card’s working session. Pick an unbound session, or no target.',
  target_session_not_active:
    'The target session is not active. Pick an active session, or no target for a new one.',
  target_session_not_found:
    'No session on this daemon has that id. Use a session id from work.find, or no target for a new one.',
  target_space_not_active:
    'The target agent’s space is paused, stopped or inactive. Pick another target, or ask the human to resume the space.',
  unknown_ask:
    'The message this turn is answering cannot be found or has no text, so there is nothing to forward. Answer it here.',
  unknown_card:
    'Use an open card attached to an ask in this conversation, or drop the card field. Leave standalone questions in the Inbox and retry the same requestId.',
  unknown_parent:
    'The parent project does not exist, or is the Inbox. Use a project id from neo.snapshot.',
  unknown_project: 'No project has that id. Use one of the listed projects, or main.',
  unreachable: 'The daemon that holds that session could not be reached. Try again later.',
  unsafe_tree: 'Only sibling projects under the same parent can merge. Move one first, then merge.',
  work_not_found: 'No card has that id. Use a card id from neo.snapshot.',
  work_not_pending: 'The card is not waiting for a report. Read its status with neo.snapshot.',
};

export function explainNeoRefusal<T>(value: T): T {
  if (!value || typeof value !== 'object') return value;
  const refusal = value as { ok?: unknown; accepted?: unknown; reason?: unknown; detail?: unknown };
  const explained =
    (refusal.ok === false || refusal.accepted === false) &&
    typeof refusal.reason === 'string' &&
    typeof refusal.detail !== 'string' &&
    Object.hasOwn(NEO_REFUSALS, refusal.reason)
      ? NEO_REFUSALS[refusal.reason]
      : null;
  return explained ? { ...value, reason: `${refusal.reason}: ${explained}` } : value;
}
