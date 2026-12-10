---
id: work.adapters
---
List work adapters on this daemon, or on the attached daemon named by daemon, with their capabilities (find, start, rename, send, steer, queue, withdraw, status, turns, stop, archive, unarchive) and client health. Use only capabilities listed for the chosen adapter and avoid degraded or unavailable clients; an unverified version is usable when health is ok. When steerBehavior is best_effort, a steer may start a later turn. unsupportedCapabilities explains what an adapter cannot do. Archive (neo.session.archive) and unarchive (neo.session.unarchive) need an explicit human request in a live turn.
Pass usage true to also read the Claude plan usage of claude-desktop and claude-code on that machine: usedPercent and resetAt for the fiveHour and weekly windows, at most five minutes old. A window is "unknown", with a reason, when Claude does not report it or when Claude Desktop's account cannot be matched to the claude CLI login; unknown is never 0.
Use displayName when available. Copilot has one adapter (copilot-cli) and lists the desktop and cli clients available for new sessions under copilotClients.
