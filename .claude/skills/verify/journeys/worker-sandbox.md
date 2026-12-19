# Prepared worker OS write enforcement

Read the shared native-worker isolation setup in `../SKILL.md` first.

```bash
RUN=$(mktemp -d /private/tmp/hn-sb-XXXXXX)
mkdir -p "$RUN/home" "$RUN/bin"
env -i HOME="$RUN/home" PATH="$RUN/bin:$PATH" NODE_ENV=test \
  HYPERNEO_DATA_DIR="$RUN/data" LOG_LEVEL=warn \
  VERIFY_CLAUDE="$(command -v claude)" VERIFY_CODEX="$(command -v codex)" \
  bun .claude/skills/verify/worker-sandbox.ts "$RUN"
```

The helper owns an isolated daemon on an ephemeral non-8399 port and synthetic
Git repositories. Actual `work.start` RPC prepares the Claude clone and installs
its policy. Desktop registration uses a synthetic peer, never the human's GUI.
The installed Claude CLI loads that actual file through `--settings <path>` and
`--setting-sources local`, without injecting worker temp/cache variables into its
environment. Merely enabling the local source leaves protected env keys unapplied;
production creation, Desktop handoff and headless resume must pass the file too.
Codex uses the production desktop adapter with a synthetic bootstrap/handoff peer;
the real Codex CLI runs its generated thread configuration. This proves real OS
shell denial with adapter-generated policy, not native Desktop IPC or UI persistence.

Observe `evidence/{claude,codex}-observed.json`: both inside and private temp writes
succeed, outside writes fail. The corresponding stdout JSONL must contain the
shell's OS denial and nonzero outside status. Temp paths must stay inside each
worker's private root, including Claude's per-uid child directory. Long paths
cause Claude to fall back to shared `/tmp/claude-<uid>` and must fail this proof.
`codex-launch.json` and `codex-turn.json` retain both startup and opening policies.
The same run invokes `work.start` for the HyperNeo adapter and runs a real SDK
Bash turn. `sdk-observed.json` and `sdk-options.json` prove its private clone is
sandboxed too; `sdk-requests.json` retains the actual OS-denial tool result. The
helper stores only a synthetic provider key through RPC in its disposable DB,
disables external registry MCP servers, and routes SDK child traffic explicitly
to its own loopback model. No policy/env injection occurs in the SDK transport
wrapper. The daemon and model process close in finally; no fixed mock port is used.
All three routes also curl the synthetic server through the sandbox's configured
HTTP proxy. This proves HTTP network access, not real GitHub push/authentication.
Claude allows HTTP(S) hosts explicitly, and sandboxed workers may reach any Unix socket
(`worker-loopback.md` signs a commit through an agent socket). SSH push is not verified.

Focused tests remove runtime roots before resuming a Claude worker or building SDK options; those paths must recreate
their own private dirs. Creating a sibling must preserve existing env/sandbox
configuration and must never prepare that sibling's released or unusable runtime.
Codex sends re-ensure only clones carrying the prepared-worker marker.

Commit `ab59e77f7d` contains the failing reproduction before enforcement: real
Claude writes the synthetic outside file. The regression helper exits nonzero.

Read denial, credential/environment isolation, arbitrary MCP/native-tool containment
and Desktop UI behavior are not proven here. Codex `workspaceWrite` exposes no
per-path read deny; secret-read isolation is tracked separately in #8630.
Copy evidence to a persistent location before deleting the synthetic run/worktree.

## Policy self-protection and report publication

The Bash probes also attempt to unlink `.git/hyperneo-native-writes.json`,
`.git/hyperneo-worker-sandbox` and `.claude/settings.local.json`. Both Claude
routes must report OS denials, preserve the gate markers and retain equivalent
policy JSON. The SDK settings manager may reformat JSON before the model runs;
formatting is not a policy change. The probe waits for the completed tool result
before checking preservation. Codex's sandbox policy is persisted in its thread,
not gated on the runtime-recreation marker.

The SDK Bash turn writes `sandbox-report.txt` in its actual
`HYPERNEO_HANDOFF_DIR`; the next scripted SDK MCP call invokes `handoff.publish`.
`handoff-published.json` must contain a real `published` reference for the synthetic
report. This proves the exported draft path matches the daemon reader and is
writable without granting the surrounding data directory.

The real isolated `session.archive` RPC preserves the SDK worker's private
temp and cache directories and its legacy clone. `runtime-cleanup.json` records
that result. Focused adapter tests cover the Desktop archive paths and SDK
lifecycle tests cover archive and deletion.

Failing reproductions for review run 9434 were committed first in `04bebfb404`:
real Bash deleted its policy, report env pointed at the wrong directory, and
archive/delete retained runtime roots. No production clone-placement change is
part of this fix; the policy always takes its root from the prepared directory.

## Runtime portability (review 9464)

`worker-sandbox.test.ts` models Windows `process.platform`, absent `getuid`,
system temp variables and synthesized NTFS mode bits. It must prepare usable
worker temp/cache paths under the system temp root without applying POSIX mode
checks; the POSIX counterpart must still reject shared mode bits. These are
modeled API-shape tests, not a native Windows sandbox proof. Native Windows and
Linux worker OS enforcement are not verified on this macOS machine.

Darwin deliberately kept the short `/tmp` base because the real CLI journey
rejects Claude's shared-temp fallback when a long path exceeds its socket
limit; since #8999 the runtime lives under the worker root instead (see below),
so that length budget still applies to the worker-root path. The SDK adapter
fixture owns a dedicated parent with its prepared clone below it. A synthetic
unreadable directory alongside that parent reproduces the shared-temp
sibling-scan EACCES before the fixture fix, and must not affect the corrected
prepared start. All owned permissions are restored in finally. Regressions
were committed first in `311804768a`.

## Worker-root work locations (#8999, moved in the worker-root change)

The per-worker runtime lives under `~/HyperNeo/Workers` (the worker root,
`workerRoot()` in `lib/data-dir.ts`, overridable with `HYPERNEO_WORKER_ROOT`)
instead of the daemon data root: `work/scratch/<worker key>` is the removable runtime and is
exported as `TMPDIR` (with `TMP`, `TEMP`, `CLAUDE_CODE_TMPDIR` and
`XDG_CACHE_HOME` inside it), while `HYPERNEO_WORKTREES` (the shared
`worktrees/` root) and `HYPERNEO_BUILDS` (`work/builds/<key>`) name the fixed output locations; `work/gh-config/<key>` stays under the data root. The
key is derived from the worker clone root, so release and resume recompute the
same paths, and every location is created on demand by runtime preparation.
Keep the scratch key short: Claude's per-uid socket directory still must not
exceed the Unix socket path limit, so an overly long worker-root path can
reintroduce the shared-temp fallback this journey rejects.

`evidence/work-locations.json` records all three routes (Claude policy env,
Codex `shell_environment_policy.set`, SDK settings env); each entry must sit
under the run's `$HOME/HyperNeo/Workers` and exist on disk; none assigns hidden evidence. The shared `worktrees/`
root is also the Neo read-checkout tree, so it is exported as a location hint
only: neither the Claude policy's `allowWrite` nor Codex `writable_roots` may
include it, and resume replaces runtime-managed env keys (`TMPDIR`,
`XDG_CACHE_HOME`, the `HYPERNEO_*` locations) so pre-upgrade workers adopt the
worker-root layout. Location guidance is independent of the sandbox marker. Unsandboxed workers
receive the two HYPERNEO location hints without replacing their TMPDIR/cache
or enabling sandbox permissions. SDK, Claude Desktop/CLI, Codex and owned
Copilot launch paths supply the hints and brief. SDK host-prompt coverage lives
in query-options-builder.test.ts and session-kind-injected-text.test.ts. Task
kickoff text does not duplicate that section; worker-work-locations-sdk.md checks
the real SDK request.

Per-worker policy replacements are atomic. No cross-worker filesystem transaction
is claimed for the pre-existing native-permission sibling refresh; try/precompute
cannot provide crash-atomicity across several file renames. Existing workers keep
their own OS sandbox roots when those native permissions refresh.

## Legacy and damaged policies (review 9453)

Run the same command above with `VERIFY_LEGACY_POLICY=1` added to the `env -i`
arguments. The helper replaces the first synthetic prepared worker's settings
with the slice-2 permissions-only shape, invokes the actual `work.send` RPC resume
path, then runs the installed CLI against that resulting file. Outside writes
and policy deletion must be denied and private temp/cache writes must succeed.
No env/sandbox values are injected into the native CLI environment by the proof.

Own-session resume repairs missing env/sandbox defaults atomically. A missing or
malformed sibling settings file falls back to the full computed policy, without
provisioning that sibling's runtime; complete existing env/sandbox values remain
unchanged. Focused regressions for legacy, missing and corrupt own settings and
missing/corrupt sibling settings were committed first in `05e843275e`; all five
fail before the fix. The baseline real CLI also writes outside its synthetic
clone after the permissions-only resume, proving the pre-upgrade escape.

## Sibling runtime and archive preservation

The helper moves one synthetic runtime out of the way and starts a sibling.
`sibling-runtime.json` records that the old path stays absent. A second sibling
starts with a regular file at that unrelated runtime path, preserving the
first worker's policy and leaving the file in place.

The actual SDK archive and archive retry preserve the legacy clone, cache and
nonempty scratch contents, including a locked directory. A subsequent sibling
start also leaves those files in place. See `runtime-cleanup.json` and
`archive-retry.json`. The helper restores permissions and flags on its synthetic
fixture after the attempt so the outer wrapper can clear its disposable run.
