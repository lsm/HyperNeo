# Resident family tools

Use the pinned Bun and run `proof-run.sh <absolute-evidence-directory>
.claude/skills/verify/neo-resident-tools.ts`. The helper owns a disposable test
daemon on an ephemeral port with synthetic HOME/DB, stopped background jobs and
stubbed GitHub. It cleans up the SDK transport and daemon before returning.

The real SDK client lists eight tools, calls every resident route and compares
replies against invoke. It fetches full schemas through operations.describe,
checks malformed inputs and invalid actions (including supplied actions on single-action tools),
and opens a standalone proposal through `neo_matter`. After human RPC approval,
it reads the new matter through `neo.matter.read`.
All eight `neo.ask.*` names must be absent from Neo's MCP discovery and return unknown operation on invoke.
A non-Neo SDK client still lists one tool and cannot invoke the old proposal name.
Each resident tool's description carries the full registered description
of every action, under a heading per action for multi-action tools, so
neo_publish shows the reply format rules and that a session field adds an
open button. neo.pack.read for computer-use must describe work.remoteControl,
work.status, neo.session.follow and neo.session.archive without naming helper
sessions. Session controls belong exclusively to the daemon. The operation
index returns only namespace counts. The evidence records actual tool
definitions, door and list UTF-8 sizes.
Retain observed.json, proof.log and run-status.json. Browser layout and model
turns are outside this transport journey.

The Neo door is rendered against a registry that refuses enumeration, proving
that static resident guidance does not scan the catalog.
