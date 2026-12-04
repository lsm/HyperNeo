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
outside) and `delete` (deleting data in a granted app). Neither the daemon
nor the host can tell from an input whether it causes one: a "Next" can
pay, a shortcut can send, an unlabeled control can change a setting. So the
boundary is drawn by what an input can do at all, and it fails closed.

## Inputs split into safe and commit

The host already resolves each input's target (`desktop_target.rs`). It
also reads the element the input lands on: the token's element, the element
under a point, or for a key the focused element. It then classes the input
from a fixed allowlist:

- **safe**: the read tools (`list_windows`, `get_window_state`, `zoom`),
  `scroll` and `launch_app`. None of them changes what an app holds.
- **commit**: everything else. That covers every press of a button, link,
  menu item, checkbox or unknown role, every `type_text`, `press_key` and
  `set_value`, including text into a text field (many apps save a field as
  it is typed, and the host cannot tell which), `drag`, `right_click`,
  `double_click`, `open_tab`, and any input whose element cannot be read.

A worker's own `desktop.call` dispatches only safe inputs. A commit input
is refused `commit_needs_approval`, never dispatched, whatever the label.

## The action card

1. **Ask.** `message.send {question}` gains an optional
   `action: {kind, app, summary, call}`. `call` is the exact `desktop.call`
   input (`tool` and `args`, with `element_token` or point and
   `ui_tree_revision`). `kind` is one of the four kinds or `other`;
   `summary` is one line of at most 200 characters ("Pay 42.10 EUR to
   Example GmbH"). The writer (`createNeoWorkerQuestionWriter`) refuses an
   `app` outside the todo's apps (`action_app_not_approved`) and a `call`
   the host classes safe (`action_not_commit`). It asks the host to read
   the target without dispatching and stores the call, the target's role,
   title and a crop of the window around it on the card as `action_json`
   (one new `neo_questions` column, like `archive_json`). It sets the
   options itself to Approve and Don't approve in the human's language.
   The card shows the kind, the app, the summary, the crop with the
   target marked, and the call itself rendered from the stored `call`, not
   from the summary: the tool and target, and every effect-bearing
   argument verbatim (`type_text` `text`, `set_value` `value`, `press_key`
   `key` and `modifiers`, the button for a click). The human approves that
   exact input, not the worker's description of it. The dispatch sends the
   stored `call` unchanged, so what was shown is what runs.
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
   marks it as approved commit input for this card. The host re-reads the
   target and refuses `target_changed` when the app, the window, the
   element's role or title, or the revision differ from the card. A
   refused or failed dispatch does not restore the claim; the worker asks
   again.
4. **Answer.** The delivery sends `neoQuestionAnsweredNote` through
   `work.send`. That note names how every worker question was answered:
   "The human pressed <label> on the card", "The human replied in chat" or
   "Neo resolved". For an action card it has three forms: "The human
   pressed Approve for: <summary>; it was done: <result>", "The human
   pressed Approve for: <summary>, but it was not done: <reason>", and
   "The human pressed Don't approve for: <summary>. Do not do it." Text Neo
   writes with `work.send`, or a chat note, dispatches nothing.
5. **Preferences.** The delegation pack's `payment` and `commitments`
   values change only the worker's text. Under `payment` `self`, the worker
   asks for the form fields through action cards and tells the human to
   press pay themselves. No preference lets a commit input skip the card.

## Todos approved before the change

No migration. An approved todo keeps its apps and its host grants; neither
ever authorized a single input of the commit class. The worker's desktop
instructions (`prompts/neo/packs/computer-use/instructions.md`) and the
`payment` and `commitments` texts in `packs/delegation/pack.ts` change to:
do safe inputs yourself; for a commit input, ask with `action` and wait for
the note. A worker-bound card answered before the change has no `action`
and dispatches nothing.

A worker that acts through its own harness (for example Claude or Codex
Desktop computer use) does not pass `desktop.call`, so no daemon gate sees
its effect. For those workers the delegation text reads `confirmed` as
`fillStop` and `commitments` `ask` as "leave the final step to the human".

## Cost

Every click, key and text edit in a granted app becomes a card; the worker
can only look and scroll on its own. This
is the price of failing closed; a todo that browses many pages asks often.
Relaxing the safe list (for example to links inside one site) is a later
decision for the human, not part of this change.

## Acceptance tests

1. A worker question with `action` opens a button-only card with daemon
   options and the target crop; `recordReply` returns `button_required`
   and the card stays open. A `call` the host classes safe is refused
   `action_not_commit`.
2. A worker `desktop.call` with a commit input is refused
   `commit_needs_approval` and not dispatched, for each of: a "Pay" button,
   a "Next" button, an unlabeled control, a checkbox, a link, Return, a
   modifier shortcut, `drag`, `right_click`, typing into or setting an
   autosaving text field, and a point whose element cannot be read.
   Scroll and `get_window_state` dispatch.
3. Button Approve dispatches the stored call exactly once; two concurrent
   deliveries of one answer dispatch once.
4. Not dispatched: a declined card, a chat answer (refused), a changed
   target element, title or revision (`target_changed`), and a target in
   another app, including 1Password when the card's app is a browser and
   the todo grants both (`app_not_in_todo_scope`).
5. An approved card to send one message cannot cause a different input in
   the same app: the worker has no binding to pass, and its own call for
   the other button is refused `commit_needs_approval`.
6. A card for `type_text` shows the stored `text` verbatim even when the
   summary names a different value, and Approve types exactly the shown
   text.
7. Approve then done, Approve then refused, and Don't approve each deliver
   their own note; button, chat and Neo answers to a worker question each
   deliver a note naming that method.
8. A worker-bound card answered before the change dispatches nothing.
