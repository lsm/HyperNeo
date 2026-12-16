# Verify an approved desktop window comes forward

Run the desktop worker with the scripted model and synthetic host. This mode
starts at the desktop task and omits the unrelated ordinary worker journey.

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/desktop-call.ts --foreground
```

Check the wrapper exit code and `desktop-foreground.json`. The SDK exposes
`bring_to_front` and returns the approved PID and window ID to the model.
A click with `delivery_mode: "foreground"` fails validation without reaching
the host. Only the host can choose a foreground retry.

Build the [native fixture](desktop-driver-private-channel.md) with the fake
driver. Run these cases against its control socket. No GUI input is sent.

```bash
python3 packages/desktop/tests/worker-drivers.py "$FIXTURE" \
  WorkerDrivers.test_raise_requires_an_idle_granted_window_and_reports_exact_focus \
  WorkerDrivers.test_host_chooses_the_delivery_mode
```

The host refuses missing or mismatched IDs, unapproved apps and a raise while
the person is active. A sibling window in front fails verification. Missing
support returns `bring_to_front_unavailable` without suggesting the same tool.
A foreground retry delivered in the background reports the actual mode and a
warning. Check the effect before repeating any input.

For an attended check, use two windows of one approved app. After five idle
seconds, raise the rear one by its PID and window ID. Verify that window comes
forward and `activated` is true with the same IDs in `frontmost`. After input,
compare `delivery.mode` and `frontmost` separately. A null frontmost means
focus could not be confirmed within the target app. No other app is identified.
