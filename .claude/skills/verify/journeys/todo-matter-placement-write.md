# Write a placed todo

Run this journey with the pinned Bun and the guarded wrapper in SKILL.md.
Use a fresh absolute directory for each run.

```sh
bash .claude/skills/verify/proof-run.sh "$AFTER_EVIDENCE" .claude/skills/verify/todo-placement-write.ts verify
```

The helper starts an isolated daemon and sends placed todos through its real
writer worker. Require all of these on the public `neo.matter.read` cards:

- The matter settles while the writer waits on a held lock. The add returns
  `placement_changed` and the settled card does not list the todo.
- Two followers of one finished step are sent together. One opens a matter whose
  request names that step; the other returns `placement_changed`.
- The refused follower, placed again, joins that matter. No third matter opens.

`todo-placement-write.test.ts` covers the same races on the fallback route.
The public add and propose callers do not pass a placement yet, so repeat these
races through them in the activation slice. There is no browser or provider turn.
