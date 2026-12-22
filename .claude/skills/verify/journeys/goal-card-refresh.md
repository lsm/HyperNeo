# A retired card stays hidden during a goal refresh

Use the isolated daemon and paired browser from SKILL.md. Open Your work,
then Goals. Start with one active goal that has an answerable question and
check that its card appears in Needs you.

1. Rename the goal. Hold the browser response to the resulting
   `neo.matter.read` after the daemon reads the open card.
2. Retire the question. Hold the next card response from `neo.changed`.
3. Release the rename response, then the retirement response. Verify the
   new title appears and the question disappears in both list and detail
   without another event or a manual refresh.
4. Repeat with a fresh question and release the responses in reverse order.
   Check the same result. Use a server with goal marks so polling cannot
   mask a missed update.

For the timed measurement in both views, follow the
[summary journey](neo-goals-render-cost.md).
