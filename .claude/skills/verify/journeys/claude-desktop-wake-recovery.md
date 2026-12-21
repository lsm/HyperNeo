# Phone Open and explicit Remote Control recovery

Run from the worktree root using the pinned Bun and the isolated setup in
`SKILL.md`. This journey starts a daemon on an ephemeral port and uses a
synthetic Claude Desktop CLI. It needs neither a provider nor an HTTP mock.

```bash
TMPDIR=/private/tmp VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/claude-desktop-wake-recovery.ts
```

The daemon starts with the two legacy helpers, an outdated version of the
combined helper, and a current helper that accepts requests without forwarding.
Invoke `neo.session.follow` on a stopped worker. Expect one `claude --bg
--resume` start with Remote Control, the background process's link and no
helper request. Then make the worker a Desktop process with Remote Control off
and follow again. Expect guidance without a helper request. Explicitly invoke
`work.remoteControl` and expect one switch through the existing helper and an `on` result
with the bridge link. `work.status` reports `on` without a bridge URL. A
second worker that runs a turn outside Desktop returns the ownership reason and
the healthy helper remains available. With the helper stopped and no starter,
archive refuses with the starter instruction while Open still starts the
worker in the background.

Disconnect the original worker's Remote Control while retaining its Desktop
process and old bridge ID. Expect `work.status` to report the last `on` state
without a URL. Follow again and expect no stale link. Request Remote Control explicitly
and expect two native reads, one switch and only
the newly appended bridge URL.

Archive a worker and send it a message. Expect "is archived." and the worker
still archived. Then invoke `neo.session.follow` once. Expect one unarchive
request, Remote Control `on` and the bridge link from that single call. While
the helper waits for an approval, follow an archived worker and expect a reply
that it could not be restored, with the approval named.

As the bound Neo session, try to archive a worker whose Remote Control is on.
Expect a `remote_control_on` result, zero helper requests, and the existing link
still on. Do the same for a released worker and expect the same result. Then
turn its Remote Control off, stop the saved helper and leave an existing Desktop
starter running. Archive it again. Expect one native start request for the saved
helper, one archive relay through that helper and an archived worker. No session
should be created or imported during archive. Without a running starter the
worker stays open.

For an authorized live check, record the saved helper ID and count helper and
starter records separately. With the saved helper stopped and an existing starter
running, archive one designated finished worker. Check the same helper becomes
idle and Desktop marks the worker archived. Both counts must remain unchanged
during archive. Record any separately authorized starter setup before the check.

Put the current helper in a waiting state with a named approval. A
standalone archive refusal triggers no background helper probe. A Remote
Control request reports the approval. Follow reports no verified link and
leaves the pending request intact. Neo receives one
blocked report and the helper receives no request while waiting. Return the
helper to idle and expect one native enable request and `work.status` to show
`on` without another Follow. A second queued worker is archived during the
wait. Its link refresh reports the archive reason once replay finishes.
A linked worker starts an outside turn during the approval. Replay reports
that reason with state `connecting`. Restore Desktop ownership with a verified link and expect the
normal linked retry to reuse it without a helper request.

With the helper idle, set an archive approval rule in the synthetic home.
Request archive as the todo release runner. Expect the rule in the refusal,
an open worker and no additional archive relay.

Switch the synthetic Claude login, so every saved helper belongs to the old one.
Archive two workers. Expect one new helper, both workers archived through it and
no request to the old helper. Switch back and expect the old helper in use again.

Hold a native read after the helper starts replaying a queued request. Stop the
isolated daemon while the read is pending. Expect shutdown to finish within
six seconds and no enable request for that worker.

To check what a person sees on a publication card, use the shared headless
browser setup in `SKILL.md` and run:

```bash
TMPDIR=/private/tmp VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/claude-desktop-approval-web.ts
```

The actual web component receives controlled RPC results and link events.
Click Open to see the approval reason. On background success the reason
disappears. On background failure the card replaces it with the new reason.

Inspect `proof.log`, `run-status.json` and `native-events.jsonl` for the
operation results. The [replacement journey](claude-desktop-helper-replacement.md)
checks that a stopped helper keeps its ID and that archive leaves the worker open. The fixture simulates native
Desktop responses. A real phone connection requires a separate live check.
