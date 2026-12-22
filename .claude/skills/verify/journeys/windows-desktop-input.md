# Windows desktop input

Run the Windows job in Portable desktop driver with Bun 1.5.0. For a manual
run in Git Bash, set RUNNER_TEMP to an empty scratch directory, install the
workspace dependencies and run these commands from the repository root.

```sh
bash packages/desktop/tests/portable-driver.sh x86_64-pc-windows-msvc
bash packages/desktop/tests/portable-control.sh
```

The first script stages the pinned driver and UIA helper. The second places
both beside the host and opens a disposable Windows Forms text box. Use only
this test window. The app ID for a running process can be read in PowerShell
with `$p = Get-Process -Id <pid>` followed by
`"windows.$($p.Id).$($p.StartTime.ToFileTimeUtc())"`. Restarting the app
requires a new grant. Check that the daemon resolves the executable and
that an unrelated ID, a mismatched window and a click without a read fail.

Check the approved window listing and screenshot. Click the non-password
Edit field by token and revision, read again and type proof. The test app
must echo proof. A cancelled call and a call after the todo ends must not
dispatch. Expect exit zero and
`Windows grant=matched screenshot=present click=dispatched text=proof ended=refused`.

The stop probe holds one worker at driver startup in a separate host.
Stopping another worker and cancelling the held call must each return within
two seconds. After the host restarts with the same data directory, retrying
the stopped worker on its still-live todo must be refused before dispatch.
Expect `busy stop=confirmed cancel=confirmed restart=refused`.
