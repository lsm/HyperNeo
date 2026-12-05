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
   new pipeline.
3. Envelopes. One shared constant holds the identity from the bundled schema
   ([envelope.schema.json](https://github.com/lsm/oxap/blob/055417e70c76cc00bd8b22b7d5ab01628ba89052/schema/v0.1/envelope.schema.json#L8-L10)):
   `protocol: "oxap"`, `version: "0.2"`, `profile: "oxap.agent-control-core"`.
   `openPlan` (session open) and `envelope` (submit, settings update, model
   switch, run cancel) spread it in place of the 0.1 literals. Request types
   and payloads keep their names.
4. Events. `readEvent` in `oxap-query-hub.ts` matches `oxap-subscribed`
   instead of `oap-subscribed`; 0.2 retired every `oap-` event with no alias.
   Other `oxap-` endings keep today's path: a named `Error`.

## Legacy state

From 0.2, `oxap` exits before it reads or writes anything when only the old
`~/.oapx` (or a workspace `.oapx/`) exists, and names both paths. It moves
nothing; the user runs `mv ~/.oapx ~/.oxap` while no `oxap` runs
([install guide, Where state lives](https://github.com/lsm/oxap/blob/055417e70c76cc00bd8b22b7d5ab01628ba89052/docs/install.md#where-state-lives)).
HyperNeo passes `HOME` through, so a machine that ran 0.1 hits this.

HyperNeo reports it and does nothing else:

- The hub client already puts the hub's stderr tail into the start failure
  (`failureDiagnostic` in `oxap-hub-client.ts`). The session error shows oxap's
  own line verbatim, so the user sees both paths and the move to make.
- HyperNeo never creates, moves, copies or deletes `~/.oapx`, `~/.oxap` or a
  workspace `.oapx/`, and never sets `HOME` to dodge the check.
- A failed start is retried as today: the v0.2.0 proof run logged a fresh hub
  spawn on each later attempt. Once the user moves the directory, the next
  attempt starts, with no HyperNeo restart.

## Pull requests

One implementation PR, about 30 production lines plus tests. The pin, launch
and wire must switch together: any one alone leaves the hub unusable.

Tests, Bun, in the existing `tests/unit/lib/oxap/` files:

- `hubLaunch` returns the config-only args and the `agent` document above.
- Open and submit requests carry the 0.2 identity; no 0.1 literal remains.
- `readEvent` drops `oxap-subscribed` and turns `oap-subscribed` into an error.
- A start whose stderr is oxap's legacy-state line fails with that line in the
  message.

Verify on the real daemon (verify skill), with an isolated `HOME`:

- Codex open, submit and cancel settle against v0.2.0.
- A session opened under alpha.48 reopens; if its history is refused, the PR
  stops and reports it rather than rewriting the file.
- An isolated `HOME` holding only `.oapx/` shows oxap's legacy line in the
  session, and the directory is untouched afterwards.

Steps 20 and 21 of the tools and skills design follow as their own PRs.

## Not in scope

Adopting `@oxap/client`, HTTP transport, the Provider service, renaming
HyperNeo's internal `oap` identifiers and state file names, and any migration
of user state.
