# Desktop joins another HyperNeo

On macOS, build the Desktop sidecar and a debug Desktop with an isolated app
identifier, as in `desktop-first-run.md`, then run the helper from the
repository root with the absolute path to `Contents/MacOS/hyperneo-desktop`.

```bash
bash .claude/skills/verify/desktop-join.sh "$DESKTOP_EXECUTABLE" [--interactive]
```

The helper starts an isolated "other computer" daemon with pairing v2 on, on
a free loopback port with a disposable home, data directory and database, and
pairs a first laptop as its owner. It then checks, in order:

- A fresh Desktop shows the first-launch choice and starts no local daemon.
- A pairing code made on the laptop joins; an address alone and a reused code
  are refused.
- A v2 ticket link (made with `/pair2/request` as the laptop) binds, waits
  without joining until the laptop allows it, then joins; a reused link is
  refused. The link names the server as `localhost`, so the Desktop remembers
  two servers.
- A relaunch reopens the last joined server as the same device.
- Tray menu, Switch server, then the `127.0.0.1` server opens that server as
  its own device, and the next launch reopens it.

The menu click uses System Events, which needs Accessibility for the process
running the helper. Without it, run with `--interactive` and pick the server
from the tray menu yourself when asked. The final line confirms both ports
are free.
