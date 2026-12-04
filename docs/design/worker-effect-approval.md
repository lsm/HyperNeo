# Worker effects need a button approval for that action

Status: proposal. Design only; no code in this PR.

A worker asks the human through `message.send {question}`. The card it gets
is an ordinary choice card bound to the worker (`questionAnswers.bind`), so
a chat reply answers it (`neo.question.recordReply` allows words on a
worker-bound card) and reaches the worker as text. The delegation text then
tells the worker it may pay, send or book "after the human's explicit yes".
Nothing at `desktop.call` checks that yes: the daemon only checks the todo,
its approved apps and the turn, and the host checks the app grant. A typed
"ok" or a line from Neo is as good as a button.

## Sensitive effects

Four kinds: `payment` (pressing the final pay button), `account` (changing
an account, a password or a setting of an outside service), `send` (sending,
booking, cancelling or accepting terms outside), `delete` (deleting data in
a granted app). The worker declares the effect on the call that performs
it, and the declaration is checked against a recorded button answer;
nothing typed can satisfy it. A call that performs an effect without
declaring it is refused by the host (step 7), so the effect goes to the
human.

## The action binding

1. **Ask.** `message.send {question}` gains an optional
   `action: {kind, app, summary}`: `app` is one bundle id of the todo's
   approved apps, `summary` one line of at most 200 characters naming what
   happens ("Pay 42.10 EUR to Example GmbH"). The writer
   (`createNeoWorkerQuestionWriter`) refuses an `app` outside the todo's
   apps (`action_app_not_approved`), sets the options itself to Approve and
   Don't approve in the human's language, and stores the action on the card
   as `action_json` (one new `neo_questions` column, like `archive_json`).
   The card shows the kind, the app name and the summary.
2. **Button only.** `hasButtonOnlyBinding` (`button-only-card.ts`) adds
   `!!question.action`. With it, `recordReply` refuses chat
   (`button_required`), and `retire` and `ask {replaces}` refuse to close
   it; all three already read that predicate.
3. **Fingerprint.** `neoDerivedId(JSON.stringify([question.id, todoId, kind,
app, summary]))`. It is derived at both ends from the stored row, never
   stored and never trusted from the caller. The binding is the question id
   plus this fingerprint.
4. **Answer.** The existing delivery (`question-answer-delivery.ts`, through
   `work.send`) carries `neoQuestionAnsweredNote`. That note names how
   every worker question was answered: "The human pressed <label> on the
   card", "The human replied in chat" or "Neo resolved". For an action card
   it has two forms. Approve: "The human pressed Approve for: <summary>.
   Pass `action: {questionId: <id>, kind, summary}` on the desktop call
   that does it." Don't approve: "The human pressed Don't approve for:
   <summary>. Do not do it." Text Neo writes with `work.send`, or a chat
   note, grants nothing: the gate reads the card.
5. **Effect.** Every `desktop.call` arm gains an optional
   `action: {questionId, kind, summary}`. A new pure gate after
   `decideDesktopCall` admits it only if the card exists, belongs to the
   bound todo, has `answeredBy = 'button'`, answer Approve, an unset
   `actionsAppliedAt`, and the fingerprint recomputed from the call
   (`question.id`, `binding.todo`, the call's kind and summary, the card's
   app) equals the card's. Otherwise `action_not_approved`, not dispatched.
   An admitted call sends the host `apps: [app]` exactly, without
   `withBrowserHelpers` (which adds 1Password for browsers), so the host's
   existing `app_not_in_todo_scope` membership check means the resolved
   target is the card's app.
   Before dispatch, a new repository method `claimCardAction(id, now)` runs
   `UPDATE neo_questions SET actions_applied_at = ? WHERE id = ? AND
state = 'answered' AND answered_by = 'button' AND actions_applied_at IS
NULL` and admits only when one row changed. `markCardActionsApplied`
   is not used: it does not check that the timestamp is unset. A second
   call with the same binding, or a concurrent one, gets
   `action_already_used`. A failed dispatch does not restore the claim;
   the worker asks again.
6. **Preferences.** The gate reads the delegation pack's current values:
   `payment` `self` or `fillStop` refuses every `payment` action
   (`human_presses_payment`). Preferences only tighten: every kind,
   including `send` under `commitments` `direct`, needs the card.
7. **Undeclared effects.** The host already resolves each input's target
   (`desktop_target.rs`). It also reads the element the input lands on: the
   token's element, the element under a point, or for Return, Enter and
   Space the focused element or the window's default button. A press,
   confirm or value change on a control whose role and title match the
   host's sensitive-action list (pay, buy, order, send, book, cancel,
   accept, delete, submit, confirm and their localized forms), or whose
   element cannot be read, is refused `action_needs_approval` unless the
   call carries a binding the daemon admitted. The daemon forwards that
   admission on the dispatch request; the host does not read cards.

## Todos approved before the change

No migration. An approved todo keeps its apps and its host grants; neither
ever authorized a single effect. The worker's desktop instructions
(`prompts/neo/packs/computer-use/instructions.md`) and the `payment` and
`commitments` texts in `packs/delegation/pack.ts` change to: before a
sensitive effect, ask with `action` and pass the returned binding on the
call; when the call is refused, stop and ask, never retry without it. A
worker-bound card answered before the change has no `action`, so it can
never satisfy the gate: the worker's next effect call is refused and it
asks again, which puts the action in front of the human as a button.

A worker that acts through its own harness (for example Claude or Codex
Desktop computer use) does not pass `desktop.call`, so no daemon gate sees
its effect. For those workers the delegation text reads `confirmed` as
`fillStop` and `commitments` `ask` as "leave the final step to the human".

## Limits

The host list catches controls by their label. A control whose label hides
its effect (a "Next" that pays) is not caught by step 7; such a call still
cannot claim an approval, and the audit row (`desktop.call` in
`mcp_audit_log`) records the call and any binding.

## Acceptance tests

1. A worker question with `action` opens a button-only card with daemon
   options; `recordReply` returns `button_required` and the card stays open.
2. Button Approve, then `desktop.call` with the binding dispatches once;
   the same binding again gets `action_already_used`, and two concurrent
   calls with one binding dispatch exactly once.
3. Refused, not dispatched: no card, a chat-answered or declined card, a
   card of another todo, a changed summary or kind, a target app other
   than the card's (`app_not_in_todo_scope`), including 1Password when
   the card's app is a browser and the todo grants both.
4. `payment` with preference `fillStop` is refused even with an approved
   card; `send` with `commitments` `direct` is refused without one.
5. A worker-bound card answered before the change cannot be used as a
   binding.
6. Don't approve delivers the refusal note, not the Approve note; button,
   chat and Neo answers to a worker question each deliver a note naming
   that method.
7. A click on a "Pay" button, or Return with it as default, without a
   binding is refused `action_needs_approval`; the same click with an
   admitted binding dispatches.
