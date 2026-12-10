---
id: work.adapters
---
List work adapters on this daemon, or on the attached daemon named by daemon, with their capabilities (find, start, rename, send, steer, queue, withdraw, status, turns, stop, archive, unarchive) and client health. Use only capabilities listed for the chosen adapter and avoid degraded or unavailable clients; an unverified version is usable when health is ok. When steerBehavior is best_effort, a steer may start a later turn. unsupportedCapabilities explains what an adapter cannot do. Archive (neo.session.archive) and unarchive (neo.session.unarchive) need an explicit human request in a live turn.
Use displayName when available. Copilot has one adapter (copilot-cli) and lists the desktop and cli clients available for new sessions under copilotClients.
