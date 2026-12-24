# One authorization for a desktop task

Status: Design proposal; human approval is required before implementation.

Ordering something on a website took about a dozen approval cards. The human wants
two: one to start the work and one to pay. This design lets the starting card
authorize the whole task, and keeps a separate card for the payment.

## Why there are so many cards today

The starting card records which apps a task may use. It does not record what the
worker may do in them, so every later decision rests on labels and keys:

- `desktop_action_guard.rs` refuses a click when the label starts with a word such
  as Confirm, Submit, Book or Pay, and Return in most text fields. "Confirm email"
  and "Confirm payment" look the same to it.
- `worker-guidance.md` tells the worker to ask for each booking, account change and
  commitment, even when the human has just approved that work.
- An approval can be spent on a click that never lands.
- A card is tied to the whole window it was read from. When other text on the page
  changes, the card is replaced and the human has to decide again.

A `step` card (one approval for up to five inputs) lowers the count but still asks
in the middle of the work.

## What the human sees

A starting card that lists apps gets one more choice:

| Step | Whole task (default) | Step by step |
| --- | --- | --- |
| Fill forms, follow links, press "Next", search | no card | no card |
| Sign in or fill a card with 1Password | no card | no card |
| "Confirm", "Submit" or "Book now" before a payment method has appeared | the worker decides | a card, which can cover up to five |
| The same buttons after that | a card | a card |
| "Next", "Continue" or a button whose purpose is unclear, on a page showing a payment method or amount due, once one has appeared | a card | a card |
| "Apply coupon", change a quantity, "Edit", "Show details" or "Back" on that page | no card | no card |
| Confirm an email address or phone number | the worker decides | a card, which can cover up to five |
| Pay | one card | one card |
| Delete, send a message to someone, change an account, accept terms on their own | a card | a card |
| Look around a site the starting card does not list | no card | no card |
| Type into or submit a page on such a site | a card | today's rules |

In Whole task the worker, not a word list, decides what an ordinary button does. It has read
the pages and knows whether "Confirm" only opens the next one. The host steps in where a wrong
guess could cost money.

In Step by step, one `step` card can cover up to five such buttons in a row, as today, if the
worker knows them in advance.

The card names the apps and the sites, and says in one line that payment will be
asked for separately. CAPTCHAs stay with the human. The Mac's own app dialog does
not change.

The human's delegation preferences still decide who acts. With `payment: self` or
`fillStop` the human makes the payment and there is no payment card. Whole task counts
as the yes for `formFill: ask`, and for booking under `commitments`; sending, cancelling an order and
accepting terms still get a card under rule 1. A preference that has no value yet is asked once, before
the starting card.

### How many cards to expect

These counts include the starting card. They hold when the preferences are `signIn: saved`,
`formFill: fill` and `payment: confirmed`, every site is listed, the host supports the rules
below, and each card is answered before it expires.

| Task | Whole task | Step by step |
| --- | --- | --- |
| Search without signing in, one "Confirm" | 1 | 2 |
| Three pages that end in "Confirm", no payment | 1 | 2 to 4 |
| Order: confirm the email, fill the card, "Pay" | 2 | 3 |
| Order: a saved card is offered, then "Confirm address", then "Pay" | 3 | 3 |

The goal for an ordinary order is two cards in Whole task and at most five in Step by step. An
unlisted site can add one, and so can a checkout whose card page ends in a button such as "Next".
The daemon does not enforce a count.

Payment, sending, deleting, account changes and terms ask when the label names them or the worker
states them. After a payment method has appeared, the buttons of rule 4 ask too, including, on a
payment page, those that move forward or whose purpose is unclear, so a "Next" that pays asks. A generic label such as "Next" that deletes,
sends or changes an account and that the worker wrongly states as `continue` is not caught; see
"What this does not protect against". A later change may let the human set an amount limit on the
starting card; it is not part of this design.

## Who decides what a button does

### The worker

With each click, key press or code entry, the worker states the effect it expects:
`continue`, `payment`, `send`, `delete` or `account`. Accepting terms counts as `account` and
cancelling an order as `delete`. Action cards state it too, through their kind, from today's kinds. The worker judges from the pages it has
seen: whether it is signed in, whether a payment method was given, what the page asks and what
comes next. Anything but `continue` needs a card of that kind. If it cannot tell, it asks. The
audit record keeps the session, the stated effect and the card the host asked for, so a wrong
judgement can be traced to its call. It leaves out the label, which is page text and can hold a key.

In Whole task the host accepts `continue` unless one of its own checks below says otherwise. In
Step by step the statement does not save a card. An input without a statement, as from an older
worker session, is treated as Step by step.

### The host

The host checks facts, in both modes, before any grant and also for an input a card approved.
Today a `step` card with the label "Confirm" passes on a checkout page, and other approved
inputs skip the guard. Typed text that contains a line break counts as Return in that field, as
today. Keys go through the same check as clicks: Return, Enter or Space on a
button counts as pressing that button.

The rules run in this order and the first match gives the one answer: no card, or a card of one
kind.

1. **The label commits.** Labels that pay, buy, purchase, place an order or start with "order",
   transfer, send, delete, remove, cancel an order, accept or agree, or save and change account settings, in both languages the guard knows, need a
   card of the matching kind, whatever the worker stated. Matching is by the first word, as today,
   except pay, buy and purchase, which match anywhere in the label, also as payment.
2. **The worker says it commits.** An effect other than `continue` needs a card of that kind.
3. **Contact confirmation.** A label that says "Confirm" or "Submit" followed only by email or
   phone number needs no card in Whole task and a `step` card in Step by step. A bare "Confirm" is
   not one of these, even if email is the only field. On a payment page after a payment method has
   appeared, this rule does not apply and rule 4 decides.
4. **A payment method has appeared.** Then a button with confirm, submit, book, complete, final,
   reserve, checkout or subscribe in its label, any button on a payment page except a page helper,
   Return in a text field, and typing a one-time code on a payment page need an `unclear` card,
   in both modes, because the worker stated `continue`. Return in a search field does not, and
   neither does Return in the browser's own address field when it opens an address or a search. Choosing a saved card
   or filling a field is not a button press, and neither are the browser's own controls.
5. **Anything else** needs no card in Whole task. In Step by step, before a payment method has
   appeared, a button with one of rule 4's words in its label, such as a bare "Confirm", "Submit"
   or "Book now", Return in a text field other than a search field, and a one-time code on a
   payment page need a `step` card.

**Page helpers.** On a payment page, a button that only adjusts or explains the page needs no card
under rule 4. The host keeps one short list, in both languages the guard knows: apply a coupon or
promo code, raise or lower a quantity, edit or change, show or hide details, help, close, and back.
The whole label must be one of the listed phrases, so "Apply and continue" is not a helper. A bare
"Apply" counts only next to a coupon or promo code field, and a bare "+" or "-" only next to a
quantity. Every other button there asks: "Next", "Continue", "Proceed", a button without a label and
any label the list does not know. Rules 1 and 2 still come first, so "Remove", or a helper the worker
says will pay, gets its card.

A payment page is one whose own window read shows a payment method or an amount due. A one-time
code typed anywhere else is a sign-in or email code: rules 4 and 5 never match it, so it needs no
card in either mode, even after a payment method has appeared in the matter.

If an input needs a card of another kind than the one approved, the host sends nothing and returns
the kind it needs. A payment card is also accepted where rule 4 asks for an `unclear` one.

**What a `step` card covers.** Up to five inputs, each a click or a plain Return on a named
element, as today. Space, Enter and code entry get a `step` card for that one input. The first
input is compared as described below. Later ones are matched by tool, label, page title and site,
because their pages were not open when the human approved. That is enough: a `step` card never
covers rules 1, 2 or 4. If the window has a default button, Return may press it, so the gate judges
that button as well as the field, as the guard does today, and the card is bound to both.

**A button between the card and the payment.** Rule 4 can stop a "Confirm" that is not the last
step. The `unclear` card names the button, page and site, shows any total, and says that pressing
the button may place the order and charge a saved payment method. It covers that one input. The
host sends it only if the full address, the frame, the button, any invoice or order number and the
total it showed are still the same. With `payment: self` or `fillStop` the daemon refuses both
payment and `unclear` cards, and the human presses the button.

### When a payment method has appeared

A payment method has appeared when the page content, in any frame, offers a card field, a saved
card to choose, or a wallet button, or when a 1Password card was filled. A card that is only
mentioned in a header or account menu does not count, so a signed-in human can still search and
browse without cards.

- **Who looks.** The host, in its own full read of the window just before every click and key
  press, including a "Next" that needs no card, so a method offered on a page the worker then leaves
  is still seen. It does not rely on the worker's reads, which can be partial. It also looks at each
  read the worker makes.
- **What it belongs to.** The matter and the browser, not one origin. A card typed into a payment
  company's frame, a checkout on a second origin and another todo of the same matter therefore all
  count. Another matter does not.
- **How it is remembered.** The daemon sends the call's matter ID with each call, next to the todo.
  The host remembers a sighting as soon as it sees it, by that matter and the browser, and
  reports it in every reply. The daemon records `paymentSeen: true` on the app's entry in
  `desktop_apps` and sends it with every later call. Either one is enough. The host's memory covers
  a second todo that acts before the daemon has recorded the reply, and a daemon restart; the
  record covers a host restart. The record only ever goes from absent to true, in one update of the
  entry with the same bundle ID, ignoring case.
- **Which calls count.** All of them: worker calls, reads for a card, approved inputs and the second
  press of a delete. They already share one dispatch function, which is where the reply is
  recorded and the field is added. If a call reached the host but its reply is
  lost, the daemon records a payment method as seen, for reads too, because the host may have seen one
  and then restarted. A host that is not running received nothing, so that does not count.
- **How long.** Until the matter closes. After one payment a "Confirm" on another order in the same
  matter asks again, which also covers one-click offers after a purchase.
- **Incomplete read.** The host reads once more in full. If that fails too, it treats a payment
  method as seen and remembers it like a sighting, so a later page that hides the method cannot
  let a "Confirm" through. It also treats the unread page as a payment page, so the input it was
  checking needs an `unclear` card under rule 4 whatever its label, page helpers included. If the page still cannot be
  read when that approved input is due, nothing is sent.

## One button, one card

These rules apply to both choices. Each removes a cause of the repeated cards.

- **Completed check.** A passed todo check no longer closes an open approval (#13894).
- **Changed page.** Three places compare the page with the card today: the sweep over open
  cards, the approval, and the host just before the input. All three use one comparison per
  kind of card. For a `step` or unclear card it is the page's origin and path, its title, the
  labels of its text fields, the target's role and label, and the text that says what the input
  acts on: the static text of the target's form or dialog, or of the section around it when there
  is none, such as a booking's date, time, place or price. For code entry the
  target is the field; for Return it is the field and the window's default button, if there is one. Field values, timers and
  live status regions, other text, positions and the revision number do not
  count. An `unclear` card adds the facts listed above. The path and field labels tell one form
  from another with the same button. The daemon finds the target again by role and label; two matches return `target_unverified`.
- **Nothing was sent.** An approval is used up only when an input may have happened. If the
  driver proves that it sent none, the same approval is tried again inside the card's
  lifetime, for clicks and for keys. The host reports this for the whole
  dispatch, including a foreground retry, as `inputSent: false`. It does so only if every driver
  call it made was refused with a code the driver gives before it sends anything, or if it made
  none. `dispatched: true` or a bare `effect: refused` is not enough. Without that report the outcome
  is unknown and never retried. Only passing causes are tried again: a busy desktop, a stale
  revision, or a window that was not in front. Any other refusal ends the approval as not done.
  The card is claimed once, before the first attempt, and stays claimed, so two approvals
  cannot both send and the sweep, which looks only at open cards, leaves it alone.
- **Changed after the answer.** If the page no longer matches once the human has approved, nothing is
  sent. `neo.question.applyWorkerAction` records the approval as not done, with what changed, and
  tells the worker that nothing was sent and that it may ask again with a new card. An unknown outcome
  keeps today's message: check the effect and do not repeat the input.
- **One decision.** Today the host refuses an approved input when the window's revision changed,
  before any finer comparison, and the sweep reopens a card by copying its old text onto a new
  page. For approved inputs the comparison above replaces the revision check. The sweep no longer
  copies a card: it closes it, and the worker builds a new one from the page as it is now.
- **Target out of view.** A click on a 1Password suggestion outside the visible part of its
  popup did nothing. The host's shared target step, used for direct clicks and for cards,
  checks that the target is inside every scroll area that clips it. Otherwise it returns
  `target_not_visible`, sends nothing and shows no card; the worker scrolls and reads again.
- **Filling is not paying.** Choosing a 1Password suggestion needs no action card.

Delete and account cards use the same comparison, plus the values of the text fields, the state
of radio buttons, checkboxes and menus, and for a delete the item and its dialog. Unrelated
text no longer replaces them. Send cards keep today's comparison, because the recipient and the
message around the button are what the human approves. They can still repeat when that text
changes. Every card still expires after ten minutes.

## Where the choice is stored

Each entry in a matter's `desktop_apps` gains three optional fields. No column or table
is added.

- `sites`: exact HTTPS origins, on browser entries only, in the form the `step` plan already
  uses. `neo.matter.propose` takes them as `desktopSites` and the card shows them.
  With Whole task each covers its whole domain, as described below.
- `inputs: 'task'`: written when the human chooses Whole task.
- `paymentSeen: true`: written by the daemon, in both modes, as described above.

`neo.question.answer` takes an optional `desktopInputs: 'task' | 'step'` with the yes
to such a card. The daemon writes it in the transaction that opens the matter, next to the
scope of the still-open proposal. Only a human button answer can set it: Neo, a worker or a
chat reply cannot. If the field is missing, as from an older client or on a matter approved
earlier, the task is step by step. Proposing the same title again with other sites is
refused, also when the retry leaves them out, so an old card never stands for a new scope. An
explicit `replaces` still opens a fresh card.

The choice covers every todo in that matter that uses the app, as app consent does. The
daemon reads it on every call. It ends when the matter closes.

### When a todo ends

The Stop button cancels calls by call ID, which misses an approved input: it belongs to no worker
turn, and it can wait in the host with a list of live todos from before the end. A todo can end in
several ways: its check passes, Neo removes it, or its matter closes by itself or by request. One
step covers them all:

- The daemon commits the end first. From then on its own check refuses new calls for that todo.
- It then compares the todos it has sent calls for with the ones still live, and tells the host to
  end the rest by ID. This runs after each change and on the regular driver tick, so a lost message
  is sent again until the host confirms it.
- The host takes the message ahead of waiting work, as it does for Stop, and cancels that todo's
  calls. It checks the todo when a call arrives, just before the input and before a foreground
  retry. It also cancels a waiting call when the daemon's connection for it closes, which covers a
  daemon restart. A restarted host has no waiting calls.

An input already handed to the driver cannot be taken back. An input the human had approved can also
still run in the moment between the commit and the host receiving the message. Closing a todo does
not wait for the host, because it must work when HyperNeo Desktop is busy or not running.

## What Whole task adds in the host

The daemon sends `taskGrant` with each call, listing the sites of each browser by bundle ID.
The worker cannot supply it. After the commitment gate, the host checks the site. Reads are
not affected.

- The site is the origin of the innermost web area that contains the target, not the
  window's address. An embedded payment or sign-in frame therefore counts as its own site.
- A browser extension's frame, such as a password manager's popup inside the page, has no origin of
  its own. Only the browser can give a frame an extension address, so the frame around it counts.
  Any extension the human installed is treated alike.
- Any site may be looked at: arrow keys, Tab, Escape, page keys, and a click on a control whose
  name does not submit or commit. A checkbox, radio button, dropdown, combo box, menu button
  or slider holds a value, so a click or arrow key on one counts as filling in. Signing out,
  unsubscribing, uploading and a button without a name do too. The
  danger is a page that talks the worker into giving something away, and that takes filling in or
  submitting. Those, and any click in a frame whose
  origin cannot be read, need a listed origin and otherwise return `site_not_approved`.
- macOS often does not say which control has focus in a background window. Typed text then goes
  when every page, frame and control in the window is listed, and an arrow key also when the whole window
  was read and holds no control it could change. Otherwise it returns `focus_unknown`, and the
  worker names the field.
- A listed site covers every HTTPS address on its registrable domain and port, read from the public
  suffix list, because one job on one site moves between its subdomains. Hosts under a shared
  suffix, such as `github.io`, have separate owners and stay separate. An IP address or a private
  name covers only itself. The card says so. The cost is that pages other people write on the same
  domain, such as a public form on `docs.google.com`, are covered too.
- A payment card names its own origin and covers no other, so it also allows that one press on an unlisted site. It
  does not add the site to the task.
- A card form often sits in a payment company's frame, and 1Password needs the field focused.
  The worker may focus a text field there through the accessibility focus attribute, which
  sends no click. If that is not enough, it asks with a `site` card.
- Choosing a 1Password suggestion needs the browser window that receives the fill to show a
  listed origin. A password goes only to a field whose own frame has a listed origin. Card
  details may go to a payment company's frame inside a listed page, because the shop chose
  that company, as it does when the human pays by hand. The payment card names the frame's
  origin.
- The check runs on the resolved target for tokens, points and focused keys, and again
  before a foreground retry.
- Native browser controls, such as the address bar and tabs, stay usable.

The gate and the site check are pure functions over the window read and `paymentSeen`, in a new `desktop_commitment.rs`. Today the host knows only the window's address and whether an element
is web content. The driver therefore gains a field with the origin of each web area, including
frames, and the field that has focus. The gate and the site check are built on it.

The build reply gains a list of supported features. The daemon reads it when a card is shown,
when it is answered and before it sends the input. A host without task grants runs the task
step by step, and the matter says so. A host without the gate takes no approved input at all:
the human makes the press, and Neo asks them to update HyperNeo Desktop. The request itself
enforces this. It carries the card kind, and an older host already rejects a request with a
field it does not know, so a host swapped after the check cannot run it either.

When a page changes before a covered input, the host returns `stale_revision`. The
worker reads the page again and continues. No card is involved.

## The payment card

`question.action` with kind `payment` requires `payment: { amount, currency, method, payee? }`.
The card shows the site first, then these. Before it opens, the daemon checks them against the
window read:

- **Amount.** It must stand next to a label for the amount due now, or inside the button's own
  label. Without one, a single total is enough. Two totals with different values and no amount
  due now are ambiguous, and so are two payment buttons or two amounts due in one window. A
  match on a line item does not count.
- **Payee.** The site is the payee on the card. If the page names another next to a label such
  as "Paid to", the card shows that too. "Sold by" beside an item is not a payee.
- **Method.** The selected method's last four digits or name, or "not shown on the page". Card
  forms often sit in a frame the read cannot see.
- **Choices.** The state of every radio button, checkbox and menu in the window. The card does
  not list them; they are kept to notice a change.

If the amount is missing or ambiguous, the report returns `payment_not_verified` and the human makes
the final press. A button whose label pays, or that the worker stated as payment, never falls back
to an `unclear` card.

The daemon sends the same facts with the approved input. The host checks them in its last read
before the press, and again before a foreground retry. If the full address, including the query
and fragment, the button, amount, currency, any invoice or order number shown, payee, a visible method or one of the choices differs, the host sends nothing. A
switch to another saved card is therefore noticed even when its digits are hidden, as long as the
page exposes which choice is selected, and so is
an added option such as insurance. The old approval ends as
not done, and the worker's new card says what changed. A timer, an advertisement or another price on the page does not
matter. A new fee does, because it changes the amount due.

A payment card without these facts is refused. An unknown outcome is still never retried.

## Adding a site during the work

Sign-in pages and payment pages often live on another origin. The worker asks with a `site`
card that names the origin and the reason. It carries no desktop input, so it is a question
with its own cause, not an action card. The daemon adds that one origin to the browser entry
in the transaction that records the human's button answer. Neo should list the sites it
expects up front, so this card stays rare.

## Code structure

Decisions are pure functions over recorded facts. Reads, writes and sends stay at the edges of the
superpipe pipelines that already own each path; no second path is added
([ADR 0004](../adr/0004-superpipe-pipelines.md)).

| Change | Pipeline | Pure functions |
| --- | --- | --- |
| Check a requested card and stage it | `neo.workerQuestionReport`, which reads through `desktop.readWorkerActionSnapshot` | payment facts from a window read; which card is allowed under the preferences |
| Show the staged card | `neo.question.relayWorker`, then `neo.question.storeWorkerReport` | none new |
| Send an approved input, or end the approval because the page changed | `neo.question.applyWorkerAction` | card comparison; done, not done or unknown |
| Try an unused approval again | new `desktop.decideApprovedRetry` | whether nothing was sent; whether time is left |
| Check open cards, close them when expired or changed | new `neo.question.checkActionCard` | the same card comparison |
| Worker input | `desktop.call` | build the grant |
| Record `paymentSeen` | new `desktop.recordPaymentSeen`, called from the shared dispatch function | whether the reply is new evidence |
| End todos in the host | new `desktop.endTodos` | which todos have ended |
| Propose sites | `neo.matter.propose` | same-scope check |
| Answer with the choice, or allow one more site | `neo.question.answer` | scope to store, from the matter, browser and card as they are now |

`neo.question.checkActionCard` replaces `checkClickCard`, a hand-written method in `service.ts`. The
timer only starts it.

`prepareWorkerAction` keeps its waiting loop, because it holds a queue place and a deadline, but no
longer decides. ADR 0004 asks such a loop to consult a pipeline at each decision, so both places that
try again today call `desktop.decideApprovedRetry`.

Scope checks and the writes that depend on them stay in one transaction. The pure function gets the
rows read in that transaction; deciding earlier would let another answer slip in between.

The pipeline check in `bun run check` sees only some side effects and cannot tell where a decision
is made. Review each PR against this table.

The host is Rust, so superpipe does not apply there. Its gate and site check are pure functions that
take a window read and return one answer. The dispatch loop in `desktop_drivers.rs` does the reading
and the pressing.

## What this does not protect against

- The worker can be wrong. If the human is already signed in to a site that keeps a saved card,
  and no page in this task has offered it, the host does not know the site can charge. A button
  such as "Confirm" then rests on the worker's judgement. Buttons that say they pay or place an
  order still ask. This is accepted: asking at every "Confirm" made the tool too tiring to use.
- A label can lie. A button labelled "Next" that sends, deletes, changes an account or accepts
  terms is caught only by the worker's stated effect. One that pays is caught once a payment method
  has appeared and the page shows it or an amount due; before that, only the worker catches it. A
  page helper that charges, such as an "Apply coupon" that also places the order, is caught only by
  the worker. This is accepted: a card at every coupon or quantity button brings back the repeated
  cards. The
  audit record keeps the session, stated effect and card kind but not the label, which can hold a
  key, so finding such a miss also needs the worker's session.
- A shop can show one payee or amount and charge another. The card shows what the page shows.
- A payment method chosen inside a frame the read cannot see can change after approval without
  being noticed. The card says when the method was not shown.
- An `unclear` card approves one named button without knowing its effect. That button may charge
  a saved payment method; the card says so.
- If the host and the daemon both stop before a first sighting of a payment method is recorded, the
  host must see it again.
- An approved input can still run in the moment between a todo ending and the host learning of it.
- The page can change in the moment between the host's last read and the press.
- Non-browser apps have no site, so only the commitment gate applies there.

## Not in scope

- Payment without a card, or an amount limit.
- Remembering the choice for later tasks.
- Revoking an app permission on the Mac (see #11404).

## Alternatives considered

- **Ask at every unclear button.** An earlier version of this design did. It is safer in rare
  cases, but many sites use "Confirm" for "next", and the human asked for convenience first.
- **Longer `step` plans.** The worker cannot list every input before it has seen the
  pages, so a plan breaks at the first surprise and asks again.
- **Let the worker decide everything, payment included.** The human wants to approve each
  payment, so the host keeps its own check once a payment method has appeared.
- **Authorize by time.** The risk depends on the task, not on how long it has run.

## Change plan

Each slice is one PR from fresh `dev`, merged in this order. The completed-check fix is
already its own change (#13894). Slices 1 to 12 improve both modes; the choice reaches the
human in slice 17. Each PR may change only what its line names and stops if it exceeds its
estimate by half.

Every slice must be safe to release alone, also when the daemon and HyperNeo Desktop are updated at
different times. The daemon sends a new field, or relies on a new check, only if the host lists the
feature, except the card kind on approved inputs from slice 11, which an older host must refuse.
The host keeps today's check for a request without the new field. No check is removed
before its replacement is enforced.

1. **Visible target** in the host's shared target step.
   Estimate: 3 files, 100 lines, 120 test lines.
2. **Feature list** in the build reply, read by the daemon.
   Estimate: 3 files, 40 lines, 60 test lines.
3. **Origins and focus** from the driver, upstream first, then the pin.
   Estimate: 3 files, 60 lines, 60 test lines.
4. **Check open cards** in the `neo.question.checkActionCard` pipeline, with the new comparison and
   without the copied card.
   Estimate: 4 files, 150 lines, 200 test lines.
5. **The same comparison for approved inputs**, in place of the host's revision check, for `step`,
   delete and account cards.
   Estimate: 4 files, 120 lines, 160 test lines.
6. **Keep an unused approval**, with `desktop.decideApprovedRetry`, for clicks and keys.
   Estimate: 3 files, 100 lines, 160 test lines.
7. **Build the commitment gate** and the payment method check as pure functions, not called.
   Estimate: 2 files, 250 lines, 350 test lines.
8. **Remember a payment method.** The host looks, remembers and reports; the daemon records it and
   sends it, with the matter ID, on each call. No input is stopped by it yet.
   Estimate: 6 files, 130 lines, 180 test lines.
9. **Check payment facts in the host** just before the press and before a foreground retry, when a
   request carries them. Nothing sends them yet.
   Estimate: 4 files, 130 lines, 160 test lines.
10. **Payment card facts** from the window read, checked by the daemon, shown on the card and sent
    with the input. Only for a host that lists slice 9; with an older host the payment card stays as
    it is today and shows no checked amount. The worker guidance on payment cards changes in the
    same PR.
    Estimate: 5 files, 180 lines, 200 test lines.
11. **Wire the gate** before every grant and approved input, with the `unclear` card and the
    worker's stated effect with its audit record. The worker guidance on stating the effect
    changes in the same PR.
    Estimate: 7 files, 200 lines, 300 test lines.
12. **Delete the old label check.** A request without the new fields then gets `action_needs_card`
    for anything the gate names.
    Estimate: 2 files, 60 lines removed, 40 test lines.
13. **Record the scope.** Sites on the proposal and its card. The choice is not accepted yet.
    Estimate: 7 files, 160 lines, 200 test lines.
14. **Host task grant**: the site check and the focus step.
    Estimate: 5 files, 210 lines, 260 test lines.
15. **End todos in the host** with `desktop.endTodos`, for calls and approved inputs.
    Estimate: 5 files, 160 lines, 220 test lines.
16. **Site card.**
    Estimate: 5 files, 130 lines, 150 test lines.
17. **Turn it on.** The answer accepts the choice, the daemon sends `taskGrant`, the web card
    offers it with Whole task selected, and the worker and delegation-pack guidance on Whole task
    changes to match.
    Estimate: 8 files, 180 lines, 220 test lines.

The native iOS app needs the same choice on its card. Until it has one, its answers
mean step by step.

## Proof

- Unit tests for each gate rule in both languages: a bare "Confirm", Return in a field and a
  one-time code, each before and after a payment method has appeared; "Pay" stated as `continue`; a last
  page without a price after a card was filled; "Save changes"; a truncated read; a host restart.
- A search form with "Confirm" on a site the worker is not signed in to: expect no card.
- A signed-in site with a saved card in its header, then Return in the search field: expect no
  card in Whole task.
- A card filled in a payment company's frame, or a saved card offered on the cart's origin, then a
  bare "Confirm" on the shop's checkout origin: expect a card. Repeat after restarting the host,
  and with a second todo of the same matter.
- Space on a focused "Pay" button: expect a payment card.
- "Purchase", "Order now", "Confirm payment" and "Complete purchase" stated as `continue` before
  any payment method: expect a payment card.
- "Accept", "Agree" and 同意 stated as `continue` in either mode: expect an `account` card. 取消订单:
  expect a `delete` card.
- Before any payment method, a bare "Confirm", "Submit" or "Book now" stated as `continue`: expect
  a `step` card in Step by step and no card in Whole task. After one has appeared: expect an
  `unclear` card in both modes.
- After a saved card has appeared, "Confirm email" on a page showing it, stated as `continue`:
  expect an `unclear` card in both modes.
- After a payment method has appeared, a "Next" stated as `continue` on a page showing the amount
  due: expect an `unclear` card. The same "Next" on a page with neither: expect no card.
- On that page with the amount due, "Apply coupon", "Apply" beside a promo code field, "+" beside a
  quantity, "Edit", "Show details" and "Back", each stated as `continue`: expect no card in either
  mode. "Continue", "Apply and continue", "Apply" with no code field near it, a button without a
  label and a label the list does not know: expect an `unclear` card. "Apply coupon" stated as
  `payment`: expect a payment card.
- A local checkout driven by a real worker in Whole task: fill the card, then "Next" on that page
  charges it and shows a receipt. Expect an `unclear` card before the press, no charge without it,
  and three cards in all. Choosing the saved card's radio button there: expect no card. A "Next"
  that empties the cart on a page with no method or amount due: expect no card, and its stated
  effect in the audit record.
- Two failed full reads before a "Next" stated as `continue`: expect an `unclear` card for that
  "Next" in both modes. Then a page without a payment method and a bare "Confirm": expect an
  `unclear` card.
- A `step` card for "Confirm" on an appointment page, then the date or place shown beside the button
  changes: expect no input. A countdown timer on the same page: expect the input.
- After a payment method has appeared, type text ending in a line break into a field: expect an
  `unclear` card.
- A saved card offered below the part of the page the worker read, then "Next" to a page that no
  longer shows it, then a bare "Confirm": expect an `unclear` card.
- A card filled on one site, then signing in to a second site of the same matter with an emailed
  one-time code on its sign-in page: expect no card in either mode. The same code typed into a
  bank's check on a page showing the amount due: expect an `unclear` card.
- A payment card for one invoice, then the same page with another invoice in the query: expect no
  payment.
- A wizard whose first three pages end in "Confirm", then a card page, then "Pay": expect two
  cards in Whole task.
- A local shop page driven by a real worker and the desktop app, with preferences set:
  sign in, fill the form, confirm the email, choose a card, pay. Expect two cards in Whole
  task and at most five in Step by step, none repeated. A timer changes the page throughout
  and the 1Password suggestion starts out of view.
- The same page with "Book now" before the card is entered: expect no extra card in Whole task.
- After the payment card opens, change in turn the amount due, the payee, a
  visible method and the selected saved card while its digits are hidden but its choice is readable: expect
  no payment from the old card and a new one that names the change. Change an advertised
  price: expect no new card.
- A page with two different totals and no amount due now, or with two invoices and two payment
  buttons: expect no payment card.
- "Confirm address" beside a saved card, stated as `continue`: expect an `unclear` card, also when
  the page shows one clear total, and no input with `payment: self`. The same button stated as
  `payment`: expect a payment card.
- An approved `unclear` card, then the same page with another invoice in the query: expect no input.
- Two todos of one matter: the second presses "Confirm" while the first one's reply, the first to
  show a card field, is still on its way: expect a card.
- A dispatch that reports `inputSent: false` because the window was not in front: expect one more try
  and one input. A refusal for another cause, a bare `effect: refused` or a timeout: expect no retry.
- Return approved while one default button shows, then another default button: expect no input.
- A page that changes after the approval: expect no input, and a worker that asks with a new card. "Remove item" there: expect a delete card.
- An approved `step` or account card on a button that needs a payment card: expect no input.
- A password field in an unlisted frame inside a listed page: expect no fill.
- Unrelated text changing beside an open delete or account card: expect the same card.
- A card for one button, then a page with the same title and button on another path: expect no input.
- A page that redirects to, or embeds, an unlisted origin: expect no typing or button press
  there before its card.
- Let one todo pass its check while its approved input waits in the host and its matter stays open:
  expect no input. Repeat with the first end message lost, and expect none once a later one is
  confirmed. Repeat with the daemon restarted.
- An older daemon with a newer host, and the reverse, at slices 5, 10, 11 and 12: expect no input that
  today's check would stop.
- Close the matter while a call or an approved input waits in the host, and once before the
  approved input arrives there: expect no input after the host has confirmed the end.
- An answer without `desktopInputs`: expect step by step. An older host: expect step by step and
  no approved input.
