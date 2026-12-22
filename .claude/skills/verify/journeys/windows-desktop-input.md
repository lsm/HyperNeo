# Windows desktop input

Run the Windows job in Portable desktop driver with Bun 1.5.0. For a manual
run in Git Bash, set RUNNER_TEMP to an empty scratch directory, install the
workspace dependencies and run these commands from the repository root.

```sh
bash packages/desktop/tests/portable-driver.sh x86_64-pc-windows-msvc
bash packages/desktop/tests/portable-control.sh
```

The first script stages the pinned driver and UIA helper. The second places
both beside the host and opens a disposable WPF text box. Use only
this test window. The app ID for a running process can be read in PowerShell
with `$p = Get-Process -Id <pid>` followed by
`"windows.$($p.Id).$($p.StartTime.ToFileTimeUtc())"`. Restarting the app
requires a new grant. Check that the daemon resolves the executable and
that an unrelated ID, a mismatched window and a click without a read fail.

Resolve the same running process with the control endpoint absent. Expect
`desktop_app_not_connected` and guidance to open HyperNeo Desktop. Restore
the endpoint and confirm only a stale process ID reports a missing app.

Check the approved window listing and screenshot. Confirm the tree is
complete and the Edit field reports enabled and non-password. Try right
and middle clicks and an explicit action. Each must return
`click_options_unsupported` with no dispatch. Use the same token and
revision for a plain click, read again and type proof. The test app
must echo proof. A cancelled call and a call after the todo ends must not
dispatch. Expect exit zero and
`Windows grant=matched screenshot=present click=dispatched text=proof ended=refused`.

The stop probe holds all 16 work permits at driver startup in a separate
host. Resolving the running app must return `desktop_busy` while saturated.
Stopping another worker and cancelling the held call must each return within
two seconds. After the host restarts with the same data directory, retrying
the stopped worker on its still-live todo must be refused before dispatch.
Expect `busy stop=confirmed cancel=confirmed restart=refused`.

The Windows staging check runs the release build script with a substitute
Tauri command. It verifies both target-suffixed executables and checks that
the bundle includes the daemon, driver, UIA helper and license files.
On a release build, check that both driver executables are beside the app
after installation.

The isolated stop probe holds a click inside a test driver. Unrelated
workers, calls and todos must leave it running. For each of `stop`,
`cancelTurn` and `endTodos`, check that the matching request closes the
input pipe and waits for driver exit before confirming. The held click
must return `turn_stopped`.

The disposable host also fails one driver close during a held click.
Expect the dispatch to report `stop_unconfirmed`, the stop to finish after
the child exits and the next worker to reach its driver without a restart.

While a click is held, a different worker must be able to read its approved
window with its own session, verbosity and element limit. Check that an
elements-only read returns no screenshot or Markdown. A locate request
must return `locate_unsupported` before dispatch.

Before creating the todo, call `desktop.access.request` as Neo with the
running process ID string above. Expect the exact ID back. Changing its
creation time must fail. This check grants no input and `launch_app`
dispatch stays disabled. Check the held-click probe forwards the query,
depth, timeout, image size and capture mode. Incremental `since` reads
must return `since_unsupported` because the driver starts fresh per call.
