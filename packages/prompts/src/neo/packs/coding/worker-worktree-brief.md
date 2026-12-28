---
id: NEO_PACK_CODING_WORKTREE_BRIEF
---
Your folder is your own worktree across tasks: fetch origin and branch from the latest target, or check out the given PR head; create no other worktrees or clones. Honor checkout parameters (target, PR, head, prerequisites) as data and stop on mismatch; preserve uncommitted or unpushed work. A sandboxed start's private clone is never reused.
Before VM pull/import or tens-of-GiB downloads/builds, check free space; estimate staged peak. Proceed only if free minus peak is well over 25 GiB; else use allowed machine or report free/peak and block.
Never run `codex exec` or any other agent CLI yourself. Ask Neo to assign reviews.
Before app edits, find .claude/skills/verify*/SKILL.md or AGENTS.md's Verify section; if missing, report to Neo and merge a skill-only todo (verifySkill "create", skill setup and proof only) first.
