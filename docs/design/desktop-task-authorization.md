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
| Fill forms, move between pages | no card | no card |
| Sign in or fill a card with 1Password | no card | no card |
| Confirm an email address or phone number during an order | no card | a card |
| A button whose effect is unclear, such as "Confirm" or "Book now" | a card | a card |
| Pay | one card | one card |
| Delete, send a message to someone, change an account, accept terms on their own | a card | a card |
| Use a site the starting card does not list | a card | today's rules |

In Step by step, one card can cover up to five contact confirmations in a row, as a `step`
card does today. Each unclear button gets its own card, which names the button, page and site
and says that pressing it may place the order and charge a saved payment method. It also
shows any total on the page, or says that the page could not be read in full. With
`payment: self` or `fillStop` the human presses unclear buttons too.

The card names the apps and the sites, and says in one line that payment will be
asked for separately. CAPTCHAs stay with the human. The Mac's own app dialog does
not change.

The human's delegation preferences still decide who acts. With `payment: self` or
`fillStop` the human makes the payment and there is no payment card. Whole task counts
as the yes for `formFill: ask`. A preference that has no value yet is asked once, before
the starting card.

### How many cards to expect

The goal is two cards in Whole task, start and pay, and at most five in Step by step. It
holds for an order where:

- the preferences are `signIn: saved`, `formFill: fill` and `payment: confirmed`;
- every site is listed, every button names what it does, and at most three contact
  confirmations appear one at a time;
- the host supports the rules below, and each card is answered before it expires.

Each unclear button and each unlisted site adds a card. The daemon does not enforce a
count: when in doubt, the host asks.

Payment always asks in this version. A later change may let the human set an amount
limit on the starting card; it is not part of this design.

## The commitment gate

One host rule decides whether an input may commit the human to something. It runs in both
modes, before any grant, and also for an input a card approved. Today a `step` card with the
label "Confirm" passes on a checkout page, because its stated purpose is text from the
worker, and other approved inputs skip the guard.

1. **Commits by name.** Labels that pay, buy, order, transfer, send, delete, remove, accept
   terms, or save and change account settings, in both languages the guard knows. Each needs
   its own card of the matching kind.
2. **Payment evidence.** The window contains a card number, expiry or security code field,
   or a total or amount due next to a money value. Then a button with a committing word
   anywhere in its label needs a payment card: pay, buy, order, transfer, confirm, submit,
   book, complete, reserve, checkout, subscribe and place. Send, delete and remove keep their
   own kind from rule 1, so "Remove item" beside a total needs a delete card.
3. **Contact confirmation.** "Confirm" or "Submit" followed only by email or phone number, in
   both languages, on a page that shows an order total but no password field, card field or
   saved payment method. This is the one exception to rule 2, because order summaries sit
   beside these buttons. A postal address is not included: confirming one is often the last
   step of an order with a saved card.
   Without the total it counts as unclear: the same words on an account page can replace a
   recovery address.
4. **Unclear.** A bare Confirm, Submit, Book or Accept, a label that confirms a code, typing
   into a one-time code field, or Return in a text field. Each needs its own card. A code can
   release a bank payment as its last digit is typed, and Return can submit any form. The
   worker clicks the labelled button instead of pressing Return where there is one.
5. **Incomplete read.** If the window read is truncated or degraded, rule 3 does not apply.

Whole task lets rule 3 through without a card. A `step` card covers rule 3 and nothing else.
The daemon sends the kind of the approved card with the input. If the gate asks for a payment
card and the card is of another kind, the host sends nothing and returns `payment_card_required`.

## One button, one card

These rules apply to both choices. Each removes a cause of the repeated cards.

- **Completed check.** A passed todo check no longer closes an open approval (#13894).
- **Changed page.** Three places compare the page with the card today: the sweep over open
  cards, the approval, and the host just before the input. All three use one comparison per
  kind of card. For a `step` or unclear card it is the page's origin and path, its title, the
  labels of its text fields, and the target's role and label. For Return and code entry the
  target is the field. Field values, other text, positions and the revision number do not
  count. The path and field labels tell one form from another with the same button. The
  daemon finds the target again by role and label; two matches return `target_unverified`.
- **Nothing was sent.** An approval is used up only when an input may have happened. If the
  driver proves that it sent none, the same approval is tried again inside the card's
  lifetime, for clicks and for Return. An unknown outcome is never retried.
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

Each entry in a matter's `desktop_apps` gains two optional fields. No column or table
is added.

- `sites`: exact HTTPS origins, on browser entries only, in the form the `step` plan already
  uses. `neo.matter.propose` takes them as `desktopSites` and the card shows them.
  Subdomains and other ports are separate origins.
- `inputs: 'task'`: written when the human chooses Whole task.

`neo.question.answer` takes an optional `desktopInputs: 'task' | 'step'` with the yes
to such a card. The daemon writes it in the transaction that opens the matter, next to the
scope of the still-open proposal. Only a human button answer can set it: Neo, a worker or a
chat reply cannot. If the field is missing, as from an older client or on a matter approved
earlier, the task is step by step. Proposing the same title again with other sites is
refused, also when the retry leaves them out, so an old card never stands for a new scope.

The choice covers every todo in that matter that uses the app, as app consent does. The
daemon reads it on every call. It ends when the matter closes. When a todo ends or a matter
closes, the daemon also stops that todo's calls still waiting in the host, through the same
path as the Stop button. That covers worker calls and inputs approved on a card, and the
host accepts no further input for the todo.

## What Whole task adds in the host

The daemon sends `taskGrant` with each call, listing the sites of each browser by bundle ID.
The worker cannot supply it. After the commitment gate, the host checks the site. Reads are
not affected.

- The site is the origin of the innermost web area that contains the target, not the
  window's address. An embedded payment or sign-in frame therefore counts as its own site.
- Anything but a listed origin, or an origin that cannot be read, returns
  `site_not_approved`.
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

The gate, the site check and the evidence check are pure functions over the window read, in
a new `desktop_commitment.rs`. Reading a frame's origin needs a new field from the driver.
Until it exists, a target inside a nested frame returns `site_not_approved`.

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

If the amount is missing or ambiguous, the report returns `payment_not_verified` and the human
makes the final press.

The daemon sends the same facts with the approved input. The host checks them in its last read
before the press, and again before a foreground retry. If the origin, path, button, amount,
currency, payee, a visible method or one of the choices differs, the host sends nothing. A
switch to another saved card is therefore noticed even when its digits are hidden, and so is
an added option such as insurance. The old card closes and a
new one says what changed. A timer, an advertisement or another price on the page does not
matter. A new fee does, because it changes the amount due.

A payment card without these facts is refused. An unknown outcome is still never retried.

## Adding a site during the work

Sign-in pages and payment pages often live on another origin. The worker asks with a `site`
card that names the origin and the reason. It carries no desktop input, so it is a question
with its own cause, not an action card. The daemon adds that one origin to the browser entry
in the transaction that records the human's button answer. Neo should list the sites it
expects up front, so this card stays rare.

## What this does not protect against

- A label can lie. A site that calls its payment button "Next" and shows no total or
  card field is not caught. The worker is still told to ask before paying.
- A shop can show one payee or amount and charge another. The card shows what the page shows.
- A payment method chosen inside a frame the read cannot see can change after approval without
  being noticed. The card says when the method was not shown.
- An unclear card approves one named button without knowing its effect. That button may charge
  a saved payment method; the card says so.
- The page can change in the moment between the host's last read and the press.
- Non-browser apps have no site, so only the commitment gate applies there.

## Not in scope

- Payment without a card, or an amount limit.
- Remembering the choice for later tasks.
- Revoking an app permission on the Mac (see #11404).

## Alternatives considered

- **Let unclear buttons through when the page shows no payment.** It saves a card, but a
  page can charge a saved card without showing a price. One extra card is the better error.
- **Longer `step` plans.** The worker cannot list every input before it has seen the
  pages, so a plan breaks at the first surprise and asks again.
- **Let the worker decide what counts as payment.** The model would then authorize
  itself. It still asks early, but the host is the check.
- **Authorize by time.** The risk depends on the task, not on how long it has run.

## Change plan

Each slice is one PR from fresh `dev`, merged in this order. The completed-check fix is
already its own change (#13894). Slices 1 to 6 improve both modes; the choice reaches the
human in slice 12. Each PR may change only what its line names and stops if it exceeds its
estimate by half.

1. **Visible target** in the host's shared target step.
   Estimate: 3 files, 100 lines, 120 test lines.
2. **One comparison** for `step`, delete and account cards, with the window's address from the
   host, and the retry when nothing was sent.
   Estimate: 6 files, 270 lines, 340 test lines.
3. **Feature list** in the build reply, read by the daemon.
   Estimate: 3 files, 40 lines, 60 test lines.
4. **Build the commitment gate** as pure functions, not called.
   Estimate: 2 files, 210 lines, 300 test lines.
5. **Payment card** with its facts, checked by the daemon and by the host's last read.
   Estimate: 8 files, 290 lines, 320 test lines.
6. **Wire the gate** before every grant and approved input, and let a `step` plan name a
   contact confirmation in both languages.
   Estimate: 5 files, 120 lines, 200 test lines.
7. **Record the scope.** Sites on the proposal and its card. The choice is not accepted yet.
   Estimate: 7 files, 160 lines, 200 test lines.
8. **Frame origin** field in the driver, upstream first, then the pin.
   Estimate: 3 files, 60 lines, 60 test lines.
9. **Host task grant**: the site check and the focus step.
   Estimate: 4 files, 190 lines, 240 test lines.
10. **Stop on close** for calls and approved inputs waiting in the host.
    Estimate: 4 files, 90 lines, 140 test lines.
11. **Site card.**
    Estimate: 5 files, 130 lines, 150 test lines.
12. **Turn it on.** The answer accepts the choice, the daemon sends `taskGrant`, the web card
    offers it with Whole task selected, and the guidance changes to match.
    Estimate: 8 files, 180 lines, 220 test lines.

The native iOS app needs the same choice on its card. Until it has one, its answers
mean step by step.

## Proof

- Unit tests for each gate rule in both languages: a bare "Confirm" with and without a
  total, "Confirm email" beside a total and on an account page, "Confirm code", typing a one-time
  code, Return in a field, "Save changes"
  on an account page, and a truncated read.
- A local shop page driven by a real worker and the desktop app, with preferences set:
  sign in, fill the form, confirm the email, choose a card, pay. Expect two cards in Whole
  task and at most five in Step by step, none repeated. A timer changes the page throughout
  and the 1Password suggestion starts out of view.
- The same page with a bare "Book now" button: expect one more card.
- After the payment card opens, change in turn the amount due, the payee, a
  visible method and the selected saved card while its digits are hidden: expect
  no payment from the old card and a new one that names the change. Change an advertised
  price: expect no new card.
- A page with two different totals and no amount due now, or with two invoices and two payment
  buttons: expect no payment card.
- "Confirm address" beside a total and a saved card: expect a payment card. "Remove item" beside
  a total: expect a delete card.
- An approved `step` or account card on a button that needs a payment card: expect no input.
- A password field in an unlisted frame inside a listed page: expect no fill.
- Unrelated text changing beside an open delete or account card: expect the same card.
- Two pages with the same title and button on different paths: expect no input on the second.
- A page that redirects to, or embeds, an unlisted origin: expect no typing or button press
  there before its card.
- Close the matter while a call or an approved input waits in the host: expect no input.
- An answer without `desktopInputs`: expect step by step. An older host: expect step by step and
  no approved input.
