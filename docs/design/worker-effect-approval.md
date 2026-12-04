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

Four kinds: `payment`, `account` (an account, a password or a setting of an
outside service), `send` (sending, booking, cancelling or accepting terms
outside) and `delete` (deleting data in a granted app). Three inputs need
an approved action card; every other click, key and edit runs without one.

- **Declared.** The worker's instructions say that before any of the four
  kinds it asks with `action` and lets the card do the step. It never
  performs a declared action through its own call.
- **Labelled.** The host already resolves each input's target app and
  window (`desktop_target.rs`) and where a click lands from its element
  token or point (`desktop_aim.rs`). It also reads that element's role and
  title and, for Return, Enter or
  Space, the focused element or the window's default button. When that
  control's title reads as pay, buy, order, send, book, delete, remove,
  confirm, submit or accept, in the human's language, the host refuses the
  worker's call with `action_needs_card`. Only a dispatch from an approved
  card passes.
- **Return in a text field.** In a chat app, Return in the message field
  sends with no button to read, so the label check alone misses the
  most common send. The host refuses `press_key` Return or Enter, with
  any modifiers, when the target or focused element is an `AXTextField`,
  `AXTextArea` or `AXComboBox` (the text roles `desktop_aim.rs` already
  lists). It refuses `type_text` whose `text` holds a line break in any
  element, so the worker must press Return through `press_key`, where
  this check sees it. Multi-line text such as an email body goes through
  `set_value`, which sets the whole value without a key press and needs
  no card. Two fields are exempt because Return there only
  searches or opens a page: an `AXSearchField` and the browser's address
  field (`WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD`). A form field's Return
  that submits a web form is gated too. For "send this iMessage", the
  worker types the message, then asks with `action` for `press_key`
  Return in that field. The card shows the field with the typed message,
  and the window text check refuses the send if the message changed.

## The action card

1. **Ask.** `message.send {question}` gains an optional
   `action: {kind, app, summary, call}`. `call` is the exact `desktop.call`
   input (`tool` and `args`, with `element_token` or point and
   `ui_tree_revision`). `kind` is one of the four kinds;
   `summary` is one line of at most 200 characters ("Pay 42.10 EUR to
   Example GmbH"). The writer (`createNeoWorkerQuestionWriter`) refuses an
   `app` outside the todo's apps (`action_app_not_approved`) and any
   action call with neither an `element_token` nor a point
   (`action_target_required`), so an approved key, text or value lands on
   that element,
   never on whatever has focus when the human presses Approve. It asks the host to read
   the target without dispatching and stores the call, the target's role,
   title, a crop of the window around it and the action's context: the window
   title, every field value in the window, and all static text, in order,
   except static text inside scroll areas and lists that do not contain
   the target,
   such as a chat transcript or a feed. A header naming the recipient or
   the open conversation stays in on the card as `action_json`
   (one new `neo_questions` column, like `archive_json`). It sets the
   options itself to Approve and Don't approve in the human's language,
   and builds the card text from the stored kind, app and summary. When
   Neo relays the question (`relayWorkerQuestion`, `service.ts`), its
   `title` is ignored for an action question, so Neo's wording never
   heads an approval card. The card shows the kind, the app, the summary, the crop with the
   target marked, and the call itself rendered from the stored `call`, not
   from the summary: the tool and target, and every effect-bearing
   argument verbatim (`type_text` `text`, `set_value` `value`, `press_key`
   `key` and `modifiers`, the button for a click). The human approves that
   exact input, not the worker's description of it. The dispatch sends the
   stored `call` with only `element_token` and `ui_tree_revision`
   replaced (step 3); every other argument is byte-identical to what the
   card showed.
2. **Button only.** `hasButtonOnlyBinding` (`button-only-card.ts`) adds
   `!!question.action`. With it, `recordReply` refuses chat
   (`button_required`), and `retire` and `ask {replaces}` refuse to close
   it; all three already read that predicate.
3. **Dispatch on Approve.** The worker never dispatches the approved input
   itself, so it cannot attach an approval to a different input. When the
   human presses Approve, the delivery (`question-answer-delivery.ts`)
   first claims the card with a new repository method
   `claimCardAction(id, now)`: `UPDATE neo_questions SET
actions_applied_at = ? WHERE id = ? AND state = 'answered' AND
answered_by = 'button' AND actions_applied_at IS NULL`, continuing only
   when one row changed. `markCardActionsApplied` is not used: it does not
   check that the timestamp is unset. It then dispatches the stored call
   through `desktop.call`'s host dispatch with `apps: [app]` exactly,
   without `withBrowserHelpers` (which adds 1Password for browsers), and
   with a new request field `approvedCard: <card id>` on the
   `dispatchDesktopCall` request. That field is the only thing that lets a
   call past `action_needs_card` and the Return check. Only this delivery
   step sets it; `desktop.call` never does, and a worker cannot pass it
   because `desktop.call`'s input schema is `.strict()`
   (`call-operation.ts`). The host adds the field to its control-socket
   request schema, which otherwise rejects unknown fields. As the residual
   risk says, a same-user process that writes to that socket directly can
   still set it. Just before claiming,
   the daemon reads the window fresh and finds the stored element there by
   role, title and position. It replaces only the element token and
   `ui_tree_revision` with the fresh ones, matched by role, title and
   position, since the revision moves on every repaint and would
   otherwise refuse most approvals. It also compares the fresh context
   with the card's: a changed amount, recipient or other field value, or
   changed title, header or other text outside those lists, refuses the call `context_changed`, so a page that updated while
   the human read the card needs a fresh approval. When no element in the
   same app and window matches, the call is refused `target_changed`. In
   both cases, and for every other refusal before the claim (the todo and
   consent checks below), nothing is dispatched, and the same conditional
   update that would claim the card records the refusal instead: it sets
   `actions_applied_at` and writes `outcome: {refused: <reason>}` into
   `action_json`. The card is spent, so the periodic answer sweep
   (`refreshDriverWork` calls `deliverQuestionAnswers()` with no id) can
   never dispatch it later; the worker gets the not-done note and asks
   again with a new card. A failed dispatch after the claim does not
   restore it; the worker asks again.

   The outcome is recorded so no step can strand it. The claim writes
   `outcome: pending`; the dispatch result replaces it with `done`,
   `not_done` or `unknown`, read from the driver's
   `structuredContent.effect` (`desktop_delivery.rs`), not from the
   `allowed && reason === null` test `desktop.call` uses: `confirmed` is
   `done`; a host refusal or effect `refused` is `not_done`;
   `suspected_noop`, `unverifiable`, any other or missing effect, or a
   throw is `unknown`, since the
   click may still have acted. At startup, a claimed card still `pending`
   becomes `unknown`, since the host may have acted. The worker note is
   sent by the card's answer route, which stays pending
   (`questionAnswers.pending`) until the note is accepted, and is always
   built from the recorded outcome. A delivery whose conditional update
   changed zero rows sends the note for the outcome already recorded, or,
   while it is still `pending`, leaves the route for the next pass. A
   restart between the claim and the dispatch, or between the dispatch
   and the note, therefore still ends in exactly one note.

   The host dispatch alone carries none of `desktop.call`'s own steps, so
   the approved dispatch runs them itself. Before claiming, it reads the
   todo's desktop rows as `desktop.call` does and refuses with the same
   reason (`desktop_consent_outdated`, `todo_not_active`,
   `desktop_not_enabled`) when the todo no longer allows that app. Like
   the target and context refusals, this spends the card with
   `outcome: {refused: <reason>}` in the same update, so restoring the
   approval later does not revive it. It
   writes the `desktop.call` row in `mcp_audit_log`, the same fields plus
   the card id and the call id, whether `dispatchDesktopCall` returns or
   throws (a timeout, a lost connection or a reply that does not match the
   call, `host-dispatch.ts`). A throw is recorded as `dispatched:
"unknown"` with the error, because the host may already have acted. A
   returned reply goes through `redactDesktopResult` before the result
   goes into the note. The audit
   and the redaction move out of the `desktop.call` pipeline into one
   shared step that both paths call, so neither can skip them.

4. **Answer.** The delivery sends `neoQuestionAnsweredNote` through
   `work.send`. That note names how every worker question was answered:
   "The human pressed <label> on the card", "The human replied in chat" or
   "Neo resolved". For an action card it has four forms: "The human
   pressed Approve for: <summary>; it was done: <result>", "The human
   pressed Approve for: <summary>, but it was not done: <reason>", "The
   human pressed Approve for: <summary>; it is not known whether it was
   done: <error>. Check the screen before anything else; do not repeat
   it", and
   "The human pressed Don't approve for: <summary>. Do not do it." Text Neo
   writes with `work.send`, or a chat note, dispatches nothing.
5. **Preferences.** The delegation pack's `payment` and `commitments`
   values change only the worker's text. Their meanings stay as defined in
   `packs/delegation/pack.ts`: under `payment` `self` the worker stays off
   the payment entirely; under `fillStop` it fills the form and tells the
   human to press pay themselves; under `confirmed` it asks with an action
   card for the final press. No
   preference lets a sensitive action skip the card.

## Todos approved before the change

No migration. An approved todo keeps its apps and its host grants; neither
ever authorized a sensitive action. The worker's desktop instructions
(`packages/prompts/src/neo/packs/computer-use/worker.md` and
`worker-guidance.md`,
which the worker reads; `instructions.md` is Neo's) and the `payment` and
`commitments` texts in `packs/delegation/pack.ts` change to: before a
sensitive action, ask with `action` and wait for the note; never retry a
call refused `action_needs_card`; put multi-line text in with
`set_value`, and pass `element_token` on an action `press_key`. A worker-bound card answered before the change has no `action`
and dispatches nothing.

A worker that acts through its own harness (for example Claude or Codex
Desktop computer use) does not pass `desktop.call`, so no daemon gate sees
its effect. For those workers the delegation text reads `confirmed` as
`fillStop` and `commitments` `ask` as "leave the final step to the human".

## Residual risk

This is the narrow version. It does not gate every effect:

- It does not hold against a worker that tampers outside `desktop.call`.
  A same-user worker can write the daemon database or reach the host's
  control socket (`worker-handoff.md`: no OS isolation against same-user
  Bash), so it could forge an answered card or the daemon's approved
  marker. `desktop-grant-approval.md` keeps grants out of that path for
  this reason; this design does not, and protects only against a worker
  that acts through `desktop.call`.

- A control whose label hides its effect (a "Next" or "Continue" that pays,
  an icon-only send button) is not caught by the label check.
- An effect the worker does not declare, through a keyboard shortcut
  other than Return (Cmd+D, a Delete key), an autosaving field or such a
  control, is not gated. It rests on the
  worker following its instructions, as today.
- The context check reads text only and skips static text inside scroll
  areas and lists that do not contain the target. A change shown only in
  an image, or only as static text inside such an area, is not caught: in
  a browser whose Pay button sits in a fixed footer outside the page's
  scroll area, a changed amount shown as text in the page is not
  compared. Field values are always compared. Text outside them that keeps changing
  (a clock, a countdown) refuses every approval until the worker asks from
  a steadier view.
- The context is compared when the daemon reads the window, not when the
  host acts. A change that lands between that read and the dispatch (an
  amount or recipient edited in place, which need not move
  `ui_tree_revision`) is not compared, and the approved call acts on the
  changed page. The gap spans the claim's database write and the host
  round trip, and contention, scheduling or a stall can stretch it; it has
  no fixed bound.

What it does guarantee, against a worker that acts only through
`desktop.call`: a labelled control and Return in a text field run only
from a button the human pressed on a card that showed the exact call, once,
in that one app. The audit row (`desktop.call` in `mcp_audit_log`) records
every call either way. Declaring an action is an instruction to the
worker, not a gate: a declared payment done through a shortcut or an
unlabelled control runs without a card, like an undeclared one.

## Acceptance tests

1. A worker question with `action` opens a button-only card with daemon
   options and the target crop; `recordReply` returns `button_required`
   and the card stays open.
2. A worker click on a "Pay", "Send" or "Delete" button, a localized
   one, or Return with such a default button, is refused
   `action_needs_card` and not dispatched. A click on "Next", a link,
   typing without a line break into a text field and scrolling dispatch
   without a card.
3. Button Approve dispatches the stored call exactly once; two concurrent
   deliveries of one answer dispatch once. A card refused
   `context_changed` or `target_changed` never dispatches later, even
   when the window matches again on the next sweep. The same holds for
   `desktop_consent_outdated`, `todo_not_active` and
   `desktop_not_enabled`: after the approval is restored, a later sweep
   does not dispatch the card. A restart after the
   claim and before the dispatch, and one after the dispatch and before
   the note, each end in one note (`unknown` or the recorded result) and
   no second dispatch. A relayed action question shows the daemon-built text, not
   Neo's `title`.
4. Not dispatched: a declined card, a chat answer (refused), a changed
   target element or title (`target_changed`), a changed amount or
   recipient in the action's context (`context_changed`), and a target in
   another app, including 1Password when the card's app is a browser and
   the todo grants both (`app_not_in_todo_scope`). A repaint that leaves
   the window text unchanged and only moves the revision still dispatches.
5. An approved card to send one message cannot cause a different input in
   the same app: the daemon dispatches only the stored call, and the
   worker's own click on another "Send" button is refused
   `action_needs_card`.
6. A card for `type_text` shows the stored `text` verbatim even when the
   summary names a different value, and Approve types exactly the shown
   text.
7. Approve then done (effect `confirmed`), Approve then refused (effect
   `refused`), Approve then effect `suspected_noop` or
   `unverifiable` (each recorded `unknown`, never `done`), Approve then a dispatch that throws, and Don't approve each deliver their own note; button, chat and Neo answers to a worker question each
   deliver a note naming that method.
8. An approved dispatch writes one `desktop.call` audit row naming the
   card, also when `dispatchDesktopCall` throws after sending (recorded
   `dispatched: "unknown"`, the claim kept, nothing retried), and a result holding a secret shape reaches the note redacted.
   When the todo's desktop approval was withdrawn after the card opened,
   Approve dispatches nothing and the note gives the refusal.
9. In an iMessage-like window, `press_key` Return (or Cmd+Return) in the
   message field and `type_text` ending in a line break are refused
   `action_needs_card`. Return in a search field or the browser's address
   field dispatches without a card. An approved card for Return in the
   message field sends once; a message edited after the card opened is
   refused `context_changed`, while a new incoming message in the
   transcript does not refuse it. Switching to another conversation after
   the card opened, with the same message text in the field, is refused
   `context_changed` because the window title or header naming the
   recipient changed.
10. A worker-bound card answered before the change dispatches nothing.
11. An action `press_key`, `type_text` or `set_value` with neither
    `element_token` nor a point is refused `action_target_required`. `set_value` with a multi-line value in a
    text field dispatches without a card.
