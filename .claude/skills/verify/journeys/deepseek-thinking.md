# DeepSeek thinking at session open

Follow [the first-message setup](oxap-deepseek-first-message.md) with the pinned hub.
Run each mode in a new evidence directory. The daemon must offer Off, Low, High
and Max over the runtime settings RPC. The peer records only the effort from
each native initialize request, including any restart to bind the chosen model.

| Mode | Expected native effort |
| --- | --- |
| first | max |
| flash | low |
| image | off |
| opencode-go | high |
| recovery | high |

In recovery mode, omit the session level and inherit Medium from global settings.
Both the initial open and the reopen after a hub restart must send High.
The saved level stays Medium. The status bar must show High. Changing it
after opening must return "Start a new DeepSeek chat to change the thinking level."
For OpenCode SDK DeepSeek, inspect the outgoing chat request at a local endpoint.
Expect Medium to send high, Max to send max, and Off to disable thinking.
For a granular model without an enumerated list, expect the saved route effort
or Medium by default. Explicitly disabled models must use Off.

Require one reply, matching native efforts and refusal of a later change with
the original value still saved. No live provider account is needed.

For plan checks, route a check to DeepSeek V4 Pro with Max selected. Check
the worker's saved level. Remove the explicit choice and expect High. Repeat
with only the doer's model available to exercise fallback. With OXAP Copilot
the start identity uses Off and the open payload omits reasoning_level.
