# Goals view

Status: proposal. Design only; no code in this PR. Builds on
[Goals: one loop](goal-work.md).

## Problem

The Goals tab shows every field of every goal at one level: type, done
test, next wake, journal line, rounds, and an inline "more" that nests a
second copy of the definition inside a narrow column. A user cannot tell
where one goal ends, which goal needs them, or what each one is doing.
Half the fields (next wake, journal, "what works") belong to the hourly
loop that [goal-work.md](goal-work.md) removes.

## What the page answers

In this order:

1. Which goals need me? A goal in `human` has a question only the human
   can answer.
2. What is each other goal doing right now? Deciding its next step, or
   waiting on steps that are running elsewhere.
3. How far along is it? Only when the goal has metrics or a done-when.

Everything else (the aim in full, the summary, rounds, step handoffs) is
detail for when the human asks "why" about one goal.

## Two levels

The tab is a list. A row opens one goal's page. Nothing on the list
expands in place.

### The list

Rows are grouped by what the human should do, and groups with no goals
are not shown:

| Group        | Goals                                                    | Order                   |
| ------------ | -------------------------------------------------------- | ----------------------- |
| Needs you    | place `human`                                            | oldest question first   |
| In progress  | place `thinking`, `think` or `wait`                      | most recent round first |
| Paused       | status `paused`                                          | most recent round first |
| Finished (n) | status `completed` or `archived`, collapsed; tap to show | most recent first       |

Each row has three lines, plus the question card in a Needs-you row:

- the title;
- one status line, from the place:
  - `human`: "Needs your answer"; the question itself is the card under
    it (see [The question inline](#the-question-inline));
  - `thinking` or `think`: "Deciding the next step";
  - `wait`: "n steps running" or "Waiting on" and the first open step's
    title and note; the dot is green when a step reports `working`, grey
    when none does;
  - paused: "Paused by you";
  - finished: "Completed" for `completed`, "Stopped" for `archived`;
- a muted meta line: "Round n · time of its start", then progress
  ("3 of 10") when the goal has metrics, then "+1 more" when the goal
  has another open question. A Needs-you row drops the time, since the
  card's own time line already says when the question was asked.

A Needs-you row shows the goal's open question card inline, between the
status line and the meta line. A goal with two open questions shows the
first card and "+1 more" on its meta line; the goal page shows both.

### The question inline

The goal's question is an ordinary Neo question card, so the row shows
that card, not a link to it. The web renders `QuestionBox`, the
component the Inbox uses; iOS renders its existing question card view.
Its answer actions are the card's own, by question kind:

| Kind               | Shown in the row and on the page                  |
| ------------------ | ------------------------------------------------- |
| `choice`           | one button per option, "Recommended" tag as today |
| `choice`, multiple | checkboxes and **Confirm**                        |
| `yesno`            | the card's yes and no buttons                     |
| `reply`            | **Reply in chat**                                 |

Every card also keeps **Reply in chat** for an answer the options do not
cover. It does what it does on the Inbox card: it puts the question in
the composer as a quoted reference ("Replying to Neo: …") and focuses
the input. On a phone the Work sheet closes first, as it does today.
Sending that message answers the card.

Answering inline calls the same answer action as the Inbox card. There
is no goal-specific answer box and no second answer path, so the card in
the Inbox, the row and the page are one card: answered in one place, it
is answered in all of them. After an answer the row shows the goal's
next open card, if any, and stays in Needs you. Once none remain, the
row takes its group and status line from the goal's place, as every
other row does.

The row omits the card's Hold button and session link; those stay in
the Inbox. Tapping inside the card never opens the goal page; tapping
the title or chevron does.

### The goal page

Tapping a row opens the goal's page in the same place the list was. On
the web the Work column shows the page with "‹ Goals" above the title; on
iOS it is pushed on the navigation stack. The page has, top to bottom:

1. **Header**: title, the same status line as the row, and a `···` menu
   with Pause or Resume (status `paused` or `active`) and Stop (status
   `archived`). A goal in `human` shows its open question cards here,
   under the status line, the same as in the row.
2. **Now**: the open steps, each with its title, its sink's note and a
   dot for `working`. Tapping one opens its todo on its ask card in the
   Inbox. With no open step the section says "Deciding the next step";
   for `human` it is left out, since the card is in the header.
3. **Aim**: the description, "Done when", and the progress bar when the
   goal has metrics.
4. **Summary**: the rolling summary, clamped to three lines with
   "Show all".
5. **History**: the last ten rounds, newest first, one line each: round
   number, what it did ("Started 2 steps", "Asked you: … → answer",
   "Waited on …", "Completed", "Ended without a decision"), and when.
   A round expands in place to its note and the steps it started; a
   settled step there expands to its outcome and handoff. Older rounds
   are folded into the summary and not listed, as in the round brief.

Only one round is expanded at a time, so the page never nests more than
two levels deep.

## States

- **Loading**: the existing "Loading goals…" line; rows keep their last
  values while a refresh runs.
- **No goals**: the existing empty view, with the hint changed to
  "Tell Neo something you want to reach over time. It works on it in
  steps and asks you when a decision is yours."
- **Only finished goals**: the empty view, with "Finished (n)" under it.
- **New goal, no round yet**: "Deciding the next step", meta line
  "Starting round 1".
- **Round ended without a decision** or **step refused**: it is a
  question, so the goal is in Needs you with that text; nothing new.
- **Read failed**: the existing error line with "Refresh goals".

## Surfaces

The two levels are the same everywhere; only the container changes.

| Surface      | List lives in                               | Goal page                                                  | Expand                     |
| ------------ | ------------------------------------------- | ---------------------------------------------------------- | -------------------------- |
| Web, desktop | the Work column's Goals tab (`NeoWorkTabs`) | replaces the list in the column, "‹ Goals" link            | `ContentDisclosureControl` |
| Web, phone   | the Work sheet's Goals tab                  | replaces the list in the sheet, "‹ Goals" link             | `ContentDisclosureControl` |
| iPad         | the work column's Goals tab                 | pushed inside the column                                   | `DisclosureGroup`          |
| iPhone       | the Work page's Goals tab                   | pushed on the navigation stack, system back and edge swipe | `DisclosureGroup`          |

Rows reuse the card surface and button styles already used for Inbox
cards (`neoCardClass`, `neoPrimaryClass` on the web; the card parts on
iOS). The question in a row or a page is the Inbox's question card
component itself, given the same answer and reply handlers. The summary uses `NeoClampedText` on the web. Empty states use
`NeoWorkEmpty` and the iOS empty view. Nothing opens a modal, a new panel
kind or a new route: the goal page is state inside the Goals tab, so
closing the Work column and reopening it returns to the list.

Mockups (rendered from `goals-view/mockups.html` by
`goals-view/render.sh`):

- [Web desktop, list](goals-view/desktop-list.png)
- [Web desktop, goal page](goals-view/desktop-goal.png)
- [Web desktop, goal page with a reply question, after Reply in chat](goals-view/desktop-question.png)
- [Web on a phone, list, goal page and Reply in chat](goals-view/phone-web.png)
- [iPad](goals-view/ipad.png)
- [iPhone, list and goal page](goals-view/ios.png)

## Data

The list reads `goal.session.list` with `includeClosed: true`, so
Finished can be filled. Both levels also need one read per goal that
returns its place, open questions, last ten rounds and steps:
`goal.state.get`, a new operation that #12043 adds while building slice 3
of [goal-work.md](goal-work.md); that doc does not name it. `goal.session.get` returns
only the goal row and is not enough. Each open question there carries
the id of its current Neo card; the row reads that card with
`neo.ask.read` and `{ questionId }`, the read the Inbox already uses,
which returns its kind, options and ask. Nothing new is stored. The list stops reading schedules and the journal, and the type,
done test, next wake, journal and "what works" lines go.

## Done when

- A user opening Goals sees, without expanding anything, which goals need
  them and what each other goal is waiting on.
- A goal's question is answered from its row or page with the card's own
  buttons, or with Reply in chat, and the Inbox card shows it answered.
- Every row opens one goal's page, and every page leads back to the list.
- Web desktop, web on a phone, iPad and iPhone show the same two levels.
