# Keep one Claude Desktop starter running for phone Open

Status: proposal. Design only; no code in this PR.

## In short

When the phone taps Open on a Claude Desktop worker, HyperNeo needs its saved Desktop helper
running. Desktop stops idle sessions, and it no longer starts a session HyperNeo opens. A
running "starter" session can still start one: its existing `send_message` hook does that.
So HyperNeo keeps one starter running with a tiny turn 25 minutes after its last one, and Open starts the
stopped helper through it.

- The human starts the starter once, by sending it one word in Desktop. HyperNeo cannot.
- No new layer, table or fallback. One timer, one call in the helper open path, one message.

## What was measured

Claude Desktop 19.39161.4, with throwaway sessions in a scratch folder.

| Check | Result |
|---|---|
| Desktop opens a session HyperNeo imports | Shown, not started. Log: "Not starting Claude Code ... it was only viewed and has no work to pick up". Still not started after 2 minutes in focus. |
| A fresh starter made by today's code | Never started, so today's start path fails after 62 s with "Claude Desktop did not open the HyperNeo starter". |
| Start with no starter running (`running-starter-only`, the phone path) | Refused: "no Desktop starter is running". |
| The human sends the starter one word | Starter runs, owned by Desktop, idle afterwards. |
| Running starter starts a shown, unstarted session (`running-starter-only`) | Started, owned by Desktop, not spare, in 12.6 s. Desktop log: "Sending message to session ... spawn=warm". |
| One keep-alive turn ("Reply only: ok") through the existing send path | Delivered in 0.4 s. Desktop then logged "Starting idle timeout ... 1800s" for the starter. |
| Second start, after that turn | Started in 12.5 s. The turn does not break the hook. |
| Desktop idle stop | 1800 s after a used session goes idle, 300 s for a never-used one. |

About 6 s of each start is today's fixed wait for the hook to reload.

## Final standard

With the Desktop window hidden and no human action for 24 hours after the starter's first
start:

- the starter still has a process at every check (`claude agents` lists it with a pid);
- a phone Open on a stopped saved helper returns a Remote Control link within 30 s, in at least
  19 of 20 taps spread over the day;
- the starter used at most 60 keep-alive turns that day.

## Cost per day

The starter keeps the model it is made with today, Claude Haiku 5.5, at Desktop's default
effort. The measured keep-alive turn read 72,830 cached tokens, wrote 552, and produced 4
output tokens with no thinking.

At list prices (input $0.10 and output $0.50 per million tokens; cache reads at 0.1x input,
1-hour cache writes at 2x input) one turn costs about $0.00084. 58 turns a day cost about
$0.05. On a Claude subscription this is plan usage, not a bill.

Each turn adds about 550 tokens of history, about 32,000 a day, so the cost grows slowly:
about $0.18 a day after a week. Claude Code's automatic compaction bounds it.

## If the starter stops or is archived

Open fails as it does today, and says what to do: "Open the HyperNeo starter in Claude Desktop
and send it one word, then tap Open again." HyperNeo makes no new starter while an unarchived
one exists, because Desktop would not start it either. If the starter was archived, HyperNeo
makes one new starter, and Open gives the same instruction.

This refusal does not start today's 10-minute wait after a failed open. That wait spares
Desktop repeated slow opens, but the refusal only reads the running sessions (0.1 s in the
probe), so the human can tap Open again as soon as the starter answers.

The daemon being down for more than 30 minutes lets Desktop stop the starter. The same message
covers that.

## Implementation steps

1. **Start the stopped helper through the starter.** In the helper open path, when the import
   leaves the saved helper not started, call the existing `startSession` with
   `running-starter-only` before giving up. Its "no starter running" refusal skips the
   10-minute wait. Estimate: 1 file, 20 lines, 60 test lines.
2. **Keep the starter warm.** One daemon check every minute: if a starter is running, idle,
   and its transcript was last written 25 or more minutes ago, send it "Reply only: ok" through
   the existing Claude send path. Desktop's idle clock starts when a turn ends, and the
   transcript is written then, so a starter that was busy gets its turn 25 minutes after it
   went idle, never later. Estimate: 2 files, 40 lines, 80 test lines, including a busy
   starter that goes idle just after a check.
3. **Stop making starters Desktop will not start.** Make a starter only when none is
   unarchived, and put the instruction above in the refusal text. Estimate: 1 file, 30 lines
   changed, 40 test lines.

Each step is one PR, proven on real Desktop with the verify skill. The measurements above
prove only the start mechanism; the goal is not met until these pass:

- Step 1: tap Open on the phone for a saved helper that Desktop has stopped, with the Desktop
  window hidden, and get a Remote Control link that opens.
- Step 2: the 24-hour hidden-window run against the final standard, with 20 phone Opens spread
  over the day, and one case where the starter is busy at a check.
