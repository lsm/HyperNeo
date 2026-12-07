# Move HyperNeo's OXAP hub to oxap 0.2

Status: design, 2026-12-05

HyperNeo pins `oxap` 0.1.0-alpha.48 and speaks the retired 0.1 wire. The
[session tools and skills design](https://github.com/lsm/oxap/blob/1621c5adee9208f8c1df22554d38f74ecf865641/docs/design/session-tools-and-skills.md)
needs `oxap` v0.2.0 for its HyperNeo steps 20 and 21. A real daemon run against
v0.2.0 fails twice:

- The launch: `oxap: hub and a serve without a role were removed in 0.2; write
  a service config and run oxap serve --config <path>`. HyperNeo passes
  `serve --stdio --config … --session-history … --session-tool-sources …`
  (`packages/daemon/src/lib/oxap/oxap-engine.ts`).
- Every request: `open-agent-protocol 0.1 is retired; this endpoint speaks
  oxap 0.2`. HyperNeo stamps 0.1 identity on each nested envelope
  (`oxap-runtime.ts` for open, `oxap-query-hub.ts` for submit and control).

The outer stdio line `{"id":N,"op":"…",…}` and its response and event shapes
are unchanged in 0.2
([Agent Service, stdio wire](https://github.com/lsm/oxap/blob/055417e70c76cc00bd8b22b7d5ab01628ba89052/drafts/agent-service.md#the-stdio-transport-object-wire)).
Only the launch, the envelope identity and one event name move.

## Changes

1. Pin. `OXAP_VERSION` becomes `0.2.0` in `oxap-install.ts`. The v0.2.0
   release keeps the `oxap-<version>-<os>-<arch>` archive names and
   `SHA256SUMS.txt`, so `releaseName` and `publishedSum` are unchanged.
2. Launch. `hubLaunch` in `oxap-engine.ts` stays a pure function. It returns
   args `['serve', '--config', <state>/oap-serve.json]` and this document:

   ```json
   {
     "agent": {
       "stdio": "multi_session",
       "adapters": { "…": "unchanged hub adapter entries" },
       "session_history": "<state>/session-history.jsonl",
       "session_tool_sources": "<state>/session-tool-sources"
     }
   }
   ```

   The mapping is oxap's own
   ([server config migration](https://github.com/lsm/oxap/blob/055417e70c76cc00bd8b22b7d5ab01628ba89052/docs/server-config-migration.md)).
   The existing `writeConfig` effect in `oap.engine.prepare` writes it; no
   new pipeline. Its managed DeepSeek-home guard reads
   `config.config.adapters.deepseek`, so it moves to
   `config.config.agent.adapters.deepseek`; left alone it would throw on
   every launch.
3. Envelopes. HyperNeo vendors no oxap schema. One exported constant,
   `OXAP_ENVELOPE` in `oxap-hub-codec.ts`, holds the identity:
   `protocol: "oxap"`, `version: "0.2"`, `profile: "oxap.agent-control-core"`.
   The values are the constants in oxap v0.2.0's own envelope schema, which
   still sits under its `schema/v0.1/` directory
   ([envelope.schema.json](https://github.com/lsm/oxap/blob/055417e70c76cc00bd8b22b7d5ab01628ba89052/schema/v0.1/envelope.schema.json#L8-L10)).
   `openPlan` (session open), `envelope` (submit, settings update, model
   switch, run cancel) and the verify helpers below spread it in place of the
   0.1 literals. Request types
   and payloads keep their names.
4. Events. `readEvent` in `oxap-query-hub.ts` matches `oxap-subscribed`
   instead of `oap-subscribed`; 0.2 retired every `oap-` event with no alias.
   Other `oxap-` endings keep today's path: a named `Error`.

## Legacy state

From 0.2, `oxap` exits with code 1 before it reads or writes anything when a
base directory holds `.oapx/` and no `.oxap/`. It writes one stderr line,
`oxap: <old> holds state from before 0.2 and needs a manual migration: move it
to <new> (oxap moves and deletes nothing), then run oxap again`
([startup guard](https://github.com/lsm/oxap/blob/055417e70c76cc00bd8b22b7d5ab01628ba89052/zig/src/tools/oxap.zig#L1969-L1992),
[install guide](https://github.com/lsm/oxap/blob/055417e70c76cc00bd8b22b7d5ab01628ba89052/docs/install.md#where-state-lives)).

The guard checks two bases at process start: `HOME` and the process's own
working directory. HyperNeo passes `HOME` through, so a machine that ran 0.1
hits it. HyperNeo spawns the hub with its own state directory as cwd
(`writeConfig` in `oxap-engine.ts`), and sends each session's workspace later
in `open`, so a `.oapx/` inside a session workspace does not trigger this
refusal. HyperNeo keeps cwd and workspace handling as they are.

HyperNeo reports it and does nothing else:

- The session error carries oxap's line verbatim, so the user sees both paths
  and the move to make. Today the first failure wins in `OxapHubClient.fail`:
  a stdin write error can land before the child's `close` drains stderr and
  freeze an empty tail. The fix stays in the hub client: any failure that
  arrives before the child's `close` event, whether or not the process has
  exited, waits for `close` (Node fires it only after stdio closes) or a
  1-second drain deadline, whichever comes first, before it builds its
  diagnostic. The first error still wins but carries the full stderr tail.
- HyperNeo never creates, moves, copies or deletes `~/.oapx`, `~/.oxap` or a
  workspace `.oapx/`, and never sets `HOME` or cwd to dodge the check.
- A failed start is retried as today: the v0.2.0 proof run logged a fresh hub
  spawn on each later attempt. Once the user moves the directory, the next
  attempt starts, with no HyperNeo restart.

## Pull requests

One implementation PR, about 40 production lines plus tests. The pin, launch
and wire must switch together: any one alone leaves the hub unusable.

Tests, Bun, in the existing `tests/unit/lib/oxap/` files:

- `hubLaunch` returns the config-only args and the `agent` document above.
- A DeepSeek launch with a managed model provider still runs the home guard
  under the nested document.
- Open and submit requests carry the 0.2 identity; no 0.1 literal remains.
- `readEvent` drops `oxap-subscribed` and turns `oap-subscribed` into an error.
- A start whose stderr is oxap's legacy-state line fails with that line in the
  message, pinned to the ordering exit → stdin write error → stderr drain →
  `close`.

The same PR moves the verify helpers that hard-code the 0.1 launch or
identity: `oap-hub-transport.ts`, `oap-workspace-wire.ts`,
`oxap-codex-operations.ts` and `oxap-codex-thinking.ts` under
`.claude/skills/verify/`. They import `OXAP_ENVELOPE` and use the
`serve --config` launch instead of their own literals; otherwise the proof
below fails against v0.2.0. Every reader of `oap-serve.json` also moves to
`agent.adapters`: `oap-workspace-wire.ts`, `oxap-copilot-chat.ts` and
`oxap-deepseek-first-message.ts` in the verify skill, and
`oxap-engine.test.ts`.

Verify on the real daemon (verify skill), with an isolated `HOME`:

- Codex open, submit, cancel, settings update and model switch settle against
  v0.2.0.
- A session opened under alpha.48 reopens the same native thread with its
  existing MCP attachment, not a recovered new thread. If its history is
  refused, the PR stops and reports it rather than rewriting the file.
- An isolated `HOME` holding only `.oapx/`: the first real session request
  shows oxap's full legacy line, and the directory is untouched afterwards.
  After a manual `mv` to `.oxap/`, a retry succeeds without a HyperNeo restart.

Steps 20 and 21 of the tools and skills design follow as their own PRs.
Step 21 pins v0.2.1 and applies Codex run choices from the second turn.
The first turn of a new Codex thread uses the full catalog the host
normally offers. HyperNeo discovers the catalog after opening the thread,
and the Codex adapter requires choices for a fresh thread to accompany a
message on open. The Session Started panel exposes supported choices once
the catalog is available. Changes apply to the next query.

## Not in scope

Adopting `@oxap/client`, HTTP transport, the Provider service, renaming
HyperNeo's internal `oap` identifiers and state file names, and any migration
of user state.
